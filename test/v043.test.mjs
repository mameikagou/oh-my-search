import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "oms-v043-"));
process.env.OMS_CACHE_DIR = TMP;
process.env.OMS_NO_UPDATE_CHECK = "1";
for (const k of ["OMS_NO_CACHE", "FREE_WEB_NO_CACHE"]) delete process.env[k];

const core = await import("../packages/core/src/index.mjs");
const { createStore } = await import("../packages/core/src/cache.mjs");
const { normalizeTimestamp } = await import("../packages/core/src/http.mjs");
const { acceptLanguageFor, detectLocaleRedirect } = await import("../packages/core/src/locale.mjs");
const { recencyBucket } = await import("../packages/core/src/merge.mjs");
const { formatCrawledTag, formatDateTag } = await import("../packages/core/src/agent-tools.mjs");
const { fetchJina, parseJinaReaderBody } = await import("../packages/core/src/providers/jina.mjs");
const { fetchParallel, PARALLEL_MIN_MAX_AGE_SECONDS } = await import("../packages/core/src/providers/parallel.mjs");
const { searchKeenable } = await import("../packages/core/src/providers/keenable.mjs");

const BASE_CONFIG = Object.freeze({ keys: {}, github: { useGhCli: false }, clientName: "oms-test", rank: {} });
const freshStore = () => createStore({ dir: fs.mkdtempSync(path.join(TMP, "store-")) });
const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
const html = (body) => new Response(body, { status: 200, headers: { "content-type": "text/html; charset=utf-8" } });
const header = (init, name) => new Headers(init?.headers || {}).get(name);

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
		hosts: () => calls.map((c) => new URL(c.url).hostname),
		restore: () => {
			globalThis.fetch = original;
		},
	};
}

const CSR_SHELL = '<html><head><title>Shop</title></head><body><div id="app"></div><script src="/app.js"></script></body></html>';
const LIVE_TEXT = "Flash sale live now. Pure 2.0 all-weather. Countdown 22:00:00. ".repeat(8);
const SNAPSHOT_TEXT = "Yesterday's flash sale snapshot: ¥299. ".repeat(10);
const jinaBody = (url, extra = "") => `Title: Shop\nURL Source: ${url}\n${extra}\nMarkdown Content:\n${LIVE_TEXT}`;
const keenableFetch = (url, content = SNAPSHOT_TEXT) => json({ results: [{ url, title: "Shop", content, truncated: false }] });

// ---------- 1. --no-cache reaches upstream ----------

test("Jina Reader: Final URL and Published Time are parsed; x-no-cache only on request", async () => {
	const parsed = parseJinaReaderBody(
		`Title: BMAI\nURL Source: https://www.bmai.com/\nFinal URL: https://www.bmai.com/en/\nPublished Time: 2026-12-02T16:10:00+08:00\nMarkdown Content:\n${LIVE_TEXT}`,
		"https://www.bmai.com/",
	);
	assert.equal(parsed.finalUrl, "https://www.bmai.com/en/");
	// v0.4.6: Jina's "Published Time" is the page's Last-Modified, so it is an update time, not a publish date.
	assert.equal(parsed.updatedAt, "2026-12-02T08:10:00.000Z");
	assert.equal(parsed.publishedAt, undefined);
	const plain = parseJinaReaderBody(jinaBody("https://a.example/x"), "https://a.example/x");
	assert.equal(plain.finalUrl, "https://a.example/x", "falls back to URL Source");
	assert.equal(plain.publishedAt, undefined);

	const mock = installFetch([[/r\.jina\.ai/, (u) => new Response(jinaBody(u.slice("https://r.jina.ai/".length)))]]);
	try {
		await fetchJina("https://a.example/x", { config: BASE_CONFIG });
		await fetchJina("https://a.example/x", { config: BASE_CONFIG, noCache: true });
		assert.equal(header(mock.calls[0].init, "x-no-cache"), null);
		assert.equal(header(mock.calls[1].init, "x-no-cache"), "true");
	} finally {
		mock.restore();
	}
});

test("Parallel keyed Extract API gets fetch_policy (max_age 600, no cache fallback) only with noCache", async () => {
	const bodies = [];
	const mock = installFetch([[/parallel\.ai/, (_u, init) => {
		bodies.push(JSON.parse(init.body));
		return json({ results: [{ url: "https://a.example/x", title: "x", full_content: LIVE_TEXT }] });
	}]]);
	try {
		const config = { ...BASE_CONFIG, keys: { parallel: "pk-test" } };
		await fetchParallel("https://a.example/x", { config });
		await fetchParallel("https://a.example/x", { config, noCache: true });
		assert.equal(bodies[0].advanced_settings.fetch_policy, undefined);
		assert.deepEqual(bodies[1].advanced_settings.fetch_policy, { max_age_seconds: 600, disable_cache_fallback: true });
		assert.equal(PARALLEL_MIN_MAX_AGE_SECONDS, 600, "API floor; 0 would be rejected with 422");
	} finally {
		mock.restore();
	}
});

function shopRoutes({ jinaOk = true, keenableUrl } = {}) {
	return [
		[/^https:\/\/shop\.example\//, () => html(CSR_SHELL)],
		[/r\.jina\.ai/, (u) => (jinaOk ? new Response(jinaBody(u.slice("https://r.jina.ai/".length))) : new Response("down", { status: 503 }))],
		[/api\.keenable\.ai/, (u, init) => keenableFetch(keenableUrl || JSON.parse(init.body).urls[0])],
	];
}

test("auto chain: without --no-cache keenable precedes jina; with it, jina comes right after local and gets x-no-cache", async () => {
	let mock = installFetch(shopRoutes());
	try {
		const res = await core.fetchPage("https://shop.example/goods_seckill", { config: BASE_CONFIG, store: freshStore() });
		assert.equal(res.source, "keenable");
		assert.deepEqual(mock.hosts(), ["shop.example", "api.keenable.ai"]);
		assert.equal(res.warnings, undefined, "no warning when freshness was not requested");
	} finally {
		mock.restore();
	}

	mock = installFetch(shopRoutes());
	try {
		const store = freshStore();
		const res = await core.fetchPage("https://shop.example/goods_seckill", { config: BASE_CONFIG, store, noCache: true });
		assert.equal(res.source, "jina");
		assert.match(res.content, /Countdown 22:00:00/);
		assert.deepEqual(mock.hosts(), ["shop.example", "r.jina.ai"]);
		assert.equal(header(mock.calls[1].init, "x-no-cache"), "true");
		assert.equal(res.warnings, undefined, "jina honored no-cache");
		// the live copy refreshed the local cache
		const again = await core.fetchPage("https://shop.example/goods_seckill", { config: BASE_CONFIG, store });
		assert.equal(again.cached, true);
		assert.equal(again.source, "jina");
	} finally {
		mock.restore();
	}

	// objective + no-cache: live full text from jina, answered by the local extractor (not a remote snapshot excerpt)
	mock = installFetch(shopRoutes());
	try {
		const res = await core.fetchPage("https://shop.example/goods_seckill", {
			config: BASE_CONFIG, store: freshStore(), noCache: true, objective: "countdown",
		});
		assert.equal(res.source, "jina");
		assert.equal(res.objectiveSource, "local-bm25");
		assert.deepEqual(mock.hosts(), ["shop.example", "r.jina.ai"]);
	} finally {
		mock.restore();
	}
});

test("--no-cache answered by a reader that cannot honor it carries a warning", async () => {
	const mock = installFetch(shopRoutes({ jinaOk: false }));
	try {
		const res = await core.fetchPage("https://shop.example/goods_seckill", { config: BASE_CONFIG, store: freshStore(), noCache: true });
		assert.equal(res.source, "keenable");
		assert.equal(res.warnings.length, 1);
		assert.match(res.warnings[0], /no-cache could not be forwarded to keenable; it may have served its own cached snapshot/);
		assert.match(core.formatFetchedPageForTool(res), /^Warning: no-cache could not be forwarded/m);
	} finally {
		mock.restore();
	}
});

test("OMS_NO_CACHE=1 alone disables the local cache but does not reorder readers", async () => {
	process.env.OMS_NO_CACHE = "1";
	const mock = installFetch(shopRoutes());
	try {
		const res = await core.fetchPage("https://shop.example/goods_seckill", { config: BASE_CONFIG, store: freshStore() });
		assert.equal(res.source, "keenable");
		assert.equal(res.warnings, undefined);
	} finally {
		delete process.env.OMS_NO_CACHE;
		mock.restore();
	}
});

// ---------- 3. geo-routed locale redirects ----------

test("detectLocaleRedirect only fires for `/<locale>` + the requested path on the same host", () => {
	assert.deepEqual(detectLocaleRedirect("https://www.bmai.com/", "https://www.bmai.com/en/"), { from: "/", to: "/en/", locale: "en" });
	assert.equal(detectLocaleRedirect("https://bmai.com/about", "https://www.bmai.com/en-us/about")?.to, "/en-us/about");
	assert.equal(detectLocaleRedirect("https://a.com/", "https://a.com/global/")?.locale, "global");
	assert.equal(detectLocaleRedirect("https://a.com/en/", "https://a.com/en/"), null, "already localized");
	assert.equal(detectLocaleRedirect("https://a.com/zh/x", "https://a.com/en/zh/x"), null, "requested path already had a locale");
	assert.equal(detectLocaleRedirect("https://a.com/docs", "https://a.com/en/"), null, "different page, not a locale copy");
	assert.equal(detectLocaleRedirect("https://a.com/x", "https://a.com/go/x/y"), null);
	assert.equal(detectLocaleRedirect("https://a.com/", "https://b.com/en/"), null, "other host");
	assert.equal(detectLocaleRedirect("https://a.com/", "https://a.com/"), null);
});

test("remote reader geo-redirected to /en/ → single answer with a header warning (also on cached views)", async () => {
	const mock = installFetch(shopRoutes({ keenableUrl: "https://shop.example/en/" }));
	try {
		const store = freshStore();
		const res = await core.fetchPage("https://shop.example/", { config: BASE_CONFIG, store });
		assert.equal(res.source, "keenable");
		assert.deepEqual(mock.hosts(), ["shop.example", "api.keenable.ai"], "no extra readers tried (they are geo-routed too)");
		assert.deepEqual(res.warnings, [
			"redirected to locale path (/ -> /en/) by remote reader keenable (geo-routed; try a subpage URL or provider=local)",
		]);
		assert.match(core.formatFetchedPageForTool(res), /^Warning: redirected to locale path \(\/ -> \/en\/\)/m);
		const cached = await core.fetchPage("https://shop.example/", { config: BASE_CONFIG, store });
		assert.equal(cached.cached, true);
		assert.equal(cached.warnings?.length, 1);
	} finally {
		mock.restore();
	}
});

test("local fetch Accept-Language follows ccTLD, then LC_ALL/LC_MESSAGES/LANG, else English", async () => {
	assert.equal(acceptLanguageFor("https://www.example.cn/", {}), "zh-CN,zh;q=0.9,en;q=0.8");
	assert.equal(acceptLanguageFor("https://shop.com.cn/", { LANG: "en_US.UTF-8" }), "zh-CN,zh;q=0.9,en;q=0.8");
	assert.equal(acceptLanguageFor("https://a.com.tw/", {}), "zh-TW,zh;q=0.9,en;q=0.8");
	assert.equal(acceptLanguageFor("https://a.com/", { LANG: "zh_CN.UTF-8" }), "zh-CN,zh;q=0.9,en;q=0.8");
	assert.equal(acceptLanguageFor("https://a.com/", { LC_ALL: "zh_TW.UTF-8", LANG: "en_US.UTF-8" }), "zh-TW,zh;q=0.9,en;q=0.8");
	assert.equal(acceptLanguageFor("https://a.com/", { LC_ALL: "C.UTF-8", LANG: "zh_CN.UTF-8" }), "en-US,en;q=0.9", "LC_ALL wins");
	assert.equal(acceptLanguageFor("https://a.com/", {}), "en-US,en;q=0.9");
	assert.equal(acceptLanguageFor("https://cnn.com/", {}), "en-US,en;q=0.9", "only the .cn TLD, not 'cn' in a name");

	const mock = installFetch([[/^https:\/\/news\.example\.cn\//, () => html(`<html><head><title>新闻</title></head><body><article><h1>新闻</h1><p>${"正文内容很长。".repeat(60)}</p></article></body></html>`)]]);
	try {
		const res = await core.fetchPage("https://news.example.cn/a", { config: BASE_CONFIG, store: freshStore() });
		assert.equal(res.source, "local");
		assert.equal(header(mock.calls[0].init, "accept-language"), "zh-CN,zh;q=0.9,en;q=0.8");
	} finally {
		mock.restore();
	}
});

// ---------- 2. crawl time on search hits ----------

test("normalizeTimestamp keeps the time of day; keenable crawl time stays a full UTC timestamp", async () => {
	assert.equal(normalizeTimestamp("2026-12-02T17:49:52Z"), "2026-12-02T17:49:52.000Z");
	assert.equal(normalizeTimestamp("2026-12-02"), "2026-12-02");
	assert.equal(normalizeTimestamp(1764697792), "2025-12-02T17:49:52.000Z");
	assert.equal(normalizeTimestamp("not a date"), "");
	const mock = installFetch([[/api\.keenable\.ai/, () => json({ results: [
		{ title: "BMAI", url: "https://www.bmai.com/", snippet: "¥299", acquired_at: "2026-12-02T17:49:52Z" },
	] })]]);
	try {
		const { hits } = await searchKeenable("bmai", { config: BASE_CONFIG, num: 3 });
		assert.equal(hits[0].crawledAt, "2026-12-02T17:49:52.000Z");
		assert.equal(hits[0].publishedAt, "");
		assert.equal(recencyBucket(hits[0], "2026-12-01"), 1, "crawl time never counts as a date for ranking");
	} finally {
		mock.restore();
	}
});

test("formatDateTag falls back to crawl time only without publish/update dates", () => {
	const now = Date.parse("2026-12-02T17:57:52Z"); // 01:57 in Beijing — the crawl was 8 minutes earlier
	assert.equal(formatDateTag({ crawledAt: "2026-12-02T17:49:52.000Z" }, now), " (crawled 8m ago)");
	assert.equal(formatDateTag({ crawledAt: "2026-12-02T03:30:00.000Z" }, now), " (crawled 14h ago)");
	assert.equal(formatDateTag({ crawledAt: "2026-12-02T17:57:30.000Z" }, now), " (crawled just now)");
	assert.equal(formatDateTag({ crawledAt: "2026-11-03T10:00:00.000Z" }, now), " (crawled 2026-11-03)", "older than 48h → date");
	assert.equal(formatDateTag({ crawledAt: "2026-12-02" }, now), " (crawled 2026-12-02)", "date-only → date");
	assert.equal(formatDateTag({ publishedAt: "2026-11-30", crawledAt: "2026-12-02T17:49:52Z" }, now), " (2026-11-30)");
	assert.equal(formatDateTag({ updatedAt: "2026-12-01", crawledAt: "2026-12-02T17:49:52Z" }, now), " (updated 2026-12-01)");
	assert.equal(formatDateTag({ crawledAt: "garbage" }, now), "");
	assert.equal(formatCrawledTag("2026-12-03T10:00:00Z", now), "crawled 2026-12-03", "far-future clock skew → date");
	const out = core.formatSearchResultForTool({
		query: "q", providers: ["keenable"], errors: [],
		hits: [{ title: "BMAI", url: "https://www.bmai.com/", snippet: "¥299", sources: ["keenable"], crawledAt: new Date(Date.now() - 5 * 60000).toISOString() }],
	});
	assert.match(out, /\*\*BMAI\*\* \(crawled 5m ago\)/);
});

// ---------- tool surface ----------

test("fetch_content exposes noCache and forwards it; warnings reach page details", async () => {
	assert.equal(core.FETCH_CONTENT_TOOL.inputSchema.properties.noCache.type, "boolean");
	const seen = [];
	const fake = async (url, opts) => {
		seen.push(opts.noCache);
		return {
			title: "t", finalUrl: url, content: "body", source: "keenable", totalChars: 4, offset: 0, shownChars: 4,
			nextOffset: null, hasMore: false, cached: false, fallbacks: [], warnings: ["w1"],
		};
	};
	const res = await core.runFetchContent({ url: "https://a.example/", noCache: true }, { deps: { fetchPage: fake } });
	await core.runFetchContent({ url: "https://a.example/" }, { deps: { fetchPage: fake } });
	assert.deepEqual(seen, [true, false]);
	assert.match(res.text, /^Warning: w1$/m);
	assert.deepEqual(res.details.pages[0].warnings, ["w1"]);
});

test("X mirror status URLs keep fxtwitter first even with --no-cache", async () => {
	const mock = installFetch([
		[/api\.fxtwitter\.com/, () => json({
			code: 200,
			tweet: {
				id: "1234567890",
				url: "https://x.com/alice/status/1234567890",
				text: "Live post content",
				created_at: "Wed Dec 02 17:50:00 +0000 2026",
				author: { name: "Alice", screen_name: "alice" },
			},
		})],
	]);
	try {
		const res = await core.fetchPage("https://xcancel.com/alice/status/1234567890", {
			config: BASE_CONFIG,
			store: freshStore(),
			noCache: true,
		});
		assert.equal(res.source, "fxtwitter");
		assert.deepEqual(mock.hosts(), ["api.fxtwitter.com"]);
		assert.equal(res.warnings, undefined);
	} finally {
		mock.restore();
	}
});
