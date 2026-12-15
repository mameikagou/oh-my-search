import { loadConfig } from "./config.mjs";
import { cleanSnippet, parseRssItems } from "./html.mjs";
import { fetchText, isHttpUrl, normalizeTimestamp, normalizeUrlForDedup, USER_AGENT } from "./http.mjs";
import { newestFirst } from "./merge.mjs";

function wireRequests({ lang, source, tickers, key, minutes }) {
	const feeds = {
		financialjuice: { lang: "en", url: "https://www.financialjuice.com/feed.ashx?xy=rss" },
		treeofalpha: { lang: "en", url: "https://news.treeofalpha.com/api/news?limit=200" },
		jin10: {
			lang: "zh", url: "https://flash-api.jin10.com/get_flash_list?channel=-8200",
			headers: { "x-app-id": "bVBF4FyRTn5NJF5n", "x-version": "1.0.0" },
		},
		wscn: { lang: "zh", url: "https://api-one-wscn.awtmt.com/apiv1/content/lives?channel=global-channel&limit=40" },
		yahoo: { lang: "en", url: `https://feeds.finance.yahoo.com/rss/2.0/headline?s=${tickers.map(encodeURIComponent).join(",")}&region=US&lang=en-US` },
		finnhub: { lang: "en", url: "https://finnhub.io/api/v1/news?category=general", headers: { "X-Finnhub-Token": key } },
	};
	const names = source ? String(source).toLowerCase().split(",").map((s) => s.trim()) : Object.keys(feeds);
	const requests = [];
	for (const name of new Set(names)) {
		if (!Object.hasOwn(feeds, name)) throw new RangeError(`Unknown wire source: ${name}`);
		const feed = feeds[name];
		if (lang !== "all" && feed.lang !== lang) continue;
		if (name === "yahoo" && !tickers.length) continue;
		if (name === "finnhub" && !key) continue;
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
	return requests;
}

async function fetchWire({ name, url, headers, symbol }, signal) {
	const { response, body } = await fetchText(url, { headers: { "user-agent": USER_AGENT, ...headers }, timeoutMs: 8000, signal });
	if (!response.ok) throw new Error(`HTTP ${response.status}`);
	if (name === "financialjuice" || name === "yahoo") {
		return parseRssItems(body).map(({ title, link, pubdate }) => ({
			title: name === "financialjuice" ? title?.replace(/^FinancialJuice:\s*/i, "") : title,
			url: link, time: pubdate,
		}));
	}
	const json = JSON.parse(body);
	if (name === "jin10") {
		return json.data.filter((row) => row.type === 0 && !row.extras?.ad && row.data?.content).map((row) => ({
			title: row.data.content, important: row.important === 1,
			time: `${row.time.replace(" ", "T")}+08:00`,
			url: row.data.source_link || (row.id && `https://flash.jin10.com/detail/${row.id}`),
		}));
	}
	if (name === "wscn") {
		return json.data.items.map((row) => {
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
		return json.map((row) => ({ title: row.title || row.body, url: row.url, time: row.time, origin: row.source, ticker: row.mainStock }));
	}
	return json.map((row) => ({ title: row.headline, url: row.url, time: row.datetime, origin: row.source, ticker: symbol }));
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
	return merged;
}

/** Read the current batch directly from each selected financial news feed. */
export async function wire({ minutes = 60, lang = "all", ticker = "", filter = "", source, num = 30, config = loadConfig(), signal } = {}) {
	if (!Number.isSafeInteger(minutes) || minutes < 0) throw new RangeError("--minutes must be a non-negative integer");
	if (!Number.isInteger(num) || num < 1 || num > 100) throw new RangeError("--num must be between 1 and 100");
	if (!["all", "en", "zh"].includes(lang)) throw new RangeError("--lang must be en, zh or all");
	const tickers = [...new Set(String(ticker).toUpperCase().split(",").map((s) => s.trim()).filter(Boolean))];
	const terms = filter.toLowerCase().split("|").map((s) => s.trim()).filter(Boolean);
	const requests = wireRequests({ lang, source, tickers, key: config.keys?.finnhub, minutes });
	const results = await Promise.allSettled(requests.map((req) => fetchWire(req, signal)));
	const now = Date.now();
	const errors = [];
	const hits = [];
	for (const [index, result] of results.entries()) {
		const { name, lang, symbol } = requests[index];
		if (result.status === "rejected") {
			errors.push(`${name}${symbol ? ` (${symbol})` : ""}: ${result.reason.message}`);
			continue;
		}
		for (const row of result.value) {
			const publishedAt = normalizeTimestamp(row.time);
			const age = now - Date.parse(publishedAt);
			if (publishedAt.length <= 10 || (minutes && (age < 0 || age > minutes * 60_000))) continue;
			const title = cleanSnippet(row.title);
			if (!title || (terms.length && !terms.some((term) => title.toLowerCase().includes(term)))) continue;
			if (tickers.length && name !== "yahoo" && name !== "finnhub" && !tickers.includes(row.ticker)) {
				const words = title.toUpperCase().match(/[A-Z0-9]+(?:[.-][A-Z0-9]+)*/g) || [];
				if (!words.some((word) => tickers.includes(word) || tickers.includes(word.replace(/\.(US|O|N)$/, "")))) continue;
			}
			hits.push({
				title, publishedAt, lang, sources: [name], important: Boolean(row.important),
				url: isHttpUrl(row.url) ? row.url : undefined, origin: row.origin || undefined, ticker: row.ticker || undefined,
			});
		}
	}
	return { hits: mergeWire(hits).slice(0, num), errors };
}
