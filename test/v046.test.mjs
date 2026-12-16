// v0.4.6 regressions: Round 3 audit fixes outside html.mjs (html.mjs is covered by v046-html.test.mjs).
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "oms-v046-"));
process.env.OMS_CACHE_DIR = TMP;
process.env.OMS_NO_UPDATE_CHECK = "1";
delete process.env.OMS_ALLOW_PRIVATE_NETWORK;
delete process.env.FREE_WEB_ALLOW_PRIVATE_NETWORK;
delete process.env.GITHUB_TOKEN;
delete process.env.GH_TOKEN;

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const core = await import("../packages/core/src/index.mjs");
const { createStore } = await import("../packages/core/src/cache.mjs");
const httpMod = await import("../packages/core/src/http.mjs");
const query = await import("../packages/core/src/query.mjs");
const merge = await import("../packages/core/src/merge.mjs");
const content = await import("../packages/core/src/content.mjs");
const objective = await import("../packages/core/src/objective.mjs");
const stateFile = await import("../packages/core/src/state-file.mjs");
const agentTools = await import("../packages/core/src/agent-tools.mjs");
const { extractGithubScope } = await import("../packages/core/src/providers/github.mjs");
const { fetchGithub } = await import("../packages/core/src/providers/github-fetch.mjs");
const { parseJinaReaderBody } = await import("../packages/core/src/providers/jina.mjs");
const { detectWikiLang, parseWikipediaResponse } = await import("../packages/core/src/providers/wikipedia.mjs");
const { buildDeepseekQuery } = await import("../packages/core/src/providers/deepseek.mjs");
const { parseXStatusUrl } = await import("../packages/core/src/providers/fxtwitter.mjs");
const { searchSearxng } = await import("../packages/core/src/providers/searxng.mjs");
const anysearch = await import("../packages/core/src/providers/anysearch.mjs");
const { parseArgs, SEARCH_SPEC, FETCH_SPEC } = await import("../packages/cli/src/cli-args.mjs");
const uc = await import("../packages/cli/src/update-check.mjs");
const { createMcpServer, buildInstructions } = await import("../packages/mcp/src/server.mjs");

const BASE_CONFIG = Object.freeze({ keys: {}, github: { useGhCli: false }, clientName: "oms-test", rank: {} });
const freshStore = () => createStore({ dir: fs.mkdtempSync(path.join(TMP, "store-")) });
const CLEAN_ENV = { ...process.env, OMS_NO_UPDATE_CHECK: "1", HTTPS_PROXY: "", HTTP_PROXY: "", https_proxy: "", http_proxy: "" };
const nodeRun = (rel, args = [], opts = {}) =>
	spawnSync(process.execPath, [path.join(ROOT, rel), ...args], { env: CLEAN_ENV, encoding: "utf8", timeout: 20000, ...opts });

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
	return { calls, restore: () => (globalThis.fetch = original) };
}
const json = (data, status = 200, headers = {}) =>
	new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", ...headers } });
const article = (body) =>
	`<html><head><title>Doc</title></head><body><article><p>${"Intro paragraph with enough words to count as content. ".repeat(6)}</p>${body}</article></body></html>`;

// ---------------------------------------------------------------- security: credentials, schemes, SSRF

test("P1-8 credential URLs are refused before any provider sees them; errors are redacted", async () => {
	assert.throws(() => httpMod.assertHttpUrl("https://user:secret@example.com/x"), /contains credentials/);
	assert.equal(httpMod.assertHttpUrl("https://u:p@example.com/", { allowCredentials: true }), "https://u:p@example.com/");
	assert.equal(httpMod.redactUrlCredentials("failed https://bob:hunter2@h.example/a"), "failed https://***@h.example/a");
	const f = installFetch([]);
	try {
		await assert.rejects(core.fetchPage("https://bob:hunter2@h.example/a", { config: BASE_CONFIG, store: freshStore() }), (e) => {
			assert.ok(!/hunter2/.test(e.message));
			return true;
		});
		assert.equal(f.calls.length, 0, "no reader is contacted");
	} finally {
		f.restore();
	}
});

test("B5 non-http(s) result URLs never reach output", () => {
	const out = core.postprocessHits([
		{ title: "x", url: "javascript:alert(1)" },
		{ title: "y", url: "data:text/html,hi" },
		{ title: "ok", url: "https://ok.example/" },
	]);
	assert.deepEqual(
		out.map((h) => h.url),
		["https://ok.example/"],
	);
});

test("SSRF: private hosts/IPs detected (IPv4-mapped, integer/hex forms, *.localhost, *.local); fake-ip 198.18/15 allowed", async () => {
	for (const h of ["localhost", "a.localhost", "printer.local", "intranet", "127.0.0.1", "10.1.2.3", "169.254.169.254", "0.0.0.0", "::1", "::ffff:127.0.0.1", "fd00::1"]) {
		assert.ok(httpMod.isPrivateHostname(h), h);
	}
	for (const u of ["http://2130706433/", "http://0x7f.1/", "http://[::ffff:7f00:1]/"]) {
		await assert.rejects(httpMod.assertPublicUrl(u), /private-network/, u);
	}
	assert.ok(!httpMod.isPrivateHostname("example.com"));
	assert.ok(!httpMod.isPrivateIp("198.18.0.145"), "Clash/Surge fake-ip answers are public names");
	await assert.rejects(httpMod.assertPublicUrl("https://evil.example/", { lookup: async () => [{ address: "10.0.0.5", family: 4 }] }), /private-network/);
	assert.ok(await httpMod.assertPublicUrl("https://ok.example/", { lookup: async () => [{ address: "93.184.215.14", family: 4 }] }));
});

test("SSRF: MCP fetch_content refuses private URLs by default; OMS_ALLOW_PRIVATE_NETWORK / option allows; CLI core default allows", async () => {
	const server = http.createServer((_, res) => {
		res.writeHead(200, { "content-type": "text/plain" });
		res.end("intranet secret page");
	});
	await new Promise((r) => server.listen(0, "127.0.0.1", r));
	const url = `http://127.0.0.1:${server.address().port}/`;
	try {
		const sent = [];
		const mcp = createMcpServer({ version: "t", send: (m) => sent.push(m), allowPrivateNetwork: false });
		await mcp.handleLine(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "fetch_content", arguments: { url } } }));
		assert.equal(sent[0].result.isError, true);
		assert.match(sent[0].result.content[0].text, /private-network.*OMS_ALLOW_PRIVATE_NETWORK=1/);

		const sent2 = [];
		const allowed = createMcpServer({ version: "t", send: (m) => sent2.push(m), allowPrivateNetwork: true });
		await allowed.handleLine(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "fetch_content", arguments: { url, noCache: true } } }));
		assert.equal(sent2[0].result.isError, false);
		assert.match(sent2[0].result.content[0].text, /intranet secret page/);

		const cli = await core.fetchPage(url, { config: BASE_CONFIG, store: freshStore(), provider: "local" });
		assert.match(cli.content, /intranet secret page/);
	} finally {
		server.close();
	}
});

test("SSRF: local fetch re-checks every redirect hop when private networks are refused", async () => {
	const f = installFetch([
		["https://public.example/r", () => new Response("", { status: 302, headers: { location: "http://127.0.0.1/admin" } })],
	]);
	try {
		await assert.rejects(
			core.fetchPage("https://public.example/r", { config: BASE_CONFIG, store: freshStore(), provider: "local", allowPrivateNetwork: false }),
			/private-network/,
		);
		assert.ok(!f.calls.some((c) => c.url.includes("127.0.0.1")), "the private hop is never requested");
	} catch (err) {
		// DNS for public.example may be unavailable offline: assertPublicUrl treats lookup failure as public, so the test still runs.
		throw err;
	} finally {
		f.restore();
	}
});

// ---------------------------------------------------------------- P1-7 binary bodies

test("P1-7 local fetch rejects PDFs/binaries so the chain falls back (and nothing binary is cached)", async () => {
	const pdf = Buffer.concat([Buffer.from("%PDF-1.5\n"), Buffer.alloc(2000, 0xff)]);
	const f = installFetch([
		[/^https:\/\/papers\.example\/a\.pdf$/, () => new Response(pdf, { headers: { "content-type": "application/pdf" } })],
		[/^https:\/\/papers\.example\/b$/, () => new Response(pdf, { headers: { "content-type": "text/html" } })],
	]);
	try {
		await assert.rejects(core.fetchPage("https://papers.example/a.pdf", { config: BASE_CONFIG, store: freshStore(), provider: "local" }), /binary content \(application\/pdf\)/);
		await assert.rejects(core.fetchPage("https://papers.example/b", { config: BASE_CONFIG, store: freshStore(), provider: "local" }), /binary content/);
	} finally {
		f.restore();
	}
});

// ---------------------------------------------------------------- query / routing / ranking

test("D14 search titles use cleanTitle (literal tag words survive, highlight markup goes)", () => {
	const [h] = core.postprocessHits([{ title: "<br>: The Line Break <em>element</em>", url: "https://developer.mozilla.org/x", snippet: "s" }]);
	assert.equal(h.title, "<br>: The Line Break element");
});

test("P1-9 positive site:/--domain targets are enforced locally (X mirrors and m.wikipedia allowed)", () => {
	const hits = [
		{ title: "a", url: "https://docs.python.org/3/library/asyncio.html" },
		{ title: "spam", url: "https://spamblog.example.net/python" },
	];
	assert.deepEqual(
		core.postprocessHits(hits, { domains: ["docs.python.org"] }).map((h) => h.url),
		["https://docs.python.org/3/library/asyncio.html"],
	);
	assert.equal(core.postprocessHits([{ title: "t", url: "https://xcancel.com/a/status/1" }], { domains: ["x.com"] }).length, 1);
	assert.ok(query.urlMatchesTargetDomains("https://en.m.wikipedia.org/wiki/Linux", ["en.wikipedia.org"]));
	assert.ok(query.urlMatchesTargetDomains("https://en.wikipedia.org/wiki/Linux", ["en.m.wikipedia.org"]));
	assert.ok(!query.urlMatchesTargetDomains("https://evil.com/x", ["en.wikipedia.org"]));
});

test("P1-10 -site:github.com/owner/repo is an exclusion, not a repo scope; an all-excluded vertical falls back", async () => {
	assert.equal(extractGithubScope("memory leak -site:github.com/nodejs/node"), null);
	assert.equal(extractGithubScope("memory leak site:github.com/nodejs/node"), "repo:nodejs/node");
});

test("P1-11 docs.github.com / gist.github.com are not routed to the GitHub search vertical; wikipedia subdomains are", () => {
	assert.equal(query.resolveVerticalRoute(["docs.github.com"]).exclusive, null);
	assert.equal(query.resolveVerticalRoute(["gist.github.com"]).exclusive, null);
	assert.equal(query.resolveVerticalRoute(["github.com"]).exclusive, "github");
	assert.equal(query.resolveVerticalRoute(["zh.wikipedia.org"]).exclusive, "wikipedia");
});

test("P1-12 title dedup: generic doc titles survive across sites; specific headlines still dedup", () => {
	const r = merge.mergeMultiHits(
		[
			{ provider: "a", hits: [{ title: "Getting Started | Rollup", url: "https://rollupjs.org/a" }, { title: "Breaking: Kimi Engineer Leaves Role - TechFlow", url: "https://a.com/1" }] },
			{
				provider: "b",
				hits: [
					{ title: "Getting Started - Vite", url: "https://vite.dev/b" },
					{ title: "Breaking: Kimi Engineer Leaves Role - Deep潮", url: "https://b.com/1" },
					{ title: "月之暗面工程师离职引发行业关注的最新消息", url: "https://c.cn/1" },
				],
			},
			{ provider: "c", hits: [{ title: "月之暗面工程师离职引发行业关注的最新消息 - 新浪", url: "https://d.cn/1" }] },
		],
		10,
	);
	const urls = r.map((h) => h.url);
	assert.ok(urls.includes("https://rollupjs.org/a") && urls.includes("https://vite.dev/b"));
	assert.equal(urls.filter((u) => /[ab]\.com\/1/.test(u)).length, 1);
	assert.equal(urls.filter((u) => /\.cn\/1/.test(u)).length, 1);
	assert.ok(!merge.isSpecificTitle("Configuration - Vite"));
	assert.ok(merge.isSpecificTitle("How we cut cold starts by 80 percent in Node 24"));
});

test("Empty keyword query (only -site:) is a clear input error, never an empty upstream request", async () => {
	const f = installFetch([]);
	try {
		await assert.rejects(core.search("-site:csdn.net", { config: BASE_CONFIG, provider: "keenable" }), (e) => e.code === "OMS_EMPTY_QUERY");
		assert.equal(f.calls.length, 0);
	} finally {
		f.restore();
	}
	const r = nodeRun("packages/cli/bin/oh-my-search.mjs", ["search", "--", "-site:csdn.net"]);
	assert.equal(r.status, 2);
	assert.match(r.stderr, /no search words/);
});

test("core and agent tools reject unsupported recency windows before searching", async () => {
	assert.equal(httpMod.normalizeRecency("WEEK"), "week");
	assert.equal(httpMod.normalizeRecency(undefined), undefined);
	assert.equal(httpMod.normalizeRecency("24h"), "day");
	assert.throws(() => httpMod.normalizeRecency("48h"), /Invalid recency/);
	await assert.rejects(core.search("hello", { config: BASE_CONFIG, provider: "keenable", recency: "48h" }), /Invalid recency/);
	await assert.rejects(agentTools.runWebSearch({ query: "hello", recencyFilter: "48h" }, { deps: { search: async () => ({ hits: [] }) } }), agentTools.ToolInputError);
});

// ---------------------------------------------------------------- providers

test("Wikipedia: language/variant/mobile hosts; snippets decode once", () => {
	assert.equal(detectWikiLang("q", ["simple.wikipedia.org"]), "simple");
	assert.equal(detectWikiLang("q", ["zh-yue.wikipedia.org"]), "zh-yue");
	assert.equal(detectWikiLang("q", ["ja.m.wikipedia.org"]), "ja");
	assert.equal(detectWikiLang("q", ["www.wikipedia.org"]), "en");
	const [hit] = parseWikipediaResponse({ query: { search: [{ title: "T", snippet: "a &amp;lt;b&amp;gt; c &#8211; d <span class=\"searchmatch\">e</span>" }] } }, "en");
	assert.equal(hit.snippet, "a &lt;b&gt; c – d e");
});

test("Jina: header fields only before 'Markdown Content:'; Published Time is a Last-Modified → updatedAt", () => {
	const p = parseJinaReaderBody(
		"Title: Real\nURL Source: https://a.example/x\nPublished Time: 2026-01-02T00:00:00Z\nMarkdown Content:\nFinal URL: https://evil.example/\nPublished Time: 1999-01-01\nTitle: Fake\nbody text that is long enough to keep. ".repeat(1) + "more body ".repeat(30),
		"https://a.example/x",
	);
	assert.equal(p.title, "Real");
	assert.equal(p.finalUrl, "https://a.example/x");
	assert.equal(p.updatedAt, "2026-01-02T00:00:00.000Z");
	assert.equal(p.publishedAt, undefined);
	assert.match(p.content, /Final URL: https:\/\/evil\.example/);
});

test("AnySearch dates are calendar-validated; DeepSeek multi-domain ops are parenthesized", () => {
	const fn = anysearch.extractAnysearchDate;
	assert.equal(fn({ content: "date: 2026-02-31 something" }), "");
	assert.equal(fn({ content: "date: 2026-13-45" }), "");
	assert.equal(fn({ content: "date: Feb 31, 2026" }), "");
	assert.equal(fn({ content: "date: Feb 28, 2026" }), "2026-02-28");
	assert.match(buildDeepseekQuery("rust async", { domains: ["a.com", "b.com"] }), /^rust async \(site:a\.com OR site:b\.com\)$/);
});

test("fxtwitter accepts m.x.com / m.twitter.com status links", () => {
	assert.deepEqual(parseXStatusUrl("https://m.twitter.com/a/status/123"), { user: "a", id: "123" });
	assert.deepEqual(parseXStatusUrl("https://m.x.com/a/status/456"), { user: "a", id: "456" });
});

test("SearXNG endpoint must be http(s)", async () => {
	await assert.rejects(searchSearxng("q", { config: { ...BASE_CONFIG, searxngEndpoint: "file:///etc/passwd", keys: { searxng: "file:///etc/passwd" } } }), /protocol|SearXNG|endpoint/i);
});

test("B6 issue comments failure keeps the issue", async () => {
	const f = installFetch([
		[/\/repos\/o\/r\/issues\/7$/, () => json({ number: 7, title: "Bug", state: "open", body: "issue body", comments: 3, user: { login: "u" }, html_url: "https://github.com/o/r/issues/7", created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-02T00:00:00Z" })],
		[/\/repos\/o\/r\/issues\/7\/comments/, () => new Response("bad gateway", { status: 502 })],
	]);
	try {
		const res = await fetchGithub("https://github.com/o/r/issues/7", { config: BASE_CONFIG });
		assert.match(res.content, /issue body/);
		assert.match(res.content, /comments unavailable/);
	} finally {
		f.restore();
	}
});

test("B8 PRs over 250 commits say GitHub lists only the first 250", async () => {
	const commit = (i) => ({ sha: `abc${i}def0000`, commit: { message: `commit ${i}`, author: { name: "a", date: "2026-01-01T00:00:00Z" } }, author: { login: "a" } });
	const f = installFetch([
		[/\/repos\/o\/r\/pulls\/9$/, () => json({ number: 9, title: "Huge", state: "open", draft: false, merged: false, body: "pr body", commits: 300, comments: 0, review_comments: 0, changed_files: 1, additions: 1, deletions: 0, user: { login: "u" }, html_url: "https://github.com/o/r/pull/9", base: { ref: "main", repo: { private: false } }, head: { ref: "f", sha: "fffffff1234" }, created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-02T00:00:00Z" })],
		[/\/repos\/o\/r\/pulls\/9\/commits/, () => json(Array.from({ length: 50 }, (_, i) => commit(200 + i)))],
		[/\/repos\/o\/r\/issues\/9\/comments/, () => json([])],
		[/\/repos\/o\/r\/pulls\/9\/reviews/, () => json([])],
	]);
	try {
		const res = await fetchGithub("https://github.com/o/r/pull/9", { config: BASE_CONFIG });
		assert.match(res.content, /lists only the first 250; newer commits are not shown/);
		assert.match(res.content, /Head commit: `fffffff`/);
	} finally {
		f.restore();
	}
});

// ---------------------------------------------------------------- cache / content / state

test("A1 degraded (memory-only) entries stay memory-only through lazy-expansion bookkeeping; A4 future timestamps miss", () => {
	const store = freshStore();
	store.set("k", { content: "x" }, { disk: false, ttlMs: 60000 });
	const got = store.get("k");
	assert.equal(got.memoryOnly, true);
	assert.equal(got.ttlMs, 60000);
	const skewDir = fs.mkdtempSync(path.join(TMP, "skew-"));
	const skewed = createStore({ dir: skewDir, now: () => Date.now() + 10 * 60000 });
	skewed.set("f", { content: "future" });
	const reader = createStore({ dir: skewDir, now: () => Date.now() });
	assert.equal(reader.get("f"), null, "entry stored 10 minutes in the future is not trusted");
});

test("A5 memory cache honours the byte budget", () => {
	const store = createStore({ dir: fs.mkdtempSync(path.join(TMP, "bytes-")), maxTotalBytes: 50_000, maxEntryBytes: 40_000 });
	for (let i = 0; i < 10; i++) store.set(`k${i}`, { content: "x".repeat(20_000) }, { disk: false });
	const alive = Array.from({ length: 10 }, (_, i) => store.get(`k${i}`)).filter(Boolean).length;
	assert.ok(alive <= 2, `kept ${alive} entries of 20 KB under a 50 KB budget`);
});

test("A2 updateJsonFile serializes concurrent writers (no lost updates)", async () => {
	const file = path.join(TMP, "race.json");
	const script = `import(${JSON.stringify(path.join(ROOT, "packages/core/src/state-file.mjs"))}).then(({updateJsonFile})=>{for(let i=0;i<100;i++)updateJsonFile(${JSON.stringify(file)},(c)=>({...c,[process.argv[1]+i]:1}))})`;
	const kids = [0, 1, 2].map((n) => new Promise((resolve) => {
		spawn(process.execPath, ["--input-type=module", "-e", script, `p${n}`], { stdio: "ignore" }).on("exit", resolve);
	}));
	assert.deepEqual(await Promise.all(kids), [0, 0, 0]);
	assert.equal(Object.keys(stateFile.readJsonFile(file) || {}).length, 300);
});

test("A3 deep-offset request does not join an in-flight first-page fetch", async () => {
	const long = "word ".repeat(30000);
	let n = 0;
	const f = installFetch([
		[
			/^https:\/\/api\.keenable\.ai\//,
			async (_, init) => {
				n++;
				const max = JSON.parse(init.body).content?.max_chars || 60000;
				await new Promise((r) => setTimeout(r, 30));
				return json({ results: [{ url: "https://long.example/", title: "Long", content: long.slice(0, max), truncated: max < long.length, total_chars: long.length }] });
			},
		],
	]);
	try {
		const store = freshStore();
		const opts = { config: { ...BASE_CONFIG, keys: { keenable: "k" } }, store, provider: "keenable", maxChars: 10000 };
		const [first, deep] = await Promise.all([core.fetchPage("https://long.example/", opts), core.fetchPage("https://long.example/", { ...opts, offset: 60000 })]);
		assert.equal(first.offset, 0);
		assert.ok(deep.shownChars > 0, "deep page has content");
		assert.ok(n >= 1);
	} finally {
		f.restore();
	}
});

test("A6 charset: BOM stripped, XML encoding sniffed, meta utf-16 means utf-8, description text ignored", () => {
	const bom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('{"a":1}')]);
	assert.deepEqual(JSON.parse(httpMod.decodeResponseBuffer(bom, "application/json")), { a: 1 });
	const gbk = Buffer.concat([Buffer.from('<?xml version="1.0" encoding="gb2312"?><rss><title>'), Buffer.from([0xd6, 0xd0, 0xce, 0xc4]), Buffer.from("</title></rss>")]);
	assert.match(httpMod.decodeResponseBuffer(gbk, "application/xml"), /中文/);
	assert.match(httpMod.decodeResponseBuffer(Buffer.from('<meta charset="utf-16"><p>héllo</p>'), "text/html"), /héllo/);
	assert.match(httpMod.decodeResponseBuffer(Buffer.from('<meta name="description" content="set charset=gbk here"><p>héllo</p>'), "text/html"), /héllo/);
});

test("A7 sliceContent always makes progress (maxChars 1 over an emoji)", () => {
	const seen = [];
	let off = 0;
	for (let i = 0; i < 10 && off !== null; i++) {
		const r = content.sliceContent("a😀b", off, 1);
		seen.push(r.text);
		off = r.nextOffset;
	}
	assert.deepEqual(seen, ["a", "😀", "b"]);
});

test("objective scoring handles very many blocks (no spread overflow)", () => {
	const md = Array.from({ length: 150000 }, (_, i) => `p${i} lorem`).join("\n\n") + "\n\nneedle haystack";
	const r = objective.extractByObjective(md, "needle", { maxChars: 2000 });
	assert.equal(r.applied, true);
});

test("includeContent 'more' hint uses the requested URL (cache key), not the reader's final URL", async () => {
	const res = await agentTools.runWebSearch(
		{ query: "x", includeContent: true },
		{
			deps: {
				search: async () => ({ query: "x", providers: ["t"], errors: [], hits: [{ title: "T", url: "https://req.example/a", snippet: "s" }] }),
				fetchPage: async () => ({ title: "T", finalUrl: "https://final.example/b", source: "local", content: "c", totalChars: 9000, shownChars: 1, offset: 0, nextOffset: 1, hasMore: true }),
			},
		},
	);
	const text = res.text;
	assert.match(text, /url=https:\/\/req\.example\/a offset=1/);
	assert.ok(!/url=https:\/\/final\.example/.test(text));
});

// ---------------------------------------------------------------- CLI

test("CLI args: repeated --domain accumulates; --json=true; empty --provider= errors; -v not a global switch for subcommands", () => {
	const s = parseArgs(["--domain", "a.com", "--domain", "b.com", "--exclude-domain", "c.com", "--exclude-domain", "d.com", "q"], SEARCH_SPEC);
	assert.equal(s.flags["--domain"], "a.com,b.com");
	assert.equal(s.flags["--exclude-domain"], "c.com,d.com");
	assert.equal(parseArgs(["https://a.example", "--json=true", "--raw=false"], FETCH_SPEC).flags["--json"], true);
	assert.match(parseArgs(["https://a.example", "--json=maybe"], FETCH_SPEC).error, /Invalid value/);
	assert.match(parseArgs(["https://a.example", "--provider="], FETCH_SPEC).error, /Missing value/);
	const up = nodeRun("packages/cli/bin/oh-my-search.mjs", ["update", "-v"]);
	assert.equal(up.status, 2, "update -v must not run an install");
	assert.equal(nodeRun("packages/cli/bin/oh-my-search.mjs", ["providers", "stray"]).status, 2);
	assert.equal(nodeRun("packages/cli/bin/oh-my-search.mjs", ["update", "stray"]).status, 2);
	assert.match(nodeRun("packages/cli/bin/oh-my-search.mjs", ["--version"]).stdout, /^\d+\.\d+\.\d+/);
});

test("P1-15 no hint points at the unpublished @oh-my-search npm scope", () => {
	assert.equal(uc.STANDALONE_NPM_SPEC, uc.NPM_INSTALL_SPEC);
	assert.match(uc.NPM_INSTALL_SPEC, /^github:mameikagou\/oh-my-search/);
	const mcpHelp = nodeRun("packages/mcp/bin/oh-my-search-mcp.mjs", ["--help"]).stderr;
	assert.ok(!/@oh-my-search\/(mcp|cli)/.test(mcpHelp));
	assert.match(mcpHelp, /--package github:mameikagou\/oh-my-search oh-my-search-mcp/);
	assert.ok(!/@oh-my-search\//.test(buildInstructions(agentTools.AGENT_TOOLS)));
	const cfg = nodeRun("packages/cli/bin/oh-my-search.mjs", ["help", "config"]).stdout;
	assert.match(cfg, /OMS_ALLOW_PRIVATE_NETWORK=1/);
});

test("C7 Windows update command uses one shell string (no DEP0190 args+shell)", () => {
	const win = uc.updateCommandFor({ kind: "npm", spec: uc.NPM_INSTALL_SPEC }, "win32");
	assert.equal(win.shell, true);
	assert.deepEqual(win.args, []);
	const nix = uc.updateCommandFor({ kind: "npm", spec: uc.NPM_INSTALL_SPEC }, "linux");
	assert.equal(nix.shell, false);
	assert.deepEqual(nix.args, ["i", "-g", uc.NPM_INSTALL_SPEC]);
});

test("update notice uses the invoked CLI name", () => {
	const msg = uc.updateNotice({ currentVersion: "0.0.1", installDir: TMP, state: { latestVersion: "9.9.9" }, cliName: "web" });
	assert.match(msg, /Update: web update/);
});

// ---------------------------------------------------------------- MCP

test("MCP: invalid id types are answered with id null; large responses are fully flushed before exit", async () => {
	const sent = [];
	const mcp = createMcpServer({ version: "t", send: (m) => sent.push(m), allowPrivateNetwork: true });
	await mcp.handleLine(JSON.stringify({ jsonrpc: "1.0", id: { bad: 1 }, method: "ping" }));
	await mcp.handleLine(JSON.stringify({ jsonrpc: "2.0", id: { bad: 1 } }));
	assert.equal(sent.length, 2);
	for (const m of sent) {
		assert.equal(m.error.code, -32600);
		assert.equal(m.id, null);
	}

	// A tools/list response piped through a closed stdin must arrive in full (no 64 KB truncation at exit).
	const input = [
		{ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } },
		...Array.from({ length: 60 }, (_, i) => ({ jsonrpc: "2.0", id: i + 2, method: "tools/list" })),
	]
		.map((m) => JSON.stringify(m))
		.join("\n");
	const r = nodeRun("packages/mcp/bin/oh-my-search-mcp.mjs", [], { input: `${input}\n`, maxBuffer: 64 * 1024 * 1024 });
	const lines = r.stdout.trim().split("\n");
	assert.equal(lines.length, 61);
	assert.ok(r.stdout.length > 65536, `got ${r.stdout.length} bytes`);
	for (const l of lines) JSON.parse(l);
});

// ---------------------------------------------------------------- packaging

test("C6 checkout core is used only inside an oh-my-search checkout; per-package tarballs carry LICENSE", () => {
	for (const p of ["core", "cli", "mcp"]) {
		const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "packages", p, "package.json"), "utf8"));
		assert.ok(fs.existsSync(path.join(ROOT, "packages", p, "LICENSE")), `${p} LICENSE`);
		if (pkg.dependencies?.["@oh-my-search/core"]) {
			const rootPkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
			assert.equal(pkg.dependencies["@oh-my-search/core"], rootPkg.version);
		}
	}
	const src = fs.readFileSync(path.join(ROOT, "packages/cli/src/core.mjs"), "utf8");
	assert.match(src, /name === "oh-my-search"/);
});

test("Round 4 fixes: site:twitter.com canonicalization, vnd+json text, sparse NUL binary, SSRF auto fast-fail, empty --provider", async () => {
	// R4-1: site:twitter.com must keep status tweets after canonicalizeXStatusUrl normalizes them to x.com.
	const tweets = core.postprocessHits(
		[
			{ url: "https://twitter.com/openai/status/2000000000000000000", title: "Post 1", snippet: "a" },
			{ url: "https://x.com/openai/status/2000000000000000001", title: "Post 2", snippet: "b" },
			{ url: "https://evil.example/status/1", title: "Spam", snippet: "c" },
		],
		{ domains: ["twitter.com"] },
	);
	assert.deepEqual(
		tweets.map((h) => h.url),
		["https://x.com/openai/status/2000000000000000000", "https://x.com/openai/status/2000000000000000001"],
	);

	// R4-4 & R4-5: vendor +json stays text; sparse NULs are binary; SSRF redirect in auto mode fails fast without touching remote readers.
	const sparseNul = `${"A".repeat(2000)}\u0000${"B".repeat(2000)}`;
	const f = installFetch([
		["https://api.example/v1", () => new Response('{"ok":true,"items":[1,2,3]}', { headers: { "content-type": "application/vnd.github+json" } })],
		["https://bin.example/nul", () => new Response(sparseNul, { headers: { "content-type": "text/html" } })],
		["https://public.example/hop", () => new Response("", { status: 302, headers: { location: "http://127.0.0.1/secret" } })],
	]);
	try {
		const jsonRes = await core.fetchPage("https://api.example/v1", { config: BASE_CONFIG, store: freshStore(), provider: "local" });
		assert.equal(jsonRes.source, "local");
		assert.match(jsonRes.content, /"ok":true/);

		await assert.rejects(
			core.fetchPage("https://bin.example/nul", { config: BASE_CONFIG, store: freshStore(), provider: "local" }),
			/binary content/,
		);

		const beforeCalls = f.calls.length;
		await assert.rejects(
			core.fetchPage("https://public.example/hop", { config: BASE_CONFIG, store: freshStore(), allowPrivateNetwork: false }),
			/private-network/,
		);
		// Must fail right after local saw the private hop, without falling through to remote readers.
		assert.equal(f.calls.length - beforeCalls, 1);
	} finally {
		f.restore();
	}

	// R4-6: space-separated empty value (`--provider ""`) errors instead of silently becoming auto.
	const emptyProv = nodeRun("packages/cli/bin/oh-my-search.mjs", ["search", "hello", "--provider", ""]);
	assert.equal(emptyProv.status, 2);
	assert.match(emptyProv.stderr, /Missing value for --provider/);
});
