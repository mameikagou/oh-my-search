import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { FETCH_SPEC, parseArgs, SEARCH_SPEC } from "../packages/cli/src/cli-args.mjs";
import { createStore } from "../packages/core/src/cache.mjs";
import { classifyProviderFailureDetail, clearProviderHealth, providerCooldown, providerKeyId, recordProviderFailure } from "../packages/core/src/health.mjs";
import { BOT_USER_AGENT, normalizeDateTag, normalizeTimestamp, USER_AGENT, userAgentFor } from "../packages/core/src/http.mjs";
import { fetchPage } from "../packages/core/src/index.mjs";
import { searchBaidu } from "../packages/core/src/providers/baidu.mjs";
import { buildDeepseekQuery, searchDeepseek } from "../packages/core/src/providers/deepseek.mjs";
import { GOOGLE_NEWS_ARTICLE } from "../packages/core/src/providers/google-news.mjs";
import { fetchKeenable } from "../packages/core/src/providers/keenable.mjs";
import { fetchParallel, searchParallel } from "../packages/core/src/providers/parallel.mjs";
import { fetchTavily } from "../packages/core/src/providers/tavily.mjs";
import { searchWikipedia } from "../packages/core/src/providers/wikipedia.mjs";
import { wire, wireStore } from "../packages/core/src/wire.mjs";

const NOW = Date.parse("2026-12-24T00:00:00Z");

test.beforeEach((t) => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oms-055-"));
	process.env.OMS_CACHE_DIR = dir;
	process.env.OMS_CONFIG = path.join(dir, "config.json");
	process.env.OMS_NO_UPDATE_CHECK = "1";
	delete process.env.OMS_NO_CACHE;
	for (const id of ["keenable", "parallel", "anysearch", "jina", "tavily", "deepseek"]) clearProviderHealth(id);
	wireStore.clearMemory();
	t.mock.method(Date, "now", () => NOW);
	t.after(() => {
		fs.rmSync(dir, { recursive: true, force: true });
	});
});

test("remote reader target-site 401/402 errors never trip provider quota cooldowns", async (t) => {
	const config = { keys: { parallel: "pk-test", keenable: "kn-test", tavily: "tv-test" } };
	const store = createStore({ namespace: "v055-target-err", dir: path.join(process.env.OMS_CACHE_DIR, "p1") });

	t.mock.method(globalThis, "fetch", async (url) => {
		const u = String(url);
		if (u.startsWith("https://example.com/")) {
			return new Response("login required", { status: 403, headers: { "content-type": "text/html" } });
		}
		if (u === "https://api.keenable.ai/v1/fetch") {
			return Response.json({ results: [{ url: "https://example.com/paywall", error: "Target returned HTTP 401 Unauthorized" }] });
		}
		if (u === "https://api.parallel.ai/v1/extract") {
			return Response.json({ results: [], errors: [{ error_type: "http_error", http_status_code: 402, content: "http_error" }] });
		}
		if (u === "https://api.anysearch.com/v1/extract") {
			return Response.json({ code: 0, data: { content: "" } });
		}
		if (u.startsWith("https://r.jina.ai/")) {
			return new Response("blocked", { status: 403 });
		}
		if (u === "https://api.tavily.com/extract") {
			return Response.json({ results: [], failed_results: [{ url: "https://example.com/paywall", error: "HTTP 401 Unauthorized" }] });
		}
		throw new Error(`unexpected url: ${u}`);
	});

	await assert.rejects(
		() => fetchPage("https://example.com/paywall", { config, store }),
		/All fetch providers failed/,
	);

	// None of the three keyed providers should have entered quota cooldown.
	for (const id of ["keenable", "parallel", "tavily"]) {
		assert.equal(providerCooldown(id, NOW, providerKeyId(id, config)), null, `${id} must not cool down on target-site 401/402`);
	}

	// Direct unit checks on error tagging & classifier.
	await assert.rejects(
		() => fetchParallel("https://example.com/paywall", { config }),
		(err) => err.targetError === true && err.status === 402 && classifyProviderFailureDetail(err) === null,
	);
	await assert.rejects(
		() => fetchKeenable("https://example.com/paywall", { config }),
		(err) => err.targetError === true && classifyProviderFailureDetail(err) === null,
	);
	await assert.rejects(
		() => fetchTavily("https://example.com/paywall", { config }),
		(err) => err.targetError === true && classifyProviderFailureDetail(err) === null,
	);

	// True provider-level HTTP 401 on Parallel API still triggers quota cooldown.
	t.mock.method(globalThis, "fetch", async (url) => {
		if (String(url) === "https://api.parallel.ai/v1/extract") {
			return new Response("Unauthorized", { status: 401 });
		}
		throw new Error(`unexpected url: ${url}`);
	});
	await assert.rejects(() => fetchPage("https://example.com/paywall", { provider: "parallel", config, store }));
	const cd = providerCooldown("parallel", NOW, providerKeyId("parallel", config));
	assert.equal(cd?.kind, "quota");
});

test("local 404 is not confirmed as not-found when remote reader hits target 401/402/503 or timeout", async (t) => {
	const config = { keys: { parallel: "pk-test" } };
	const store = createStore({ namespace: "v055-404-transient", dir: path.join(process.env.OMS_CACHE_DIR, "p2") });
	const seen = [];

	t.mock.method(globalThis, "fetch", async (url) => {
		const u = String(url);
		seen.push(u);
		if (u === "https://example.com/fake404") {
			return new Response("<html><title>Not Found</title><body>404</body></html>", { status: 404, headers: { "content-type": "text/html" } });
		}
		if (u === "https://api.keenable.ai/v1/fetch/public") {
			return Response.json({ results: [{ url: u, error: "Request timed out fetching origin" }] });
		}
		if (u === "https://api.parallel.ai/v1/extract") {
			return Response.json({ results: [], errors: [{ error_type: "http_error", http_status_code: 503 }] });
		}
		if (u === "https://api.anysearch.com/v1/extract") {
			return Response.json({
				code: 0,
				data: { title: "Recovered Page", url: "https://example.com/fake404", content: "Real article content recovered after transient failures. ".repeat(5) },
			});
		}
		throw new Error(`unexpected url: ${u}`);
	});

	const res = await fetchPage("https://example.com/fake404", { config, store });
	assert.equal(res.source, "anysearch");
	assert.equal(seen.length, 4);
});

test("userAgentFor uses compliant BOT_USER_AGENT for all 12 Wikimedia domains and wikipedia search", async (t) => {
	assert.match(BOT_USER_AGENT, /^oh-my-search\/\d+\.\d+\.\d+ \(https:\/\/github\.com\/mameikagou\/oh-my-search\)$/);
	for (const url of [
		"https://en.wikipedia.org/wiki/Python",
		"https://zh.m.wikipedia.org/wiki/Python",
		"https://en.wiktionary.org/wiki/ephemeral",
		"https://en.wikisource.org/wiki/Main_Page",
		"https://en.wikibooks.org/wiki/Main_Page",
		"https://en.wikiquote.org/wiki/Main_Page",
		"https://en.wikiversity.org/wiki/Main_Page",
		"https://en.wikivoyage.org/wiki/Main_Page",
		"https://en.wikinews.org/wiki/Main_Page",
		"https://commons.wikimedia.org/wiki/Main_Page",
		"https://www.wikidata.org/wiki/Q42",
		"https://www.mediawiki.org/wiki/API",
		"https://w.wiki/abc",
	]) {
		assert.equal(userAgentFor(url), BOT_USER_AGENT, `expected BOT_USER_AGENT for ${url}`);
	}
	for (const url of ["https://example.com/wiki/Python", "https://notwikipedia.org/wiki/Python", "https://evil-w.wiki.example.com/"]) {
		assert.equal(userAgentFor(url), USER_AGENT, `expected USER_AGENT for ${url}`);
	}

	const captured = new Map();
	t.mock.method(globalThis, "fetch", async (url, init) => {
		const u = String(url);
		captured.set(u, init?.headers?.["user-agent"] || "");
		if (u.includes("/w/api.php")) {
			return Response.json({ query: { search: [{ title: "Python", snippet: "Language", timestamp: "2026-12-20T00:00:00Z" }] } });
		}
		return new Response(
			`<html><head><title>Article</title></head><body><article>${"Readable encyclopedia prose paragraph. ".repeat(10)}</article></body></html>`,
			{ status: 200, headers: { "content-type": "text/html; charset=utf-8" } },
		);
	});

	const store = createStore({ namespace: "v055-wiki-ua", dir: path.join(process.env.OMS_CACHE_DIR, "p3") });
	await fetchPage("https://en.wikipedia.org/wiki/Python", { provider: "local", store });
	await fetchPage("https://example.com/post", { provider: "local", store });
	await searchWikipedia("Python", { num: 3 });

	assert.equal(captured.get("https://en.wikipedia.org/wiki/Python"), BOT_USER_AGENT);
	assert.equal(captured.get("https://example.com/post"), USER_AGENT);
	const wikiApiUrl = [...captured.keys()].find((u) => u.includes("en.wikipedia.org/w/api.php"));
	assert.equal(captured.get(wikiApiUrl), BOT_USER_AGENT);
});

test("Google News /read/<token> URLs (https with query or trailing slash) trigger publisher resolution; plain http stays skipped", async (t) => {
	assert.ok(GOOGLE_NEWS_ARTICLE.test("https://news.google.com/read/CBMiTestToken123"));
	assert.ok(GOOGLE_NEWS_ARTICLE.test("https://news.google.com/read/CBMiTestToken123?hl=en-US&gl=US&ceid=US%3Aen"));
	assert.ok(GOOGLE_NEWS_ARTICLE.test("https://news.google.com/read/CBMiTestToken123/"));
	assert.ok(GOOGLE_NEWS_ARTICLE.test("https://news.google.com/rss/read/CBMiTestToken123"));
	assert.ok(GOOGLE_NEWS_ARTICLE.test("https://news.google.com/rss/articles/CBMiTestToken123?oc=5"));
	assert.ok(!GOOGLE_NEWS_ARTICLE.test("http://news.google.com/read/CBMiTestToken123"));
	assert.ok(!GOOGLE_NEWS_ARTICLE.test("https://news.google.com/home"));
	assert.ok(!GOOGLE_NEWS_ARTICLE.test("https://news.google.com/topics/CAAqTest"));
	assert.ok(!GOOGLE_NEWS_ARTICLE.test("https://news.google.com/search?q=nvidia"));

	const store = createStore({ namespace: "v055-gnews-read", dir: path.join(process.env.OMS_CACHE_DIR, "p4") });
	t.mock.method(globalThis, "fetch", async (url) => {
		const u = String(url);
		if (u.startsWith("https://news.google.com/read/CBMiTestToken123")) {
			return new Response('<c-wiz data-n-a-id="art1" data-n-a-ts="1766530000" data-n-a-sg="sig1"></c-wiz>', { status: 200 });
		}
		if (u === "https://news.google.com/_/DotsSplashUi/data/batchexecute") {
			const payload = JSON.stringify([["wrb.fr", "Fbv4je", JSON.stringify(["garturlres", "https://publisher.example/story"])]]);
			return new Response(`)]}'\n\n${payload}`, { status: 200 });
		}
		if (u === "https://publisher.example/story") {
			return new Response(
				`<html><head><title>Decoded Story</title></head><body><article>${"Full resolved news article body text. ".repeat(10)}</article></body></html>`,
				{ status: 200, headers: { "content-type": "text/html" } },
			);
		}
		throw new Error(`unexpected url: ${u}`);
	});

	const res = await fetchPage("https://news.google.com/read/CBMiTestToken123?hl=en-US", { store });
	assert.equal(res.finalUrl, "https://publisher.example/story");
	assert.equal(res.title, "Decoded Story");
});

test("wire --ticker matches dot/hyphen class tickers bidirectionally on row.ticker, title and symbols", async (t) => {
	const ts = NOW - 5 * 60_000;
	t.mock.method(globalThis, "fetch", async (url) => {
		const u = String(url);
		if (u.includes("treeofalpha")) {
			return Response.json([
				{ title: "Berkshire raises stake in energy producer", time: ts, source: "Reuters", mainStock: "BRK-B", url: "https://example.com/1" },
				{ title: "Berkshire Hathaway (BRK.B) announces new buyback", time: ts - 1000, source: "CNBC", url: "https://example.com/2" },
				{ title: "Berkshire unit files quarterly report", time: ts - 2000, source: "SEC", mainStock: "BRK.B", url: "https://example.com/3" },
				{ title: "Berkshire Hathaway (BRK-B) outlook upgraded", time: ts - 3000, source: "Bloomberg", url: "https://example.com/4" },
				{ title: "Unrelated macro headline", time: ts - 4000, source: "Reuters", mainStock: "AAPL", url: "https://example.com/5" },
			]);
		}
		throw new Error(`unexpected url: ${u}`);
	});

	const dotRes = await wire({ source: "treeofalpha", ticker: "BRK.B", noCache: true, config: { keys: {} } });
	assert.equal(dotRes.hits.length, 4);
	assert.ok(dotRes.hits.every((h) => h.ticker === "BRK.B"));

	const hyphenRes = await wire({ source: "treeofalpha", ticker: "BRK-B", noCache: true, config: { keys: {} } });
	assert.equal(hyphenRes.hits.length, 4);
	assert.ok(hyphenRes.hits.every((h) => h.ticker === "BRK-B"));
});

test("fetchPage preserves explicitWarnings on cache hits", async (t) => {
	const store = createStore({ namespace: "v055-warnings", dir: path.join(process.env.OMS_CACHE_DIR, "p5") });
	let calls = 0;
	t.mock.method(globalThis, "fetch", async (url) => {
		if (String(url) === "https://api.keenable.ai/v1/fetch/public") {
			calls++;
			return Response.json({
				results: [{
					title: "Cached Doc",
					url: "https://example.com/doc",
					content: "Important documentation body. ".repeat(30),
				}],
			});
		}
		throw new Error(`unexpected url: ${url}`);
	});

	const disabledConfig = { keys: {}, disabledProviders: ["keenable"] };
	const cold = await fetchPage("https://example.com/doc", { provider: "keenable", config: disabledConfig, store });
	assert.equal(cold.cached, false);
	assert.ok(cold.warnings?.some((w) => w.includes("keenable is disabled in config")));

	const warm = await fetchPage("https://example.com/doc", { provider: "keenable", config: disabledConfig, store });
	assert.equal(warm.cached, true);
	assert.equal(calls, 1);
	assert.ok(warm.warnings?.some((w) => w.includes("keenable is disabled in config")));

	// Cooldown warning also preserved on cache hit.
	const keyedConfig = { keys: { tavily: "tv-key" }, disabledProviders: [] };
	recordProviderFailure("tavily", new Error("HTTP 402"), NOW, providerKeyId("tavily", keyedConfig));
	const tvStore = createStore({ namespace: "v055-warn-cd", dir: path.join(process.env.OMS_CACHE_DIR, "p6") });
	tvStore.set("https://example.com/tv|tavily|md", {
		title: "TV",
		finalUrl: "https://example.com/tv",
		content: "Cached tavily document body.",
		source: "tavily",
		extraction: "full",
		upstreamTruncated: false,
	});
	const cooledWarm = await fetchPage("https://example.com/tv", { provider: "tavily", config: keyedConfig, store: tvStore });
	assert.equal(cooledWarm.cached, true);
	assert.ok(cooledWarm.warnings?.some((w) => w.includes("cooling down")));
});

test("normalizeTimestamp and normalizeDateTag handle numeric timestamp strings and stay TZ-deterministic", () => {
	assert.equal(normalizeTimestamp("1764697792"), "2025-12-02T17:49:52.000Z");
	assert.equal(normalizeTimestamp("1764697792000"), "2025-12-02T17:49:52.000Z");
	assert.equal(normalizeDateTag("1764697792"), "2025-12-02");
	assert.equal(normalizeDateTag("1764697792000"), "2025-12-02");

	// Short numbers / compact YYYYMMDD must never parse as 1970 Unix timestamps.
	assert.equal(normalizeTimestamp("2026"), "");
	assert.equal(normalizeDateTag("2026"), "");
	assert.equal(normalizeTimestamp("20261224"), "");
	assert.equal(normalizeDateTag("20261224"), "");

	// Non-ISO datetimes without a timezone must not fall back to local machine timezone.
	assert.equal(normalizeTimestamp("Dec 24, 2026 10:30:00"), "");
	assert.equal(normalizeTimestamp("2026/12/24 10:30:00"), "");
	assert.equal(normalizeTimestamp("2026-12-24 10:30:00"), "2026-12-24");

	// Explicit timezones still parse to exact UTC ISO timestamps.
	assert.equal(normalizeTimestamp("Wed, 24 Dec 2026 02:15:00 GMT"), "2026-12-24T02:15:00.000Z");
	assert.equal(normalizeTimestamp("Wed, 24 Dec 2026 02:15:00 EST"), "2026-12-24T07:15:00.000Z");
	assert.equal(normalizeTimestamp("2026-12-15T10:04:05-05:00"), "2026-12-15T15:04:05.000Z");
	assert.equal(normalizeTimestamp("Wed, 24 Dec 2026 10:15:00 +0800"), "2026-12-24T02:15:00.000Z");
});

test("Parallel REST sets redirect: error; CLI catches --providers and empty strict short flags; deepseek/baidu honor opts.now", async (t) => {
	// 1. Parallel REST redirect: "error"
	const redirects = [];
	t.mock.method(globalThis, "fetch", async (url, init) => {
		const u = String(url);
		redirects.push({ url: u, redirect: init?.redirect });
		if (u === "https://api.parallel.ai/v1/search") {
			return Response.json({ results: [{ title: "T", url: "https://example.com/1", excerpts: ["hello"] }] });
		}
		if (u === "https://api.parallel.ai/v1/extract") {
			return Response.json({ results: [{ title: "T", url: "https://example.com/1", full_content: "body" }] });
		}
		if (u === "https://api.deepseek.com/v1/tools/search") {
			return Response.json({ results: [], _body: JSON.parse(init.body) });
		}
		if (u === "https://qianfan.baidubce.com/v2/ai_search/web_search") {
			return Response.json({ references: [] });
		}
		throw new Error(`unexpected url: ${u}`);
	});

	const pCfg = { keys: { parallel: "pk-test" } };
	await searchParallel("hello", { config: pCfg });
	await fetchParallel("https://example.com/1", { config: pCfg });
	assert.deepEqual(redirects, [
		{ url: "https://api.parallel.ai/v1/search", redirect: "error" },
		{ url: "https://api.parallel.ai/v1/extract", redirect: "error" },
	]);

	// 2. CLI --providers fail-fast without breaking technical queries + strict short empty value
	for (const argv of [
		["foo", "--providers", "keenable,parallel"],
		["foo", "--providers=exa"],
		["foo", "--providers", "auto"],
	]) {
		const r = parseArgs(argv, SEARCH_SPEC);
		assert.match(r.error || "", /Unknown option: --providers.*use -p \/ --provider/);
	}
	for (const argv of [
		["terraform", "--providers", "aws"],
		["oauth", "--providers", "google"],
	]) {
		const r = parseArgs(argv, SEARCH_SPEC);
		assert.equal(r.error, null);
		assert.deepEqual(r.pos, argv);
	}
	assert.match(parseArgs(["https://example.com", "-p", ""], FETCH_SPEC).error || "", /Missing value for -p/);
	assert.match(parseArgs(["https://example.com", "-p", "   "], FETCH_SPEC).error || "", /Missing value for -p/);

	// 3. deepseek & baidu honor injected opts.now
	const fixedNow = Date.parse("2025-03-10T17:00:00Z"); // 2025-03-11 01:00 CST (+08:00)
	assert.equal(buildDeepseekQuery("ai", { recency: "week", now: fixedNow }), "ai after:2025-03-03");

	let dsPayload = null;
	let bdPayload = null;
	t.mock.method(globalThis, "fetch", async (url, init) => {
		if (String(url).includes("deepseek")) {
			dsPayload = JSON.parse(init.body);
			return Response.json({ results: [] });
		}
		if (String(url).includes("baidubce")) {
			bdPayload = JSON.parse(init.body);
			return Response.json({ references: [] });
		}
		throw new Error(`unexpected url: ${url}`);
	});

	await searchDeepseek("ai", { config: { keys: { deepseek: "ds-key" } }, recency: "day", now: fixedNow });
	assert.equal(dsPayload.query, "ai after:2025-03-09");

	await searchBaidu("ai", { config: { keys: { baidu: "bd-key" } }, recency: "day", now: fixedNow });
	assert.deepEqual(bdPayload.search_filter.range.page_time, { gte: "2025-03-10", lte: "2025-03-11" });
});
