import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { parseArgs, SEARCH_SPEC } from "../packages/cli/src/cli-args.mjs";
import { main } from "../packages/cli/src/main.mjs";
import { recencyHint } from "../packages/core/src/http.mjs";
import { RECENCY_VALUES, runWebSearch, search, WEB_SEARCH_TOOL, wire } from "../packages/core/src/index.mjs";
import { searchDdg } from "../packages/core/src/providers/ddg.mjs";
import { wireStore } from "../packages/core/src/wire.mjs";

const now = Date.parse("2026-12-16T02:00:00Z");
const rss = `<rss><channel><item><title>Rates decision - Reuters</title>
<link>https://news.google.com/rss/articles/CBMiA</link><source url="https://reuters.com">Reuters</source>
<pubDate>2026-12-15</pubDate></item></channel></rss>`;

test.beforeEach((t) => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oms-052-"));
	process.env.OMS_CACHE_DIR = dir;
	process.env.OMS_CONFIG = path.join(dir, "config.json");
	process.env.OMS_NO_UPDATE_CHECK = "1";
	delete process.env.OMS_NO_CACHE;
	delete process.env.FINNHUB_API_KEY;
	wireStore.clearMemory();
	t.mock.method(Date, "now", () => now);
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
});

function captureOutput(t) {
	const out = [], err = [];
	t.mock.method(console, "log", (text) => out.push(text));
	t.mock.method(console, "error", (text) => err.push(text));
	return { out, err };
}

test("unsupported numeric windows exit 2 before searching, while literal -r arguments stay in the query", async (t) => {
	const { out, err } = captureOutput(t);
	const request = t.mock.method(globalThis, "fetch", async () => new Response(rss));
	const previous = process.exitCode;
	t.after(() => { process.exitCode = previous; });
	for (const args of [["-r", "3h"], ["-r", "48H"], ["--recency", "2d"]]) {
		process.exitCode = 0;
		await main(["search", "rates", ...args]);
		assert.equal(process.exitCode, 2);
		assert.match(err.shift(), /Invalid --recency/);
	}
	assert.deepEqual([out, err, request.mock.callCount()], [[], [], 0]);
	for (const args of [["grep", "-r", "foo"], ["pip", "-r", "requirements.txt"]]) {
		assert.deepEqual(parseArgs(args, SEARCH_SPEC).pos, args);
	}
	assert.deepEqual(parseArgs(["--", "-r", "3h"], SEARCH_SPEC).pos, ["-r", "3h"]);
});

test("CLI and MCP/Pi use 12h exactly and 24h as the day alias, including the day cache key", async (t) => {
	const { out, err } = captureOutput(t);
	const queries = [];
	t.mock.method(globalThis, "fetch", async (url) => {
		queries.push(new URL(url).searchParams.get("q"));
		return new Response(rss);
	});
	assert.deepEqual(RECENCY_VALUES, ["1h", "6h", "12h", "day", "week", "month", "year"]);
	for (const [window, count] of [["12h", 0], ["24h", 1]]) {
		assert.ok(WEB_SEARCH_TOOL.inputSchema.properties.recencyFilter.enum.includes(window));
		await main(["search", "rates", "--news", "-p", "google-news", "-r", window, "--json"]);
		assert.equal(JSON.parse(out.shift()).hits.length, count);
		const result = await runWebSearch({ query: "rates", provider: "google-news", recencyFilter: window, news: true });
		assert.equal(result.details.queries[0].hitCount, count);
	}
	const opts = { provider: "google-news" };
	assert.equal((await search("rates", { ...opts, recency: "24H" })).cached, false);
	assert.equal((await search("rates", { ...opts, recency: "day" })).cached, true);
	assert.deepEqual(queries, ["rates when:12h", "rates when:12h", "rates when:1d", "rates when:1d", "rates when:1d"]);
	assert.deepEqual(err, []);
});

test("12h news keeps the exact UTC boundary, excludes Parallel and applies the cutoff to Tavily", async (t) => {
	const config = { keys: { exa: "exa-test", parallel: "parallel-test", tavily: "tavily-test" } };
	const calls = {};
	t.mock.method(globalThis, "fetch", async (url, init) => {
		const { hostname, searchParams } = new URL(url);
		calls[hostname] = init.body ? JSON.parse(init.body) : searchParams.get("q");
		if (hostname === "news.google.com") return new Response(rss);
		if (hostname === "api.exa.ai") return Response.json({ results: [
			{ url: "https://a.test/exact", publishedDate: "2026-12-15T14:00:00Z" },
			{ url: "https://a.test/old", publishedDate: "2026-12-15T13:59:59.999Z" },
		] });
		return Response.json({ results: [{ url: "https://b.test/old", published_date: "2026-12-15T13:00:00Z" }] });
	});
	const result = await search("rates", { news: true, recency: "12h", config });
	assert.deepEqual(Object.keys(calls).sort(), ["api.exa.ai", "api.tavily.com", "news.google.com"]);
	assert.equal(calls["api.exa.ai"].startPublishedDate, "2026-12-15T14:00:00.000Z");
	assert.equal(calls["api.tavily.com"].time_range, "day");
	assert.deepEqual(result.hits.map((h) => h.url), ["https://a.test/exact"]);
});

test("12h has English and Chinese query hints and uses DuckDuckGo's day filter", async (t) => {
	assert.equal(recencyHint("12h", false), "past 12 hours");
	assert.equal(recencyHint("12h", true), "最近十二小时");
	const request = t.mock.method(globalThis, "fetch", async () => new Response(
		'<div class="result"><a class="result__a" href="https://a.test/rates">Rates</a></div>',
	));
	await searchDdg("rates", { recency: "12h" });
	assert.equal(new URL(request.mock.calls[0].arguments[0]).searchParams.get("df"), "d");
});

test("providers and status report Finnhub key presence separately from search providers", async (t) => {
	const { out } = captureOutput(t);
	const request = t.mock.method(globalThis, "fetch", async () => Response.json([]));
	for (const configured of [false, true]) {
		if (configured) fs.writeFileSync(process.env.OMS_CONFIG, JSON.stringify({ finnhubApiKey: "test-wire-key" }));
		await main(["status", "--json"]);
		const status = JSON.parse(out.pop());
		assert.equal(status.wire.finnhubConfigured, configured);
		assert.ok(!status.providers.some((row) => row.id === "finnhub"));
		await main(["providers"]);
		const text = out.splice(0).join("\n");
		assert.match(text, configured ? /finnhub configured/ : /finnhub not configured/);
		assert.doesNotMatch(text, /test-wire-key/);
	}
	assert.equal(request.mock.callCount(), 0);
});

test("wire puts the ticker after the source and priority marker and gives a window hint only for bounded searches", async (t) => {
	const { out, err } = captureOutput(t);
	t.mock.method(globalThis, "fetch", async () => Response.json([
		{ title: "Earnings released", mainStock: "MU.O", source: "Reuters", importance: 5, time: now },
	]));
	const args = ["wire", "--source", "treeofalpha"];
	await main(args);
	assert.equal(out.shift(), "2026-12-16 02:00:00Z [treeofalpha · Reuters] [!] (MU) Earnings released");
	args.push("--filter", "jobs");
	await main(args);
	await main([...args, "--minutes", "5"]);
	await main([...args, "--minutes", "0"]);
	assert.match(out[0], /60m.*--minutes 0/);
	assert.match(out[1], /5m.*--minutes 0/);
	assert.equal(out[2], "(no results)");
	assert.deepEqual(err, []);
});

test("wscn-us is opt-in, caches by channel and counts both sources on one visible headline", async (t) => {
	const { out, err } = captureOutput(t);
	const requests = [];
	t.mock.method(globalThis, "fetch", async (url) => {
		const params = new URL(url).searchParams;
		requests.push(Object.fromEntries(params));
		const us = params.get("channel") === "us-stock-channel";
		const items = [{ content_text: "美股开盘", display_time: now / 1000 - (us ? 30 : 10), score: us ? 2 : 0 }];
		if (us) items.push({ content_text: "指数期货走高", display_time: now / 1000 - 120 });
		return Response.json({ data: { items } });
	});
	const skipped = await wire({ source: "wscn-us", lang: "en" });
	assert.deepEqual(skipped.warnings, ["wscn-us: incompatible with --lang en"]);
	assert.equal(requests.length, 0);
	const args = ["wire", "--source", "wscn,wscn-us", "-n", "1"];
	await main([...args, "--json"]);
	const result = JSON.parse(out.shift());
	assert.equal(result.total, 2);
	assert.equal(result.hits.length, 1);
	assert.deepEqual(result.hits[0].sources, ["wscn", "wscn-us"]);
	assert.equal(result.hits[0].publishedAt, "2026-12-16T01:59:30.000Z");
	assert.equal(result.hits[0].lang, "zh");
	assert.equal(result.hits[0].important, true);
	assert.deepEqual(err, []);
	await main(args);
	assert.deepEqual(err, ["[info] showing 1/2 (wscn=1, wscn-us=1)"]);
	const filtered = await wire({ source: "wscn-us", filter: "期货", num: 1 });
	assert.equal(filtered.hits[0].title, "指数期货走高");
	assert.ok(!("total" in filtered));
	assert.deepEqual(requests, [{ channel: "global-channel", limit: "40" }, { channel: "us-stock-channel", limit: "40" }]);
});
