import path from "node:path";
import { getCacheDir } from "../config.mjs";
import { HAN_RE, matchesDomain } from "../query.mjs";
import { readJsonFile, updateJsonFile } from "../state-file.mjs";
import {
	appendExcludeSites,
	buildDomainQuery,
	fetchText,
	normalizeDateTag,
	normalizeTimestamp,
	recencyHint,
} from "../http.mjs";

const ANYSEARCH_SEARCH_URL = "https://api.anysearch.com/v1/search";
const ANYSEARCH_EXTRACT_URL = "https://api.anysearch.com/v1/extract";
const ANYSEARCH_SIGNUP_URL = "https://www.anysearch.com/console/api-keys";
const ANYSEARCH_ANON_COOLDOWN_MS = 10 * 60 * 1000;

const MONTH_MAP = {
	jan: "01", january: "01",
	feb: "02", february: "02",
	mar: "03", march: "03",
	apr: "04", april: "04",
	may: "05",
	jun: "06", june: "06",
	jul: "07", july: "07",
	aug: "08", august: "08",
	sep: "09", sept: "09", september: "09",
	oct: "10", october: "10",
	nov: "11", november: "11",
	dec: "12", december: "12",
};

function statePath() {
	return path.join(getCacheDir(), "anysearch-state.json");
}

function loadState() {
	return readJsonFile(statePath());
}

/** Atomic read-merge-write (0700 dir / 0600 file); failures are non-fatal. */
function saveState(patch) {
	updateJsonFile(statePath(), (current) => ({ ...current, ...patch }));
}

export function isAnysearchCoolingDown(config) {
	if (config?.keys?.anysearch) return false;
	const state = loadState();
	return typeof state.anonCooldownUntil === "number" && Date.now() < state.anonCooldownUntil;
}

function markAnonCooldown() {
	saveState({ anonCooldownUntil: Date.now() + ANYSEARCH_ANON_COOLDOWN_MS });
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

/**
 * AnySearch docs explicitly warn that HTTP 402 responses on anonymous requests can include
 * auto-generated account credentials (username / password / api_key). Never forward or log
 * raw error bodies — keep only HTTP status and X-Request-ID.
 */
export function buildAnysearchHttpError(status, requestId, { keyed = false } = {}) {
	const reqId = String(requestId || "unknown").trim() || "unknown";
	if (status === 402) {
		if (!keyed) {
			markAnonCooldown();
			return new Error(
				`anysearch HTTP 402 (request_id=${reqId}): anonymous daily quota exhausted (cooling down 10m; get a free 1,000 req/day ANYSEARCH_API_KEY at ${ANYSEARCH_SIGNUP_URL})`,
			);
		}
		return new Error(
			`anysearch HTTP 402 (request_id=${reqId}): quota exhausted (daily free quota resets 00:00 UTC; check ${ANYSEARCH_SIGNUP_URL})`,
		);
	}
	if (status === 429) {
		if (!keyed) {
			markAnonCooldown();
			return new Error(
				`anysearch HTTP 429 (request_id=${reqId}): anonymous rate limited (cooling down 10m; get a free ANYSEARCH_API_KEY at ${ANYSEARCH_SIGNUP_URL})`,
			);
		}
		return new Error(`anysearch HTTP 429 (request_id=${reqId}): rate limited (10 QPS free / 20 QPS pro)`);
	}
	if (status === 401 || status === 403) {
		return new Error(
			`anysearch HTTP ${status} (request_id=${reqId}): invalid, expired, or disabled ANYSEARCH_API_KEY`,
		);
	}
	return new Error(`anysearch HTTP ${status} (request_id=${reqId})`);
}

/** Parse ISO dates or English "Nov 23, 2026" / trailing "date: May 19, 2026" tags. */
export function extractAnysearchDate(item) {
	const direct = normalizeTimestamp(item?.published_at || item?.publishedAt || item?.date);
	if (direct) return direct;
	const text = `${item?.content || ""} ${item?.snippet || ""}`;
	const m = text.match(/\bdate:\s*(?:(\d{4}-\d{2}-\d{2})|([A-Za-z]{3,9})\s+(\d{1,2}),?\s+(\d{4}))/i);
	if (!m) return "";
	if (m[1]) return normalizeDateTag(m[1]);
	const mm = MONTH_MAP[m[2].toLowerCase()];
	if (!mm) return "";
	// normalizeDateTag rejects impossible calendar dates (Feb 31, month 13).
	return normalizeDateTag(`${m[4]}-${mm}-${String(m[3]).padStart(2, "0")}`);
}

export function filterAnysearchByDomains(hits, domains) {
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

export function parseAnysearchSearchResponse(parsed, { maxSnippet = 600 } = {}) {
	if (!parsed || typeof parsed !== "object") {
		throw new Error("anysearch returned invalid JSON");
	}
	if (parsed.code !== undefined && parsed.code !== 0) {
		const reqId = parsed.request_id || "unknown";
		throw new Error(`anysearch API error code=${parsed.code} (request_id=${reqId})`);
	}
	const results = Array.isArray(parsed?.data?.results) ? parsed.data.results : [];
	return results
		.map((r) => {
			const url = httpUrl(r?.url);
			if (!url) return null;
			const rawSnippet =
				(typeof r?.snippet === "string" && r.snippet.trim()) ||
				(typeof r?.content === "string" && r.content.trim()) ||
				"";
			const snippet = rawSnippet
				.replace(/\s+date:\s*(?:\d{4}-\d{2}-\d{2}|[A-Za-z]{3,9}\s+\d{1,2},?\s+\d{4})\s*$/i, "")
				.replace(/\s+/g, " ")
				.trim()
				.slice(0, maxSnippet);
			return {
				title: typeof r?.title === "string" && r.title.trim() ? r.title.trim() : url,
				url,
				snippet,
				publishedAt: extractAnysearchDate(r),
				sources: ["anysearch"],
			};
		})
		.filter(Boolean);
}

export async function searchAnysearch(query, opts) {
	const { config, num = 8, domains, excludeDomains, recency, maxSnippet = 600, signal } = opts;
	const apiKey = config?.keys?.anysearch || "";
	const keyed = Boolean(apiKey);

	const effectiveQuery = appendExcludeSites(buildDomainQuery(query, domains), excludeDomains);
	const isCjk = HAN_RE.test(query);
	const payload = {
		query: [effectiveQuery, recencyHint(recency, isCjk)].filter(Boolean).join(" ").trim(),
		max_results: Math.max(1, Math.min(20, num)),
		...(isCjk ? { zone: "cn", language: "zh-CN" } : {}),
	};

	const headers = {
		"content-type": "application/json",
		accept: "application/json",
		...(keyed ? { authorization: `Bearer ${apiKey}` } : {}),
	};

	const { response, body } = await fetchText(ANYSEARCH_SEARCH_URL, {
		method: "POST",
		headers,
		body: JSON.stringify(payload),
		redirect: "error",
		timeoutMs: 12000,
		signal,
	});
	if (!response.ok) {
		throw buildAnysearchHttpError(response.status, response.headers.get("x-request-id"), { keyed });
	}
	const hits = filterAnysearchByDomains(
		parseAnysearchSearchResponse(JSON.parse(body), { maxSnippet }),
		domains,
	).slice(0, num);
	return { provider: "anysearch", hits };
}

export async function fetchAnysearch(url, opts) {
	const { config, signal } = opts;
	const apiKey = config?.keys?.anysearch || "";
	const keyed = Boolean(apiKey);
	const href = String(url || "").trim();

	const headers = {
		"content-type": "application/json",
		accept: "application/json",
		...(keyed ? { authorization: `Bearer ${apiKey}` } : {}),
	};

	const { response, body } = await fetchText(ANYSEARCH_EXTRACT_URL, {
		method: "POST",
		headers,
		body: JSON.stringify({ url: href }),
		redirect: "error",
		timeoutMs: 20000,
		signal,
	});
	if (!response.ok) {
		throw buildAnysearchHttpError(response.status, response.headers.get("x-request-id"), { keyed });
	}
	const parsed = JSON.parse(body);
	if (parsed?.code !== undefined && parsed.code !== 0) {
		throw new Error(`anysearch fetch error code=${parsed.code} (request_id=${parsed.request_id || "unknown"})`);
	}
	const data = parsed?.data || {};
	const content = String(data.content || "").trim();
	if (!content) throw new Error("anysearch fetch returned empty content");
	return {
		title: String(data.title || href).trim(),
		finalUrl: httpUrl(data.url) || href,
		content,
		source: "anysearch",
	};
}
