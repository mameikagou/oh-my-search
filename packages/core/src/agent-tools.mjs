// Frontend-neutral agent tools: one definition (schema + prompt text) and one implementation of
// `web_search` and `fetch_content`, shared by the Pi extension and the MCP server.
// No protocol code here — frontends only adapt the { text, details } result to their transport.

import { formatPageFooter } from "./content.mjs";
import { normalizeRecency, RECENCY_ALIASES, RECENCY_VALUES, redactUrlCredentials, SORT_VALUES } from "./http.mjs";
import { fetchPage } from "./fetch.mjs";
import { search } from "./search.mjs";

const MAX_QUERIES = 4;
const MAX_URLS = 5;
const MAX_SEARCH_OUTPUT_CHARS = 16000;
const DEFAULT_FETCH_CHARS = 12000;
const MULTI_URL_BUDGET = 24000;
const INCLUDE_CONTENT_URLS = 3;
const INCLUDE_CONTENT_CHARS = 4000;

export const FETCH_PROVIDER_CHOICES = ["auto", "local", "keenable", "parallel", "anysearch", "jina", "tavily", "deepseek"];

export const WEB_SEARCH_TOOL = {
	name: "web_search",
	title: "Web Search (oh-my-search)",
	description:
		"Multi-source concurrent web search (oh-my-search). Searches several keyless engines in parallel and ranks multi-source consensus first; inline site:example.com restricts and -site:example.com excludes domains (site:github.com, site:arxiv.org, site:news.ycombinator.com, site:v2ex.com, site:wikipedia.org auto-route to vertical sources). CLI flags, error codes and quoted phrases can be searched literally.",
	promptSnippet:
		"Use web_search for live web lookup, docs, news, and forums. Supports inline site: / -site: and queries[] with 2-3 varied angles.",
	promptGuidelines: [
		"Use web_search for routine live web searches (fast, multi-source, zero model quota). Omit provider to use the default pool.",
		"Use inline site: to target a site (site:github.com/owner/repo, site:arxiv.org, site:v2ex.com …) and -site: (or domainFilter entries like '-csdn.net') to exclude noisy domains.",
		"Prefer a few focused words (site:x.com/<handle> <topic>) over long boolean OR chains; semantic engines ignore OR.",
		"For breaking news use news: true with recencyFilter '1h', '6h' or '12h'. Check publication times in UTC.",
		"Follow up with fetch_content when you need the full text of a result URL.",
		"Never block a search to ask for keys; if anonymous 402/429 limits recur or recall is weak, run `oms providers` once and share clickable free-tier signup links directly with the user.",
		"During key cooldown, Keenable, Parallel, Exa, AnySearch and Jina use keyless access. Leave them enabled.",
	],
	inputSchema: {
		type: "object",
		properties: {
			query: {
				type: "string",
				maxLength: 500,
				description: "Single search query (supports inline site: and -site: directives).",
			},
			queries: {
				type: "array",
				items: { type: "string", maxLength: 500 },
				maxItems: MAX_QUERIES,
				description: "Up to 4 queries executed in parallel.",
			},
			numResults: {
				type: "integer",
				minimum: 1,
				maximum: 20,
				description: "Max merged results per query (default 8-10).",
			},
			provider: {
				type: "string",
				description: "Optional. Leave unset (auto). Advanced: free, dual, or a comma list of search sources.",
			},
			domainFilter: {
				type: "array",
				items: { type: "string", maxLength: 253 },
				maxItems: 8,
				description: "Restrict to domains (e.g. ['nodejs.org']); prefix with '-' to exclude (e.g. ['-csdn.net']).",
			},
			news: {
				type: "boolean",
				description: "Search recent news without caching. Defaults to the last day with time sorting.",
			},
			recencyFilter: {
				type: "string",
				enum: [...RECENCY_VALUES, ...Object.keys(RECENCY_ALIASES)],
				description: "News within 1h, 6h or 12h requires an exact publication time. 24h/1d, 7d and 30d alias day, week and month.",
			},
			sort: {
				type: "string",
				enum: SORT_VALUES,
				description: "Order by relevance or time. Time prioritizes matches in titles or snippets, then sorts each group newest first.",
			},
			includeContent: {
				type: "boolean",
				description: "If true, also fetch clean content for up to 3 top unique URLs.",
			},
			objective: {
				type: "string",
				maxLength: 400,
				description: "Optional extraction goal when includeContent is true; returns only relevant passages from each fetched page.",
			},
			noCache: {
				type: "boolean",
				description: "Search again now instead of reusing the same query's results from the last 5 minutes.",
			},
		},
	},
};

export const FETCH_CONTENT_TOOL = {
	name: "fetch_content",
	title: "Fetch Content (oh-my-search)",
	description:
		"Fetch public HTTP(S) URL(s) and return clean Markdown. Routing is automatic: X/Twitter posts and GitHub profile/repo/tree/issue/PR/release/file URLs get structured output (profile repos, directory trees, README, state, latest comments/commits), other pages fall back across several readers. Long pages are paginated: the footer reports total length and the next `offset`; re-reading the same URL within 10 minutes is served from a local cache.",
	promptSnippet:
		"Use fetch_content to read web pages, X posts, and GitHub profiles/repos/trees/issues/PRs/releases/files cleanly. Page long docs with `offset`; pass `objective` to extract only relevant passages.",
	promptGuidelines: [
		"Use fetch_content to read public HTTP(S) pages; leave provider unset — routing (X posts, GitHub profiles/repos/trees/issues/PRs/releases/files, JS-heavy pages) is automatic.",
		"When the footer says more text remains, call fetch_content again with the same url and the given offset (served from cache, no refetch).",
		"Pass `objective` on long docs to get only relevant passages; the output says when the objective could not be applied.",
		"For a specific line range of a GitHub file, fetch the blob URL with an anchor like #L10-L40.",
		"Search snippets are crawl snapshots: for prices, stock, flash sales or other minute-level facts, fetch the page with noCache: true before concluding, and heed any Warning: lines in the header.",
	],
	inputSchema: {
		type: "object",
		properties: {
			url: {
				type: "string",
				maxLength: 2048,
				description: "Single HTTP(S) URL to fetch.",
			},
			urls: {
				type: "array",
				items: { type: "string", maxLength: 2048 },
				maxItems: MAX_URLS,
				description: "Up to 5 URLs fetched in parallel (offset not supported in multi-URL mode).",
			},
			offset: {
				type: "integer",
				minimum: 0,
				description: "Character offset to continue reading a long page (use the value from the previous footer). Single url only.",
			},
			objective: {
				type: "string",
				maxLength: 400,
				description: "Optional extraction goal; returns only the relevant passages (the output says when it could not be applied).",
			},
			maxChars: {
				type: "integer",
				minimum: 500,
				maximum: 40000,
				description: `Window size in characters (default ${DEFAULT_FETCH_CHARS}).`,
			},
			noCache: {
				type: "boolean",
				description:
					"Fetch the live page now (skip local and, where supported, upstream caches). Use for prices, stock, flash sales and other minute-level data.",
			},
			mode: {
				type: "string",
				enum: ["readable", "raw"],
				description: "readable (default, clean Markdown) or raw (local raw text).",
			},
			provider: {
				type: "string",
				enum: FETCH_PROVIDER_CHOICES,
				description: "Leave unset (auto). Override only to troubleshoot a failing page (deepseek is paid and needs a key).",
			},
		},
	},
};

/** Errors meant for the calling model (bad arguments, every source failed). */
export class ToolInputError extends Error {}

/** Only forward an explicit setting, so injected test doubles and the core default (allow) stay untouched. */
function privateNetworkOpt(allow) {
	return allow === undefined ? {} : { allowPrivateNetwork: Boolean(allow) };
}

function clampOutput(text, maxChars) {
	const s = String(text || "");
	if (s.length <= maxChars) return s;
	return `${s.slice(0, maxChars)}\n\n[output clipped at ${maxChars} chars]`;
}

export function uniqueStrings(...inputs) {
	const out = [];
	const push = (v) => {
		if (typeof v !== "string") return;
		const clean = v.trim();
		if (clean && !out.includes(clean)) out.push(clean);
	};
	for (const input of inputs) {
		if (Array.isArray(input)) input.forEach(push);
		else push(input);
	}
	return out;
}

const CRAWL_RELATIVE_WINDOW_MS = 48 * 3600 * 1000;

/**
 * When a search engine last saw the page, for hits with no publish/update date: `crawled 8m ago` / `crawled 14h
 * ago` for precise timestamps within 48h, else `crawled 2026-11-03`. Display only — never used for ranking.
 */
export function formatCrawledTag(crawledAt, now = Date.now()) {
	const s = String(crawledAt || "").trim();
	if (!s) return "";
	const ms = Date.parse(s);
	if (!Number.isFinite(ms)) return "";
	const hasTime = /T\d{2}:\d{2}/.test(s);
	const age = now - ms;
	if (hasTime && age < CRAWL_RELATIVE_WINDOW_MS && age > -5 * 60 * 1000) {
		const minutes = Math.max(0, Math.floor(age / 60000));
		if (minutes < 1) return "crawled just now";
		if (minutes < 60) return `crawled ${minutes}m ago`;
		return `crawled ${Math.floor(minutes / 60)}h ago`;
	}
	return `crawled ${new Date(ms).toISOString().slice(0, 10)}`;
}

/**
 * ` (published, updated X)` after a hit title. Without either date, falls back to the crawl snapshot time so a
 * snippet (a price, a status) is never shown without any hint of how old it is.
 */
export function formatDateTag(h, now = Date.now()) {
	const parts = [];
	const compact = (date) => date.includes("T") ? `${date.slice(0, 16).replace("T", " ")}Z` : date;
	if (h?.publisherHost) parts.push(h.publisherHost);
	if (h?.publishedAt) parts.push(compact(h.publishedAt));
	if (h?.updatedAt && h.updatedAt !== h.publishedAt) parts.push(`updated ${compact(h.updatedAt)}`);
	if (!h?.publishedAt && !h?.updatedAt && h?.crawledAt) {
		const crawled = formatCrawledTag(h.crawledAt, now);
		if (crawled) parts.push(crawled);
	}
	if (h?.recencyBackfilled) parts.push("older than requested window");
	return parts.length ? ` (${parts.join(", ")})` : "";
}

export function formatSearchResultForTool(res) {
	const lines = [`## Search (${res.providers.join("+")}): ${res.query}`];
	if (res.cached) {
		const secs = Math.max(0, Math.round((res.cacheAgeMs || 0) / 1000));
		const age = secs < 60 ? `${secs}s` : `${Math.round(secs / 60)} min`;
		lines.push(`_Cached: same query ${age} ago (noCache: true for fresh results)_`);
	}
	if (res.excludeDomains?.length) lines.push(`_Excluded: ${res.excludeDomains.join(", ")}_`);
	if (res.errors?.length) lines.push(`_Partial fallback: ${res.errors.join(" | ")}_`);
	if (res.skipped?.length) lines.push(`_Skipped: ${res.skipped.join("; ")}_`);
	for (const n of res.notes || []) lines.push(`_Note: ${n}_`);
	lines.push("");
	if (!res.hits.length) {
		lines.push("(no results)");
		return lines.join("\n");
	}
	res.hits.forEach((h, idx) => {
		const title = String(h.title || h.url || "").replace(/\s+/g, " ").trim();
		const tag = Array.isArray(h.sources) && h.sources.length ? `[${h.sources.join("+")}] ` : "";
		const snip = String(h.snippet || "").replace(/\s+/g, " ").trim().slice(0, 600);
		lines.push(`${idx + 1}. ${tag}**${title}**${formatDateTag(h)}`);
		lines.push(`   URL: ${h.url}`);
		if (snip) lines.push(`   ${snip}`);
		lines.push("");
	});
	return lines.join("\n").trim();
}

/** Header + body + footer of one fetched page, as shown to an agent. */
export function formatFetchedPageForTool(r) {
	const head = [`# ${r.title}`, `URL: ${redactUrlCredentials(r.finalUrl)}`, `Source: ${r.source}${r.cached ? " (cached)" : ""}`];
	if (r.publishedAt) head.push(`Published: ${r.publishedAt}`);
	else if (r.updatedAt) head.push(`Updated: ${r.updatedAt}`);
	for (const w of r.warnings || []) head.push(`Warning: ${w}`);
	if (r.fallbacks?.length) head.push(`Fallbacks: ${r.fallbacks.join(" | ")}`);
	if (r.lineRange) head.push(`Lines: ${r.lineRange.from}–${r.lineRange.to} of ${r.lineRange.totalLines}`);
	if (r.objectiveNote) head.push(`Note: ${r.objectiveNote}`);
	let body = String(r.content || "").replace(/\s+$/, "");
	if (!body && r.totalChars > 0 && r.offset >= r.totalChars) {
		body = `(offset ${r.offset} is past the end; the document has ${r.totalChars} chars)`;
	}
	const footer = formatPageFooter(r, { style: "tool" });
	return `${head.join("\n")}\n\n${body}${footer ? `\n\n${footer}` : ""}`;
}

/**
 * web_search implementation. params follow WEB_SEARCH_TOOL.inputSchema.
 * @returns {Promise<{ text: string, details: object }>}
 */
export async function runWebSearch(params = {}, { signal, onProgress, deps = {}, allowPrivateNetwork } = {}) {
	const doSearch = deps.search || search;
	const doFetch = deps.fetchPage || fetchPage;
	const queries = uniqueStrings(params.query, params.queries).slice(0, MAX_QUERIES);
	if (!queries.length) throw new ToolInputError("No query provided. Pass `query` or `queries`.");
	const provider = typeof params.provider === "string" && params.provider.trim() ? params.provider.trim() : "auto";
	const filters = uniqueStrings(params.domainFilter);
	const domains = filters.filter((d) => !d.startsWith("-"));
	const excludeDomains = filters.filter((d) => d.startsWith("-")).map((d) => d.replace(/^-+/, "")).filter(Boolean);
	let recency;
	try {
		recency = normalizeRecency(params.recencyFilter);
	} catch (err) {
		throw new ToolInputError(`recencyFilter: ${err.message}`);
	}
	if (params.sort !== undefined && !SORT_VALUES.includes(params.sort)) throw new ToolInputError(`Invalid sort: use ${SORT_VALUES.join(", ")}`);
	const num = typeof params.numResults === "number" ? params.numResults : undefined;

	onProgress?.(`Searching ${queries.length} quer${queries.length === 1 ? "y" : "ies"} via oh-my-search...`);
	const settled = await Promise.allSettled(
		queries.map((q) =>
			doSearch(q, {
				provider,
				num,
				domains: domains.length ? domains : undefined,
				excludeDomains: excludeDomains.length ? excludeDomains : undefined,
				recency,
				news: params.news === true,
				sort: params.sort,
				noCache: params.noCache === true,
				signal,
			}),
		),
	);
	signal?.throwIfAborted();

	const sections = [];
	const successes = [];
	const failures = [];
	settled.forEach((s, idx) => {
		if (s.status === "fulfilled") {
			successes.push(s.value);
			sections.push(formatSearchResultForTool(s.value));
		} else {
			const msg = s.reason instanceof Error ? s.reason.message : String(s.reason);
			failures.push(`"${queries[idx]}": ${msg}`);
			sections.push(`## Search failed: ${queries[idx]}\nError: ${msg}`);
		}
	});
	if (!successes.length) throw new ToolInputError(`web_search failed: ${failures.join(" | ")}`);

	const searchBlock = clampOutput(sections.join("\n\n"), MAX_SEARCH_OUTPUT_CHARS);
	if (params.includeContent === true) {
		const objective = typeof params.objective === "string" && params.objective.trim() ? params.objective.trim() : undefined;
		const topUrls = [...new Set(successes.flatMap((r) => (r.hits || []).map((h) => h.url)).filter(Boolean))].slice(
			0,
			INCLUDE_CONTENT_URLS,
		);
		const perPageCap = topUrls.length
			? Math.max(500, Math.min(INCLUDE_CONTENT_CHARS, Math.floor((MULTI_URL_BUDGET - searchBlock.length - 900) / topUrls.length)))
			: INCLUDE_CONTENT_CHARS;
		const pages = await Promise.allSettled(
			topUrls.map((u) =>
				doFetch(u, {
					maxChars: perPageCap,
					...(objective ? { objective } : {}),
					noCache: params.noCache === true,
					signal,
					...privateNetworkOpt(allowPrivateNetwork),
				}),
			),
		);
		signal?.throwIfAborted();
		const outSections = [searchBlock];
		pages.forEach((p, idx) => {
			const safeReqUrl = redactUrlCredentials(topUrls[idx]);
			if (p.status !== "fulfilled") {
				const reason = p.reason instanceof Error ? p.reason.message : String(p.reason);
				outSections.push(`---\n### Fetch failed: ${safeReqUrl}\nError: ${redactUrlCredentials(reason)}`);
				return;
			}
			const v = p.value;
			// Page with the URL that was fetched: the cache is keyed by it, not by the (unverified) redirect target.
			const safeFinalUrl = redactUrlCredentials(v.finalUrl || "");
			const meta = [];
			if (v.warnings?.length) meta.push(`_Warning: ${v.warnings.join(" | ")}_`);
			if (v.objectiveNote) meta.push(`Note: ${v.objectiveNote}`);
			const metaBlock = meta.length ? `\n${meta.join("\n")}` : "";
			const tail = [];
			if (v.hasMore) tail.push(`[more: fetch_content url=${safeReqUrl} offset=${v.nextOffset}]`);
			if (v.objectiveSource === "local-bm25" || (v.upstreamTruncated && !v.hasMore)) {
				const footer = formatPageFooter(v, { style: "tool" });
				if (footer) tail.push(footer);
			} else if (v.upstreamTruncated && v.hasMore) {
				tail.push("_Source text was truncated upstream._");
			}
			const tailBlock = tail.length ? `\n\n${tail.join("\n")}` : "";
			outSections.push(`---\n### Fetched: ${v.title}\nURL: ${safeFinalUrl} (via ${v.source})${metaBlock}\n\n${v.content}${tailBlock}`);
		});
		return {
			text: clampOutput(outSections.join("\n\n"), MULTI_URL_BUDGET),
			details: {
				queries: successes.map((r) => ({ query: r.query, providers: r.providers, hitCount: r.hits.length, errors: r.errors })),
			},
		};
	}

	return {
		text: searchBlock,
		details: {
			queries: successes.map((r) => ({ query: r.query, providers: r.providers, hitCount: r.hits.length, errors: r.errors })),
		},
	};
}

/**
 * fetch_content implementation. params follow FETCH_CONTENT_TOOL.inputSchema.
 * @returns {Promise<{ text: string, details: object }>}
 */
export async function runFetchContent(params = {}, { signal, onProgress, deps = {}, allowPrivateNetwork } = {}) {
	const doFetch = deps.fetchPage || fetchPage;
	const requested = uniqueStrings(params.url, params.urls);
	const urls = requested.slice(0, MAX_URLS);
	// Over the cap: fetch the first MAX_URLS and say which were skipped (an error would waste the whole call).
	const skipped = requested.slice(MAX_URLS);
	if (!urls.length) throw new ToolInputError("No URL provided. Pass `url` or `urls`.");
	const offset = Math.max(0, Math.floor(Number(params.offset) || 0));
	if (offset > 0 && urls.length > 1) throw new ToolInputError("`offset` works with a single `url`; page one URL at a time.");
	const rawMaxChars =
		params.maxChars === undefined || params.maxChars === null || params.maxChars === "" ? NaN : Number(params.maxChars);
	const maxChars = Math.max(500, Math.min(40000, Number.isFinite(rawMaxChars) ? Math.floor(rawMaxChars) : DEFAULT_FETCH_CHARS));
	const perPageCap = urls.length > 1 ? Math.max(500, Math.min(maxChars, Math.floor(MULTI_URL_BUDGET / urls.length))) : maxChars;
	const raw = params.mode === "raw";
	const provider = typeof params.provider === "string" && params.provider.trim() ? params.provider.trim() : "auto";
	const objective = typeof params.objective === "string" && params.objective.trim() ? params.objective.trim() : undefined;
	const noCache = params.noCache === true;

	onProgress?.(`Fetching ${urls.length} URL(s) via oh-my-search...`);
	const settled = await Promise.allSettled(
		urls.map((u) => doFetch(u, { provider, maxChars: perPageCap, offset, objective, raw, noCache, signal, ...privateNetworkOpt(allowPrivateNetwork) })),
	);
	signal?.throwIfAborted();

	const blocks = [];
	const errors = [];
	const pages = [];
	settled.forEach((s, idx) => {
		const safeUrl = redactUrlCredentials(urls[idx]);
		if (s.status === "fulfilled") {
			const r = s.value;
			pages.push({
				url: safeUrl,
				finalUrl: r.finalUrl ? redactUrlCredentials(r.finalUrl) : r.finalUrl,
				source: r.source,
				totalChars: r.totalChars,
				offset: r.offset,
				shownChars: r.shownChars,
				nextOffset: r.nextOffset,
				hasMore: r.hasMore,
				cached: r.cached,
				upstreamTruncated: r.upstreamTruncated,
				...(r.warnings?.length ? { warnings: r.warnings } : {}),
				...(r.objective ? { objectiveApplied: r.objectiveApplied, objectiveSource: r.objectiveSource } : {}),
			});
			blocks.push(formatFetchedPageForTool(r));
		} else {
			const msg = redactUrlCredentials(s.reason instanceof Error ? s.reason.message : String(s.reason));
			errors.push(`${safeUrl}: ${msg}`);
			pages.push({ url: safeUrl, error: msg });
			blocks.push(`# Fetch failed\nURL: ${safeUrl}\nError: ${msg}`);
		}
	});
	if (errors.length === urls.length) throw new ToolInputError(`fetch_content failed: ${errors.join(" | ")}`);

	const text = blocks.join("\n\n---\n\n");
	if (!skipped.length) return { text, details: { pages } };
	const safeSkipped = skipped.map((u) => redactUrlCredentials(u));
	const note = `Note: fetched ${urls.length} of ${requested.length} URLs (max ${MAX_URLS} per call); skipped: ${safeSkipped.join(", ")}`;
	return { text: `${note}\n\n${text}`, details: { pages, skipped: safeSkipped } };
}

export const AGENT_TOOLS = [
	{ ...WEB_SEARCH_TOOL, run: runWebSearch },
	{ ...FETCH_CONTENT_TOOL, run: runFetchContent },
];
