import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { getDefaultSearchProviders, getProviderStatuses, loadConfig } from "../packages/core/src/config.mjs";
import { decodeDdgUrl, htmlToMarkdown, isBlockedOrThinContent, parseDdgHtml } from "../packages/core/src/html.mjs";
import { decodeResponseBuffer, normalizeUrlForDedup, parseSseOrJsonRpc } from "../packages/core/src/http.mjs";
import { resolveProviderList } from "../packages/core/src/index.mjs";
import { mergeMultiHits, normalizeTitleFingerprint, runProvidersWithSoftQuorum } from "../packages/core/src/merge.mjs";
import { parseArxivAtomXml } from "../packages/core/src/providers/arxiv.mjs";
import { parseBaiduSearchResponse, searchBaidu } from "../packages/core/src/providers/baidu.mjs";
import { filterExaByDomains, parseExaMcpBody } from "../packages/core/src/providers/exa.mjs";
import {
	canonicalizeXStatusUrl,
	isXDomainUrl,
	isXNoiseUrl,
	parseFxTwitterResponse,
	parseXStatusUrl,
} from "../packages/core/src/providers/fxtwitter.mjs";
import { parseGithubIssuesResponse, parseGithubReposResponse } from "../packages/core/src/providers/github.mjs";
import { parseHnResponse } from "../packages/core/src/providers/hn.mjs";
import { parseJinaReaderBody } from "../packages/core/src/providers/jina.mjs";
import { parseSearxngResponse, searchSearxng } from "../packages/core/src/providers/searxng.mjs";
import { parseSov2exResponse } from "../packages/core/src/providers/sov2ex.mjs";
import { parseTavilySearchResponse, searchTavily } from "../packages/core/src/providers/tavily.mjs";
import { parseWikipediaResponse } from "../packages/core/src/providers/wikipedia.mjs";
import { parseSearchQuery, resolveVerticalRoute } from "../packages/core/src/query.mjs";

test("token-based providers stay off by default and auto-enable when keys exist", () => {
	const emptyCfg = { keys: { keenable: "", parallel: "", exa: "", anysearch: "", tavily: "", baidu: "" }, clientName: "free-web" };
	assert.deepEqual(getDefaultSearchProviders(emptyCfg), ["keenable", "parallel", "exa", "anysearch"]);

	const statuses = Object.fromEntries(getProviderStatuses(emptyCfg).map((s) => [s.id, s]));
	assert.equal(statuses.keenable.status, "on (keyless)");
	assert.equal(statuses.keenable.inDefaultPool, true);
	assert.equal(statuses.anysearch.status, "on (keyless)");
	assert.equal(statuses.anysearch.inDefaultPool, true);
	assert.equal(statuses.anysearch.signupUrl, "https://www.anysearch.com/console/api-keys");
	assert.equal(statuses.tavily.status, "off (no token)");
	assert.equal(statuses.tavily.inDefaultPool, false);
	assert.equal(statuses.tavily.signupUrl, "https://app.tavily.com/home");
	assert.equal(statuses.baidu.status, "off (no token)");
	assert.equal(statuses.baidu.inDefaultPool, false);
	assert.equal(statuses.baidu.signupUrl, "https://console.bce.baidu.com/iam/#/iam/apikey/list");
	assert.equal(statuses.v2ex.inDefaultPool, false);
	assert.equal(statuses.v2ex.signupUrl, null);

	const keyedCfg = {
		keys: { keenable: "dummy-kn", parallel: "", anysearch: "dummy-as", tavily: "dummy-tavily", baidu: "dummy-baidu" },
		clientName: "free-web",
	};
	assert.deepEqual(getDefaultSearchProviders(keyedCfg), ["keenable", "parallel", "exa", "anysearch", "tavily", "baidu"]);
	const keyedStatuses = Object.fromEntries(getProviderStatuses(keyedCfg).map((s) => [s.id, s]));
	assert.equal(keyedStatuses.keenable.status, "on (keyed)");
	assert.equal(keyedStatuses.anysearch.status, "on (keyed)");
	assert.equal(keyedStatuses.tavily.inDefaultPool, true);
	assert.equal(keyedStatuses.baidu.inDefaultPool, true);
});

test("loadConfig reads optional JSON config file cleanly", () => {
	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "free-web-test-"));
	const cfgPath = path.join(tmpDir, "config.json");
	fs.writeFileSync(cfgPath, JSON.stringify({ tavilyApiKey: "dummy-tavily-from-file", baiduApiKey: "dummy-baidu-from-file" }));

	const prevCfg = process.env.FREE_WEB_CONFIG;
	const prevTavily = process.env.TAVILY_API_KEY;
	const prevBaidu = process.env.BAIDU_API_KEY;
	try {
		process.env.FREE_WEB_CONFIG = cfgPath;
		delete process.env.TAVILY_API_KEY;
		delete process.env.BAIDU_API_KEY;
		const cfg = loadConfig();
		assert.equal(cfg.keys.tavily, "dummy-tavily-from-file");
		assert.equal(cfg.keys.baidu, "dummy-baidu-from-file");
	} finally {
		if (prevCfg === undefined) delete process.env.FREE_WEB_CONFIG;
		else process.env.FREE_WEB_CONFIG = prevCfg;
		if (prevTavily !== undefined) process.env.TAVILY_API_KEY = prevTavily;
		if (prevBaidu !== undefined) process.env.BAIDU_API_KEY = prevBaidu;
		fs.rmSync(tmpDir, { recursive: true, force: true });
	}
});

test("resolveProviderList supports presets, aliases, and rejects invalid names", () => {
	const emptyCfg = { keys: { keenable: "", parallel: "", exa: "", anysearch: "", tavily: "", baidu: "" } };
	assert.deepEqual(resolveProviderList("auto", emptyCfg), ["keenable", "parallel", "exa", "anysearch"]);
	assert.deepEqual(resolveProviderList("free", emptyCfg), ["keenable", "parallel", "exa", "anysearch"]);
	assert.deepEqual(resolveProviderList("dual", emptyCfg), ["keenable", "parallel"]);
	assert.deepEqual(resolveProviderList("kn,pl,as,sov2ex,hackernews,gh,arxiv,wiki,tvly,qianfan,sxng", emptyCfg), [
		"keenable",
		"parallel",
		"anysearch",
		"v2ex",
		"hn",
		"github",
		"arxiv",
		"wikipedia",
		"tavily",
		"baidu",
		"searxng",
	]);
	assert.equal(resolveProviderList("jina", emptyCfg), null);
	assert.equal(resolveProviderList("fxtwitter", emptyCfg), null);
	assert.equal(resolveProviderList("nonexistent", emptyCfg), null);
});

test("token-gated providers fail with actionable message when forced without key", async () => {
	const emptyCfg = { keys: { keenable: "", parallel: "", tavily: "", baidu: "" } };
	await assert.rejects(() => searchTavily("test", { config: emptyCfg }), /TAVILY_API_KEY/);
	await assert.rejects(() => searchBaidu("test", { config: emptyCfg }), /BAIDU_API_KEY/);
});

test("normalizeUrlForDedup strips tracking params, www, hash, and trailing slashes", () => {
	assert.equal(
		normalizeUrlForDedup("https://www.Example.com/docs/intro/?utm_source=x&id=1&spm=2#sec"),
		"example.com/docs/intro?id=1",
	);
});

test("mergeMultiHits prioritizes multi-source consensus, upgrades http->https, and interleaves unique hits", () => {
	const merged = mergeMultiHits(
		[
			{
				provider: "keenable",
				hits: [
					{ title: "K1", url: "https://a.example/1", snippet: "short", publishedAt: "", sources: ["keenable"] },
					{ title: "Shared", url: "http://www.shared.example/post/", snippet: "tiny", publishedAt: "", sources: ["keenable"] },
				],
			},
			{
				provider: "exa",
				hits: [
					{ title: "Shared", url: "https://shared.example/post?utm_medium=ai", snippet: "much longer authoritative excerpt", publishedAt: "2026-11-20", sources: ["exa"] },
					{ title: "E2", url: "https://b.example/2", snippet: "exa unique", publishedAt: "", sources: ["exa"] },
				],
			},
		],
		4,
	);

	assert.equal(merged.length, 3);
	assert.equal(merged[0].url, "https://shared.example/post?utm_medium=ai");
	assert.deepEqual(merged[0].sources, ["keenable", "exa"]);
	assert.equal(merged[0].snippet, "much longer authoritative excerpt");
	assert.equal(merged[0].publishedAt, "2026-11-20");
	assert.deepEqual(merged.slice(1).map((h) => h.title), ["K1", "E2"]);
});

test("runProvidersWithSoftQuorum resolves promptly after quorum instead of waiting for stalled source", async () => {
	const t0 = Date.now();
	const { fulfilled, errors } = await runProvidersWithSoftQuorum(
		["fast1", "fast2", "slow3"],
		async (name, signal) => {
			if (name === "slow3") {
				await new Promise((resolve, reject) => {
					const t = setTimeout(resolve, 5000);
					signal.addEventListener("abort", () => {
						clearTimeout(t);
						reject(new Error("aborted"));
					});
				});
			}
			return { provider: name, hits: [{ title: name, url: `https://${name}.test`, snippet: "", sources: [name] }] };
		},
		{ softTotalMs: 80, softGraceMs: 40, hardTimeoutMs: 2000 },
	);
	const elapsed = Date.now() - t0;
	assert.equal(fulfilled.length, 2);
	assert.equal(errors.length, 1);
	assert.ok(elapsed < 500, `expected soft quorum < 500ms, got ${elapsed}ms`);
});

test("parseExaMcpBody handles SSE with Highlights and legacy Text blocks", () => {
	const sse = `event: message\ndata: ${JSON.stringify({
		jsonrpc: "2.0",
		id: 1,
		result: {
			content: [
				{
					type: "text",
					text: "Title: First Doc\nURL: https://docs.example.com/a\nPublished: 2026-11-25\nHighlights:\nExact highlight snippet.\n---\nTitle: Second Doc\nURL: https://docs.example.com/b\nText: Legacy text snippet.",
				},
			],
		},
	})}\n\n`;

	const hits = parseExaMcpBody(sse);
	assert.equal(hits.length, 2);
	assert.equal(hits[0].title, "First Doc");
	assert.equal(hits[0].publishedAt, "2026-11-25");
	assert.equal(hits[0].snippet, "Exact highlight snippet.");
	assert.equal(hits[1].snippet, "Legacy text snippet.");
});

test("parseSseOrJsonRpc handles plain JSON and multi-event SSE", () => {
	assert.deepEqual(parseSseOrJsonRpc('{"result":{"ok":true}}'), { result: { ok: true } });
	const multi = 'event: ping\ndata: {}\n\nevent: message\ndata: {"result":{"v":42}}\n\n';
	assert.deepEqual(parseSseOrJsonRpc(multi), { result: { v: 42 } });
});

test("parseSov2exResponse, parseTavilySearchResponse, and parseBaiduSearchResponse normalize fields", () => {
	const v2 = parseSov2exResponse({
		hits: [
			{
				_id: "1162474",
				highlight: {
					content: ["Using <em>Claude</em> Code"],
					"reply_list.content": ["Check <em>proxy</em> settings"],
				},
				_source: { id: 1162474, title: "Claude Code Setup", created: "2026-11-20T08:00:00" },
			},
		],
	});
	assert.equal(v2[0].url, "https://www.v2ex.com/t/1162474");
	assert.equal(v2[0].publishedAt, "2026-11-20");
	assert.match(v2[0].snippet, /Using Claude Code.*\[reply\] Check proxy settings/);

	const tv = parseTavilySearchResponse({
		results: [{ title: "TV", url: "https://tv.test", content: "Body", published_date: "2026-11-22" }],
	});
	assert.deepEqual(tv, [{ title: "TV", url: "https://tv.test", snippet: "Body", publishedAt: "2026-11-22", sources: ["tavily"] }]);

	const bd = parseBaiduSearchResponse({
		references: [
			{ type: "web", title: "BD", url: "https://bd.test", content: "百度正文", date: "2026-11-24 10:00:00" },
			{ type: "image", title: "Ignore", url: "https://bd.test/img.png" },
		],
	});
	assert.deepEqual(bd, [{ title: "BD", url: "https://bd.test", snippet: "百度正文", publishedAt: "2026-11-24", sources: ["baidu"] }]);
});

test("htmlToMarkdown extracts article cleanly and isBlockedOrThinContent flags Cloudflare gate", () => {
	const html = `<html><head><title>Guide &amp; Spec</title><style>.x{}</style></head>
	<body>
		<nav>Noise Nav</nav>
		<article>
			<h1>Intro</h1>
			<p>Read the <a href="/docs">full docs</a> for details. ${"content ".repeat(40)}</p>
			<pre><code>const x = 1 &lt; 2;</code></pre>
		</article>
		<script>alert(1)</script>
	</body></html>`;
	const { title, content } = htmlToMarkdown(html, "https://site.test/blog/a");
	assert.equal(title, "Guide & Spec");
	assert.match(content, /# Intro/);
	assert.match(content, /\[full docs\]\(https:\/\/site\.test\/docs\)/);
	assert.match(content, /const x = 1 < 2;/);
	assert.doesNotMatch(content, /Noise Nav|alert\(1\)/);
	assert.equal(isBlockedOrThinContent(title, content), false);

	assert.equal(isBlockedOrThinContent("Just a moment...", "Performing security verification Cloudflare Ray ID 123"), true);
});

test("parseDdgHtml decodes uddg links and skips ad blocks", () => {
	const html = `
		<div class="result result--ad"><a class="result__a" href="https://ad.test">Ad</a></div>
		<div class="result results_links">
			<a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fnodejs.org%2Fen">Node.js</a>
			<a class="result__snippet">JavaScript runtime &amp; LTS</a>
		</div>`;
	const hits = parseDdgHtml(html);
	assert.equal(hits.length, 1);
	assert.equal(hits[0].url, "https://nodejs.org/en");
	assert.equal(hits[0].snippet, "JavaScript runtime & LTS");
	assert.equal(decodeDdgUrl("//duckduckgo.com/l/?uddg=https%3A%2F%2Fa.b%2Fc"), "https://a.b/c");
});

test("parseSearchQuery extracts inline site: directives and merges with explicit domains", () => {
	const p1 = parseSearchQuery("site:news.ycombinator.com antigravity ban", undefined);
	assert.equal(p1.cleanQuery, "antigravity ban");
	assert.deepEqual(p1.domains, ["news.ycombinator.com"]);

	const p2 = parseSearchQuery("claude code site:https://www.v2ex.com/t/", ["github.com"]);
	assert.equal(p2.cleanQuery, "claude code");
	assert.deepEqual(p2.domains, ["github.com", "v2ex.com"]);

	const p3 = parseSearchQuery("site:news.ycombinator.com", undefined);
	assert.equal(p3.cleanQuery, "");
	assert.deepEqual(p3.domains, ["news.ycombinator.com"]);
});

test("resolveVerticalRoute routes exclusive vertical domains and enriches mixed lists", () => {
	assert.deepEqual(resolveVerticalRoute(["news.ycombinator.com"]), { exclusive: "hn", extra: [] });
	assert.deepEqual(resolveVerticalRoute(["v2ex.com"]), { exclusive: "v2ex", extra: [] });
	assert.deepEqual(resolveVerticalRoute(["github.com"]), { exclusive: "github", extra: [] });
	assert.deepEqual(resolveVerticalRoute(["arxiv.org"]), { exclusive: "arxiv", extra: [] });
	assert.deepEqual(resolveVerticalRoute(["zh.wikipedia.org"]), { exclusive: "wikipedia", extra: [] });
	assert.deepEqual(resolveVerticalRoute(["news.ycombinator.com", "example.com"]), {
		exclusive: null,
		extra: ["hn"],
	});
	assert.deepEqual(resolveVerticalRoute(["example.com"]), { exclusive: null, extra: [] });
});

test("parseXStatusUrl and parseFxTwitterResponse handle x.com status URLs, mirrors, noise filter, and quoted tweets", () => {
	assert.deepEqual(parseXStatusUrl("https://x.com/jack/status/20?s=20"), { user: "jack", id: "20" });
	assert.deepEqual(parseXStatusUrl("https://mobile.twitter.com/i/web/status/12345"), { user: "i", id: "12345" });
	assert.deepEqual(parseXStatusUrl("https://nitter.gq/_mohansolo/status/2127253691384348984"), {
		user: "_mohansolo",
		id: "2127253691384348984",
	});
	assert.deepEqual(parseXStatusUrl("https://x.latent.space/OfficialLoganK/status/2127233755140243928"), {
		user: "OfficialLoganK",
		id: "2127233755140243928",
	});
	assert.equal(parseXStatusUrl("https://x.com/jack"), null);

	assert.equal(
		canonicalizeXStatusUrl("https://nitter.gq/_mohansolo/status/2127253691384348984"),
		"https://x.com/_mohansolo/status/2127253691384348984",
	);
	assert.equal(isXNoiseUrl("https://platform.x.com/embed/Tweet.html?id=123", ["x.com"]), true);
	assert.equal(isXNoiseUrl("https://docs.x.com/tools/llms-txt", ["x.com"]), true);
	assert.equal(isXNoiseUrl("https://docs.x.com/tools/llms-txt", ["docs.x.com"]), false);
	assert.equal(isXDomainUrl("https://x.com/MinakoOikawa"), true);
	assert.equal(isXDomainUrl("https://example.com/x.com"), false);
	assert.equal(isXNoiseUrl("https://x.com/sundarpichai/status/2127253022636130380", ["x.com"]), false);

	const res = parseFxTwitterResponse(
		{
			tweet: {
				id: "20",
				url: "https://x.com/jack/status/20",
				text: "just setting up my twttr",
				created_at: "Tue Mar 21 20:50:14 +0000 2006",
				likes: 100,
				retweets: 50,
				replying_to: "kukmoon97",
				replying_to_status: "999999999",
				author: { name: "jack", screen_name: "jack" },
				quote: { author: { screen_name: "alice" }, text: "hello world" },
			},
		},
		"https://x.com/jack/status/20",
	);
	assert.equal(res.source, "fxtwitter");
	assert.match(res.title, /@jack: just setting up my twttr/);
	assert.match(res.content, /100 likes · 50 retweets/);
	assert.match(res.content, /Replying to @kukmoon97 \(https:\/\/x\.com\/kukmoon97\/status\/999999999\)/);
	assert.match(res.content, /> \*\*Quoted @alice\*\*/);
});

test("parseJinaReaderBody extracts title, URL source, and markdown body", () => {
	const raw = "Title: Spec Guide\nURL Source: https://example.com/spec\n\nMarkdown Content:\n# Spec\n" + "detail ".repeat(30);
	const res = parseJinaReaderBody(raw, "https://example.com/spec");
	assert.equal(res.source, "jina");
	assert.equal(res.title, "Spec Guide");
	assert.match(res.content, /# Spec/);
});

test("parseGithub, parseArxiv, parseWikipedia, and SearXNG normalize fields cleanly", async () => {
	const repos = parseGithubReposResponse({
		items: [
			{
				full_name: "mameikagou/free-web",
				html_url: "https://github.com/mameikagou/free-web",
				stargazers_count: 99,
				language: "JavaScript",
				description: "Zero-dep search CLI",
				pushed_at: "2026-11-30T12:00:00Z",
			},
		],
	});
	assert.equal(repos[0].title, "mameikagou/free-web");
	assert.match(repos[0].snippet, /★99 · JavaScript/);

	const issues = parseGithubIssuesResponse({
		items: [
			{
				number: 42,
				title: "Add HN provider",
				html_url: "https://github.com/mameikagou/free-web/pull/42",
				repository_url: "https://api.github.com/repos/mameikagou/free-web",
				state: "open",
				comments: 3,
				pull_request: {},
				body: "Adds Algolia HN search",
				updated_at: "2026-11-30T13:00:00Z",
			},
		],
	});
	assert.equal(issues[0].title, "mameikagou/free-web#42: Add HN provider");
	assert.match(issues[0].snippet, /\[PR · open · mameikagou\/free-web · 3 comments\]/);

	const papers = parseArxivAtomXml(
		`<feed><entry><id>http://arxiv.org/abs/2601.00001v1</id><title>Fast &amp; Free</title><summary>A paper.</summary><published>2026-01-02T00:00:00Z</published><author><name>Alice</name></author></entry></feed>`,
	);
	assert.equal(papers[0].url, "https://arxiv.org/abs/2601.00001v1");
	assert.equal(papers[0].title, "Fast & Free");
	assert.match(papers[0].snippet, /arXiv:2601\.00001v1 · Alice · PDF: https:\/\/arxiv\.org\/pdf\/2601\.00001v1/);

	const wiki = parseWikipediaResponse(
		{ query: { search: [{ title: "Node.js", snippet: "<span class=\"searchmatch\">Node.js</span> runtime", timestamp: "2026-11-10T00:00:00Z" }] } },
		"en",
	);
	assert.equal(wiki[0].url, "https://en.wikipedia.org/wiki/Node.js");
	assert.equal(wiki[0].snippet, "Node.js runtime");

	const sx = parseSearxngResponse({
		results: [{ title: "SX", url: "https://sx.test/a", content: "Body", publishedDate: "2026-11-28" }],
	});
	assert.deepEqual(sx, [{ title: "SX", url: "https://sx.test/a", snippet: "Body", publishedAt: "2026-11-28", sources: ["searxng"] }]);
	await assert.rejects(() => searchSearxng("test", { config: { searxng: { endpoint: "" } } }), /SEARXNG_ENDPOINT/);
});

test("parseHnResponse normalizes stories and comments with metadata", () => {
	const hits = parseHnResponse({
		hits: [
			{
				objectID: "42001",
				title: "Show HN: free-web",
				url: "https://github.com/mameikagou/free-web",
				author: "alice",
				points: 180,
				num_comments: 42,
				story_text: "<p>Zero-dep &amp; fast</p>",
				created_at: "2026-11-30T10:00:00.000Z",
			},
			{
				objectID: "42002",
				story_title: "Show HN: free-web",
				author: "bob",
				comment_text: "Works &#x27;great&#x27;!",
				created_at: "2026-11-30T11:00:00.000Z",
			},
		],
	});
	assert.equal(hits.length, 2);
	assert.equal(hits[0].url, "https://news.ycombinator.com/item?id=42001");
	assert.equal(hits[0].publishedAt, "2026-11-30T10:00:00.000Z");
	assert.match(hits[0].snippet, /180 pts · 42 comments · by alice/);
	assert.match(hits[0].snippet, /Zero-dep & fast/);
	assert.equal(hits[1].title, "Show HN: free-web");
	assert.match(hits[1].snippet, /Works 'great'!/);
});

test("mergeMultiHits enforces per-host cap and title-fingerprint dedup across mirror languages", () => {
	const hits = mergeMultiHits(
		[
			{
				provider: "keenable",
				hits: [
					{ title: "Breaking: Kimi Engineer Leaves Role - TechFlow", url: "https://techflow.news/en-US/1", snippet: "a", publishedAt: "", sources: ["keenable"] },
					{ title: "Breaking: Kimi Engineer Leaves Role - Deep潮", url: "https://techflow.news/ja-JP/1", snippet: "b", publishedAt: "", sources: ["keenable"] },
					{ title: "Another Story One on Sina", url: "https://finance.sina.com.cn/a", snippet: "c", publishedAt: "", sources: ["keenable"] },
					{ title: "Another Story Two on Sina", url: "https://3g.sina.com.cn/b", snippet: "d", publishedAt: "", sources: ["keenable"] },
					{ title: "Another Story Three on Sina", url: "https://m.sina.com.cn/c", snippet: "e", publishedAt: "", sources: ["keenable"] },
				],
			},
			{
				provider: "parallel",
				hits: [
					{ title: "Independent Report on External Domain", url: "https://other.org/report", snippet: "f", publishedAt: "", sources: ["parallel"] },
				],
			},
		],
		4,
	);
	assert.equal(hits.filter((h) => h.url.includes("techflow.news")).length, 1);
	assert.ok(hits.some((h) => h.url === "https://other.org/report"));
	assert.equal(hits.filter((h) => h.url.includes("sina.com.cn")).length, 2);
	assert.equal(
		normalizeTitleFingerprint("Breaking: Kimi Engineer Leaves Role - TechFlow"),
		normalizeTitleFingerprint("Breaking: Kimi Engineer Leaves Role - Deep潮"),
	);
});

test("runProvidersWithSoftQuorum arms soft deadline when 1 succeeds, 1 fails, and 1 stalls", async () => {
	const t0 = Date.now();
	const res = await runProvidersWithSoftQuorum(
		["fast", "dead", "stalled"],
		async (name, signal) => {
			if (name === "fast") return { provider: name, hits: [{ url: "https://a.test" }] };
			if (name === "dead") throw new Error("429");
			return new Promise((_, reject) => {
				signal.addEventListener("abort", () => reject(new Error("aborted")));
			});
		},
		{ hardTimeoutMs: 5000, softTotalMs: 60, softGraceMs: 40, soloTotalMs: 100 },
	);
	const elapsed = Date.now() - t0;
	assert.equal(res.fulfilled.length, 1);
	assert.ok(elapsed < 800, `expected early soft finish when surviving pool cannot reach quorum, got ${elapsed}ms`);
});

test("filterExaByDomains drops off-domain hits instead of leaking them", () => {
	const hits = [
		{ title: "Off", url: "https://unrelated.org/post", snippet: "" },
		{ title: "Mirror", url: "https://nitter.gq/jack/status/20", snippet: "" },
	];
	assert.deepEqual(filterExaByDomains(hits, ["github.com"]), []);
	assert.equal(filterExaByDomains(hits, ["x.com"]).length, 1);
});

test("decodeResponseBuffer handles GBK/GB18030 and htmlToMarkdown preserves nested article and catches X/CN walls", () => {
	const gbkBuf = Buffer.from([0xd6, 0xd0, 0xce, 0xc4, 0xb2, 0xe2, 0xca, 0xd4]);
	assert.equal(decodeResponseBuffer(gbkBuf, "text/html; charset=gbk"), "中文测试");

	const nestedHtml = `<html><head><title>Nested</title></head><body>
		<article>
			<h1>Main Article</h1>
			<p>${"intro ".repeat(35)}</p>
			<article><p>Embedded card</p></article>
			<p>Trailing conclusion that must not be truncated.</p>
		</article>
	</body></html>`;
	const md = htmlToMarkdown(nestedHtml, "https://news.test/1");
	assert.match(md.content, /Trailing conclusion that must not be truncated/);

	assert.equal(isBlockedOrThinContent("X", "Don't miss what's happening. Log in to X to see posts. ".repeat(6)), true);
	assert.equal(isBlockedOrThinContent("安全验证", "请完成安全验证后继续访问页面。".repeat(12)), true);
});
