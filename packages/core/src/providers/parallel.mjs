import path from "node:path";
import { getCacheDir } from "../config.mjs";
import { readJsonFile, updateJsonFile } from "../state-file.mjs";
import {
	buildDomainQuery,
	fetchText,
	normalizeTimestamp,
	parseSseOrJsonRpc,
	recencyToIsoDate,
} from "../http.mjs";
import { stripBooleanOperators } from "../query.mjs";

const PARALLEL_MCP_URLS = [
	"https://mcp.parallel.ai/mcp",
	"https://search.parallel.ai/mcp",
];
const PARALLEL_REST_SEARCH_URL = "https://api.parallel.ai/v1/search";
const PARALLEL_REST_EXTRACT_URL = "https://api.parallel.ai/v1/extract";

const SESSION_TTL_MS = 20 * 60 * 1000;
const ANON_COOLDOWN_MS = 10 * 60 * 1000;

function statePath() {
	return path.join(getCacheDir(), "parallel-mcp-session.json");
}

function loadState() {
	return readJsonFile(statePath());
}

/** Atomic read-merge-write (0700 dir / 0600 file); persistence is best-effort only. */
function saveState(patch) {
	updateJsonFile(statePath(), (current) => ({ ...current, ...patch }));
}

export function isParallelCoolingDown(config) {
	if (config?.keys?.parallel) return false;
	const data = loadState();
	return typeof data.cooldownUntil === "number" && Date.now() < data.cooldownUntil;
}

function loadSession(endpointUrl) {
	const data = loadState();
	const entry = data.sessions?.[endpointUrl];
	if (
		typeof entry?.sessionId === "string" &&
		entry.sessionId &&
		typeof entry.createdAt === "number" &&
		Date.now() - entry.createdAt < SESSION_TTL_MS
	) {
		return entry.sessionId;
	}
	return null;
}

function saveSession(endpointUrl, sessionId) {
	// Read-modify-write inside the locked update so concurrent processes don't drop each other's sessions.
	updateJsonFile(statePath(), (current) => {
		const sessions = { ...(current.sessions || {}) };
		if (sessionId) {
			sessions[endpointUrl] = { sessionId, createdAt: Date.now() };
		} else {
			delete sessions[endpointUrl];
		}
		return { ...current, sessions };
	});
}

function mcpHeaders(config, sessionId) {
	const headers = {
		"content-type": "application/json",
		accept: "application/json, text/event-stream",
	};
	if (config.keys.parallel) {
		headers.authorization = `Bearer ${config.keys.parallel}`;
	}
	if (sessionId) {
		headers["mcp-session-id"] = sessionId;
	}
	return headers;
}

function restHeaders(apiKey) {
	return {
		accept: "application/json",
		"content-type": "application/json",
		"x-api-key": apiKey,
	};
}

class ParallelRateLimitError extends Error {
	constructor(message) {
		super(message);
		this.name = "ParallelRateLimitError";
		this.isRateLimit = true;
	}
}

async function initMcpSession(endpointUrl, config, signal) {
	const { response, body } = await fetchText(endpointUrl, {
		method: "POST",
		headers: mcpHeaders(config, null),
		body: JSON.stringify({
			jsonrpc: "2.0",
			id: 1,
			method: "initialize",
			params: {
				protocolVersion: "2025-03-26",
				capabilities: {},
				clientInfo: { name: config.clientName || "oh-my-search", version: "0.1.0" },
			},
		}),
		redirect: "error",
		timeoutMs: 6000,
		signal,
	});
	if (response.status === 429) {
		throw new ParallelRateLimitError(
			"HTTP 429 anonymous rate limit (get a free key at https://platform.parallel.ai/ and set PARALLEL_API_KEY to lift)",
		);
	}
	if (!response.ok) {
		throw new Error(`init HTTP ${response.status}: ${body.slice(0, 180)}`);
	}
	const sid = response.headers.get("mcp-session-id");
	if (sid) saveSession(endpointUrl, sid);
	return sid;
}

async function callMcpEndpoint(endpointUrl, config, toolName, args, signal) {
	let sid = loadSession(endpointUrl);
	let retried = false;

	while (true) {
		if (!sid) sid = await initMcpSession(endpointUrl, config, signal);
		const { response, body } = await fetchText(endpointUrl, {
			method: "POST",
			headers: mcpHeaders(config, sid),
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 2,
				method: "tools/call",
				params: { name: toolName, arguments: args },
			}),
			redirect: "error",
			timeoutMs: 18000,
			signal,
		});
		const obj = parseSseOrJsonRpc(body);
		const stale =
			!retried &&
			(response.status === 400 ||
				response.status === 401 ||
				response.status === 404 ||
				response.status === 410 ||
				/session/i.test(obj?.error?.message || ""));
		if (stale) {
			saveSession(endpointUrl, null);
			sid = null;
			retried = true;
			continue;
		}
		if (response.status === 429) {
			throw new ParallelRateLimitError(
				"HTTP 429 anonymous rate limit (get a free key at https://platform.parallel.ai/ and set PARALLEL_API_KEY to lift)",
			);
		}
		if (!response.ok) {
			throw new Error(`HTTP ${response.status}: ${body.slice(0, 180)}`);
		}
		if (obj?.error) {
			throw new Error(obj.error.message || JSON.stringify(obj.error).slice(0, 180));
		}
		if (obj?.result?.isError) {
			const msg = obj.result.content?.map((c) => c.text || "").join(" ") || "tool error";
			throw new Error(msg.slice(0, 180));
		}
		const text = obj?.result?.content?.map((c) => c.text || "").join("\n") || "";
		if (!text.trim()) throw new Error("empty MCP tool response");
		return JSON.parse(text);
	}
}

async function callParallelMcp(config, toolName, args, signal) {
	const errors = [];
	let allRateLimited = true;

	for (const endpointUrl of PARALLEL_MCP_URLS) {
		try {
			return await callMcpEndpoint(endpointUrl, config, toolName, args, signal);
		} catch (err) {
			// Cancelled by the caller (or our own budget): don't try the second endpoint or record a cooldown.
			if (signal?.aborted) throw err;
			if (!err?.isRateLimit) allRateLimited = false;
			errors.push(`${new URL(endpointUrl).host}: ${err?.message || err}`);
		}
	}

	if (allRateLimited && !config.keys.parallel) {
		saveState({ cooldownUntil: Date.now() + ANON_COOLDOWN_MS });
	}
	throw new Error(errors.join(" | "));
}

async function searchParallelRest(query, opts) {
	const { config, num = 8, domains, excludeDomains, recency, maxSnippet = 600, signal } = opts;
	const sourcePolicy = {};
	if (domains?.length) sourcePolicy.include_domains = domains;
	else if (excludeDomains?.length) sourcePolicy.exclude_domains = excludeDomains;
	const afterDate = recencyToIsoDate(recency, opts.now);
	if (afterDate) sourcePolicy.after_date = afterDate;

	const payload = {
		mode: "fast",
		search_queries: [query],
		advanced_settings: {
			max_results: num,
			excerpt_settings: { max_chars_per_result: Math.max(maxSnippet, 1200) },
			...(Object.keys(sourcePolicy).length ? { source_policy: sourcePolicy } : {}),
		},
	};

	const { response, body } = await fetchText(PARALLEL_REST_SEARCH_URL, {
		method: "POST",
		headers: restHeaders(config.keys.parallel),
		body: JSON.stringify(payload),
		redirect: "error",
		timeoutMs: 18000,
		signal,
	});
	if (!response.ok) {
		throw new Error(`REST HTTP ${response.status}: ${body.slice(0, 180)}`);
	}
	return JSON.parse(body);
}

/** Parallel Extract API floor for fetch_policy.max_age_seconds. */
export const PARALLEL_MIN_MAX_AGE_SECONDS = 600;

async function fetchParallelRest(url, opts) {
	const { config, objective, signal, noCache } = opts;
	const payload = { urls: [url], advanced_settings: { full_content: !objective } };
	if (objective) payload.objective = objective;
	// Freshest the Extract API allows: max_age_seconds has a floor of 600 (0 is rejected with 422), and without
	// disable_cache_fallback a failed live fetch would quietly fall back to an older indexed copy.
	if (noCache) payload.advanced_settings.fetch_policy = { max_age_seconds: PARALLEL_MIN_MAX_AGE_SECONDS, disable_cache_fallback: true };

	const { response, body } = await fetchText(PARALLEL_REST_EXTRACT_URL, {
		method: "POST",
		headers: restHeaders(config.keys.parallel),
		body: JSON.stringify(payload),
		redirect: "error",
		timeoutMs: 18000,
		signal,
	});
	if (!response.ok) {
		throw new Error(`REST HTTP ${response.status}: ${body.slice(0, 180)}`);
	}
	return JSON.parse(body);
}

export async function searchParallel(rawQuery, opts) {
	// Semantic engine: Google-style uppercase OR/AND would be read as words and skew the embedding.
	const query = stripBooleanOperators(rawQuery);
	const { config, num = 8, domains, recency, signal } = opts;

	let parsed;
	if (config?.keys?.parallel) {
		parsed = await searchParallelRest(query, opts);
	} else {
		const searchQuery = buildDomainQuery(query, domains);
		const objective = recency
			? `${query} (focus on results from the past ${recency})`
			: query;
		parsed = await callParallelMcp(
			config,
			"web_search",
			{ objective, search_queries: [searchQuery] },
			signal,
		);
	}

	const hits = (parsed.results || [])
		.slice(0, num)
		.map((r) => ({
			title: String(r.title || r.url || "").trim(),
			url: String(r.url || "").trim(),
			snippet: Array.isArray(r.excerpts)
				? r.excerpts.join("\n\n").trim()
				: String(r.snippet || "").trim(),
			publishedAt: normalizeTimestamp(r.publish_date),
			sources: ["parallel"],
		}))
		.filter((h) => h.url);

	return { provider: "parallel", hits };
}

export async function fetchParallel(url, opts) {
	const { config, objective, signal } = opts;

	let parsed;
	if (config?.keys?.parallel) {
		parsed = await fetchParallelRest(url, opts);
	} else {
		const args = objective
			? { urls: [url], objective }
			: { urls: [url], full_content: true };
		parsed = await callParallelMcp(config, "web_fetch", args, signal);
	}

	const item = (parsed.results || [])[0];
	if (!item) {
		const errItem = (parsed.errors || [])[0];
		const base = errItem?.content || errItem?.error_type || "no content returned";
		const code = Number(errItem?.http_status_code);
		const msg = Number.isFinite(code) && code > 0 && !String(base).includes(String(code))
			? `${base} (HTTP ${code})`
			: base;
		const err = new Error(msg);
		err.targetError = true;
		if (Number.isFinite(code) && code > 0) err.status = code;
		if (code === 404 || code === 410) err.notFound = true;
		throw err;
	}
	const body =
		typeof item.full_content === "string" && item.full_content.trim()
			? item.full_content
			: Array.isArray(item.excerpts)
				? item.excerpts.join("\n\n")
				: "";
	if (!body.trim()) throw new Error("empty content");
	const isFull = typeof item.full_content === "string" && Boolean(item.full_content.trim());

	return {
		title: String(item.title || item.url || url).trim(),
		finalUrl: String(item.url || url).trim(),
		content: body,
		source: "parallel",
		extraction: isFull ? "full" : "excerpt",
	};
}
