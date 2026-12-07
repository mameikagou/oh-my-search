import path from "node:path";
import { getCacheDir } from "../config.mjs";
import { readJsonFile, updateJsonFile } from "../state-file.mjs";
import {
	buildDomainQuery,
	fetchText,
	normalizeDateTag,
	parseSseOrJsonRpc,
	recencyToIsoDate,
} from "../http.mjs";
import { matchesDomain, stripBooleanOperators } from "../query.mjs";

const EXA_MCP_URL = "https://mcp.exa.ai/mcp?tools=web_search_exa";
const EXA_REST_SEARCH_URL = "https://api.exa.ai/search";
const EXA_ANON_COOLDOWN_MS = 10 * 60 * 1000;
const CJK_RE = /[\u4e00-\u9fff]/;

function statePath() {
	return path.join(getCacheDir(), "exa-state.json");
}

function loadState() {
	return readJsonFile(statePath());
}

/** Atomic read-merge-write (0700 dir / 0600 file); failures are non-fatal. */
function saveState(patch) {
	updateJsonFile(statePath(), (current) => ({ ...current, ...patch }));
}

export function isExaCoolingDown(config) {
	if (config?.keys?.exa) return false;
	const state = loadState();
	return typeof state.anonCooldownUntil === "number" && Date.now() < state.anonCooldownUntil;
}

function markAnonCooldown() {
	saveState({ anonCooldownUntil: Date.now() + EXA_ANON_COOLDOWN_MS });
}

function httpUrl(value) {
	if (typeof value !== "string") return null;
	try {
		const u = new URL(value.trim());
		return u.protocol === "http:" || u.protocol === "https:" ? u.href : null;
	} catch {
		return null;
	}
}

function extractExaSnippet(text, highlights) {
	if (typeof text === "string" && text.trim()) {
		return text.replace(/\s+/g, " ").trim().slice(0, 800);
	}
	if (Array.isArray(highlights)) {
		const joined = highlights.filter((s) => typeof s === "string").join(" ").replace(/\s+/g, " ").trim();
		if (joined) return joined.slice(0, 800);
	}
	return "";
}

export function parseExaTextPayload(payloadText) {
	try {
		const json = JSON.parse(payloadText);
		if (Array.isArray(json?.results)) {
			return json.results
				.map((r) => {
					const url = httpUrl(r?.url);
					if (!url) return null;
					return {
						title: typeof r?.title === "string" && r.title.trim() ? r.title.trim() : url,
						url,
						snippet: extractExaSnippet(r?.text, r?.highlights),
						publishedAt: normalizeDateTag(r?.publishedDate || r?.published_date),
						sources: ["exa"],
					};
				})
				.filter(Boolean);
		}
	} catch {
		// Exa MCP commonly returns structured Title:/URL:/Highlights: text blocks
	}

	const blocks = String(payloadText || "")
		.split(/(?=^Title: )/m)
		.filter((b) => b.trim().length > 0);
	const hits = [];

	for (const block of blocks) {
		const title = block.match(/^Title: (.+)/m)?.[1]?.trim() || "";
		const url = httpUrl(block.match(/^URL: (.+)/m)?.[1]);
		if (!url) continue;
		const publishedRaw = block.match(/^Published(?: Date)?: (.+)/m)?.[1]?.trim() || "";
		let snippet = "";
		const marker = block.match(/\n(?:Text|Highlights):[ \t]*\n?/);
		if (marker && marker.index !== undefined) {
			snippet = block
				.slice(marker.index + marker[0].length)
				.replace(/\n---\s*$/, "")
				.replace(/\s+/g, " ")
				.trim()
				.slice(0, 800);
		}
		hits.push({
			title: title || url,
			url,
			snippet,
			publishedAt: normalizeDateTag(publishedRaw),
			sources: ["exa"],
		});
	}
	return hits;
}

export function parseExaMcpBody(rawBody) {
	const rpc = parseSseOrJsonRpc(rawBody);
	if (!rpc) throw new Error("Exa MCP returned empty or unparseable response");
	if (rpc.error) throw new Error(rpc.error.message || "Exa MCP error");

	const texts = Array.isArray(rpc.result?.content)
		? rpc.result.content
				.filter((item) => item?.type === "text" && typeof item.text === "string")
				.map((item) => item.text.trim())
				.filter(Boolean)
		: [];

	if (rpc.result?.isError) {
		throw new Error(texts.join(" ").slice(0, 180) || "Exa MCP tool error");
	}
	if (texts.length === 0) {
		throw new Error("Exa MCP returned empty content");
	}

	return texts.flatMap(parseExaTextPayload);
}

export function filterExaByDomains(hits, domains) {
	if (!domains?.length) return hits;
	// matchesDomain is punycode-aware: `site:例え.jp` and a result on xn--r8jz45g.jp match either way round.
	const wantsX = domains.some((d) => matchesDomain("x.com", d) || matchesDomain("twitter.com", d));
	return hits.filter((h) => {
		try {
			const host = new URL(h.url).hostname.toLowerCase().replace(/^www\./, "");
			if (domains.some((d) => matchesDomain(host, d))) return true;
			if (wantsX && (host === "x.latent.space" || host === "xcancel.com" || /^nitter\.[a-z0-9.-]+$/i.test(host))) {
				return true;
			}
			return false;
		} catch {
			return false;
		}
	});
}

async function searchExaRest(query, opts) {
	const { config, num = 8, domains, excludeDomains, recency, maxSnippet = 600, signal } = opts;
	const payload = {
		query,
		numResults: num,
		type: "auto",
		contents: {
			highlights: { maxCharacters: Math.max(400, maxSnippet) },
		},
	};
	if (domains?.length) payload.includeDomains = domains;
	else if (excludeDomains?.length) payload.excludeDomains = excludeDomains;
	const startDate = recencyToIsoDate(recency);
	if (startDate) payload.startPublishedDate = `${startDate}T00:00:00.000Z`;

	const { response, body } = await fetchText(EXA_REST_SEARCH_URL, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			accept: "application/json",
			"x-api-key": config.keys.exa,
		},
		body: JSON.stringify(payload),
		redirect: "error",
		timeoutMs: 15000,
		signal,
	});
	if (!response.ok) {
		if (response.status === 429) {
			throw new Error("HTTP 429 rate limited (check EXA_API_KEY quota at https://dashboard.exa.ai/api-keys)");
		}
		throw new Error(`HTTP ${response.status}: ${body.slice(0, 180)}`);
	}
	const hits = filterExaByDomains(parseExaTextPayload(body), domains).slice(0, num);
	let costUsd;
	try {
		costUsd = Number(JSON.parse(body)?.costDollars?.total);
	} catch {}
	// Exa bills in dollars, not requests: the usage ledger adds this to the key's monthly credit spend.
	return { provider: "exa", hits, ...(Number.isFinite(costUsd) ? { costUsd } : {}) };
}

export async function searchExa(rawQuery, opts) {
	// Semantic engine: Google-style uppercase OR/AND would be read as words and skew the embedding.
	const query = stripBooleanOperators(rawQuery);
	const { config, num = 8, domains, recency, signal } = opts;
	if (config?.keys?.exa) {
		return searchExaRest(query, opts);
	}

	const withDomains = buildDomainQuery(query, domains);
	let mcpQuery = withDomains;
	if (recency) {
		const isCjk = CJK_RE.test(query);
		const tag = isCjk
			? ({ day: "最近一天", week: "最近一周", month: "最近一月", year: "最近一年" }[recency] || "")
			: (recency === "day" ? "past 24 hours" : `past ${recency}`);
		if (tag) mcpQuery = `${withDomains} ${tag}`;
	}

	const { response, body } = await fetchText(EXA_MCP_URL, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			accept: "application/json, text/event-stream",
			"x-exa-source": config.clientName || "oh-my-search",
		},
		body: JSON.stringify({
			jsonrpc: "2.0",
			id: 1,
			method: "tools/call",
			params: {
				name: "web_search_exa",
				arguments: { query: mcpQuery, numResults: num },
			},
		}),
		redirect: "error",
		timeoutMs: 15000,
		signal,
	});

	if (!response.ok) {
		if (response.status === 429) {
			markAnonCooldown();
			throw new Error("HTTP 429 rate limited (cooling down 10m; set EXA_API_KEY from https://dashboard.exa.ai/api-keys to bypass)");
		}
		throw new Error(`HTTP ${response.status}: ${body.slice(0, 180)}`);
	}

	let hits;
	try {
		hits = parseExaMcpBody(body);
	} catch (err) {
		if (/\b429\b|rate.?limit|quota/i.test(String(err?.message || ""))) {
			markAnonCooldown();
		}
		throw err;
	}
	return { provider: "exa", hits: filterExaByDomains(hits, domains).slice(0, num) };
}
