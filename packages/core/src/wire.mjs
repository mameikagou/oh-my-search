import { createStore } from "./cache.mjs";
import { loadConfig } from "./config.mjs";
import { providerKeyId } from "./health.mjs";
import { cleanSnippet, parseRssItems, startTagRe } from "./html.mjs";
import { fetchText, isHttpUrl, normalizeTimestamp, normalizeUrlForDedup, USER_AGENT } from "./http.mjs";
import { FUTURE_SKEW_MS, newestFirst } from "./merge.mjs";
import { HAN_RE } from "./query.mjs";
import { CORE_VERSION } from "./version.mjs";

export const wireStore = createStore({ namespace: "wire", ttlMs: 30_000 });

function normalizeTicker(value) {
	return String(value || "").trim().toUpperCase().replace(/\.(US|O|OQ|N|K|HK|SH|SZ|SS)$/, "");
}

function yahooSymbol(symbol) {
	const upper = String(symbol || "").trim().toUpperCase();
	if (/\.SH$/.test(upper)) return `${upper.slice(0, -3)}.SS`;
	if (/\.(HK|T|L|SS|SZ)$/.test(upper)) return upper;
	return normalizeTicker(upper).replace(/^([A-Z0-9]+)\.([A-Z])$/, "$1-$2");
}

const CASHTAG_RE = /(?<![A-Za-z0-9$])\$([A-Za-z][A-Za-z0-9]*(?:[.-][A-Za-z0-9]+)*)(?![A-Za-z0-9])/g;
const EXCHANGE_TICKER_RE = /\b(?:NASDAQ|NYSE|AMEX|OTC|ARCA|BATS|TSX|LSE|HKEX|TSE|SSE|SZSE):\s*([A-Za-z0-9]+(?:[.-][A-Za-z0-9]+)*)(?![A-Za-z0-9])/gi;
const PAREN_TICKER_RE = /\(\s*([A-Z0-9]+(?:[.-][A-Z0-9]+)*)\s*\)/g;
const BARE_TICKER_RE = /(?<![A-Za-z0-9$])([A-Z0-9]+(?:[.-][A-Z0-9]+)*)(?![A-Za-z0-9])/g;

function extractTitleTickers(title) {
	const found = [];
	const push = (raw) => {
		const norm = normalizeTicker(raw);
		if (norm) found.push(norm);
	};
	for (const m of title.matchAll(CASHTAG_RE)) push(m[1]);
	for (const m of title.matchAll(EXCHANGE_TICKER_RE)) push(m[1]);
	for (const m of title.matchAll(PAREN_TICKER_RE)) push(m[1]);

	const alphaWords = title.match(/[A-Za-z]{2,}/g) || [];
	const isAllCaps = alphaWords.length >= 4 && alphaWords.every((w) => w === w.toUpperCase());
	if (!isAllCaps) {
		for (const m of title.matchAll(BARE_TICKER_RE)) {
			// Single-character tickers (A, F, O, V, X...) require explicit syntax ($A, (A), NYSE:A).
			if (m[1].length < 2) continue;
			push(m[1]);
		}
	}
	return found;
}

function wireRequests({ lang, source, ticker, key, minutes }) {
	const symbols = String(ticker).toUpperCase().split(",").map((s) => s.trim()).filter(Boolean);
	const tickers = [...new Set(symbols.map(normalizeTicker))];
	const yahoo = [...new Set(symbols.map(yahooSymbol))].map(encodeURIComponent).join(",");
	const wscn = (channel) => ({ lang: "zh", url: `https://api-one-wscn.awtmt.com/apiv1/content/lives?channel=${channel}&limit=40` });
	const feeds = {
		financialjuice: { lang: "en", url: "https://www.financialjuice.com/feed.ashx?xy=rss" },
		treeofalpha: { url: "https://news.treeofalpha.com/api/news?limit=200" },
		jin10: {
			lang: "zh", url: "https://flash-api.jin10.com/get_flash_list?channel=-8200",
			headers: { "x-app-id": "bVBF4FyRTn5NJF5n", "x-version": "1.0.0" },
		},
		wscn: wscn("global-channel"),
		yahoo: {
			lang: "en", url: `https://feeds.finance.yahoo.com/rss/2.0/headline?s=${yahoo}&region=US&lang=en-US`,
			headers: { "user-agent": `oh-my-search/${CORE_VERSION}` },
		},
		finnhub: { lang: "en", url: "https://finnhub.io/api/v1/news?category=general", headers: { "X-Finnhub-Token": key } },
	};
	const hasExplicitSource = source !== undefined && source !== "";
	if (hasExplicitSource) feeds["wscn-us"] = wscn("us-stock-channel");
	const names = hasExplicitSource ? String(source).toLowerCase().split(",").map((s) => s.trim()).filter(Boolean) : Object.keys(feeds);
	if (hasExplicitSource && !names.length) throw new RangeError("Unknown wire source: empty --source");
	const requests = [];
	const warnings = [];
	for (const name of new Set(names)) {
		if (!Object.hasOwn(feeds, name)) throw new RangeError(`Unknown wire source: ${name}`);
		const feed = feeds[name];
		let reason;
		if (lang !== "all" && feed.lang && feed.lang !== lang) reason = `incompatible with --lang ${lang}`;
		else if (name === "yahoo" && !tickers.length) reason = "requires --ticker";
		else if (name === "finnhub" && !key) reason = "requires FINNHUB_API_KEY or finnhubApiKey";
		if (reason) {
			if (source) warnings.push(`${name}: ${reason}`);
			continue;
		}
		if (name === "finnhub" && tickers.length) {
			// 公司新闻接口必须传起止日。不限分钟时取最近两个 UTC 日的快讯。
			const now = Date.now();
			const from = normalizeTimestamp(now - (minutes || 1440) * 60_000).slice(0, 10);
			const to = normalizeTimestamp(now).slice(0, 10);
			for (const symbol of tickers) {
				const query = new URLSearchParams({ symbol, from, to });
				requests.push({ ...feed, name, symbol, url: `https://finnhub.io/api/v1/company-news?${query}` });
			}
		} else {
			requests.push({ ...feed, name });
		}
	}
	return { requests, tickers, warnings };
}

async function fetchWire({ name, url, headers, symbol }, signal) {
	const { response, body } = await fetchText(url, {
		headers: { "user-agent": USER_AGENT, ...headers },
		timeoutMs: 8000,
		...(name === "finnhub" ? { redirect: "error" } : {}),
		signal,
	});
	if (!response.ok) throw new Error(`HTTP ${response.status}`);
	if (name === "financialjuice" || name === "yahoo") {
		const items = parseRssItems(body);
		if (!items.length && !startTagRe("rss").test(body)) throw new Error("Invalid RSS response");
		return items.map(({ title, link, pubdate }) => ({
			title: name === "financialjuice" ? title?.replace(/^FinancialJuice:\s*/i, "") : title,
			url: link, time: pubdate,
		}));
	}
	const json = JSON.parse(body);
	if (name === "jin10") {
		if (!Array.isArray(json?.data)) throw new Error(json?.message || "Invalid Jin10 response");
		return json.data.filter((row) => row?.type === 0 && !row.extras?.ad && row.data?.content && typeof row.time === "string").map((row) => ({
			title: row.data.content, important: row.important === 1,
			time: `${row.time.replace(" ", "T")}+08:00`,
			url: row.data.source_link || (row.id && `https://flash.jin10.com/detail/${row.id}`),
		}));
	}
	if (name === "wscn" || name === "wscn-us") {
		if (!Array.isArray(json?.data?.items)) throw new Error(json?.message || "Invalid WSCN response");
		return json.data.items.filter((row) => row && typeof row === "object").map((row) => {
			const body = cleanSnippet(row.content_text || row.content);
			let title = cleanSnippet(row.title);
			// 见闻有时把同一标题连续拼了两遍。
			const half = title.slice(0, title.length / 2);
			if (title === half + half) title = half;
			return {
				title: title && !body.startsWith(title) ? `${title} ${body}` : body,
				url: row.uri, time: row.display_time, important: row.score >= 2,
			};
		});
	}
	if (name === "treeofalpha") {
		if (!Array.isArray(json)) throw new Error(json?.error || json?.message || "Invalid TreeofAlpha response");
		return json.filter((row) => row && typeof row === "object" && row.repeatOf == null && row.old !== true).map((row) => {
			const title = row.title || row.body;
			let lang = "en";
			if (/[\uAC00-\uD7AF\u1100-\u11FF\u3130-\u318F\u3040-\u30FF]/.test(title)) lang = "other";
			else if (HAN_RE.test(title)) lang = "zh";
			const symbols = Array.isArray(row.symbols)
				? row.symbols
						.map((s) => normalizeTicker(typeof s === "object" ? s?.symbol : s).replace(/^([A-Z0-9]+)[_-]?USD[TC]?$/, "$1"))
						.filter(Boolean)
				: undefined;
			return {
				title, lang, url: row.url, time: row.time, origin: row.source,
				ticker: row.mainStock, important: Number(row.importance) >= 5,
				symbols,
			};
		});
	}
	if (!Array.isArray(json)) throw new Error(json?.error || "Invalid Finnhub response");
	return json.filter((row) => row && typeof row === "object").map((row) => ({ title: row.headline, url: row.url, time: row.datetime, origin: row.source, ticker: symbol }));
}

function mergeWire(hits) {
	const byUrl = new Map();
	const byTitle = new Map();
	const merged = [];
	for (const hit of hits.sort(newestFirst)) {
		const url = hit.url && normalizeUrlForDedup(hit.url);
		// 数值的正负号和小数点会改变快讯含义，保留这些符号及完整标题。
		const title = hit.title.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").replace(/[.!?。]+$/, "");
		const match = (url && byUrl.get(url)) || byTitle.get(title);
		if (match) {
			const [source] = hit.sources;
			if (!match.sources.includes(source)) match.sources.push(source);
			match.publishedAt = hit.publishedAt;
			if (hit.title.length > match.title.length) match.title = hit.title;
			match.important ||= hit.important;
			match.url ||= hit.url;
			match.origin ||= hit.origin;
			match.ticker ||= hit.ticker;
		} else {
			merged.push(hit);
		}
		if (url) byUrl.set(url, match || hit);
		byTitle.set(title, match || hit);
	}
	return merged.sort(newestFirst);
}

export async function wire({ minutes = 60, lang = "all", ticker = "", filter = "", source, num = 30, config = loadConfig(), signal, noCache = false } = {}) {
	signal?.throwIfAborted();
	if (!Number.isSafeInteger(minutes) || minutes < 0) throw new RangeError("--minutes must be a non-negative integer");
	if (!Number.isInteger(num) || num < 1 || num > 100) throw new RangeError("--num must be between 1 and 100");
	if (!["all", "en", "zh"].includes(lang)) throw new RangeError("--lang must be en, zh or all");
	const terms = filter.toLowerCase().split("|").map((s) => s.trim()).filter(Boolean);
	const { requests, tickers, warnings } = wireRequests({ lang, source, ticker, key: config.keys?.finnhub, minutes });
	const results = await Promise.allSettled(requests.map((req) => {
		const key = req.name === "finnhub" ? `${req.url}|${providerKeyId(req.name, config)}` : req.url;
		const cached = !noCache && wireStore.get(key);
		if (cached) {
			signal?.throwIfAborted();
			return cached.value;
		}
		const load = async () => {
			const rows = await fetchWire(req, signal);
			wireStore.set(key, rows);
			return rows;
		};
		return signal ? load() : wireStore.coalesce(key, load);
	}));
	signal?.throwIfAborted();
	const now = Date.now();
	const errors = [];
	const hits = [];
	for (const [index, result] of results.entries()) {
		const { name, lang: feedLang, symbol } = requests[index];
		if (result.status === "rejected") {
			errors.push(`${name}${symbol ? ` (${symbol})` : ""}: ${result.reason?.message || String(result.reason)}`);
			continue;
		}
		for (const row of result.value) {
			const publishedAt = normalizeTimestamp(row.time);
			const age = now - Date.parse(publishedAt);
			if (publishedAt.length <= 10 || age < -FUTURE_SKEW_MS || (minutes && age > minutes * 60_000)) continue;
			const language = row.lang || feedLang;
			if (lang !== "all" && language !== lang) continue;
			const title = cleanSnippet(row.title);
			if (!title || (terms.length && !terms.some((term) => title.toLowerCase().includes(term)))) continue;
			let matched = normalizeTicker(row.ticker);
			if (name === "yahoo" && tickers.length === 1) matched = tickers[0];
			else if (tickers.length) {
				const direct = matched && tickers.find((s) => s === matched || yahooSymbol(s) === yahooSymbol(matched));
				if (direct) matched = direct;
				else {
					const candidates = new Set([...extractTitleTickers(title), ...(row.symbols || []).map(normalizeTicker)].map(yahooSymbol));
					const matches = tickers.filter((s) => candidates.has(yahooSymbol(s)));
					if (!matches.length && name !== "yahoo") continue;
					matched = matches.length === 1 ? matches[0] : undefined;
				}
			}
			hits.push({
				title, publishedAt, lang: language, sources: [name], important: Boolean(row.important),
				url: isHttpUrl(row.url) ? row.url : undefined, origin: row.origin || undefined, ticker: matched || undefined,
			});
		}
	}
	const merged = mergeWire(hits);
	return { hits: merged.slice(0, num), errors, ...(warnings.length && { warnings }), ...(merged.length > num && { total: merged.length }) };
}
