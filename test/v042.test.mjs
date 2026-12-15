import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "oms-v042-"));
process.env.OMS_CACHE_DIR = TMP;
process.env.OMS_NO_UPDATE_CHECK = "1";

const core = await import("../packages/core/src/index.mjs");
const { createStore } = await import("../packages/core/src/cache.mjs");
const q = await import("../packages/core/src/query.mjs");
const { applyRecencyCutoff, mergeMultiHits, normalizeLocaleMirrorKey, rankHits, urlLocale } = await import(
	"../packages/core/src/merge.mjs"
);
const { normalizeUrlForDedup, recencyToIsoTimestamp } = await import("../packages/core/src/http.mjs");
const { xSnowflakeTime, xStatusDateFromUrl, FXTWITTER_TIMEOUT_MS, parseFxTwitterResponse } = await import(
	"../packages/core/src/providers/fxtwitter.mjs"
);

const BASE_CONFIG = Object.freeze({ keys: {}, github: { useGhCli: false }, clientName: "oms-test", rank: {} });
const freshStore = () => createStore({ dir: fs.mkdtempSync(path.join(TMP, "store-")) });
const daysAgo = (n) => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);

function installFetch(routes) {
	const calls = [];
	const original = globalThis.fetch;
	globalThis.fetch = async (input, init = {}) => {
		const url = typeof input === "string" ? input : input.url;
		calls.push({ url, init });
		for (const [matcher, handler] of routes) {
			if (typeof matcher === "string" ? url === matcher : matcher.test(url)) return handler(url, init);
		}
		return new Response("not found", { status: 404 });
	};
	return {
		calls,
		restore: () => {
			globalThis.fetch = original;
		},
	};
}
const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });

// Resolves after `ms`, or rejects with the abort reason (like a real fetch would).
function delayedResponse(ms, makeResponse, init) {
	return new Promise((resolve, reject) => {
		const t = setTimeout(() => resolve(makeResponse()), ms);
		init?.signal?.addEventListener("abort", () => {
			clearTimeout(t);
			reject(init.signal.reason ?? new Error("aborted"));
		}, { once: true });
	});
}

// ---------- 1. site:host/path ----------

test("site:host/path keeps the path as host + prefix + query words", () => {
	const p = q.parseSearchQuery("site:x.com/MinakoOikawa");
	assert.deepEqual(p.domains, ["x.com"]);
	assert.equal(p.cleanQuery, "");
	assert.deepEqual(p.pathFilters, [{ host: "x.com", pathPrefix: "/MinakoOikawa" }]);
	assert.equal(q.buildKeywordQuery(p), "MinakoOikawa");
	assert.equal(q.buildKeywordQuery(q.parseSearchQuery("site:x.com/MinakoOikawa Bangkok")), "MinakoOikawa Bangkok");
	assert.equal(q.buildKeywordQuery(q.parseSearchQuery("minakooikawa site:x.com/MinakoOikawa")), "minakooikawa", "no duplicate word");
	assert.deepEqual(q.parseSiteTarget("https://www.example.com/en-us/docs/getting-started/").pathTerms, ["getting started"]);
	assert.deepEqual(q.parseSiteTarget("x.com/i/web/status/2127598572006744189").pathTerms, [], "generic + id segments skipped");
	// bare site: never yields a query made only of operators
	assert.equal(q.buildKeywordQuery(q.parseSearchQuery("site:x.com")), "x.com");
	// github vertical gets no injected owner/repo; the general pool does
	const gh = q.parseSearchQuery("site:github.com/nodejs/node stream bug");
	assert.equal(q.buildKeywordQuery(gh, { skipHosts: ["github.com"], hostFallback: false }), "stream bug");
	assert.equal(q.buildKeywordQuery(gh), "nodejs node stream bug");
	assert.equal(q.buildKeywordQuery(q.parseSearchQuery("site:github.com/o/r"), { skipHosts: ["github.com"], hostFallback: false }), "");
	// -site:host/path excludes only that section, locally
	const ex = q.parseSearchQuery("rust -site:reddit.com/r/rust");
	assert.equal(ex.excludeDomains, undefined);
	assert.deepEqual(ex.excludePathFilters, [{ host: "reddit.com", pathPrefix: "/r/rust" }]);
	assert.equal(q.urlMatchesPathFilter("https://old.reddit.com/r/rust/comments/1", ex.excludePathFilters[0]), true);
	assert.equal(q.urlMatchesPathFilter("https://reddit.com/r/rustlang", ex.excludePathFilters[0]), false, "segment boundary");
});

test("Tavily never receives a site:-only query, and path words reach general engines", async () => {
	const bodies = [];
	const mock = installFetch([[/api\.tavily\.com\/search/, (_u, init) => {
		bodies.push(JSON.parse(init.body));
		return json({ results: [
			{ title: "reply", url: "https://x.com/someone/status/2127598572006744189", content: "r" },
			{ title: "own post", url: "https://x.com/MinakoOikawa/status/2127598572006744190", content: "o" },
		] });
	}]]);
	try {
		const config = { ...BASE_CONFIG, keys: { tavily: "tvly-test" } };
		const res = await core.search("site:x.com/MinakoOikawa", { config, provider: "tavily" });
		assert.equal(bodies[0].query, "MinakoOikawa");
		assert.deepEqual(bodies[0].include_domains, ["x.com"]);
		assert.match(res.hits[0].url, /MinakoOikawa/, "path-prefix match ranks first (tier -1), the other hit is kept");
		assert.equal(res.hits.length, 2);
		assert.equal(res.hits[1].publishedAt, "2026-12-01T03:00:03.093Z", "Snowflake time filled in");
		await core.search("site:x.com", { config, provider: "tavily" });
		assert.equal(bodies[1].query, "x.com");
		assert.doesNotMatch(bodies[1].query, /site:/);
	} finally {
		mock.restore();
	}
});

// ---------- 2. boolean debris ----------

test("dangling uppercase OR/AND are cleaned after stripping site:, lowercase words untouched", () => {
	assert.equal(q.parseSearchQuery("site:lu.ma OR site:luma.com Anthropic Bangkok").cleanQuery, "Anthropic Bangkok");
	assert.equal(q.parseSearchQuery("(site:lu.ma OR site:luma.com) Anthropic").cleanQuery, "Anthropic");
	assert.deepEqual(q.parseSearchQuery("(site:lu.ma OR site:luma.com) Anthropic").domains, ["lu.ma", "luma.com"]);
	assert.equal(q.parseSearchQuery("cats or dogs site:a.com").cleanQuery, "cats or dogs");
	assert.equal(q.parseSearchQuery("Anthropic AND site:a.com").cleanQuery, "Anthropic");
	assert.equal(q.cleanBooleanResidue("(a OR OR b) AND"), "(a OR b)");
	assert.equal(q.cleanBooleanResidue("( OR ) x (OR y)"), "x (y)");
	assert.equal(q.cleanBooleanResidue("ORACLE ANDROID"), "ORACLE ANDROID");
	// no site: directive → the query is passed through verbatim
	assert.equal(q.parseSearchQuery("OR something").cleanQuery, "OR something");
});

test("semantic engines get standalone OR/AND stripped outside quotes", async () => {
	assert.equal(q.stripBooleanOperators('MinakoOikawa "Join us OR" OR Bangkok OR 曼谷 cats or dogs'), 'MinakoOikawa "Join us OR" Bangkok 曼谷 cats or dogs');
	assert.equal(q.stripBooleanOperators("OR"), "OR", "never returns an empty query");
	const sent = [];
	const mock = installFetch([
		[/api\.exa\.ai\/search/, (_u, init) => {
			sent.push(["exa", JSON.parse(init.body).query]);
			return json({ results: [] });
		}],
		[/api\.tavily\.com\/search/, (_u, init) => {
			sent.push(["tavily", JSON.parse(init.body).query]);
			return json({ results: [] });
		}],
	]);
	try {
		const config = { ...BASE_CONFIG, keys: { exa: "exa-test", tavily: "tvly-test" } };
		await core.search('MinakoOikawa "Join us" OR Bangkok', { config, provider: "exa,tavily" }).catch(() => {});
		assert.deepEqual(Object.fromEntries(sent), { exa: 'MinakoOikawa "Join us" Bangkok', tavily: 'MinakoOikawa "Join us" OR Bangkok' });
	} finally {
		mock.restore();
	}
});

// ---------- 3. fxtwitter hedge ----------

const TWEET_URL = "https://x.com/someone/status/2127598572006744189";
const FX_OK = () => json({ code: 200, tweet: { id: "2127598572006744189", text: "hello from fx", author: { name: "S", screen_name: "someone" }, url: TWEET_URL } });
const KN_OK = () => json({ results: [{ url: TWEET_URL, title: "kn title", content: "hello from keenable ".repeat(10), truncated: false }] });

async function hedgeCase({ fxMs, fxOk = true, knMs = 10, knOk = true }) {
	const mock = installFetch([
		[/api\.fxtwitter\.com/, (_u, init) => delayedResponse(fxMs, () => (fxOk ? FX_OK() : new Response("boom", { status: 500 })), init)],
		[/api\.keenable\.ai/, (_u, init) => delayedResponse(knMs, () => (knOk ? KN_OK() : new Response("kn down", { status: 503 })), init)],
		[/r\.jina\.ai/, () => new Response("jina body ".repeat(30), { status: 200 })],
	]);
	try {
		const res = await core.fetchPage(TWEET_URL, { config: BASE_CONFIG, store: freshStore(), hedgeDelayMs: 50 });
		return { res, calls: mock.calls.map((c) => new URL(c.url).hostname) };
	} finally {
		mock.restore();
	}
}

test("fxtwitter hedge: fast success → no extra request; fast failure → next step at once", async () => {
	const fast = await hedgeCase({ fxMs: 5 });
	assert.equal(fast.res.source, "fxtwitter");
	assert.equal(fast.res.publishedAt, "2026-12-01T03:00:03.093Z");
	assert.deepEqual(fast.calls, ["api.fxtwitter.com"]);

	const fail = await hedgeCase({ fxMs: 5, fxOk: false });
	assert.equal(fail.res.source, "keenable");
	assert.match(fail.res.fallbacks[0], /^fxtwitter: HTTP 500/);
	assert.equal(fail.res.fallbacks.length, 1);
});

test("fxtwitter hedge: slow fxtwitter → keenable races; fxtwitter still wins when first; both fail → rest of chain", async () => {
	const slow = await hedgeCase({ fxMs: 400, knMs: 10 });
	assert.equal(slow.res.source, "keenable");
	assert.match(slow.res.fallbacks[0], /no answer within 50ms, keenable answered first/);

	const fxFirst = await hedgeCase({ fxMs: 80, knMs: 300 });
	assert.equal(fxFirst.res.source, "fxtwitter", "richer fxtwitter still used when it answers before keenable");
	assert.deepEqual(fxFirst.calls.sort(), ["api.fxtwitter.com", "api.keenable.ai"]);

	const both = await hedgeCase({ fxMs: 80, fxOk: false, knMs: 60, knOk: false });
	assert.ok(["jina", "parallel", "anysearch"].includes(both.res.source), both.res.source);
	assert.ok(both.res.fallbacks.some((f) => f.startsWith("fxtwitter:")));
	assert.ok(both.res.fallbacks.some((f) => f.startsWith("keenable:")));
});

test("runHedged clears timers, aborts the loser and honors the outer signal", async () => {
	let loserAborted = false;
	const r = await core.runHedged(
		(s) => new Promise((_, rej) => s.addEventListener("abort", () => { loserAborted = true; rej(new Error("x")); })),
		async () => "second",
		10,
	);
	assert.deepEqual(r, { index: 1, value: "second" });
	assert.equal(loserAborted, true);
	const ctrl = new AbortController();
	const p = core.runHedged((s) => new Promise((_, rej) => s.addEventListener("abort", () => rej(new Error("inner")))), async () => "never", 10_000, ctrl.signal);
	ctrl.abort(new Error("user cancelled"));
	await assert.rejects(p, /user cancelled/);
	assert.equal(FXTWITTER_TIMEOUT_MS, 5500);
});

// ---------- 4. recency ----------

test("X Snowflake IDs decode to exact post times", () => {
	assert.equal(xSnowflakeTime("2127598572006744189"), "2026-12-01T03:00:03.093Z");
	assert.equal(xStatusDateFromUrl("https://twitter.com/a/status/1593000000000000000"), "2022-11-16T21:56:11.165Z");
	assert.equal(xSnowflakeTime("12345"), "", "pre-Snowflake ids are not decoded");
	assert.equal(xStatusDateFromUrl("https://example.com/a/status/2127598572006744189"), "");
	const hits = core.postprocessHits([{ title: "t", url: "https://x.com/a/status/2127598572006744189", snippet: "", publishedAt: "2020-01-01" }], {});
	assert.equal(hits[0].publishedAt, "2026-12-01T03:00:03.093Z", "status ID overrides a provider's crawl/index date");
	const parsed = parseFxTwitterResponse({ tweet: { id: "2127598572006744189", text: "hi", author: { screen_name: "a" } } }, "https://x.com/a/status/2127598572006744189");
	assert.equal(parsed.publishedAt, "2026-12-01T03:00:03.093Z");
});

test("stale hits are never lifted above fresh ones by preferHosts or path matches", () => {
	const hits = [
		{ url: "https://fresh.example/a", publishedAt: daysAgo(0) },
		{ url: "https://undated.example/b" },
		{ url: "https://pref.example/old", publishedAt: "2022-11-12" },
		{ url: "https://blog.csdn.net/new", publishedAt: daysAgo(0) },
	];
	const order = rankHits(hits, { recency: "week", preferHosts: ["pref.example"], pathFilters: [{ host: "pref.example", pathPrefix: "/old" }] }).map((h) => new URL(h.url).hostname);
	assert.deepEqual(order, ["fresh.example", "undated.example", "blog.csdn.net", "pref.example"]);
	assert.equal(recencyToIsoTimestamp("day", Date.parse("2026-12-01T12:00:00Z")), "2026-11-30T12:00:00.000Z");
});

test("applyRecencyCutoff drops stale hits when enough fresh ones exist, backfills only near-stale otherwise", () => {
	const fresh = (n) => Array.from({ length: n }, (_, i) => ({ url: `https://f${i}.example/`, publishedAt: daysAgo(0) }));
	const nearStale = { url: "https://near.example/", publishedAt: daysAgo(4) };
	const ancient = { url: "https://old.example/", publishedAt: "2022-11-12" };
	const undated = { url: "https://u.example/" };
	assert.deepEqual(applyRecencyCutoff([...fresh(2), undated, nearStale, ancient], "day", 10).map((h) => h.url), [...fresh(2), undated].map((h) => h.url));
	assert.deepEqual(applyRecencyCutoff([...fresh(1), nearStale, ancient], "day", 10).map((h) => h.url), [fresh(1)[0].url, nearStale.url], "ancient dropped, near-stale backfills");
	const allStale = applyRecencyCutoff([nearStale, ancient], "day", 10);
	assert.deepEqual(allStale.map((h) => h.url), [nearStale.url, ancient.url], "all stale → keep, never 0 results");
	assert.ok(allStale.every((h) => h.recencyBackfilled), "kept stale hits are flagged (v0.4.4)");
	assert.deepEqual(applyRecencyCutoff([...fresh(1), ancient], "day", 1).length, 1);
	const list = [ancient];
	assert.equal(applyRecencyCutoff(list, undefined, 5), list, "no recency → untouched");
});

// ---------- 5. language mirrors ----------

test("language mirrors share one dedup key; normalizeUrlForDedup is unchanged", () => {
	assert.equal(normalizeLocaleMirrorKey("https://www.techflowpost.com/en-US/newsletter/147530/x"), "techflowpost.com/newsletter/147530/x");
	assert.equal(normalizeLocaleMirrorKey("https://techflowpost.com/ja-JP/newsletter/147530/x"), "techflowpost.com/newsletter/147530/x");
	assert.equal(normalizeLocaleMirrorKey("https://gate.com/zh/news/detail/1"), normalizeLocaleMirrorKey("https://gate.com/news/detail/1"));
	assert.equal(normalizeLocaleMirrorKey("https://site.com/en"), "site.com/en", "locale home page is not folded into the root");
	assert.equal(normalizeLocaleMirrorKey("https://site.com/docs/en/x"), "site.com/docs/en/x", "only a leading locale segment");
	assert.equal(urlLocale("https://a.com/zh_CN/x"), "zh-cn");
	assert.equal(normalizeUrlForDedup("https://gate.com/zh/news/detail/1"), "gate.com/zh/news/detail/1");
});

test("mergeMultiHits keeps the mirror matching the query language", () => {
	const sources = [
		{ provider: "a", hits: [{ title: "日本語タイトル", url: "https://techflowpost.com/ja-JP/newsletter/147530/x", snippet: "ja" }] },
		{ provider: "b", hits: [{ title: "English title", url: "https://techflowpost.com/en-US/newsletter/147530/x", snippet: "en" }] },
		{ provider: "c", hits: [{ title: "中文标题", url: "https://techflowpost.com/zh-CN/newsletter/147530/x", snippet: "zh" }] },
		{ provider: "d", hits: [{ title: "Gate news", url: "https://gate.com/news/detail/9", snippet: "root" }, { title: "Gate 新闻", url: "https://gate.com/zh/news/detail/9", snippet: "zh" }] },
	];
	const zh = mergeMultiHits(sources, 10, { preferChinese: true });
	assert.equal(zh.length, 2);
	assert.equal(zh[0].url, "https://techflowpost.com/zh-CN/newsletter/147530/x");
	assert.equal(zh[0].title, "中文标题");
	assert.deepEqual(zh[0].sources, ["a", "b", "c"]);
	assert.equal(zh.find((h) => h.url.includes("gate.com")).url, "https://gate.com/zh/news/detail/9");

	const en = mergeMultiHits(sources, 10, {});
	assert.equal(en[0].url, "https://techflowpost.com/en-US/newsletter/147530/x");
	assert.equal(en[0].snippet, "en");
	assert.equal(en.find((h) => h.url.includes("gate.com")).url, "https://gate.com/news/detail/9", "root kept over /zh for non-Chinese");
});
