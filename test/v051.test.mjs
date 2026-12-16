import assert from "node:assert/strict";
import dns from "node:dns/promises";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { main } from "../packages/cli/src/main.mjs";
import { createStore } from "../packages/core/src/cache.mjs";
import { PROVIDER_CATALOG } from "../packages/core/src/config.mjs";
import { parseRssItems } from "../packages/core/src/html.mjs";
import { fetchPage, wire } from "../packages/core/src/index.mjs";
import { mergeMultiHits, newestFirst } from "../packages/core/src/merge.mjs";
import { searchGoogleNews } from "../packages/core/src/providers/google-news.mjs";
import { fetchParallel } from "../packages/core/src/providers/parallel.mjs";
import { recordUsage } from "../packages/core/src/usage.mjs";
import { wireStore } from "../packages/core/src/wire.mjs";

const article = "https://news.google.com/rss/articles/News_1-2?oc=5";
const publisher = "https://publisher.test/story";
const rpc = "https://news.google.com/_/DotsSplashUi/data/batchexecute";
const signature = `<div class="page" data-n-a-ts="1700000000" data-n-a-sg="signed" data-n-a-id="News_1-2"></div>`;
const clock = Date.now();

function rpcResponse(target) {
	const result = JSON.stringify(["garturlres", target, 1]);
	return new Response(`)]}'\n\n${JSON.stringify([["wrb.fr", "Fbv4je", result, null, null, null, "generic"]])}`);
}

test.beforeEach((t) => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oms-051-"));
	process.env.OMS_CACHE_DIR = dir;
	process.env.OMS_CONFIG = path.join(dir, "config.json");
	process.env.OMS_NO_UPDATE_CHECK = "1";
	delete process.env.OMS_NO_CACHE;
	wireStore.clearMemory();
	const lookup = t.mock.method(dns, "lookup", async () => [{ address: "93.184.216.34", family: 4 }]);
	syncBuiltinESMExports();
	t.after(() => {
		lookup.mock.restore();
		syncBuiltinESMExports();
		fs.rmSync(dir, { recursive: true, force: true });
	});
});

test("Google News follows a public GET redirect, decodes once and pages through the original URL from disk", async (t) => {
	const calls = [];
	const redirected = `${article}&hl=en`;
	let version = 1;
	t.mock.method(globalThis, "fetch", async (url, init) => {
		calls.push({ url, ...init });
		if (url === article) return Response.redirect(redirected, 302);
		if (url === redirected) return new Response(signature);
		if (url === rpc) return rpcResponse(publisher);
		return new Response(`Edition ${version}. ` + "Market update. ".repeat(100));
	});
	const options = { provider: "local", store: createStore(), maxChars: 500 };
	const first = await fetchPage(article, options);
	assert.equal(first.finalUrl, publisher);
	assert.equal(first.source, "local");
	assert.ok(first.nextOffset > 0);
	assert.deepEqual(calls.map(({ url }) => url), [article, redirected, rpc, publisher]);
	assert.deepEqual(calls.map(({ redirect }) => redirect), ["manual", "manual", "error", "manual"]);
	assert.equal(calls[2].method, "POST");
	const [[[method, args]]] = JSON.parse(calls[2].body.get("f.req"));
	assert.equal(method, "Fbv4je");
	assert.deepEqual(JSON.parse(args).slice(2), ["News_1-2", 1700000000, "signed"]);
	options.store.clearMemory();
	const second = await fetchPage(article, { ...options, offset: first.nextOffset });
	assert.equal(second.offset, first.nextOffset);
	assert.equal(second.cached, true);
	assert.equal((await fetchPage(publisher, options)).cached, true);
	assert.equal(calls.length, 4);
	version++;
	const fresh = await fetchPage(article, { ...options, noCache: true });
	assert.match(fresh.content, /^Edition 2/);
	assert.equal((await fetchPage(article, options)).content, fresh.content);
	assert.equal(calls.length, 8);
});

test("Google News retries a failed decode on the next fetch and skips raw, unrelated paths and hosts", async (t) => {
	const options = { provider: "local", store: createStore() };
	const link = article.replace("/rss/", "/");
	let attempts = 0;
	const calls = [];
	t.mock.method(globalThis, "fetch", async (url) => {
		calls.push(url);
		if (url === rpc) return ++attempts === 1 ? new Response("consent", { status: 429 }) : rpcResponse(publisher);
		return new Response(url === publisher ? "Publisher" : signature);
	});
	assert.equal((await fetchPage(link, options)).finalUrl, link);
	assert.equal(options.store.get(`gnews:${link}`), null);
	assert.equal((await fetchPage(link, options)).content, "Publisher");
	calls.length = 0;
	assert.equal((await fetchPage(link, { ...options, raw: true })).content, signature);
	const other = ["https://news.google.com/rss/search?q=markets", "http://news.google.com/articles/abc", "https://news.google.com.test/articles/abc"];
	for (const url of other) await fetchPage(url, options);
	assert.deepEqual(calls, [link, ...other]);
});

test("Google News validates fresh and cached targets before any reader, including with CLI defaults", async (t) => {
	const store = createStore();
	const calls = [];
	t.mock.method(globalThis, "fetch", async (url) => {
		calls.push(url);
		return url === rpc ? rpcResponse("http://127.0.0.1/story") : new Response(signature);
	});
	await assert.rejects(fetchPage(article, { store }), /resolve the publisher URL/);
	assert.equal(store.get(`gnews:${article}`), null);
	const other = `${article}&hl=en`;
	store.set(`gnews:${other}`, "http://localhost/hidden");
	await assert.rejects(fetchPage(other, { store }), /resolve the publisher URL/);
	assert.deepEqual(calls, [article, rpc]);
});

test("Google News blocks private redirects on the signing page and on the final article", async (t) => {
	let redirectFrom = article;
	const calls = [];
	t.mock.method(globalThis, "fetch", async (url) => {
		calls.push(url);
		if (url === redirectFrom) return Response.redirect("http://localhost/private", 302);
		return url === rpc ? rpcResponse(publisher) : new Response(signature);
	});
	const store = createStore();
	await assert.rejects(fetchPage(article, { store }), /resolve the publisher URL/);
	assert.deepEqual(calls, [article]);
	redirectFrom = publisher;
	calls.length = 0;
	await assert.rejects(fetchPage(article, { store }), { code: "OMS_PRIVATE_NETWORK" });
	assert.deepEqual(calls, [article, rpc, publisher]);
});

test("caller cancellation stops the Google News RPC without a fallback request", async (t) => {
	const controller = new AbortController();
	const calls = [];
	t.mock.method(globalThis, "fetch", async (url, init) => {
		calls.push(url);
		if (url === rpc) {
			controller.abort(new Error("stop reading"));
			init.signal.throwIfAborted();
		}
		return new Response(signature);
	});
	await assert.rejects(fetchPage(article, { store: createStore(), signal: controller.signal }), /stop reading/);
	assert.deepEqual(calls, [article, rpc]);
});

test("automatic fetch stops on an unresolved Google News page before starting a reader", async (t) => {
	const calls = [];
	t.mock.method(globalThis, "fetch", async (url) => {
		calls.push(url);
		return url === rpc ? rpcResponse("https://news.google.com/home") : new Response(signature);
	});
	const store = createStore();
	await assert.rejects(fetchPage(article, { store, noCache: true }), /resolve the publisher URL/);
	assert.equal(store.get(`gnews:${article}`), null);
	assert.deepEqual(calls, [article, rpc]);
});

test("RSS joins text, adjacent CDATA, embedded tags, split terminators and entities", () => {
	const [item] = parseRssItems(`<rss><item><title>A &amp; <![CDATA[B <title> &quot;C&quot;]]><![CDATA[ ]] 𠮷]]]]><![CDATA[>]]> &#x26; D</title>
		<link><![CDATA[https://news.test/?a=1]]>&amp;b=2</link><source url="https://news.test/?x=1&amp;y=2">R&amp;D</source></item></rss>`);
	assert.deepEqual(item, {
		title: 'A & B <title> "C" ]] 𠮷]]> & D', link: "https://news.test/?a=1&b=2",
		source: "R&D", sourceUrl: "https://news.test/?x=1&y=2",
	});
});

test("Google News limits RSS candidates before time sorting", async (t) => {
	const items = Array.from({ length: 30 }, (_, i) => `<item><title>Story ${i}</title><link>${article}${i}</link><source url="https://news.test">News</source></item>`);
	t.mock.method(globalThis, "fetch", async () => new Response(`<rss>${items.join("")}</rss>`));
	for (const [num, count] of [[2, 15], [7, 21]]) {
		const { hits } = await searchGoogleNews("Nvidia", { num });
		assert.equal(hits.length, count);
		assert.equal(hits.at(-1).title, `Story ${count - 1}`);
	}
});

test("same-site fingerprints and syndicated headlines retain the publisher link, sources and RSS precision", () => {
	const publishedAt = new Date(clock - 120_000).toISOString();
	const feed = { provider: "google-news", hits: [{ title: "Nvidia unveils new chips for data centers", url: article, publisherHost: "reuters.com", publishedAt }] };
	for (const host of ["reuters.com", "publisher.test"]) {
		const url = `https://${host}/nvidia`;
		const title = "NVIDIA unveils new chips for data centers! | Reuters";
		const web = { provider: "exa", hits: [{ title, url, snippet: "A full news report", publishedAt: publishedAt.slice(0, 10) }] };
		for (const sources of [[feed, web], [web, feed]]) {
			const rank = { news: true, recency: "6h", now: clock };
			assert.deepEqual(mergeMultiHits([web], 1, { rank }), []);
			const hits = mergeMultiHits(sources, 1, { rank });
			assert.deepEqual(hits, mergeMultiHits(sources, 1, { rank: { ...rank, recency: "day" } }));
			assert.equal(hits.length, 1);
			assert.equal(hits[0].url, url);
			assert.ok(!("publisherHost" in hits[0]));
			assert.equal(hits[0].snippet, web.hits[0].snippet);
			assert.equal(hits[0].publishedAt, publishedAt);
			assert.deepEqual(hits[0].sources, sources.map((s) => s.provider));
		}
	}
});

test("time sort favors matching words and phrases within clean pages, with or without a host cap", () => {
	const hits = ["Just a moment...", "The NvidiaX report", "Nvidia unveils chips", "Markets today", "英伟达发布芯片"].map((title, i) => ({
		title, url: `https://news.test/${i}`, publishedAt: new Date(clock - i * 1000).toISOString(),
	}));
	hits[3].snippet = "Shares of NVIDIA rose";
	for (const maxPerHost of [0, 2]) {
		for (const [query, expected] of [["the Nvidia", [2, 3, 1, 4, 0]], ["英伟达", [4, 1, 2, 3, 0]], ["bonds", [1, 2, 3, 4, 0]]]) {
			const ranked = mergeMultiHits([{ provider: "exa", hits }], 5, { maxPerHost, rank: { sort: "time", now: clock, query } });
			assert.deepEqual(ranked.map((h) => h.url), expected.map((i) => hits[i].url));
		}
	}
});

test("future timestamps past one minute cannot lead regular time sort or qualify for news", () => {
	const hits = [60_001, 0, 60_000].map((delta) => ({ url: `${publisher}/${delta}`, publishedAt: new Date(clock + delta).toISOString() }));
	const sources = [{ provider: "exa", hits }];
	const rank = { sort: "time", now: clock };
	assert.ok(newestFirst(hits[0], hits[1], clock) > 0);
	assert.deepEqual(mergeMultiHits(sources, 3, { rank }).map((h) => h.url), [hits[2].url, hits[1].url, hits[0].url]);
	const news = mergeMultiHits(sources, 3, { rank: { ...rank, news: true, recency: "1h" } });
	assert.deepEqual(news.map((h) => h.url), [hits[2].url, hits[1].url]);
});

test("wire excludes repeats and old items, keeps exchange and proposal headlines and tolerates 60s skew", async (t) => {
	t.mock.method(Date, "now", () => clock);
	const get = t.mock.method(globalThis, "fetch", async () => Response.json([
		{ title: "Repeat", time: clock, repeatOf: 0 }, { title: "Stale", time: clock, old: true },
		{ title: "Listing", time: clock + 60_000, source: "Exchanges", importance: "5" },
		{ title: "Vote", time: clock, source: "Proposals", importance: 4 },
		{ title: "Brief", time: clock - 1, source: "Terminal" }, { title: "Ahead", time: clock + 60_001 },
	]));
	const options = { source: "treeofalpha" };
	const { hits } = await wire(options);
	assert.deepEqual(hits.map((hit) => [hit.title, hit.important]), [["Listing", true], ["Vote", false], ["Brief", false]]);
	assert.equal(hits[0].publishedAt, new Date(clock + 60_000).toISOString());
	assert.deepEqual((await wire({ ...options, minutes: 0 })).hits, hits);
	assert.equal(get.mock.callCount(), 1);
});

test("explicit wire sources warn on partial and full skips, and ignore trailing commas", async (t) => {
	const out = t.mock.method(console, "log", () => {});
	const warn = t.mock.method(console, "error", () => {});
	const get = t.mock.method(globalThis, "fetch", async () => Response.json({ data: [] }));
	await main(["wire", "--source", "jin10,yahoo,"]);
	await main(["wire", "--source", "jin10,", "--lang", "en"]);
	assert.match(warn.mock.calls[0].arguments[0], /^\[warn\] yahoo: .*--ticker/);
	assert.match(warn.mock.calls[1].arguments[0], /^\[warn\] jin10: .*--lang en/);
	await main(["wire", "--source", "yahoo,", "--json"]);
	assert.match(JSON.parse(out.mock.calls[2].arguments[0]).warnings[0], /yahoo.*--ticker/);
	assert.match((await wire({ source: "finnhub", config: {} })).warnings[0], /FINNHUB_API_KEY/);
	assert.equal(get.mock.callCount(), 1);
});

test("wire combines the earliest report with the fuller title, valid link and priority", async (t) => {
	const original = "Nvidia releases new results";
	t.mock.method(globalThis, "fetch", async () => Response.json([
		{ title: "Nvidia", url: publisher, time: clock, importance: 5 },
		{ title: "Another story", time: clock - 1000 },
		{ title: original, url: publisher, time: clock - 2000 },
		{ title: original, time: clock - 3000 },
	]));
	const { hits } = await wire({ source: "treeofalpha" });
	assert.deepEqual(hits.map((h) => h.title), ["Another story", original]);
	assert.equal(hits[1].publishedAt, new Date(clock - 3000).toISOString());
	assert.equal(hits[1].url, publisher);
	assert.equal(hits[1].important, true);
});

test("TreeofAlpha detects language per headline and matches normalized mainStock and crypto pairs", async (t) => {
	const rows = [
		{ title: "빗썸 上市", symbols: [{ symbol: "THE_USDT" }] },
		{ title: "市場ニュース", symbols: ["BTC-USD"] },
		{ title: "市场快讯", symbols: ["BTCUSDT"] },
		{ title: "Chip report", mainStock: "nvda.oq" },
	];
	const get = t.mock.method(globalThis, "fetch", async () => Response.json(rows.map((row) => ({ ...row, time: clock }))));
	const options = { source: "treeofalpha", ticker: "the,BTC,nvda.us" };
	const { hits } = await wire(options);
	assert.deepEqual(hits.map((h) => [h.lang, h.ticker]), [["other", "THE"], ["other", "BTC"], ["zh", "BTC"], ["en", "NVDA"]]);
	assert.deepEqual((await wire({ ...options, lang: "en" })).hits, [hits[3]]);
	assert.deepEqual((await wire({ ...options, lang: "zh" })).hits, [hits[2]]);
	assert.equal(get.mock.callCount(), 1);
});

test("Yahoo uses a light user agent, preserves exchange suffixes and attributes only unambiguous tickers", async (t) => {
	const calls = [];
	const items = ["Market update", "QQQ gains", "NVDA and QQQ", "BRK-B earnings"].map((title) =>
		`<item><title>${title}</title><pubDate>${new Date(clock).toUTCString()}</pubDate></item>`);
	t.mock.method(globalThis, "fetch", async (url, { headers }) => {
		calls.push(new URL(url).searchParams.get("s"));
		assert.match(new Headers(headers).get("user-agent"), /^oh-my-search\//);
		return new Response(`<rss>${items.join("")}</rss>`);
	});
	const single = await wire({ source: "yahoo", ticker: "nvda.US,NVDA.O" });
	assert.equal(single.hits[0].ticker, "NVDA");
	const multi = await wire({ source: "yahoo", ticker: "nvda.oq,qqq,BRK.B,0700.HK,7203.T,VOD.L,600000.SS" });
	assert.deepEqual(calls, ["NVDA", "NVDA,QQQ,BRK-B,0700.HK,7203.T,VOD.L,600000.SS"]);
	assert.deepEqual(multi.hits.map((h) => h.ticker), [undefined, "QQQ", undefined, "BRK.B"]);
});

test("wire shares requests, applies fresh filters to disk hits and expires after 30s", async (t) => {
	let now = clock;
	t.mock.method(Date, "now", () => now);
	const get = t.mock.method(globalThis, "fetch", async () => Response.json([
		{ title: "PPI", time: clock - 59_000 }, { title: "CPI", time: clock - 1_000 },
	]));
	const source = "treeofalpha";
	const [ppi, cpi] = await Promise.all([wire({ source, filter: "ppi" }), wire({ source, filter: "cpi" })]);
	assert.equal(ppi.hits[0].title, "PPI");
	assert.equal(cpi.hits[0].title, "CPI");
	wireStore.clearMemory();
	now += 29_999;
	assert.deepEqual((await wire({ source, minutes: 1 })).hits.map((h) => h.title), ["CPI"]);
	assert.equal(get.mock.callCount(), 1);
	now += 2;
	assert.equal((await wire({ source })).hits.length, 2);
	assert.equal(get.mock.callCount(), 2);
});

test("wire retries HTTP errors, --no-cache refreshes results and OMS_NO_CACHE disables reads and writes", async (t) => {
	const source = "treeofalpha";
	let count = 0;
	t.mock.method(globalThis, "fetch", async () => {
		if (++count === 1) return new Response("slow down", { status: 429 });
		return Response.json([{ title: `Batch ${count}`, time: Date.now() }]);
	});
	assert.deepEqual((await wire({ source })).errors, ["treeofalpha: HTTP 429"]);
	assert.equal((await wire({ source })).hits[0].title, "Batch 2");
	const output = t.mock.method(console, "log", () => {});
	await main(["wire", "--source", source, "--no-cache", "--json"]);
	assert.equal(JSON.parse(output.mock.calls[0].arguments[0]).hits[0].title, "Batch 3");
	process.env.OMS_NO_CACHE = "1";
	assert.equal((await wire({ source })).hits[0].title, "Batch 4");
	delete process.env.OMS_NO_CACHE;
	assert.equal((await wire({ source })).hits[0].title, "Batch 3");
});

test("wire caches empty batches but retries HTML responses from RSS endpoints", async (t) => {
	let rssCalls = 0;
	const get = t.mock.method(globalThis, "fetch", async (url) => {
		if (new URL(url).hostname === "news.treeofalpha.com") return Response.json([]);
		return new Response(++rssCalls === 1 ? "<html>Access denied</html>" : "<rss><channel></channel></rss>");
	});
	const options = { source: "financialjuice,treeofalpha" };
	assert.deepEqual((await wire(options)).errors, ["financialjuice: Invalid RSS response"]);
	assert.deepEqual(await wire(options), { hits: [], errors: [] });
	assert.deepEqual(await wire(options), { hits: [], errors: [] });
	assert.equal(get.mock.callCount(), 3);
});

test("wire separates Finnhub credentials without persisting tokens", async (t) => {
	const keys = ["first-credential", "second-credential"];
	const get = t.mock.method(globalThis, "fetch", async (url, { headers }) => {
		const index = keys.indexOf(new Headers(headers).get("x-finnhub-token"));
		return Response.json([{ headline: `Story ${index}`, datetime: Math.floor(Date.now() / 1000) }]);
	});
	for (const index of [0, 1, 0]) {
		const config = { keys: { finnhub: keys[index] } };
		const result = await wire({ source: "finnhub", config });
		assert.equal(result.hits[0].title, `Story ${index}`);
	}
	assert.equal(get.mock.callCount(), 2);
	const dir = path.join(process.env.OMS_CACHE_DIR, "wire");
	assert.equal(fs.readdirSync(dir).length, 2);
	for (const file of fs.readdirSync(dir)) assert.doesNotMatch(fs.readFileSync(path.join(dir, file), "utf8"), /credential/);
});

test("Parallel Extract GA nests options and returns full text or objective excerpts", async (t) => {
	const config = { keys: { parallel: "extract-key" } };
	const calls = [];
	t.mock.method(globalThis, "fetch", async (url, init) => {
		const payload = JSON.parse(init.body);
		calls.push(payload);
		assert.equal(url, "https://api.parallel.ai/v1/extract");
		assert.equal(init.method, "POST");
		assert.equal(new Headers(init.headers).get("x-api-key"), config.keys.parallel);
		assert.equal(new Headers(init.headers).has("parallel-beta"), false);
		return Response.json({ results: [{ url: publisher, full_content: payload.objective ? null : "Full text", excerpts: ["One", "Two"] }] });
	});
	assert.equal((await fetchParallel(publisher, { config })).content, "Full text");
	assert.equal((await fetchParallel(publisher, { config, objective: "rates", noCache: true })).content, "One\n\nTwo");
	assert.deepEqual(calls, [
		{ urls: [publisher], advanced_settings: { full_content: true } },
		{ urls: [publisher], objective: "rates", advanced_settings: {
			full_content: false, fetch_policy: { max_age_seconds: 600, disable_cache_fallback: true },
		} },
	]);
});

test("providers, quota and config help align the name column with the longest provider", async (t) => {
	const width = Math.max(...PROVIDER_CATALOG.map(({ id }) => id.length));
	const lines = [];
	t.mock.method(console, "log", (text) => lines.push(...text.split("\n")));
	recordUsage([{ provider: "google-news", keyId: "anon" }]);
	for (const argv of [["providers"], ["quota", "--offline"]]) {
		lines.length = 0;
		await main(argv);
		const header = lines.findIndex((line) => line.startsWith("Provider "));
		assert.equal(lines[header].split(/\s+/)[1], argv[0] === "providers" ? "Status" : "Key");
		assert.equal(lines[header + 1].split(" ")[0].length, width);
		for (const row of [lines[header], lines.find((line) => line.startsWith("google-news "))]) {
			assert.equal(row.search(/(?<=\s)\S/), width + 2);
		}
	}
	lines.length = 0;
	await main(["help", "config"]);
	const key = lines.findIndex((line) => line.includes("KEENABLE_API_KEY"));
	assert.equal(lines[key].indexOf("KEENABLE_API_KEY"), width + 3);
	assert.equal(lines[key + 1].search(/\S/), width + 3);
});
