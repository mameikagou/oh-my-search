import { CORE_VERSION } from "./version.mjs";

export const USER_AGENT =
	"Mozilla/5.0 (X11; Linux x86_64; rv:132.0) Gecko/20100101 Firefox/132.0";

export const BOT_USER_AGENT = `oh-my-search/${CORE_VERSION} (https://github.com/mameikagou/oh-my-search)`;

const WIKIMEDIA_HOSTS = [
	"wikipedia.org",
	"wiktionary.org",
	"wikisource.org",
	"wikibooks.org",
	"wikiquote.org",
	"wikiversity.org",
	"wikivoyage.org",
	"wikinews.org",
	"wikimedia.org",
	"wikidata.org",
	"mediawiki.org",
	"w.wiki",
];

/** Use an honest bot UA on Wikimedia projects (browser UAs trigger edge HTTP 429). */
export function userAgentFor(rawUrl) {
	try {
		const host = new URL(String(rawUrl || "").trim()).hostname.toLowerCase().replace(/\.+$/, "");
		if (WIKIMEDIA_HOSTS.some((d) => host === d || host.endsWith(`.${d}`))) return BOT_USER_AGENT;
	} catch {}
	return USER_AGENT;
}

const DEFAULT_MAX_BYTES = 2 * 1024 * 1024;

/**
 * Validate an http(s) URL and return its normalized href.
 * URLs carrying credentials (`https://user:pass@host/`) are refused by default: they would be forwarded to remote
 * readers, echoed in errors and written into cache keys. Pass { allowCredentials: true } for trusted config values
 * (e.g. a private SearXNG endpoint) that strip them before any request.
 */
export function assertHttpUrl(rawUrl, { allowCredentials = false } = {}) {
	let parsed;
	try {
		parsed = new URL(String(rawUrl || "").trim());
	} catch {
		throw new Error(`Invalid URL: ${redactUrlCredentials(rawUrl)}`);
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
		throw new Error(`Unsupported URL protocol: ${parsed.protocol}`);
	}
	if (!allowCredentials && (parsed.username || parsed.password)) {
		throw new Error("URL contains credentials (user:pass@host); remove them before fetching");
	}
	return parsed.href;
}

/** Replace `user:pass@` in anything URL-shaped with `***@` (for error messages and logs). */
export function redactUrlCredentials(text) {
	return String(text ?? "").replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/?#]*@/gi, "$1***@");
}

/** True for http(s) URLs only — result links with javascript:, data:, file: … schemes are dropped. */
export function isHttpUrl(rawUrl) {
	try {
		const { protocol } = new URL(String(rawUrl || "").trim());
		return protocol === "http:" || protocol === "https:";
	} catch {
		return false;
	}
}

function ipv4ToInt(ip) {
	const parts = ip.split(".");
	if (parts.length !== 4) return null;
	let n = 0;
	for (const part of parts) {
		if (!/^\d{1,3}$/.test(part) || Number(part) > 255) return null;
		n = n * 256 + Number(part);
	}
	return n;
}

const PRIVATE_V4_RANGES = [
	["0.0.0.0", 8], // "this network" (0.0.0.0 reaches localhost on Linux)
	["10.0.0.0", 8],
	["100.64.0.0", 10], // carrier-grade NAT
	["127.0.0.0", 8],
	["169.254.0.0", 16], // link-local incl. cloud metadata 169.254.169.254
	["172.16.0.0", 12],
	["192.0.0.0", 24],
	["192.0.2.0", 24],
	["192.168.0.0", 16],
	// 198.18.0.0/15 (benchmarking) is deliberately NOT listed: Clash/Surge/mihomo "fake-ip" DNS answers every public
	// name with an address from it, so refusing it would block all fetches on proxied machines.
	["198.51.100.0", 24],
	["203.0.113.0", 24],
	["224.0.0.0", 4], // multicast
	["240.0.0.0", 4], // reserved + broadcast
].map(([base, bits]) => [ipv4ToInt(base), bits]);

function isPrivateIpv4(ip) {
	const n = ipv4ToInt(ip);
	if (n === null) return false;
	return PRIVATE_V4_RANGES.some(([base, bits]) => Math.floor(n / 2 ** (32 - bits)) === Math.floor(base / 2 ** (32 - bits)));
}

/** Expand an IPv6 literal (no brackets) into 8 16-bit groups; null when it is not one. */
function ipv6Groups(ip) {
	let s = String(ip).toLowerCase().replace(/%.*$/, "");
	if (!s.includes(":")) return null;
	const v4 = s.match(/(\d{1,3}(?:\.\d{1,3}){3})$/);
	if (v4) {
		const n = ipv4ToInt(v4[1]);
		if (n === null) return null;
		s = `${s.slice(0, -v4[1].length)}${Math.floor(n / 65536).toString(16)}:${(n % 65536).toString(16)}`;
	}
	const halves = s.split("::");
	if (halves.length > 2) return null;
	const head = halves[0] ? halves[0].split(":") : [];
	const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
	const fill = halves.length === 2 ? 8 - head.length - tail.length : 0;
	if (fill < 0) return null;
	const groups = [...head, ...Array(fill).fill("0"), ...tail];
	if (groups.length !== 8 || groups.some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return null;
	return groups.map((g) => parseInt(g, 16));
}

/** Loopback, private, link-local, CGNAT, multicast, reserved, IPv4-mapped/NAT64 forms of those, … */
export function isPrivateIp(ip) {
	const raw = String(ip || "").replace(/^\[|\]$/g, "");
	if (ipv4ToInt(raw) !== null) return isPrivateIpv4(raw);
	const g = ipv6Groups(raw);
	if (!g) return false;
	const v4At = (hi, lo) => `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
	if (g.slice(0, 6).every((x) => x === 0)) return g[6] === 0 && g[7] <= 1 ? true : isPrivateIpv4(v4At(g[6], g[7])); // ::, ::1, ::a.b.c.d
	if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) return isPrivateIpv4(v4At(g[6], g[7])); // ::ffff:a.b.c.d
	if (g.slice(0, 4).every((x) => x === 0) && g[4] === 0xffff && g[5] === 0) return isPrivateIpv4(v4At(g[6], g[7])); // ::ffff:0:a.b.c.d (RFC 2765)
	if (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return true; // 100::/64 discard (RFC 6666)
	if (g[0] === 0x64 && g[1] === 0xff9b) return isPrivateIpv4(v4At(g[6], g[7])); // NAT64
	if (g[0] === 0x2002) return isPrivateIpv4(v4At(g[1], g[2])); // 6to4
	if ((g[0] & 0xfe00) === 0xfc00) return true; // unique local fc00::/7
	if ((g[0] & 0xffc0) === 0xfe80) return true; // link-local
	if ((g[0] & 0xffc0) === 0xfec0) return true; // site-local (deprecated)
	if ((g[0] & 0xff00) === 0xff00) return true; // multicast
	if (g[0] === 0x2001 && g[1] === 0x0db8) return true; // documentation
	return false;
}

/** Host names that never leave the machine / LAN, plus private IP literals (after WHATWG URL normalization). */
export function isPrivateHostname(hostname) {
	const h = String(hostname || "").toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
	if (!h) return true;
	if (h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local") || h.endsWith(".internal") || h.endsWith(".home.arpa")) {
		return true;
	}
	if (!h.includes(".") && !h.includes(":")) return true; // single-label intranet names (e.g. "router", "metadata")
	return isPrivateIp(h);
}

/**
 * Private-network guard for URLs requested by untrusted callers (MCP clients): refuses loopback/LAN/metadata
 * hosts, also when a public-looking name resolves to a private address. DNS failures are left to the fetch itself.
 */
export async function assertPublicUrl(rawUrl, { lookup } = {}) {
	const href = assertHttpUrl(rawUrl);
	const host = new URL(href).hostname.replace(/^\[|\]$/g, "");
	const blocked = () => {
		const err = new Error(`Refusing to fetch a private-network address (${host}); set OMS_ALLOW_PRIVATE_NETWORK=1 to allow`);
		err.code = "OMS_PRIVATE_NETWORK";
		return err;
	};
	if (isPrivateHostname(host)) throw blocked();
	if (ipv4ToInt(host) !== null || ipv6Groups(host)) return href;
	let addresses = [];
	try {
		const doLookup = lookup || (await import("node:dns/promises")).lookup;
		addresses = await doLookup(host, { all: true, verbatim: true });
	} catch {
		return href;
	}
	if (addresses.some((a) => isPrivateIp(a?.address ?? a))) throw blocked();
	return href;
}

/** Valid recency windows for searches; anything else is rejected instead of being pasted into queries. */
const RECENCY_HOURS = { "1h": 1, "6h": 6, "12h": 12, day: 24, week: 7 * 24, month: 30 * 24, year: 365 * 24 };
export const RECENCY_VALUES = Object.freeze(Object.keys(RECENCY_HOURS));
export const RECENCY_ALIASES = Object.freeze({ "24h": "day", "1d": "day", "7d": "week", "30d": "month" });
export const SORT_VALUES = Object.freeze(["relevance", "time"]);

export function isHourly(recency) {
	return RECENCY_HOURS[recency] < 24;
}

export function normalizeRecency(raw) {
	const v = String(raw ?? "").trim().toLowerCase();
	if (!v) return undefined;
	const canonical = RECENCY_ALIASES[v] || v;
	if (!RECENCY_VALUES.includes(canonical)) throw new Error(`Invalid recency "${raw}": use ${RECENCY_VALUES.join(", ")}`);
	return canonical;
}

/** Charset declared in the first bytes of an HTML/XML document (<meta charset>, http-equiv content, <?xml encoding>). */
function sniffDocumentCharset(headAscii) {
	const xml = headAscii.match(/^\s*<\?xml\b[^>]*?\bencoding\s*=\s*["']([a-zA-Z0-9._-]+)["']/i);
	if (xml) return xml[1];
	const metaRe = /<meta\b((?:"[^"]*"|'[^']*'|[^'"<>])*)>/gi;
	for (const m of headAscii.matchAll(metaRe)) {
		const attrs = {};
		for (const a of m[1].matchAll(/([^\s"'=<>\/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'<>]+)))?/g)) {
			const name = a[1].toLowerCase();
			if (!(name in attrs)) attrs[name] = a[2] ?? a[3] ?? a[4] ?? "";
		}
		if (attrs.charset) return attrs.charset.trim();
		if (!/^\s*content-type\s*$/i.test(attrs["http-equiv"] || "")) continue;
		const charset = String(attrs.content || "").match(/charset\s*=\s*["']?([a-zA-Z0-9._-]+)/i);
		if (charset) return charset[1];
	}
	return "";
}

export function decodeResponseBuffer(buf, contentType = "") {
	// A byte-order mark wins over every declaration (WHATWG encoding sniffing) and is never part of the text.
	if (buf.byteLength >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) return buf.subarray(3).toString("utf8");
	if (buf.byteLength >= 2 && buf[0] === 0xff && buf[1] === 0xfe) return new TextDecoder("utf-16le").decode(buf.subarray(2));
	if (buf.byteLength >= 2 && buf[0] === 0xfe && buf[1] === 0xff) return new TextDecoder("utf-16be").decode(buf.subarray(2));

	const ct = String(contentType || "");
	const headerCharset = ct.match(/charset\s*=\s*["']?([a-zA-Z0-9._-]+)/i)?.[1];
	let charset = headerCharset ? headerCharset.trim().toLowerCase() : "";

	// Only sniff HTML <meta charset> for HTML/XML responses or when content-type is absent;
	// JSON responses can contain raw HTML snippets that must never re-decode the whole payload as GBK.
	const shouldSniffMeta = !ct.trim() || /\b(?:html|xml|xhtml)\b/i.test(ct);
	if (!charset && shouldSniffMeta && buf.byteLength > 0) {
		const sniffed = sniffDocumentCharset(buf.subarray(0, Math.min(buf.byteLength, 4096)).toString("latin1"));
		// A document whose ASCII-compatible bytes we just read cannot really be UTF-16: browsers treat such a meta as UTF-8.
		if (sniffed) charset = /^utf-?16/i.test(sniffed) ? "utf-8" : sniffed.trim().toLowerCase();
	}

	if (charset && charset !== "utf-8" && charset !== "utf8") {
		const normalized = charset === "gb2312" || charset === "gbk" ? "gb18030" : charset;
		try {
			return new TextDecoder(normalized, { fatal: false }).decode(buf);
		} catch {
			// Fall back to UTF-8 if label is unrecognized
		}
	}
	return buf.toString("utf8");
}

export async function readBodyLimited(response, maxBytes = DEFAULT_MAX_BYTES) {
	return (await readBodyLimitedWithMeta(response, maxBytes)).text;
}

/** Like readBodyLimited, but also reports whether the body hit the byte cap. */
export async function readBodyLimitedWithMeta(response, maxBytes = DEFAULT_MAX_BYTES) {
	if (!response.body) return { text: "", truncated: false };
	let truncated = false;
	const reader = response.body.getReader();
	const chunks = [];
	let total = 0;

	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			total += value.byteLength;
			if (total > maxBytes) {
				truncated = true;
				const keep = value.subarray(0, Math.max(0, value.byteLength - (total - maxBytes)));
				if (keep.byteLength > 0) chunks.push(keep);
				await reader.cancel().catch(() => {});
				break;
			}
			chunks.push(value);
		}
	} finally {
		reader.releaseLock();
	}

	const contentType = response.headers?.get?.("content-type") || "";
	return { text: decodeResponseBuffer(Buffer.concat(chunks), contentType), truncated };
}

export async function fetchText(url, options = {}) {
	const {
		maxBytes = DEFAULT_MAX_BYTES,
		timeoutMs = 15000,
		signal,
		...init
	} = options;

	const href = assertHttpUrl(url);
	const mergedSignal = signal
		? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
		: AbortSignal.timeout(timeoutMs);

	const response = await fetch(href, {
		...init,
		signal: mergedSignal,
	});
	const { text: body, truncated } = await readBodyLimitedWithMeta(response, maxBytes);
	return { response, body, truncated };
}

const MAX_REDIRECTS = 8;

/** fetchText that re-checks every redirect hop against the private-network guard (manual redirects). */
export async function fetchTextGuarded(href, init = {}, allowPrivateNetwork = false, { lookup } = {}) {
	if (allowPrivateNetwork) return fetchText(href, { ...init, redirect: "follow" });
	const { maxBytes = DEFAULT_MAX_BYTES, timeoutMs = 15000, signal, ...fetchInit } = init;
	const lookupOpt = lookup ? { lookup } : undefined;
	const deadline = Date.now() + timeoutMs;
	let current = await assertPublicUrl(href, lookupOpt);
	for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
		signal?.throwIfAborted();
		const remaining = deadline - Date.now();
		if (remaining <= 0) throw new Error(`fetch timeout after ${timeoutMs}ms`);
		const mergedSignal = signal
			? AbortSignal.any([signal, AbortSignal.timeout(remaining)])
			: AbortSignal.timeout(remaining);
		const response = await fetch(current, { ...fetchInit, redirect: "manual", signal: mergedSignal });
		const location = response.headers.get("location");
		if (![301, 302, 303, 307, 308].includes(response.status) || !location) {
			const { text: body, truncated } = await readBodyLimitedWithMeta(response, maxBytes);
			// Response.url is empty for manual fetches; keep the URL we actually ended on.
			return { response, body, truncated, finalUrl: current };
		}
		await response.body?.cancel?.().catch(() => {});
		if (hop === MAX_REDIRECTS) break;
		current = await assertPublicUrl(new URL(location, current).href, lookupOpt);
	}
	throw new Error(`too many redirects (>${MAX_REDIRECTS})`);
}

export function parseSseOrJsonRpc(rawText) {
	const trimmed = String(rawText || "").trim();
	if (!trimmed) return null;
	if (trimmed.startsWith("{")) {
		try {
			return JSON.parse(trimmed);
		} catch {
			return null;
		}
	}

	const events = trimmed
		.replace(/\r\n?/g, "\n")
		.split("\n\n")
		.map((block) =>
			block
				.split("\n")
				.filter((line) => line.startsWith("data:"))
				.map((line) => line.slice(5).replace(/^ /, ""))
				.join("\n")
				.trim(),
		)
		.filter((payload) => payload && payload !== "[DONE]");

	let chosen = null;
	for (const payload of events) {
		try {
			const obj = JSON.parse(payload);
			if (obj && (Object.hasOwn(obj, "result") || Object.hasOwn(obj, "error"))) {
				chosen = obj;
			}
		} catch {
			// Ignore non-JSON SSE keepalive events
		}
	}
	return chosen;
}

export function normalizeUrlForDedup(rawUrl) {
	try {
		const u = new URL(String(rawUrl || "").trim());
		u.hash = "";
		for (const key of [...u.searchParams.keys()]) {
			if (key.startsWith("utm_") || key === "spm" || key === "ref" || key === "fbclid" || key === "gclid") {
				u.searchParams.delete(key);
			}
		}
		const host = u.hostname.toLowerCase().replace(/^www\./, "");
		const port = u.port ? `:${u.port}` : "";
		const pathname = u.pathname.length > 1 ? u.pathname.replace(/\/+$/, "") : u.pathname;
		return `${host}${port}${pathname}${u.search}`;
	} catch {
		return String(rawUrl || "").trim();
	}
}

export function recencyToIsoTimestamp(recency, now = Date.now()) {
	const hours = RECENCY_HOURS[recency];
	if (!hours) return undefined;
	return new Date(now - hours * 3600_000).toISOString();
}

export function recencyToIsoDate(recency, now) {
	return recencyToIsoTimestamp(recency, now)?.slice(0, 10);
}

/** Query hints for providers without a native date filter. */
export function recencyHint(recency, chinese) {
	if (!recency) return "";
	if (chinese) return { "1h": "最近一小时", "6h": "最近六小时", "12h": "最近十二小时", day: "最近一天", week: "最近一周", month: "最近一月", year: "最近一年" }[recency];
	if (isHourly(recency)) return recency === "1h" ? "past hour" : `past ${RECENCY_HOURS[recency]} hours`;
	return recency === "day" ? "past 24 hours" : `past ${recency}`;
}

/** True when `(y, m, d)` is a real calendar date (rejects e.g. 2026-13-45 or 2026-02-31). */
export function isValidYmd(y, m, d) {
	if (!Number.isInteger(y) || !Number.isInteger(m) || !Number.isInteger(d)) return false;
	if (y < 1900 || y > 2100 || m < 1 || m > 12 || d < 1 || d > 31) return false;
	const dt = new Date(Date.UTC(y, m - 1, d));
	return dt.getUTCFullYear() === y && dt.getUTCMonth() + 1 === m && dt.getUTCDate() === d;
}

/**
 * Convert a numeric Unix timestamp (seconds, ms, µs, or ns) to an ISO-8601 UTC string,
 * or "" if out of range / invalid. Never throws RangeError.
 */
export function safeIsoFromTimestamp(raw) {
	const n = typeof raw === "number" ? raw : typeof raw === "string" && /^\d+(?:\.\d+)?$/.test(raw.trim()) ? Number(raw.trim()) : NaN;
	if (!Number.isFinite(n) || n <= 0) return "";
	let ms;
	if (n < 1e11) ms = n * 1000; // seconds
	else if (n < 1e14) ms = n; // milliseconds
	else if (n < 1e17) ms = n / 1000; // microseconds
	else if (n < 1e20) ms = n / 1e6; // nanoseconds
	else return "";
	if (!Number.isFinite(ms) || Math.abs(ms) > 8.64e15) return "";
	const dt = new Date(ms);
	if (Number.isNaN(dt.getTime())) return "";
	const yr = dt.getUTCFullYear();
	if (yr < 1970 || yr > 2100) return "";
	return dt.toISOString();
}

const NUMERIC_TIMESTAMP_RE = /^\d{9,}(?:\.\d+)?$/;
const TZ_ABBR_OFFSETS = {
	UTC: "+00:00",
	GMT: "+00:00",
	EST: "-05:00",
	EDT: "-04:00",
	CST: "-06:00",
	CDT: "-05:00",
	MST: "-07:00",
	MDT: "-06:00",
	PST: "-08:00",
	PDT: "-07:00",
	AKST: "-09:00",
	AKDT: "-08:00",
	HST: "-10:00",
	HDT: "-09:00",
	BST: "+01:00",
	CET: "+01:00",
	CEST: "+02:00",
	IST: "+05:30",
	JST: "+09:00",
};
const TZ_ABBR_RE = /\b(GMT|UTC|[ECMP][SD]T|AK[SD]T|H[SD]T|BST|CET|CEST|IST|JST)\b(?:\s*\([^)]*\))?\s*$/i;
const SHORT_OFFSET_RE = /(?<!\d-\d{2})([+-](?:0\d|1[0-4]))(?:\s*\([^)]*\))?\s*$/;
const EXPLICIT_TZ_RE =
	/(?:Z|(?<!\d-\d{2})[+-](?:0\d|1[0-4])(?::?[0-5]\d)?|\b(?:GMT|UTC|[ECMP][SD]T|AK[SD]T|H[SD]T|BST|CET|CEST|IST|JST))\b(?:\s*\([^)]*\))?\s*$/i;

export function normalizeDateTag(raw) {
	if (!raw) return "";
	if (typeof raw === "number") {
		const iso = safeIsoFromTimestamp(raw);
		return iso ? iso.slice(0, 10) : "";
	}
	const s = String(raw).trim();
	if (NUMERIC_TIMESTAMP_RE.test(s)) {
		const iso = safeIsoFromTimestamp(s);
		return iso ? iso.slice(0, 10) : "";
	}
	const m = s.match(/(\d{4})-(\d{2})-(\d{2})/);
	if (m) {
		const y = Number(m[1]);
		const mo = Number(m[2]);
		const d = Number(m[3]);
		return isValidYmd(y, mo, d) ? `${m[1]}-${m[2]}-${m[3]}` : "";
	}
	return "";
}

/**
 * Like normalizeDateTag, but keeps the time when the input has one: a full UTC ISO string
 * (`2026-12-02T17:49:52.000Z`) for timestamps, `YYYY-MM-DD` for date-only input, "" when unparseable.
 * Use it where the time of day matters (a crawl 8 minutes ago vs. "yesterday" in UTC).
 */
export function normalizeTimestamp(raw) {
	if (!raw) return "";
	if (typeof raw === "number") {
		return safeIsoFromTimestamp(raw);
	}
	const s = String(raw).trim();
	if (NUMERIC_TIMESTAMP_RE.test(s)) return safeIsoFromTimestamp(s);
	if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return normalizeDateTag(s);
	// 缺少时区时 Date.parse 会使用运行机器的本地时区，不能据此判断小时窗口。
	if (/\d{1,2}:\d{2}/.test(s) && EXPLICIT_TZ_RE.test(s)) {
		const ymd = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
		if (ymd && !isValidYmd(Number(ymd[1]), Number(ymd[2]), Number(ymd[3]))) return "";
		const normalized = s
			.replace(TZ_ABBR_RE, (_, tz) => TZ_ABBR_OFFSETS[tz.toUpperCase()])
			.replace(SHORT_OFFSET_RE, "$1:00");
		const ms = Date.parse(normalized);
		if (Number.isFinite(ms) && Math.abs(ms) <= 8.64e15) {
			const dt = new Date(ms);
			const yr = dt.getUTCFullYear();
			if (!Number.isNaN(dt.getTime()) && yr >= 1970 && yr <= 2100) return dt.toISOString();
		}
	}
	return normalizeDateTag(s);
}

export function clampText(text, maxChars) {
	const clean = String(text ?? "").trim();
	if (clean.length <= maxChars) return clean;
	return `${clean.slice(0, maxChars)}\n\n[truncated: shown ${maxChars} / ${clean.length} chars]`;
}

/** Append `-site:` operators for engines that understand them in the query string (DDG, SearXNG). */
export function appendExcludeSites(query, excludeDomains) {
	if (!excludeDomains?.length) return query;
	return `${query} ${excludeDomains.map((d) => `-site:${d}`).join(" ")}`;
}

export function buildDomainQuery(query, domains) {
	if (!domains?.length) return query;
	if (domains.length === 1) return `${query} site:${domains[0]}`;
	return `${query} (${domains.map((d) => `site:${d}`).join(" OR ")})`;
}
