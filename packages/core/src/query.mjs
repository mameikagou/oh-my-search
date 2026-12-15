/**
 * Lightweight inline `site:` directive parser and vertical domain router.
 *
 * Extracts `site:example.com` (and `site:example.com/path`) tokens from a
 * query, merges them with any explicit `--domain` list, and returns a clean
 * keyword query so each provider can translate domains into its native filter.
 */

import { domainToASCII } from "node:url";

export const HAN_RE = /\p{Script=Han}/u;

// The left boundary also accepts "(" / CJK punctuation so `(site:a.com OR site:b.com)` and
// `-site:a.com，-site:b.com` are parsed; stop before whitespace, parens, quotes, or CJK/list punctuation
// (including `。`, which domainToASCII would otherwise treat as a DNS dot separator).
const SITE_TOKEN_RE = /(^|[\s(（，,;；、。！？])site:([^\s()（）"'，,;；、。！？]+)/gi;
const EXCLUDE_SITE_TOKEN_RE = /(^|[\s(（，,;；、。！？])-site:([^\s()（）"'，,;；、。！？]+)/gi;

/**
 * Path segments that carry no topical signal (locales, section names, URL plumbing).
 * `site:x.com/i/web/status/1` contributes nothing; `site:x.com/MinakoOikawa` contributes "MinakoOikawa".
 */
const GENERIC_PATH_SEGMENTS = new Set([
	"en", "en-us", "en-gb", "zh", "zh-cn", "zh-tw", "zh-hk", "zh-hans", "zh-hant", "ja", "ja-jp", "ko", "ko-kr",
	"fr", "de", "es", "pt", "pt-br", "ru", "it", "nl", "pl", "vi", "th", "tr", "ar",
	"docs", "doc", "blog", "blogs", "news", "status", "statuses", "wiki", "i", "web", "www", "posts", "post", "p", "t",
	"article", "articles", "a", "u", "user", "users", "profile", "tag", "tags", "topic", "topics", "category",
	"categories", "c", "r", "s", "page", "pages", "index", "home", "latest", "help", "support", "guide", "guides",
	"api", "reference", "manual", "learn", "community", "forum", "forums", "discussions", "questions", "q",
	"issues", "pull", "pulls", "releases", "tree", "blob", "main", "master", "html", "htm", "php", "aspx", "amp",
]);

/**
 * Split a `site:` target into host + optional path prefix + informative path words.
 * @returns {{ host: string, pathPrefix: string, pathTerms: string[] }}
 */
export function parseSiteTarget(raw) {
	let s = String(raw || "").trim().replace(/[.,;:!?。，；：！？]+$/, "");
	s = s.replace(/^https?:\/\//i, "");
	const cut = s.search(/[/?#]/);
	const hostPart = cut === -1 ? s : s.slice(0, cut);
	const rest = cut === -1 ? "" : s.slice(cut);
	const host = normalizeHost(hostPart);
	const pathOnly = rest.startsWith("/") ? rest.split(/[?#]/, 1)[0] : "";
	const segments = pathOnly.split("/").filter(Boolean).map((seg) => {
		try {
			return decodeURIComponent(seg);
		} catch {
			return seg;
		}
	});
	const pathPrefix = segments.length ? `/${segments.join("/")}` : "";
	const pathTerms = [];
	for (const seg of segments) {
		const lower = seg.toLowerCase().replace(/\.(?:html?|php|aspx?|md)$/, "");
		if (!lower || GENERIC_PATH_SEGMENTS.has(lower) || /^[a-z]{2}[-_][a-z]{2,4}$/.test(lower)) continue;
		if (/^\d+$/.test(lower) || /^[0-9a-f]{12,}$/.test(lower) || lower.length < 2) continue; // ids / hashes
		const word = seg.replace(/\.(?:html?|php|aspx?|md)$/i, "").replace(/[-_+]+/g, " ").trim();
		if (word && !pathTerms.some((t) => t.toLowerCase() === word.toLowerCase())) pathTerms.push(word);
	}
	return { host, pathPrefix, pathTerms };
}

/**
 * Remove boolean-operator debris left behind after stripping `site:` tokens, e.g.
 * `site:a OR site:b words` → `OR words` → `words`; `(site:a OR site:b) x` → `( OR ) x` → `x`.
 * Only UPPERCASE OR/AND are operators — natural-language "or"/"and" are never touched.
 */
export function cleanBooleanResidue(text) {
	let s = String(text || "");
	for (let i = 0; i < 8; i++) {
		const before = s;
		s = s
			.replace(/\(\s*(?:(?:OR|AND)\s*)*\)/g, " ") // `( )`, `( OR )`, `(OR AND)`
			.replace(/（\s*(?:(?:OR|AND)\s*)*）/g, " ") // empty full-width parens
			.replace(/\(\s*(?:OR|AND)\s+/g, "(") // `(OR x` → `(x`
			.replace(/\s+(?:OR|AND)\s*\)/g, ")") // `x OR)` → `x)`
			.replace(/\b(OR|AND)(?:\s+(?:OR|AND)\b)+/g, "$1") // `OR OR`, `OR AND` → first
			.replace(/^\s*(?:OR|AND)\b\s*/, "") // leading
			.replace(/\s*\b(?:OR|AND)\s*$/, "") // trailing
			.replace(/\s+/g, " ")
			.trim();
		if (s === before) break;
	}
	return s;
}

/**
 * For semantic (embedding) engines like Exa / Parallel: drop standalone UPPERCASE OR/AND outside quotes,
 * which they would otherwise read as words. Quoted phrases and lowercase "or"/"and" stay intact.
 */
export function stripBooleanOperators(query) {
	const input = String(query || "");
	const parts = input.split(/("[^"]*")/);
	const out = parts.map((part, i) => {
		if (i % 2 === 1) return part; // quoted phrase
		return part.replace(/(^|\s)(?:OR|AND)(?=\s|$)/g, "$1");
	});
	const cleaned = out.join("").replace(/\s+/g, " ").trim();
	return cleaned || input.trim();
}

function includesTerm(query, term) {
	const q = String(query || "").toLowerCase();
	return term.toLowerCase().split(/\s+/).every((w) => q.includes(w));
}

/**
 * Keyword query for a provider: `cleanQuery` plus path words from `site:host/path` targets that the user did not
 * already type. `skipHosts` keeps a vertical (e.g. github's `repo:owner/repo` scope) from getting duplicate words.
 * Never returns a bare `site:` operator string: an otherwise empty query falls back to the target host names
 * (Tavily rejects a query made only of site: operators with HTTP 400). Verticals pass `hostFallback: false`.
 */
export function buildKeywordQuery(parsed, { skipHosts = [], hostFallback = true } = {}) {
	const base = String(parsed?.cleanQuery || "").trim();
	const extra = [];
	for (const target of parsed?.siteTargets || []) {
		if (skipHosts.some((h) => matchesDomain(target.host, h))) continue;
		for (const term of target.pathTerms) {
			if (!includesTerm(base, term) && !extra.some((t) => t.toLowerCase() === term.toLowerCase())) extra.push(term);
		}
	}
	const joined = [...extra, base].filter(Boolean).join(" ").trim();
	if (joined || !hostFallback) return joined;
	if (parsed?.domains?.length && parsed?.inlineSites?.length) return parsed.domains.join(" ");
	// If the entire query was `-site:...` exclusion operators with no search words, never echo them back as keywords.
	if (parsed?.inlineExcludes?.length || parsed?.excludePathFilters?.length) return "";
	return String(parsed?.rawQuery || "").trim();
}

const VERTICAL_ROUTES = [
	{ domain: "v2ex.com", provider: "v2ex" },
	{ domain: "news.ycombinator.com", provider: "hn" },
	{ domain: "github.com", provider: "github" },
	{ domain: "arxiv.org", provider: "arxiv" },
	{ domain: "wikipedia.org", provider: "wikipedia", subdomains: true },
];

export function normalizeHost(raw) {
	let s = String(raw || "").trim().toLowerCase();
	s = s.replace(/^https?:\/\//, "");
	s = s.split(/[/?#]/, 1)[0];
	s = s.replace(/[.,;:!?。，；：！？]+$/, "");
	s = s.replace(/^www\./, "").replace(/\.+$/, "");
	if (!s || /[\s"'()<>\\]/.test(s)) return "";
	const ascii = domainToASCII(s);
	if (!ascii) return "";
	try {
		const host = new URL(`http://${ascii}`).hostname.toLowerCase().replace(/^www\./, "").replace(/\.+$/, "");
		if (!host || !host.includes(".") || !/^[a-z0-9.-]+$/.test(host) || host.startsWith(".") || host.includes("..")) return "";
		return host;
	} catch {
		return "";
	}
}

export function matchesDomain(host, targetDomain) {
	const h = normalizeHost(host);
	const t = normalizeHost(targetDomain);
	return Boolean(h && t && (h === t || h.endsWith(`.${t}`)));
}

export function parseSearchQuery(rawQuery, explicitDomains, explicitExcludeDomains) {
	const input = String(rawQuery || "").trim();
	const foundHosts = [];
	const foundExcludes = [];
	const siteTargets = [];
	const excludePathFilters = [];
	const keepParen = (pre) => (pre === "(" || pre === "（" ? pre : " ");

	const stripped = input
		.replace(EXCLUDE_SITE_TOKEN_RE, (_match, pre, rawTarget) => {
			const target = parseSiteTarget(rawTarget);
			if (!target.host) return _match;
			if (target.pathPrefix) {
				// `-site:host/path` excludes only that section locally; excluding the whole host upstream would be wrong.
				if (!excludePathFilters.some((f) => f.host === target.host && f.pathPrefix === target.pathPrefix)) {
					excludePathFilters.push({ host: target.host, pathPrefix: target.pathPrefix });
				}
			} else if (!foundExcludes.includes(target.host)) {
				foundExcludes.push(target.host);
			}
			return keepParen(pre);
		})
		.replace(SITE_TOKEN_RE, (_match, pre, rawTarget) => {
			const target = parseSiteTarget(rawTarget);
			if (!target.host) return _match;
			if (!foundHosts.includes(target.host)) foundHosts.push(target.host);
			siteTargets.push(target);
			return keepParen(pre);
		});

	const mergedDomains = [];
	const mergedExcludes = [];
	const pushExclude = (d) => {
		const host = normalizeHost(String(d || "").replace(/^-+/, ""));
		if (host && !mergedExcludes.includes(host)) mergedExcludes.push(host);
	};
	for (const d of [...(explicitDomains || []), ...foundHosts]) {
		// `-csdn.net` inside an explicit domain list means "exclude" (Pi domainFilter convention)
		if (String(d || "").trim().startsWith("-")) {
			pushExclude(d);
			continue;
		}
		const host = normalizeHost(d);
		if (host && !mergedDomains.includes(host)) {
			mergedDomains.push(host);
		}
	}
	for (const d of [...(explicitExcludeDomains || []), ...foundExcludes]) pushExclude(d);

	const hadDirectives = siteTargets.length > 0 || foundExcludes.length > 0 || excludePathFilters.length > 0;
	const pathFilters = siteTargets
		.filter((t) => t.pathPrefix)
		.map(({ host, pathPrefix }) => ({ host, pathPrefix }));
	return {
		rawQuery: input,
		cleanQuery: hadDirectives ? cleanBooleanResidue(stripped) : input,
		domains: mergedDomains.length ? mergedDomains : undefined,
		excludeDomains: mergedExcludes.length ? mergedExcludes : undefined,
		inlineSites: foundHosts,
		inlineExcludes: foundExcludes,
		siteTargets,
		pathFilters: pathFilters.length ? pathFilters : undefined,
		excludePathFilters: excludePathFilters.length ? excludePathFilters : undefined,
	};
}

/** True when `url` is on `filter.host` (subdomains included) under `filter.pathPrefix` (segment boundary, case-insensitive). */
export function urlMatchesPathFilter(url, filter) {
	let u;
	try {
		u = new URL(String(url || "").trim());
	} catch {
		return false;
	}
	if (!matchesDomain(u.hostname, filter.host)) return false;
	const prefix = String(filter.pathPrefix || "").replace(/\/+$/, "").toLowerCase();
	if (!prefix) return true;
	let path = u.pathname.toLowerCase();
	try {
		path = decodeURIComponent(path);
	} catch {}
	return path === prefix || path.startsWith(`${prefix}/`);
}

/** True when `url`'s host matches any domain in `domains` (subdomains included). */
/** Mobile Wikipedia hosts (`en.m.wikipedia.org`) are the same site as their desktop host. */
function canonicalSiteHost(host) {
	return normalizeHost(host).replace(/^([a-z0-9-]+\.)?m\.(wikipedia\.org|wiktionary\.org|wikimedia\.org)$/, "$1$2");
}

const X_MIRROR_HOST_RE = /^(?:x\.latent\.space|xcancel\.com|fixupx\.com|fixvx\.com|fxtwitter\.com|vxtwitter\.com|nitter\.[a-z0-9.-]+)$/i;
const X_CANONICAL_HOST_RE = /^(?:(?:m|mobile)\.)?(?:x|twitter)\.com$/i;

function hostMatchesTargetSite(urlHost, targetHost) {
	const h = canonicalSiteHost(urlHost);
	const t = canonicalSiteHost(targetHost);
	if (matchesDomain(h, t)) return true;
	return X_CANONICAL_HOST_RE.test(normalizeHost(targetHost)) && (X_CANONICAL_HOST_RE.test(h) || X_MIRROR_HOST_RE.test(h));
}

function pathMatchesPrefix(pathname, pathPrefix) {
	const prefix = String(pathPrefix || "").replace(/\/+$/, "").toLowerCase();
	if (!prefix) return true;
	let decoded = String(pathname || "").toLowerCase();
	try {
		decoded = decodeURIComponent(decoded);
	} catch {}
	return decoded === prefix || decoded.startsWith(`${prefix}/`);
}

/**
 * Local enforcement of positive `site:` / `--domain` targets: providers treat the operator as a hint
 * (semantic engines ignore it, some drop it on long queries), so off-site hits are removed here.
 * X/Twitter targets accept both x.com and twitter.com (since status URLs canonicalize to x.com) plus known
 * read-only mirrors; mobile Wikipedia hosts match desktop ones.
 */
export function urlMatchesTargetDomains(url, domains) {
	if (!domains?.length) return true;
	let host = "";
	try {
		host = new URL(String(url || "").trim()).hostname;
	} catch {
		return false;
	}
	return domains.some((d) => hostMatchesTargetSite(host, d));
}

/**
 * Local enforcement of positive `site:host/path` prefixes: if a hit's host matches inline `site:` target(s)
 * and none of those targets allow the whole host, the URL path must match at least one target's pathPrefix
 * (segment-boundary, case-insensitive). Symmetric with `-site:host/path` exclusions.
 */
export function urlMatchesSitePathFilters(url, siteTargets) {
	if (!siteTargets?.length) return true;
	let u;
	try {
		u = new URL(String(url || "").trim());
	} catch {
		return false;
	}
	const matching = siteTargets.filter((t) => hostMatchesTargetSite(u.hostname, t.host));
	if (!matching.length) return true;
	if (matching.some((t) => !t.pathPrefix)) return true;
	return matching.some((t) => pathMatchesPrefix(u.pathname, t.pathPrefix));
}

export function urlMatchesAnyDomain(url, domains) {
	if (!domains?.length) return false;
	let host = "";
	try {
		host = new URL(String(url || "").trim()).hostname;
	} catch {
		return false;
	}
	return domains.some((d) => matchesDomain(host, d));
}

/**
 * Determine whether `domains` maps to a dedicated keyless vertical provider.
 * - `exclusive`: every target domain belongs to one vertical (try it first, fall back to general pool if empty/failed).
 * - `extra`: mixed domain list that includes one or more verticals (prepend into concurrent pool).
 */
export function resolveVerticalRoute(domains) {
	if (!domains?.length) return { exclusive: null, extra: [] };

	const matchedProviders = [];
	let allMatched = true;

	for (const host of domains) {
		// Exact host only: docs.github.com / gist.github.com are not what the GitHub search API indexes.
		// Wikipedia is the exception (every language edition is a subdomain: zh.wikipedia.org, en.m.wikipedia.org).
		const h = normalizeHost(host);
		const route = VERTICAL_ROUTES.find((r) => (r.subdomains ? matchesDomain(h, r.domain) : h === r.domain));
		if (route) {
			if (!matchedProviders.includes(route.provider)) {
				matchedProviders.push(route.provider);
			}
		} else {
			allMatched = false;
		}
	}

	if (allMatched && matchedProviders.length === 1) {
		return { exclusive: matchedProviders[0], extra: [] };
	}
	return { exclusive: null, extra: matchedProviders };
}
