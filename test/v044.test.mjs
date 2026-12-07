import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "oms-v044-"));
process.env.OMS_CACHE_DIR = TMP;
process.env.OMS_NO_UPDATE_CHECK = "1";

const core = await import("../packages/core/src/index.mjs");
const { createStore } = await import("../packages/core/src/cache.mjs");
const merge = await import("../packages/core/src/merge.mjs");
const health = await import("../packages/core/src/health.mjs");
const html = await import("../packages/core/src/html.mjs");
const { parseArgs, SEARCH_SPEC, FETCH_SPEC } = await import("../packages/cli/src/cli-args.mjs");
const { resolveCliName, formatTimings } = await import("../packages/cli/src/main.mjs");
const { formatDateTag } = await import("../packages/core/src/agent-tools.mjs");

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BASE_CONFIG = Object.freeze({ keys: {}, github: { useGhCli: false }, clientName: "oms-test", rank: {} });
const freshStore = () => createStore({ dir: fs.mkdtempSync(path.join(TMP, "store-")) });
const daysAgo = (n) => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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
function delayedResponse(ms, makeResponse, init) {
	return new Promise((resolve, reject) => {
		const t = setTimeout(() => resolve(makeResponse()), ms);
		init?.signal?.addEventListener("abort", () => {
			clearTimeout(t);
			reject(init.signal.reason ?? new Error("aborted"));
		}, { once: true });
	});
}
// Runner that resolves after ms with n hits, or rejects; honors the abort signal.
const fakeRunner = (plan) => (name, signal) =>
	new Promise((resolve, reject) => {
		const { ms, hits = 1, fail } = plan[name];
		const t = setTimeout(() => {
			if (fail) reject(new Error(fail));
			else resolve({ provider: name, hits: Array.from({ length: hits }, (_, i) => ({ title: `${name} ${i}`, url: `https://${name}.test/${i}`, snippet: "" })) });
		}, ms);
		signal.addEventListener("abort", () => {
			clearTimeout(t);
			reject(signal.reason ?? new Error("aborted"));
		}, { once: true });
	});

// ---------- 2. Time-based quorum ----------

test("budget defaults are 9000/4000/1200/6500 (single 12000)", () => {
	assert.deepEqual({ ...merge.SEARCH_BUDGET }, { hardTimeoutMs: 9000, softTotalMs: 4000, graceMs: 1200, soloTotalMs: 6500, singleTimeoutMs: 12000 });
});

test("quorum: 2 ok then stragglers are cut at max(softTotal, quorum+grace); timings report every source", async () => {
	const t0 = Date.now();
	const res = await merge.runProvidersWithSoftQuorum(
		["a", "b", "c", "d"],
		fakeRunner({ a: { ms: 20 }, b: { ms: 40 }, c: { ms: 5000 }, d: { ms: 30, fail: "HTTP 500" } }),
		{ hardTimeoutMs: 3000, softTotalMs: 150, softGraceMs: 50, soloTotalMs: 400 },
	);
	const elapsed = Date.now() - t0;
	assert.ok(elapsed >= 140 && elapsed < 1000, `elapsed ${elapsed}`);
	assert.deepEqual(res.fulfilled.map((r) => r.provider).sort(), ["a", "b"]);
	const by = Object.fromEntries(res.timings.map((t) => [t.name, t]));
	assert.equal(by.a.status, "ok");
	assert.equal(by.a.hits, 1);
	assert.equal(by.c.status, "cut");
	assert.equal(by.d.status, "error");
	assert.match(formatTimings(res.timings), /a \d\.\ds ok\(1\)/);
});

test("solo: one ok + several stalled sources returns at soloTotal instead of the hard timeout", async () => {
	const t0 = Date.now();
	const res = await merge.runProvidersWithSoftQuorum(
		["a", "b", "c"],
		fakeRunner({ a: { ms: 20 }, b: { ms: 9000 }, c: { ms: 9000 } }),
		{ hardTimeoutMs: 3000, softTotalMs: 100, softGraceMs: 50, soloTotalMs: 300 },
	);
	const elapsed = Date.now() - t0;
	assert.ok(elapsed >= 280 && elapsed < 1500, `elapsed ${elapsed}`);
	assert.equal(res.fulfilled.length, 1);
	assert.equal(res.timings.filter((t) => t.status === "cut").length, 2);
});

test("empty results do not count toward the quorum", async () => {
	const res = await merge.runProvidersWithSoftQuorum(
		["a", "b", "c"],
		fakeRunner({ a: { ms: 10, hits: 0 }, b: { ms: 20 }, c: { ms: 120 } }),
		{ hardTimeoutMs: 2000, softTotalMs: 50, softGraceMs: 30, soloTotalMs: 1000 },
	);
	assert.deepEqual(res.fulfilled.filter((r) => r.hits.length).map((r) => r.provider).sort(), ["b", "c"]);
	assert.equal(res.timings.find((t) => t.name === "a").status, "empty");
});

// ---------- 2. Provider health breaker ----------

test("health: only 5xx / network failures strike; 2 strikes open a 5-minute breaker keyed by provider id", () => {
	health._resetProviderHealthMemory();
	assert.equal(health.classifyProviderFailure(new Error("HTTP 404: nope")), "");
	assert.equal(health.classifyProviderFailure(new Error("HTTP 400 bad query")), "");
	assert.equal(health.classifyProviderFailure(new Error("HTTP 503: down")), "HTTP 503");
	assert.equal(health.classifyProviderFailure(Object.assign(new Error("fetch failed"), { cause: { code: "ECONNRESET" } })), "network error");
	assert.equal(health.classifyProviderFailure(new DOMException("The operation was aborted due to timeout", "TimeoutError")), "network timeout");

	const now = Date.now();
	assert.equal(health.recordProviderFailure("v2ex", new Error("HTTP 404"), now), false);
	assert.equal(health.providerCooldown("v2ex", now), null);
	assert.equal(health.recordProviderFailure("v2ex", new Error("HTTP 503"), now), false);
	assert.equal(health.recordProviderFailure("v2ex", new Error("HTTP 502"), now + 1000), true);
	const cd = health.providerCooldown("v2ex", now + 2000);
	assert.ok(cd);
	assert.match(health.describeCooldown("v2ex", cd, now + 2000), /^v2ex \(cooling down: .*5m left\)$/);
	assert.equal(health.providerCooldown("v2ex", now + health.HEALTH_COOLDOWN_MS + 5000), null);

	// persisted for the next CLI process
	const file = path.join(TMP, "provider-health.json");
	assert.ok(JSON.parse(fs.readFileSync(file, "utf8")).v2ex);
	health._resetProviderHealthMemory();
	assert.ok(health.providerCooldown("v2ex", now + 2000));

	health.recordProviderSuccess("v2ex");
	assert.equal(health.providerCooldown("v2ex", now + 2000), null);
	health._resetProviderHealthMemory();
	fs.rmSync(file, { force: true });
});

// ---------- 2b. Vertical hedge ----------

const KEENABLE_HITS = () => json({ results: [{ url: "https://www.v2ex.com/t/42", title: "general hit", snippet: "from keenable" }] });
const V2EX_HITS = () => json({ hits: [{ _id: 7, _source: { id: 7, title: "vertical hit", content: "from sov2ex", created: "2026-11-30T00:00:00Z" } }] });
const FAST_BUDGET = { hardTimeoutMs: 2500, softTotalMs: 150, graceMs: 50, soloTotalMs: 300, verticalHedgeMs: 250 };

function resetHealth() {
	health._resetProviderHealthMemory();
	fs.rmSync(path.join(TMP, "provider-health.json"), { force: true });
}

test("vertical hedge: a fast vertical failure falls back to the general pool at once", async () => {
	resetHealth();
	const f = installFetch([
		[/sov2ex\.com/, () => new Response("down", { status: 503 })],
		[/api\.keenable\.ai/, () => KEENABLE_HITS()],
	]);
	try {
		const t0 = Date.now();
		const res = await core.search("site:v2ex.com 某个问题", { config: BASE_CONFIG, budget: FAST_BUDGET });
		const elapsed = Date.now() - t0;
		assert.ok(elapsed < 1500, `elapsed ${elapsed}`);
		assert.equal(res.hits[0].title, "general hit");
		assert.ok(res.errors.some((e) => /v2ex/.test(e)));
		assert.ok(res.timings.some((t) => t.name === "v2ex" && t.status === "error"));
	} finally {
		f.restore();
		resetHealth();
	}
});

test("vertical hedge: a slow vertical starts the general pool after verticalHedgeMs; general wins, vertical is cut", async () => {
	resetHealth();
	const f = installFetch([
		[/sov2ex\.com/, (_u, init) => delayedResponse(5000, V2EX_HITS, init)],
		[/api\.keenable\.ai/, () => KEENABLE_HITS()],
	]);
	try {
		const t0 = Date.now();
		const res = await core.search("site:v2ex.com 某个问题", { config: BASE_CONFIG, budget: FAST_BUDGET });
		const elapsed = Date.now() - t0;
		assert.ok(elapsed >= 240 && elapsed < 2000, `elapsed ${elapsed}`);
		assert.equal(res.hits[0].title, "general hit");
		assert.ok(res.errors.some((e) => /v2ex: slower than the general pool/.test(e)));
		// our own cut never strikes the breaker
		assert.equal(health.providerCooldown("v2ex"), null);
	} finally {
		f.restore();
		resetHealth();
	}
});

test("vertical hedge: a fast vertical with hits is used alone", async () => {
	resetHealth();
	const f = installFetch([[/sov2ex\.com/, () => V2EX_HITS()], [/api\.keenable\.ai/, () => KEENABLE_HITS()]]);
	try {
		const res = await core.search("site:v2ex.com 某个问题", { config: BASE_CONFIG, budget: FAST_BUDGET });
		assert.equal(res.hits[0].title, "vertical hit");
		assert.ok(!f.calls.some((c) => /keenable/.test(c.url)));
	} finally {
		f.restore();
		resetHealth();
	}
});

test("breaker: a cooling exclusive vertical is skipped and reported", async () => {
	resetHealth();
	health.recordProviderFailure("v2ex", new Error("HTTP 503"));
	health.recordProviderFailure("v2ex", new Error("HTTP 503"));
	const f = installFetch([[/sov2ex\.com/, () => V2EX_HITS()], [/api\.keenable\.ai/, () => KEENABLE_HITS()]]);
	try {
		const res = await core.search("site:v2ex.com 某个问题", { config: BASE_CONFIG, budget: FAST_BUDGET, noCache: true });
		assert.ok(!f.calls.some((c) => /sov2ex/.test(c.url)));
		assert.ok(res.skipped?.some((s) => /^v2ex \(cooling down/.test(s)));
		assert.equal(res.hits[0].title, "general hit");
	} finally {
		f.restore();
		resetHealth();
	}
});

// ---------- 1. -p / -r short flags ----------

test("-p / -r are recognized silently only with valid values; otherwise kept as query text with a note", () => {
	const accept = { "--provider": (v) => v.split(",").every((p) => ["exa", "keenable", "auto"].includes(p)) };
	const ok = parseArgs(["-p", "exa", "-r", "week", "rust", "async"], SEARCH_SPEC, { accept });
	assert.equal(ok.flags["--provider"], "exa");
	assert.equal(ok.flags["--recency"], "week");
	assert.deepEqual(ok.pos, ["rust", "async"]);
	assert.deepEqual(ok.notices, []);

	const bad = parseArgs(["mkdir", "-p", "foo"], SEARCH_SPEC, { accept });
	assert.equal(bad.flags["--provider"], undefined);
	assert.deepEqual(bad.pos, ["mkdir", "-p", "foo"]);
	assert.match(bad.notices.join("\n"), /"-p foo" kept as search text/);

	const mixed = parseArgs(["-p", "keenable,bogus", "x"], SEARCH_SPEC, { accept });
	assert.equal(mixed.flags["--provider"], undefined);
	assert.equal(mixed.notices.length, 1);

	const badR = parseArgs(["-r", "fortnight", "x"], SEARCH_SPEC, { accept });
	assert.equal(badR.flags["--recency"], undefined);
	assert.ok(badR.pos.includes("-r"));

	const unknown = parseArgs(["tar", "-x", "file"], SEARCH_SPEC, { accept });
	assert.deepEqual(unknown.pos, ["tar", "-x", "file"]);
	assert.equal(unknown.notices.length, 1);

	const n = parseArgs(["-n", "5", "x"], SEARCH_SPEC, { accept });
	assert.deepEqual(n.notices, []);

	const fetchP = parseArgs(["https://a.test", "-p", "jina"], FETCH_SPEC);
	assert.equal(fetchP.flags["--provider"], "jina");
});

test("CLI name: OMS_CLI_NAME override (validated) > invoked alias > oh-my-search", () => {
	assert.equal(resolveCliName({ OMS_CLI_NAME: "web" }, "/x/oms"), "web");
	assert.equal(resolveCliName({ OMS_CLI_NAME: "bad name; rm" }, "/usr/bin/oms"), "oms");
	assert.equal(resolveCliName({}, "/usr/local/bin/oh-my-search"), "oh-my-search");
	assert.equal(resolveCliName({}, "/repo/packages/cli/bin/oh-my-search.mjs"), "oh-my-search");
	assert.equal(resolveCliName({}, "/tmp/whatever.js"), "oh-my-search");
});

test("CLI search help lists -p and -r", () => {
	const r = spawnSync(process.execPath, [path.join(HERE, "../packages/cli/bin/oh-my-search.mjs"), "search", "--help"], {
		encoding: "utf8",
		env: { ...process.env, OMS_NO_UPDATE_CHECK: "1" },
	});
	assert.equal(r.status, 0);
	assert.match(r.stdout, /-p, --provider/);
	assert.match(r.stdout, /-r, --recency/);
});

// ---------- 3. Same-post dedup ----------

test("Discourse topic URLs and locale query params fold into one hit", () => {
	const key = (u) => merge.normalizeLocaleMirrorKey(u);
	const k = key("https://linux.do/t/123456");
	assert.equal(key("https://linux.do/t/topic/123456"), k);
	assert.equal(key("https://linux.do/t/topic/123456/7"), k);
	assert.equal(key("https://linux.do/t/topic/123456?u=bob"), k);
	assert.notEqual(key("https://linux.do/t/topic/123457"), k);
	assert.equal(key("https://discuss.ai.google.dev/t/some-title/98765/3"), key("https://discuss.ai.google.dev/t/some-title/98765"));
	assert.equal(key("https://example.com/post?hl=zh-CN"), key("https://example.com/post"));
	assert.notEqual(key("https://example.com/post?page=2"), key("https://example.com/post"));

	const merged = merge.mergeMultiHits(
		[
			{ provider: "a", hits: [{ title: "Topic", url: "https://linux.do/t/topic/123456/7", snippet: "reply 7", sources: ["a"] }] },
			{ provider: "b", hits: [{ title: "Topic", url: "https://linux.do/t/topic/123456", snippet: "first post", sources: ["b"] }] },
			{ provider: "c", hits: [{ title: "Post", url: "https://example.com/post?hl=ja", snippet: "x", sources: ["c"] }] },
			{ provider: "d", hits: [{ title: "Post", url: "https://example.com/post", snippet: "x", sources: ["d"] }] },
		],
		10,
	);
	assert.equal(merged.length, 2);
	const topic = merged.find((h) => /linux\.do/.test(h.url));
	assert.equal(topic.url, "https://linux.do/t/topic/123456");
	assert.deepEqual([...topic.sources].sort(), ["a", "b"]);
	assert.equal(merged.find((h) => /example/.test(h.url)).url, "https://example.com/post");
});

test("title fingerprint strips up to two site suffixes", () => {
	const a = merge.normalizeTitleFingerprint("Claude Code 回滚了吗 - 搞七捻三 - LINUX DO");
	const b = merge.normalizeTitleFingerprint("Claude Code 回滚了吗 - LINUX DO");
	assert.equal(a, b);
});

// ---------- 5. llms.txt / shell snippets ----------

test("llms.txt and loading-shell hits sink unless asked for; shell snippets are cleared", () => {
	assert.ok(merge.isLlmsTxtUrl("https://docs.x.dev/llms-full.txt"));
	assert.ok(!merge.isLlmsTxtUrl("https://docs.x.dev/llms/guide"));
	assert.ok(merge.isShellText("Loading..."));
	assert.ok(merge.isShellText("Loading... Loading... Loading..."));
	assert.ok(merge.isShellText("  请稍候… "));
	assert.ok(merge.isShellText("We're sorry but app doesn't work properly without JavaScript enabled. Please enable it to continue."));
	assert.ok(!merge.isShellText("Loading data in pandas: a practical guide"));

	const hits = [
		{ title: "llms", url: "https://docs.x.dev/llms.txt", snippet: "index" },
		{ title: "Loading...", url: "https://spa.x.dev/", snippet: "Loading..." },
		{ title: "Real page", url: "https://spa.x.dev/page", snippet: "Loading..." },
		{ title: "Docs", url: "https://docs.x.dev/guide", snippet: "real text" },
	];
	assert.deepEqual(merge.rankHits(hits, { query: "x dev guide" }).map((h) => h.title), ["Docs", "Real page", "llms", "Loading..."]);
	assert.equal(merge.rankHits(hits, { query: "x llms.txt" })[0].title, "llms");
});

test("search clears shell snippets and notes recency backfill", async () => {
	resetHealth();
	const f = installFetch([
		[
			/api\.keenable\.ai/,
			() =>
				json({
					results: [
						{ url: "https://a.test/1", title: "fresh", snippet: "Loading...", published_at: daysAgo(1) },
						{ url: "https://a.test/2", title: "old", snippet: "old text", published_at: daysAgo(12) },
					],
				}),
		],
	]);
	try {
		const res = await core.search("something", { config: BASE_CONFIG, provider: "keenable", recency: "week", num: 5 });
		const fresh = res.hits.find((h) => h.title === "fresh");
		assert.equal(fresh.snippet, "");
		const old = res.hits.find((h) => h.title === "old");
		assert.equal(old.recencyBackfilled, true);
		assert.match(formatDateTag(old), /older than requested window/);
		assert.ok(res.notes.some((n) => /backfilled/.test(n)));
	} finally {
		f.restore();
	}
});

// ---------- 6.2 Challenge pages ----------

test("challenge detection is marker-based, never length-based", () => {
	assert.ok(html.looksLikeChallengePage("Just a moment...", "Checking if the site connection is secure"));
	assert.ok(html.looksLikeChallengePage("", "<div>Performing security verification</div><p>Cloudflare Ray ID: 8f</p>"));
	assert.ok(html.looksLikeChallengePage("", "请完成安全验证，向右滑动滑块"));
	assert.ok(!html.looksLikeChallengePage("Short tweet", "gm"));
	assert.ok(!html.looksLikeChallengePage("Security checklist", "A short legit note about rotating keys."));
	const longArticle = `How Cloudflare challenges work. ${"Cloudflare Ray ID appears in error pages. ".repeat(100)}`;
	assert.ok(!html.looksLikeChallengePage("How Cloudflare challenges work", longArticle));
});

test("fetch: a remote reader's challenge page is a failure (next reader, not cached); local cf-mitigated is labeled", async () => {
	const store = freshStore();
	const f = installFetch([
		[/^https:\/\/cf\.test\//, () => new Response("<html><title>Just a moment...</title></html>", { status: 403, headers: { "cf-mitigated": "challenge" } })],
		[/api\.keenable\.ai/, () => json({ results: [{ url: "https://cf.test/post", title: "Just a moment...", content: "Verifying you are human. This may take a few seconds.", truncated: false }] })],
		[/r\.jina\.ai/, () => new Response(`Title: Real post\nURL Source: https://cf.test/post\n\nMarkdown Content:\n${"Real content paragraph. ".repeat(20)}`)],
	]);
	try {
		const res = await core.fetchPage("https://cf.test/post", { config: BASE_CONFIG, store });
		assert.equal(res.source, "jina");
		assert.ok(res.fallbacks.some((e) => /^local: HTTP 403 \(bot-check challenge\)/.test(e)));
		assert.ok(res.fallbacks.some((e) => /^keenable: .*challenge page/.test(e)));
	} finally {
		f.restore();
	}
});

// ---------- 4. HTML denoise ----------

const para = (s, n = 4) => `<p>${`${s} `.repeat(n).trim()}</p>`;
const navLinks = (n, label = "Item") => Array.from({ length: n }, (_, i) => `<li><a href="/x${i}">${label} ${i}</a></li>`).join("");

test("denoise: a huge link-dense language/nav list is removed even above the 3000-char cap; prose kept", () => {
	const langs = navLinks(400, "Language name");
	const page = `<html><head><title>T</title></head><body><main>
		<h1>Linux</h1>${para("Linux is a family of open-source Unix-like operating systems based on the Linux kernel.", 6)}
		<nav class="interlanguage">${`<ul>${langs}</ul>`}</nav>
		${para("It was first released on September 17, 1991, by Linus Torvalds.", 6)}
	</main></body></html>`;
	const { content } = html.htmlToMarkdown(page, "https://w.test/Linux");
	assert.match(content, /Linus Torvalds/);
	assert.match(content, /open-source Unix-like/);
	assert.doesNotMatch(content, /Language name 300/);
});

test("denoise: <header> inside <article> (title/author/date) is kept", () => {
	const page = `<html><body><header class="site-header"><nav>${navLinks(12)}</nav></header><article>
		<header><h1>Post title</h1><p>By Alice · 2026-12-01</p></header>
		${para("The body of the article talks about something important and long enough.", 8)}
	</article></body></html>`;
	const { content } = html.htmlToMarkdown(page, "https://b.test/p");
	assert.match(content, /Post title/);
	assert.match(content, /By Alice/);
	assert.doesNotMatch(content, /Item 11/);
});

test("denoise: without article/main the densest prose container wins over link sidebars", () => {
	const sidebar = `<div class="right">${Array.from({ length: 6 }, (_, k) => `<h3>Rank ${k}</h3><ul>${navLinks(10, `Hot story ${k}`)}</ul>`).join("")}</div>`;
	const page = `<html><body><div id="top">${navLinks(20, "Channel")}</div><div class="wrap">
		<div class="article" id="artibody">${para("这是新闻正文的一段内容，讲述了一个很长的故事，用来测试正文识别。", 14)}${para("第二段正文继续讲述细节，包含足够多的非链接文字。", 14)}</div>
		${sidebar}</div></body></html>`;
	const { content } = html.htmlToMarkdown(page, "https://n.test/a");
	assert.match(content, /新闻正文/);
	assert.match(content, /第二段正文/);
	assert.doesNotMatch(content, /Hot story 3/);
	assert.doesNotMatch(content, /Channel 5/);
});

test("denoise: Discourse-style noscript crawler view is unwrapped; quoted '>' in <link media> does not leak", () => {
	const posts = Array.from({ length: 4 }, (_, i) => `<div class="post"><p>Reply ${i}: ${"useful discussion text ".repeat(12)}</p></div>`).join("");
	const page = `<html><head><link rel="stylesheet" media="(width >= 40rem)" href="/a.css"></head><body>
		<link media="(min-width: 40rem) and (width >= 40rem)" rel="stylesheet" href="/b.css">
		<section id="main"></section><noscript data-path="/t/x/1"><div id="main-outlet"><h1>Topic title</h1>${posts}</div></noscript></body></html>`;
	const { content } = html.htmlToMarkdown(page, "https://d.test/t/x/1");
	assert.match(content, /Topic title/);
	assert.match(content, /Reply 3: useful discussion/);
	assert.doesNotMatch(content, /40rem/);
});

test("denoise safety net: if cleaning would leave <25% and <600 chars, keep the conservative result", () => {
	// A page whose real content lives in a link-heavy list (a link directory): density picking must not gut it.
	const items = Array.from({ length: 40 }, (_, i) => `<li><a href="/r${i}">Resource ${i}</a> — short description of resource number ${i} here</li>`).join("");
	const page = `<html><body><main><h1>Awesome list</h1><ul>${items}</ul></main></body></html>`;
	const { content } = html.htmlToMarkdown(page, "https://l.test/");
	assert.match(content, /Resource 0/);
	assert.match(content, /Resource 39/);
});

test("denoise keeps nav/role tokens that are not link-dense (prose inside a 'menu' class)", () => {
	const page = `<html><body><main><div class="menu-description">${para("Our restaurant menu changes daily with seasonal produce from local farms.", 8)}</div></main></body></html>`;
	const { content } = html.htmlToMarkdown(page, "https://r.test/");
	assert.match(content, /seasonal produce/);
});
