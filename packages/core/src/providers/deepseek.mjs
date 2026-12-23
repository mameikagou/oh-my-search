import { fetchText, normalizeTimestamp, recencyToIsoDate } from "../http.mjs";

// DeepSeek Search & Fetch tools API (paid: ¥5 / 1,000 successful requests, shared with the chat balance).
// Never in the default pool unless the user explicitly authorized oh-my-search (OMS_DEEPSEEK_API_KEY / config).
const DEEPSEEK_ORIGIN = "https://api.deepseek.com";
export const DEEPSEEK_MAX_QUERY_CHARS = 128;
const DEEPSEEK_MAX_URL_CHARS = 8192;

function requireDeepseekKey(config) {
	const key = config?.keys?.deepseek;
	if (!key) {
		throw new Error(
			"deepseek is a paid provider (¥5 / 1k requests) and off without a key: set OMS_DEEPSEEK_API_KEY or deepseekApiKey in the oh-my-search config (https://platform.deepseek.com/api_keys)",
		);
	}
	return key;
}

function deepseekError(status, body) {
	if (status === 401) return new Error("deepseek HTTP 401: invalid API key");
	if (status === 402) return new Error("deepseek HTTP 402: insufficient balance (top up at https://platform.deepseek.com/top_up)");
	if (status === 429) return new Error("deepseek HTTP 429: rate limited (Search 100 QPS / Fetch 25 QPS)");
	return new Error(`deepseek HTTP ${status}: ${String(body || "").slice(0, 180)}`);
}

/** Truncate to at most `max` Unicode code points (never splits a surrogate pair). */
export function truncateCodePoints(text, max) {
	const chars = Array.from(String(text || ""));
	return chars.length <= max ? chars.join("") : chars.slice(0, max).join("").trimEnd();
}

/**
 * Build the DeepSeek query string (≤128 code points) with native operators:
 * `site:a OR site:b`, `-site:c`, `after:YYYY-MM-DD`. Operators win over free text when space is short;
 * if even the operators don't fit they are dropped (exclusions are still hard-filtered locally afterwards).
 */
export function buildDeepseekQuery(query, { domains, excludeDomains, recency, now } = {}) {
	const ops = [];
	if (domains?.length === 1) ops.push(`site:${domains[0]}`);
	else if (domains?.length) ops.push(`(${domains.map((d) => `site:${d}`).join(" OR ")})`);
	for (const d of excludeDomains || []) ops.push(`-site:${d}`);
	const after = recency ? recencyToIsoDate(recency, now) : undefined;
	if (after) ops.push(`after:${after}`);

	const text = String(query || "").replace(/\s+/g, " ").trim();
	let opsText = ops.join(" ");
	let budget = DEEPSEEK_MAX_QUERY_CHARS - (opsText ? Array.from(opsText).length + 1 : 0);
	if (budget < Math.min(16, Array.from(text).length)) {
		opsText = "";
		budget = DEEPSEEK_MAX_QUERY_CHARS;
	}
	const head = truncateCodePoints(text, budget);
	return opsText ? `${head} ${opsText}`.trim() : head;
}

export function parseDeepseekSearchResponse(parsed, { maxSnippet = 800 } = {}) {
	return (parsed?.results || [])
		.map((r) => ({
			title: String(r.title || r.site_name || r.url || "").trim(),
			url: String(r.url || "").trim(),
			snippet: String(r.summary || r.snippet || "").trim().slice(0, maxSnippet),
			publishedAt: normalizeTimestamp(r.date),
			sources: ["deepseek"],
		}))
		.filter((h) => h.url);
}

export async function searchDeepseek(query, opts) {
	const { config, num = 8, domains, excludeDomains, recency, maxSnippet = 800, signal } = opts;
	const apiKey = requireDeepseekKey(config);
	const q = buildDeepseekQuery(query, { domains, excludeDomains, recency, now: opts.now });
	if (!q) throw new Error("deepseek: empty query");

	const { response, body } = await fetchText(`${DEEPSEEK_ORIGIN}/v1/tools/search`, {
		method: "POST",
		headers: { "content-type": "application/json", accept: "application/json", authorization: `Bearer ${apiKey}` },
		body: JSON.stringify({ query: q, count: Math.max(1, Math.min(50, num)), need_content: false }),
		redirect: "error",
		timeoutMs: 15000,
		signal,
	});
	if (!response.ok) throw deepseekError(response.status, body);
	return { provider: "deepseek", hits: parseDeepseekSearchResponse(JSON.parse(body), { maxSnippet }) };
}

export async function fetchDeepseek(url, opts) {
	const { config, signal } = opts;
	const apiKey = requireDeepseekKey(config);
	const href = String(url || "");
	if (href.length > DEEPSEEK_MAX_URL_CHARS) throw new Error("deepseek fetch: URL longer than 8192 chars");
	try {
		const u = new URL(href);
		if (u.username || u.password) throw new Error("deepseek fetch: URLs with credentials are not allowed");
	} catch (err) {
		if (err.message.startsWith("deepseek")) throw err;
		throw new Error("deepseek fetch: invalid URL");
	}

	const { response, body } = await fetchText(`${DEEPSEEK_ORIGIN}/v1/tools/fetch`, {
		method: "POST",
		headers: { "content-type": "application/json", accept: "application/json", authorization: `Bearer ${apiKey}` },
		body: JSON.stringify({ url: href }),
		redirect: "error",
		timeoutMs: 30000,
		signal,
	});
	if (!response.ok) throw deepseekError(response.status, body);
	const parsed = JSON.parse(body);
	const content = String(parsed?.content || "").trim();
	if (!content) throw new Error("deepseek fetch returned empty content");
	return {
		title: String(parsed.title || href).trim(),
		finalUrl: href,
		content,
		source: "deepseek",
	};
}
