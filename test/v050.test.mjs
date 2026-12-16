import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { main } from "../packages/cli/src/main.mjs";
import { createStore } from "../packages/core/src/cache.mjs";
import { providerKeyId, recordProviderFailure } from "../packages/core/src/health.mjs";
import { normalizeTimestamp, recencyToIsoDate, recencyToIsoTimestamp } from "../packages/core/src/http.mjs";
import { resolveProviderList, runWebSearch, search, WEB_SEARCH_TOOL, wire } from "../packages/core/src/index.mjs";
import { applyRecencyCutoff, mergeMultiHits } from "../packages/core/src/merge.mjs";
import { parseGoogleNewsRss } from "../packages/core/src/providers/google-news.mjs";
import { searchParallel } from "../packages/core/src/providers/parallel.mjs";
import { wireStore } from "../packages/core/src/wire.mjs";

const now = Date.parse("2026-12-15T15:04:05Z");
const config = { keys: { exa: "exa-test", parallel: "parallel-test", tavily: "tavily-test" } };
const rss = `<rss version="2.0"><channel><title>Google News</title>
<item><title>Trade talks resume &amp; tariffs change - Reuters</title><link>https://news.google.com/rss/articles/CBMiA?oc=5</link>
<pubDate>Tue, 15 Dec 2026 14:56:45 GMT</pubDate><source url="https://www.reuters.com">Reuters</source></item>
<item><title><![CDATA[Bond yields decline - Reuters]]></title><link>https://news.google.com/rss/articles/CBMiB</link>
<pubDate>Tue, 15 Dec 2026 14:55:10 GMT</pubDate><source url="https://www.reuters.com">Reuters</source></item>
<item><title>New figures on employment - Reuters</title><link>https://news.google.com/rss/articles/CBMiC</link>
<pubDate>Tue, 15 Dec 2026 14:52:00 GMT</pubDate><source url="https://www.reuters.com">Reuters</source></item>
<item><title>Oil prices rise - AP News</title><link>https://news.google.com/rss/articles/CBMiD</link>
<pubDate>Tue, 15 Dec 2026 14:40:00 GMT</pubDate><source url="https://apnews.com">AP News</source></item>
<item><title>Currency markets settle - CNBC</title><link>https://news.google.com/rss/articles/CBMiE</link>
<pubDate>Tue, 15 Dec 2026 14:04:05 GMT</pubDate><source url="https://www.cnbc.com">CNBC</source></item>
</channel></rss>`;
const original = { title: "Trade talks resume & tariffs change | Reuters", url: "https://www.reuters.com/world/trade", publishedAt: "2026-12-15", snippet: "The talks resumed today." };

test.beforeEach((t) => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oms-news-"));
	process.env.OMS_CACHE_DIR = dir;
	process.env.OMS_CONFIG = path.join(dir, "config.json");
	process.env.OMS_NO_UPDATE_CHECK = "1";
	delete process.env.FINNHUB_API_KEY;
	wireStore.clearMemory();
	t.mock.method(Date, "now", () => now);
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
});

test("rolling UTC windows accept the exact boundary and require a publication time for hourly news", () => {
	const midnight = Date.parse("2026-12-15T00:30:00Z");
	assert.equal(recencyToIsoDate("1h", midnight), "2026-12-14");
	assert.equal(recencyToIsoTimestamp("6h", midnight), "2026-12-14T18:30:00.000Z");
	assert.equal(normalizeTimestamp("2026-12-15T10:04:05-05:00"), "2026-12-15T15:04:05.000Z");
	assert.equal(normalizeTimestamp("2026-12-15 10:04:05"), "2026-12-15");
	for (const [recency, cutoff] of [["1h", "2026-12-15T14:04:05.000Z"], ["6h", "2026-12-15T09:04:05.000Z"], ["day", "2026-12-14T15:04:05.000Z"]]) {
		const hits = [
			{ url: "https://a.test/old", publishedAt: new Date(Date.parse(cutoff) - 1).toISOString() },
			{ url: "https://a.test/exact", publishedAt: cutoff },
			{ url: "https://a.test/date", publishedAt: cutoff.slice(0, 10) },
			{ url: "https://a.test/undated", crawledAt: cutoff, updatedAt: cutoff },
		];
		const ranked = mergeMultiHits([{ provider: "exa", hits }], 10, { rank: { news: true, recency, now } });
		assert.deepEqual(ranked.map((h) => h.url), recency === "day" ? [hits[1].url, hits[2].url] : [hits[1].url]);
		const regular = applyRecencyCutoff(hits.slice(0, 2), recency, 5, now);
		assert.equal(regular[0].recencyBackfilled, true);
		assert.equal(regular[1].recencyBackfilled, undefined);
	}
});

test("regular time sorting filters the whole candidate list before taking the requested count", () => {
	const hits = [
		{ url: "https://a.test/old", publishedAt: "2026-11-12T00:00:00.000Z" },
		{ url: "https://a.test/undated" },
		{ url: "https://a.test/new", publishedAt: "2026-12-15T14:56:45.000Z" },
	];
	const ranked = mergeMultiHits([{ provider: "exa", hits }], 2, { maxPerHost: 0, rank: { sort: "time", recency: "day", now } });
	assert.deepEqual(ranked.map((hit) => hit.url), [hits[2].url, hits[1].url]);
});

test("Parallel keyed search uses GA fast settings, anonymous search stays on MCP", async (t) => {
	const calls = [];
	const row = { title: "Markets", url: "https://a.test/markets", excerpts: ["Rates", "Prices"], publish_date: "2026-12-14" };
	t.mock.method(globalThis, "fetch", async (url, init) => {
		const body = JSON.parse(init.body);
		calls.push({ url, body, headers: new Headers(init.headers) });
		if (body.method === "initialize") return Response.json({ result: {} }, { headers: { "mcp-session-id": "test-session" } });
		if (body.method === "tools/call") return Response.json({ result: { content: [{ text: JSON.stringify({ results: [row] }) }] } });
		return Response.json({ results: [row] });
	});
	const result = await searchParallel("markets", { config, recency: "day", domains: ["a.test"], num: 4 });
	assert.equal(result.hits[0].snippet, "Rates\n\nPrices");
	assert.equal(result.hits[0].publishedAt, "2026-12-14");
	assert.equal(calls[0].url, "https://api.parallel.ai/v1/search");
	assert.equal(calls[0].headers.get("x-api-key"), config.keys.parallel);
	assert.equal(calls[0].headers.has("parallel-beta"), false);
	assert.deepEqual(calls[0].body, {
		mode: "fast", search_queries: ["markets"], advanced_settings: {
			max_results: 4, excerpt_settings: { max_chars_per_result: 1200 },
			source_policy: { include_domains: ["a.test"], after_date: "2026-12-14" },
		},
	});
	const anon = await searchParallel("markets", { config: { keys: {} } });
	assert.deepEqual(anon.hits, result.hits);
	assert.equal(calls[1].url, "https://mcp.parallel.ai/mcp");
	assert.equal(calls[2].headers.get("mcp-session-id"), "test-session");
	assert.deepEqual(calls[2].body.params, { name: "web_search", arguments: { objective: "markets", search_queries: ["markets"] } });
});

test("Google News preserves redirect URLs, scopes by publisher, and chooses a deterministic locale", async (t) => {
	assert.ok(!resolveProviderList("auto", config).includes("google-news"));
	const requests = [];
	t.mock.method(globalThis, "fetch", async (url) => {
		requests.push(Object.fromEntries(new URL(url).searchParams));
		return new Response(rss);
	});
	const opts = { provider: "google-news", config, recency: "6h" };
	const { hits } = await search("trade site:reuters.com", opts);
	assert.deepEqual(requests[0], { q: "trade site:reuters.com when:6h", hl: "en-US", gl: "US", ceid: "US:en" });
	assert.deepEqual(hits.map((h) => h.publisherHost), ["reuters.com", "reuters.com", "reuters.com"]);
	assert.equal(hits[0].title, "Trade talks resume & tariffs change");
	assert.equal(hits[0].url, "https://news.google.com/rss/articles/CBMiA?oc=5");
	assert.equal(hits[1].title, "Bond yields decline");
	const cn = await search("利率 -site:reuters.com", opts);
	assert.deepEqual(requests[1], { q: "利率 -site:reuters.com when:6h", hl: "zh-CN", gl: "CN", ceid: "CN:zh-Hans" });
	assert.deepEqual(cn.hits.map((h) => h.publisherHost), ["apnews.com", "cnbc.com"]);
	const mixed = await search("markets", { ...opts, news: true, num: 3 });
	assert.deepEqual(mixed.hits.map((h) => h.publisherHost), ["cnbc.com", "reuters.com", "reuters.com"]);
});

test("publisher and title join the original URL, snippet and RSS time in either order", () => {
	const feed = { provider: "google-news", hits: parseGoogleNewsRss(rss).slice(0, 1) };
	const web = { provider: "parallel", hits: [original] };
	for (const sources of [[web, feed], [feed, web]]) {
		const hits = mergeMultiHits(sources, 5, { rank: { news: true, recency: "1h", now } });
		assert.equal(hits.length, 1);
		assert.equal(hits[0].url, original.url);
		assert.equal(hits[0].snippet, original.snippet);
		assert.equal(hits[0].publishedAt, "2026-12-15T14:56:45.000Z");
		assert.deepEqual(hits[0].sources, sources.map((s) => s.provider));
	}
	const short = { ...feed.hits[0], title: "央行降息" };
	const sameSite = { ...original, title: "央行降息 - 路透社" };
	const otherSite = { ...original, title: short.title, url: "https://apnews.com/rates" };
	const joined = mergeMultiHits([
		{ provider: "google-news", hits: [short] },
		{ provider: "exa", hits: [sameSite, otherSite] },
	], 5);
	assert.deepEqual(joined.map((h) => h.url), [sameSite.url, otherSite.url]);
	assert.equal(joined[0].publishedAt, short.publishedAt);
	const [hit] = mergeMultiHits([web, { provider: "exa", hits: [{ ...original, publishedAt: "2026-12-15T14:55:12.000Z" }] }], 1);
	assert.equal(hit.publishedAt, "2026-12-15T14:55:12.000Z");
});

test("an exact same-URL timestamp can cross midnight from the publisher's local date", () => {
	const dated = { provider: "parallel", hits: [original] };
	for (const publishedAt of ["2026-12-16T01:05:00.000Z", "2026-12-14T23:50:00.000Z", "2026-12-18T12:00:00.000Z"]) {
		const precise = { provider: "exa", hits: [{ ...original, publishedAt }] };
		const [hit] = mergeMultiHits([dated, precise], 1);
		assert.equal(hit.publishedAt, publishedAt.startsWith("2026-12-18") ? original.publishedAt : publishedAt);
	}
});

test("hourly news counts distinct in-window hits before asking Tavily, even with one primary", async (t) => {
	const calls = [];
	t.mock.method(globalThis, "fetch", async (url, init) => {
		const { hostname, searchParams } = new URL(url);
		calls.push([hostname, init.body ? JSON.parse(init.body) : searchParams.get("q")]);
		if (hostname === "news.google.com") return new Response(rss);
		if (hostname === "api.exa.ai") return Response.json({ results: [
			{ ...original, publishedDate: original.publishedAt },
			{ url: "https://a.test/old", publishedDate: "2026-12-15T13:00:00Z" },
			{ url: "https://a.test/undated" },
		] });
		return Response.json({ results: [{ title: "Rates", url: "https://a.test/new", published_date: "Tue, 15 Dec 2026 15:01:00 GMT" }] });
	});
	const opts = { news: true, recency: "1h", config, num: 8 };
	const full = await search("markets", { ...opts, config: { ...config, disabledProviders: ["exa"] } });
	assert.equal(full.hits.length, 5);
	assert.deepEqual(calls, [["news.google.com", "markets when:1h"]]);
	calls.length = 0;
	const thin = await search("markets -site:cnbc.com", opts);
	assert.deepEqual(calls.map(([host]) => host), ["news.google.com", "api.exa.ai", "api.tavily.com"]);
	assert.equal(calls[1][1].category, "news");
	assert.equal(calls[1][1].startPublishedDate, "2026-12-15T14:04:05.000Z");
	assert.equal(calls[2][1].topic, "news");
	assert.equal(calls[2][1].filter_by_published_date, true);
	assert.equal(calls[2][1].time_range, "day");
	assert.equal(thin.hits.length, 5);
	assert.equal(thin.hits[0].publishedAt, "2026-12-15T15:01:00.000Z");
	assert.equal(thin.hits[1].url, original.url);
	calls.length = 0;
	await search("markets -site:cnbc.com", { ...opts, num: 4 });
	assert.deepEqual(calls.map(([host]) => host), ["news.google.com", "api.exa.ai"]);
});

test("daily news includes Parallel and defaults to newest first, with an explicit consensus override", async (t) => {
	const calls = [];
	t.mock.method(globalThis, "fetch", async (url, init) => {
		const { hostname, searchParams } = new URL(url);
		calls.push([hostname, init.body ? JSON.parse(init.body) : searchParams.get("q")]);
		if (hostname === "news.google.com") return new Response(rss);
		if (hostname === "api.parallel.ai") return Response.json({ results: [{ url: "https://rates.test/older", publish_date: "2026-12-14" }] });
		return Response.json({ results: [{ ...original, publishedDate: "2026-12-15" }, { title: "Trade update", url: "https://rates.test/latest", publishedDate: "2026-12-15T15:02:24Z" }] });
	});
	const opts = { config, news: true };
	const recent = await search("trade", opts);
	assert.deepEqual(recent.providers, ["google-news", "exa", "parallel"]);
	assert.equal(calls[0][1], "trade when:1d");
	assert.equal(calls[1][1].startPublishedDate, "2026-12-14T15:04:05.000Z");
	assert.equal(calls[2][1].mode, "fast");
	assert.equal(recent.hits[0].url, "https://rates.test/latest");
	assert.equal(recent.hits.at(-1).publishedAt, "2026-12-14");
	const consensus = await search("trade", { ...opts, sort: "relevance" });
	assert.equal(consensus.hits[0].url, original.url);
});

test("regular search caches each sort independently and news neither reads nor writes that cache", async (t) => {
	const store = createStore({ dir: process.env.OMS_CACHE_DIR });
	const get = t.mock.method(store, "get");
	const set = t.mock.method(store, "set");
	const requests = [];
	t.mock.method(globalThis, "fetch", async (_url, init) => {
		requests.push(JSON.parse(init.body));
		return Response.json({ results: [
			{ url: "https://a.test/first", publishedDate: "2026-12-15T14:50:00Z" },
			{ url: "https://a.test/second", publishedDate: "2026-12-15T15:03:00Z" },
		] });
	});
	const opts = { config, provider: "exa", searchStore: store, recency: "day" };
	assert.equal((await search("rates", opts)).hits[0].url, "https://a.test/first");
	assert.equal((await search("rates", { ...opts, sort: "time" })).hits[0].url, "https://a.test/second");
	assert.equal((await search("rates", { ...opts, sort: "relevance" })).cached, true);
	for (let i = 0; i < 2; i++) assert.equal((await search("rates", { ...opts, news: true })).cached, false);
	assert.equal(get.mock.callCount(), 3);
	assert.equal(set.mock.callCount(), 2);
	assert.deepEqual(requests.map((body) => body.category), [undefined, undefined, "news", "news"]);
});

test("CLI and shared MCP/Pi tool expose hourly news, UTC labels, and explicit sort", async (t) => {
	const queries = [];
	t.mock.method(globalThis, "fetch", async (url) => {
		queries.push(new URL(url).searchParams.get("q"));
		return new Response(rss);
	});
	const output = [];
	t.mock.method(console, "log", (line) => output.push(line));
	await main(["search", "trade", "--news", "-p", "google-news", "-r", "1h", "--sort", "time"]);
	assert.match(output[0], /reuters\.com, 2026-12-15 14:56Z/);
	const props = WEB_SEARCH_TOOL.inputSchema.properties;
	assert.equal(props.news.type, "boolean");
	assert.ok(props.recencyFilter.enum.includes("6h"));
	assert.deepEqual(props.sort.enum, ["relevance", "time"]);
	const result = await runWebSearch({ query: "trade", provider: "google-news", news: true, recencyFilter: "6h", sort: "relevance" });
	assert.match(result.text, /reuters\.com, 2026-12-15 14:56Z/);
	assert.deepEqual(queries, ["trade when:1h", "trade when:6h"]);
	await assert.rejects(runWebSearch({ query: "trade", sort: "invalid" }), /Invalid sort/);
});

test("a key cooldown reports the anonymous route without suggesting persistent disable", async (t) => {
	process.env.KEENABLE_API_KEY = "test-key";
	const keyId = providerKeyId("keenable", { keys: { keenable: "test-key" } });
	recordProviderFailure("keenable", new Error("HTTP 402"), now, keyId);
	const output = [];
	t.mock.method(console, "log", (line) => output.push(line));
	await main(["providers"]);
	assert.match(output.join("\n"), /keenable\s+on \(keyless · key cooldown/);
	assert.doesNotMatch(output.join("\n"), /providers disable/);
	assert.doesNotMatch(WEB_SEARCH_TOOL.promptGuidelines.join("\n"), /providers disable/);
});

const juice = `<rss version="2.0"><channel>
<item><title>FinancialJuice: $NVDA demand &amp; supply</title><link>https://news.test/chips</link><pubDate>Tue, 15 Dec 2026 14:04:05 GMT</pubDate></item>
<item><title>FinancialJuice: Earlier report</title><pubDate>Tue, 15 Dec 2026 14:04:04 GMT</pubDate></item>
</channel></rss>`;
const flash = { type: 0, time: "2026-12-15 23:01:43", important: 1, data: { content: "<b>美联储</b><br/>维持利率不变", source_link: "https://news.test/fed" } };

test("wire reads four feeds in parallel, keeps the exact cutoff and converts local times and Unix timestamps", async (t) => {
	const calls = [];
	t.mock.method(globalThis, "fetch", async (url, init) => {
		const { hostname } = new URL(url);
		calls.push(hostname);
		if (hostname === "www.financialjuice.com") return new Response(juice);
		if (hostname === "news.treeofalpha.com") return Response.json([
			{ time: now + 60_001, title: "Future timestamp" },
			{ time: now - 125, title: "Central bank statement", source: "Terminal", url: "https://news.test/statement" },
		]);
		if (hostname === "flash-api.jin10.com") {
			assert.equal(init.headers["x-app-id"], "bVBF4FyRTn5NJF5n");
			assert.equal(init.headers["x-version"], "1.0.0");
			return Response.json({ data: [flash, { ...flash, type: 1, data: { content: "公告日历" } },
				{ ...flash, extras: { ad: true }, data: { content: "推广" } }, { ...flash, data: {} }] });
		}
		if (hostname === "api-one-wscn.awtmt.com") return Response.json({ data: { items: [
			{ display_time: now / 1000 - 60, score: 2, title: "油价回升油价回升", content_text: "涨幅达1%", uri: "https://news.test/oil" },
		] } });
		throw new Error(`unexpected ${hostname}`);
	});
	const pending = wire();
	await Promise.resolve();
	assert.deepEqual(calls, ["www.financialjuice.com", "news.treeofalpha.com", "flash-api.jin10.com", "api-one-wscn.awtmt.com"]);
	const { hits, errors } = await pending;
	assert.deepEqual(errors, []);
	assert.deepEqual(hits.map((h) => [h.title, h.publishedAt, h.important]), [
		["Central bank statement", "2026-12-15T15:04:04.875Z", false],
		["油价回升 涨幅达1%", "2026-12-15T15:03:05.000Z", true],
		["美联储 维持利率不变", "2026-12-15T15:01:43.000Z", true],
		["$NVDA demand & supply", "2026-12-15T14:04:05.000Z", false],
	]);
	assert.equal(hits[0].origin, "Terminal");
	assert.equal(hits[2].url, flash.data.source_link);
	calls.length = 0;
	assert.equal((await wire({ lang: "zh", minutes: 2 })).hits.length, 1);
	assert.deepEqual(calls, []);
});

test("wire keeps the earliest duplicate, combines sources and links, and distinguishes signed numbers", async (t) => {
	t.mock.method(globalThis, "fetch", async (url) => {
		if (new URL(url).hostname === "www.financialjuice.com") return new Response(juice);
		if (new URL(url).hostname === "flash-api.jin10.com") return Response.json({ data: [flash] });
		return Response.json([
			{ title: "美联储 维持利率不变。", time: now - 200, source: "Twitter" },
			{ title: "Chips report", url: "https://www.news.test/chips/?utm_source=feed#chart", time: now - 300 },
			{ title: "GDP +1.5%", time: now - 400 }, { title: "GDP -1.5%", time: now - 500 },
		]);
	});
	const { hits } = await wire({ source: "financialjuice,treeofalpha,jin10" });
	assert.equal(hits.length, 4);
	assert.deepEqual(hits.slice(0, 2).map((h) => h.title), ["GDP +1.5%", "GDP -1.5%"]);
	assert.deepEqual(hits[2].sources, ["treeofalpha", "jin10"]);
	assert.equal(hits[2].important, true);
	assert.equal(hits[2].publishedAt, "2026-12-15T15:01:43.000Z");
	assert.equal(hits[2].url, flash.data.source_link);
	assert.deepEqual(hits[3].sources, ["treeofalpha", "financialjuice"]);
});

test("wire CLI applies literal OR to ticker feeds too, scopes by language, and accepts a zero-minute window", async (t) => {
	const calls = [];
	t.mock.method(globalThis, "fetch", async (url) => {
		const { hostname, searchParams } = new URL(url);
		calls.push(hostname);
		if (hostname === "www.financialjuice.com") return new Response(juice);
		if (hostname === "news.treeofalpha.com") return Response.json([
			{ title: "Chip demand [Q4]", time: now, mainStock: "NVDA", source: "Twitter" },
			{ title: "SQQQ demand", time: now - 1 }, { title: "NVDAA demand", time: now - 1 },
		]);
		assert.equal(searchParams.get("s"), "NVDA,QQQ");
		return new Response(`<rss><channel><item><title><![CDATA[New fund [report]]]></title>
			<link>https://finance.yahoo.com/news/etf</link><pubDate>Tue, 15 Dec 2026 13:30:00 GMT</pubDate></item>
			<item><title>Other headline</title><pubDate>Tue, 15 Dec 2026 15:03:30 GMT</pubDate></item></channel></rss>`);
	});
	const out = [];
	t.mock.method(console, "log", (line) => out.push(line));
	await main(["w", "--lang", "en", "--minutes", "0", "--ticker", "nvda,qqq", "--filter", "DeMaNd|[reP", "--json"]);
	assert.deepEqual(calls, ["www.financialjuice.com", "news.treeofalpha.com", "feeds.finance.yahoo.com"]);
	const { hits, errors } = JSON.parse(out[0]);
	assert.deepEqual(errors, []);
	assert.deepEqual(hits.map((h) => h.title), ["Chip demand [Q4]", "$NVDA demand & supply", "New fund [report]"]);
	assert.equal(hits[2].url, "https://finance.yahoo.com/news/etf");
	assert.deepEqual((await wire({ lang: "en", filter: ".*" })).hits, []);
});

test("wire reports failed sources alongside working feeds in text and JSON", async (t) => {
	const out = [], warnings = [];
	t.mock.method(console, "log", (text) => out.push(text));
	t.mock.method(console, "error", (text) => warnings.push(text));
	t.mock.method(globalThis, "fetch", async (url) => {
		if (new URL(url).hostname === "feeds.finance.yahoo.com") return new Response(null, { status: 429 });
		return Response.json({ data: [flash, { ...flash, time: "2026-12-15 22:58:00", data: { content: "英伟达(NVDA.US)下跌" } }] });
	});
	const options = ["wire", "--source", "jin10,yahoo", "--ticker", "nvda", "-n", "1"];
	await main([...options, "--json"]);
	const result = JSON.parse(out[0]);
	assert.deepEqual(result.errors, ["yahoo: HTTP 429"]);
	assert.deepEqual(result.hits.map((h) => h.title), ["英伟达(NVDA.US)下跌"]);
	assert.deepEqual(warnings, []);
	await main(["wire", "--source", "jin10", "--num", "1"]);
	assert.match(out[1], /2026-12-15 15:01:43Z \[jin10\] \[!\] 美联储 维持利率不变/);
	assert.doesNotMatch(out[1], /NVDA/);
	assert.deepEqual(warnings, ["[info] showing 1/2 (jin10=1)"]);
	warnings.length = 0;
	await main(options);
	assert.deepEqual(warnings, ["[warn] yahoo: HTTP 429"]);
});

test("Finnhub reads the optional key and issues one company request per distinct symbol", async (t) => {
	const calls = [];
	t.mock.method(globalThis, "fetch", async (url, init) => {
		const { pathname, searchParams } = new URL(url);
		calls.push([pathname, Object.fromEntries(searchParams), new Headers(init.headers).get("x-finnhub-token")]);
		return Response.json([{ headline: "Company results", datetime: now / 1000, source: "Reuters", url: "https://news.test/results" }]);
	});
	const skipped = await wire({ source: "finnhub,yahoo" });
	assert.deepEqual(skipped.hits, []);
	assert.deepEqual(skipped.errors, []);
	assert.match(skipped.warnings[0], /finnhub.*FINNHUB_API_KEY/);
	assert.match(skipped.warnings[1], /yahoo.*--ticker/);
	assert.equal(calls.length, 0);
	fs.writeFileSync(process.env.OMS_CONFIG, JSON.stringify({ finnhubApiKey: "file-key" }));
	assert.equal((await wire({ source: "finnhub" })).hits[0].origin, "Reuters");
	process.env.FINNHUB_API_KEY = "env-key";
	const results = await wire({ source: "finnhub", ticker: "nvda,QQQ,NVDA", minutes: 0 });
	assert.deepEqual(calls, [
		["/api/v1/news", { category: "general" }, "file-key"],
		["/api/v1/company-news", { symbol: "NVDA", from: "2026-12-14", to: "2026-12-15" }, "env-key"],
		["/api/v1/company-news", { symbol: "QQQ", from: "2026-12-14", to: "2026-12-15" }, "env-key"],
	]);
	assert.equal(results.hits.length, 1);
	assert.equal(results.hits[0].publishedAt, "2026-12-15T15:04:05.000Z");
});
