import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "free-web-v030-"));
process.env.FREE_WEB_CACHE_DIR = TMP;
delete process.env.FREE_WEB_NO_CACHE;
delete process.env.GITHUB_TOKEN;
delete process.env.GH_TOKEN;
delete process.env.FREE_WEB_GITHUB_USE_GH_CLI;

const { canonicalCacheUrl, createStore } = await import("../packages/core/src/cache.mjs");
const { FETCH_SPEC, SEARCH_SPEC, parseArgs } = await import("../packages/cli/src/cli-args.mjs");
const { formatPageFooter, parseLineAnchor, sliceContent, sliceLines } = await import("../packages/core/src/content.mjs");
const { cleanSnippet } = await import("../packages/core/src/html.mjs");
const { fetchPage, postprocessHits } = await import("../packages/core/src/index.mjs");
const { mergeMultiHits } = await import("../packages/core/src/merge.mjs");
const { _setGhCliRunner, parseGithubUrl, parseReleasesAtom, resolveGithubToken } = await import("../packages/core/src/providers/github-fetch.mjs");
const { parseGithubIssuesResponse } = await import("../packages/core/src/providers/github.mjs");
const { searchKeenable } = await import("../packages/core/src/providers/keenable.mjs");
const { parseSearchQuery, urlMatchesAnyDomain } = await import("../packages/core/src/query.mjs");

const BASE_CONFIG = Object.freeze({ keys: {}, github: { useGhCli: false }, clientName: "free-web-test" });

// ---------------------------------------------------------------------------
// fetch mocking helpers
// ---------------------------------------------------------------------------

function jsonResponse(data, { status = 200, headers = {} } = {}) {
	return new Response(JSON.stringify(data), {
		status,
		headers: { "content-type": "application/json", ...headers },
	});
}

function installFetch(routes) {
	const calls = [];
	const original = globalThis.fetch;
	globalThis.fetch = async (input, init = {}) => {
		const url = typeof input === "string" ? input : input.url;
		calls.push({ url, init });
		for (const [matcher, handler] of routes) {
			if (typeof matcher === "string" ? url === matcher : matcher.test(url)) {
				return handler(url, init);
			}
		}
		return new Response("not found", { status: 404 });
	};
	return {
		calls,
		count: (re) => calls.filter((c) => re.test(c.url)).length,
		restore: () => {
			globalThis.fetch = original;
		},
	};
}

function freshStore(extra = {}) {
	return createStore({ dir: fs.mkdtempSync(path.join(TMP, "store-")), ...extra });
}

function longArticleHtml(paragraphs = 120) {
	const body = Array.from({ length: paragraphs }, (_, i) => `<p>Paragraph ${i + 1}: ${"lorem ipsum dolor sit amet ".repeat(8)}</p>`).join("\n");
	return `<!doctype html><html><head><title>Long Doc</title></head><body><nav>Home | Docs</nav><article><h1>Long Doc</h1>${body}</article></body></html>`;
}

// ---------------------------------------------------------------------------
// CLI argument parsing
// ---------------------------------------------------------------------------

test("search args: unknown dash tokens are query text, known flags still parse", () => {
	const r = parseArgs(["claude", "--dangerously-skip-permissions", "-site:csdn.net", "--agent", "4x", "-n", "5", "--json"], SEARCH_SPEC);
	assert.equal(r.error, null);
	assert.deepEqual(r.pos, ["claude", "--dangerously-skip-permissions", "-site:csdn.net", "--agent", "4x"]);
	assert.equal(r.flags["--num"], "5");
	assert.equal(r.flags["--json"], true);
});

test("search args: -n only consumes integers; -h/-v only as the sole argument; -- forces query text", () => {
	const a = parseArgs(["grep", "-n", "含义"], SEARCH_SPEC);
	assert.deepEqual(a.pos, ["grep", "-n", "含义"]);
	assert.equal(a.flags["--num"], undefined);

	const b = parseArgs(["ls", "-h", "meaning"], SEARCH_SPEC);
	assert.equal(b.help, false);
	assert.deepEqual(b.pos, ["ls", "-h", "meaning"]);
	assert.equal(parseArgs(["-h"], SEARCH_SPEC).help, true);
	assert.equal(parseArgs(["--help"], SEARCH_SPEC).help, true);

	const c = parseArgs(["foo", "--", "--json", "-n", "3"], SEARCH_SPEC);
	assert.deepEqual(c.pos, ["foo", "--json", "-n", "3"]);
	assert.equal(c.flags["--json"], undefined);
});

test("search args: near-miss flags become query text with a did-you-mean notice", () => {
	const r = parseArgs(["rust", "async", "--max-snipet", "100"], SEARCH_SPEC);
	assert.equal(r.error, null);
	assert.deepEqual(r.pos, ["rust", "async", "--max-snipet", "100"]);
	assert.match(r.notices.join("\n"), /did you mean --max-snippet/);
});

test("fetch args stay strict with suggestions and integer validation", () => {
	assert.match(parseArgs(["https://x.test", "--max-char", "100"], FETCH_SPEC).error, /Unknown option: --max-char \(did you mean --max-chars\?\)/);
	assert.match(parseArgs(["https://x.test", "--bogus"], FETCH_SPEC).error, /Unknown option: --bogus/);
	assert.match(parseArgs(["https://x.test", "--offset", "abc"], FETCH_SPEC).error, /Invalid value for --offset/);
	const ok = parseArgs(["https://x.test", "--offset=1200", "--no-cache"], FETCH_SPEC);
	assert.equal(ok.error, null);
	assert.equal(ok.flags["--offset"], "1200");
	assert.equal(ok.flags["--no-cache"], true);
});

// ---------------------------------------------------------------------------
// Query parsing, exclusions, snippet cleaning
// ---------------------------------------------------------------------------

test("parseSearchQuery extracts -site: exclusions and '-domain' filter entries", () => {
	const p = parseSearchQuery("vite hmr broken -site:csdn.net site:github.com", ["-www.jianshu.com"], ["zhihu.com"]);
	assert.equal(p.cleanQuery, "vite hmr broken");
	assert.deepEqual(p.domains, ["github.com"]);
	assert.deepEqual(p.excludeDomains, ["jianshu.com", "zhihu.com", "csdn.net"]);
	assert.equal(urlMatchesAnyDomain("https://blog.csdn.net/x/1", ["csdn.net"]), true);
	assert.equal(urlMatchesAnyDomain("https://notcsdn.net/x", ["csdn.net"]), false);
	// No directives: query untouched
	assert.equal(parseSearchQuery("--agent 4x flag").cleanQuery, "--agent 4x flag");
});

test("postprocessHits hard-filters excluded domains and cleans snippets on every path", () => {
	const hits = postprocessHits(
		[
			{ title: "A &amp;lt;b&amp;gt;bold&amp;lt;/b&amp;gt;", url: "https://blog.csdn.net/a", snippet: "x", sources: ["k"] },
			{ title: "Keep", url: "https://example.com/k", snippet: "Use &lt;span class=&quot;hl&quot;&gt;Vec&lt;/span&gt;&lt;T&gt; here", sources: ["k"] },
		],
		{ excludeDomains: ["csdn.net"] },
	);
	assert.equal(hits.length, 1);
	assert.equal(hits[0].snippet, "Use Vec<T> here");
});

test("cleanSnippet decodes double-escaped entities without eating code generics", () => {
	assert.equal(cleanSnippet("&amp;lt;span&amp;gt;hello&amp;lt;/span&amp;gt; world"), "hello world");
	assert.equal(cleanSnippet("<em>Rust</em> Vec<T> and Option<String>"), "Rust Vec<T> and Option<String>");
	assert.equal(cleanSnippet("avoid &lt;script&gt; injection"), "avoid <script> injection");
	assert.equal(cleanSnippet("line<br/>break<p>para</p>"), "line break para");
});

// ---------------------------------------------------------------------------
// Dates (Z5)
// ---------------------------------------------------------------------------

test("keenable crawl time is never reported as publishedAt", async () => {
	const mock = installFetch([
		[/api\.keenable\.ai\/v1\/search/, () => jsonResponse({ results: [
			{ title: "Old", url: "https://a.test/old", snippet: "s", acquired_at: "2026-11-30T00:00:00Z" },
			{ title: "Dated", url: "https://a.test/new", snippet: "s", published_at: "2026-11-29T00:00:00Z", acquired_at: "2026-11-30T00:00:00Z" },
		] })],
	]);
	try {
		const { hits } = await searchKeenable("q", { config: BASE_CONFIG, num: 5 });
		assert.equal(hits[0].publishedAt, "");
		assert.equal(hits[0].crawledAt, "2026-11-30T00:00:00.000Z", "full UTC timestamp kept (v0.4.3)");
		assert.equal(hits[1].publishedAt, "2026-11-29T00:00:00.000Z");
	} finally {
		mock.restore();
	}
});

test("GitHub issue search uses created_at as publishedAt and keeps updatedAt separately", () => {
	const [hit] = parseGithubIssuesResponse({ items: [{
		number: 1, title: "t", html_url: "https://github.com/o/r/issues/1", repository_url: "https://api.github.com/repos/o/r",
		state: "open", created_at: "2025-01-01T00:00:00Z", updated_at: "2026-11-30T00:00:00Z",
	}] });
	assert.equal(hit.publishedAt, "2025-01-01T00:00:00.000Z");
	assert.equal(hit.updatedAt, "2026-11-30T00:00:00.000Z");
	const merged = mergeMultiHits([{ provider: "github", hits: [hit] }], 5);
	assert.equal(merged[0].updatedAt, "2026-11-30T00:00:00.000Z");
});

// ---------------------------------------------------------------------------
// Content windowing
// ---------------------------------------------------------------------------

test("sliceContent pages without gaps/overlap and reports honest totals", () => {
	const doc = Array.from({ length: 400 }, (_, i) => `Line ${i} — 中文内容 😀 sentence.`).join("\n");
	let offset = 0;
	let rebuilt = "";
	let guard = 0;
	while (true) {
		const w = sliceContent(doc, offset, 997);
		assert.equal(w.totalChars, doc.length);
		assert.equal(w.offset, offset);
		assert.equal(w.text.length, w.shownChars);
		assert.ok(!/[\uD800-\uDBFF]$/.test(w.text), "never ends on a lone high surrogate");
		rebuilt += w.text;
		if (!w.hasMore) {
			assert.equal(w.nextOffset, null);
			break;
		}
		offset = w.nextOffset;
		assert.ok(++guard < 100);
	}
	assert.equal(rebuilt, doc);
});

test("formatPageFooter and line anchors", () => {
	assert.equal(formatPageFooter({ offset: 0, shownChars: 10, totalChars: 10, hasMore: false }), "");
	const f = formatPageFooter({ offset: 0, shownChars: 100, totalChars: 500, hasMore: true, nextOffset: 100, cached: true, cacheAgeMs: 61000 });
	assert.equal(f, "[oh-my-search: chars 0–100 of 500 · next: --offset 100 · cached 1m ago]");
	assert.match(formatPageFooter({ offset: 0, shownChars: 100, totalChars: 500, hasMore: true, nextOffset: 100 }, { style: "tool" }), /next: offset=100/);
	assert.deepEqual(parseLineAnchor("#L10-L20"), { from: 10, to: 20 });
	assert.deepEqual(parseLineAnchor("#L7"), { from: 7, to: 7 });
	assert.equal(parseLineAnchor("#readme"), null);
	const sel = sliceLines("a\nb\nc\nd", 2, 3);
	assert.equal(sel.text, "2  b\n3  c");
	assert.equal(sel.totalLines, 4);
});

// ---------------------------------------------------------------------------
// Cache
// ---------------------------------------------------------------------------

test("canonicalCacheUrl keeps meaningful params and drops tracking/fragment", () => {
	assert.equal(
		canonicalCacheUrl("https://Example.com:443/a?page=2&utm_source=x&ref=main&fbclid=1#top"),
		"https://example.com/a?page=2&ref=main",
	);
});

test("cache store: TTL, disk persistence, memory-only entries, 0600 files, env kill-switch", () => {
	let t = 1_000_000;
	const dir = fs.mkdtempSync(path.join(TMP, "ttl-"));
	const a = createStore({ dir, ttlMs: 1000, now: () => t });
	a.set("k", { content: "hello" });
	a.set("private", { content: "secret" }, { disk: false });
	const files = fs.readdirSync(dir).filter((f) => f.endsWith(".json"));
	assert.equal(files.length, 1);
	assert.equal(fs.statSync(path.join(dir, files[0])).mode & 0o777, 0o600);

	const b = createStore({ dir, ttlMs: 1000, now: () => t });
	assert.deepEqual(b.get("k").value, { content: "hello" });
	assert.equal(b.get("private"), null);
	t += 1500;
	assert.equal(a.get("k"), null);

	process.env.FREE_WEB_NO_CACHE = "1";
	try {
		assert.equal(a.set("z", { content: "x" }), false);
		assert.equal(a.get("z"), null);
	} finally {
		delete process.env.FREE_WEB_NO_CACHE;
	}
});

// ---------------------------------------------------------------------------
// fetchPage: pagination + cache
// ---------------------------------------------------------------------------

test("fetchPage paginates from one network fetch with honest metadata (no truncation marker in content)", async () => {
	const url = "https://docs.test/long?utm_source=feed";
	const mock = installFetch([[/^https:\/\/docs\.test\/long/, () => new Response(longArticleHtml(), { headers: { "content-type": "text/html" } })]]);
	const store = freshStore();
	try {
		const p1 = await fetchPage(url, { config: BASE_CONFIG, maxChars: 2000, store });
		assert.equal(p1.cached, false);
		assert.equal(p1.offset, 0);
		assert.ok(p1.totalChars > 10000, `totalChars ${p1.totalChars}`);
		assert.equal(p1.hasMore, true);
		assert.ok(!p1.content.includes("[truncated"));
		assert.ok(p1.content.length <= 2000);

		const p2 = await fetchPage("https://docs.test/long", { config: BASE_CONFIG, maxChars: 2000, offset: p1.nextOffset, store });
		assert.equal(p2.cached, true);
		assert.equal(p2.offset, p1.nextOffset);
		assert.equal(p2.totalChars, p1.totalChars);
		assert.equal(mock.count(/docs\.test/), 1, "second page must not hit the network");

		const p3 = await fetchPage("https://docs.test/long", { config: BASE_CONFIG, maxChars: 2000, noCache: true, store });
		assert.equal(p3.cached, false);
		assert.equal(mock.count(/docs\.test/), 2);

		// Different query string = different document
		await fetchPage("https://docs.test/long?page=2", { config: BASE_CONFIG, maxChars: 2000, store });
		assert.equal(mock.count(/docs\.test/), 3);
	} finally {
		mock.restore();
	}
});

test("fetchPage coalesces concurrent identical fetches", async () => {
	const mock = installFetch([[/^https:\/\/docs\.test\/same/, async () => {
		await new Promise((r) => setTimeout(r, 30));
		return new Response(longArticleHtml(20), { headers: { "content-type": "text/html" } });
	}]]);
	const store = freshStore();
	try {
		const [a, b] = await Promise.all([
			fetchPage("https://docs.test/same", { config: BASE_CONFIG, store }),
			fetchPage("https://docs.test/same#section", { config: BASE_CONFIG, store }),
		]);
		assert.equal(a.totalChars, b.totalChars);
		assert.equal(mock.count(/docs\.test/), 1);
	} finally {
		mock.restore();
	}
});

test("keenable upstream truncation is reported and lazily expanded when paging past it", async () => {
	const full = "K".repeat(150000);
	const mock = installFetch([
		[/^https:\/\/spa\.test\//, () => new Response("<html><body><div id=app></div></body></html>", { headers: { "content-type": "text/html" } })],
		[/api\.keenable\.ai\/v1\/fetch/, (_u, init) => {
			const max = JSON.parse(init.body).content.max_chars;
			return jsonResponse({ results: [{
				url: "https://spa.test/doc", title: "SPA", content: full.slice(0, max),
				truncated: max < full.length, total_chars: full.length,
			}] });
		}],
	]);
	const store = freshStore();
	try {
		const p1 = await fetchPage("https://spa.test/doc", { config: BASE_CONFIG, maxChars: 40000, store });
		assert.equal(p1.source, "keenable");
		assert.equal(p1.totalChars, 60000);
		assert.equal(p1.upstreamTruncated, true);
		assert.equal(p1.upstreamTotalChars, 150000);
		assert.match(formatPageFooter(p1), /truncated upstream \(150000 chars reported\)/);

		const p2 = await fetchPage("https://spa.test/doc", { config: BASE_CONFIG, maxChars: 40000, offset: 50000, store });
		assert.equal(p2.totalChars, 150000);
		assert.equal(p2.upstreamTruncated, false);
		assert.equal(p2.offset, 50000);
		assert.equal(mock.count(/keenable/), 2);
	} finally {
		mock.restore();
	}
});

test("objective: remote excerpt is returned but never cached as the full document", async () => {
	let localCalls = 0;
	const mock = installFetch([
		[/^https:\/\/terms\.test\//, () => {
			localCalls++;
			if (localCalls === 1) return new Response("Forbidden", { status: 403 });
			return new Response(longArticleHtml(), { headers: { "content-type": "text/html" } });
		}],
		[/api\.keenable\.ai\/v1\/fetch/, () => jsonResponse({ results: [{ url: "https://terms.test/tos", title: "ToS", content: "Refunds: 30 days." }] })],
	]);
	const store = freshStore();
	try {
		const ex = await fetchPage("https://terms.test/tos", { config: BASE_CONFIG, objective: "refund policy", store });
		assert.equal(ex.source, "keenable");
		assert.equal(ex.objectiveApplied, true);
		assert.equal(ex.extraction, "excerpt");

		const fullDoc = await fetchPage("https://terms.test/tos", { config: BASE_CONFIG, store });
		assert.equal(fullDoc.source, "local");
		assert.equal(fullDoc.cached, false);
		assert.ok(fullDoc.totalChars > 10000);
	} finally {
		mock.restore();
	}
});

// ---------------------------------------------------------------------------
// GitHub route
// ---------------------------------------------------------------------------

test("parseGithubUrl routes user/repo/blob/issue/pull/releases and ignores other pages", () => {
	assert.deepEqual(
		{ ...parseGithubUrl("https://github.com/o/r/blob/main/src/a.ts#L3-L9"), fragment: undefined },
		{ kind: "blob", owner: "o", repo: "r", rawPath: "main/src/a.ts", ref: "main", filePath: "src/a.ts", fragment: undefined },
	);
	assert.equal(parseGithubUrl("https://github.com/o/r/pull/12/files").kind, "pull");
	assert.equal(parseGithubUrl("https://github.com/o/r/issues/7").number, 7);
	assert.equal(parseGithubUrl("https://github.com/o/r/releases/tag/v1.2.0").tag, "v1.2.0");
	assert.equal(parseGithubUrl("https://github.com/o/r/releases/latest").latest, true);
	assert.deepEqual(parseGithubUrl("https://github.com/o/r"), { kind: "repo", owner: "o", repo: "r", fragment: "" });
	assert.deepEqual(parseGithubUrl("https://github.com/o"), { kind: "user", owner: "o", reposOnly: false, fragment: "" });
	assert.equal(parseGithubUrl("https://github.com/o/r/settings"), null);
	assert.equal(parseGithubUrl("https://github.com/settings/tokens/1"), null);
	assert.equal(parseGithubUrl("https://gitlab.com/o/r/issues/1"), null);
});

const RATE_HEADERS = { "x-ratelimit-remaining": "50", "x-ratelimit-reset": String(Math.floor(Date.now() / 1000) + 3600), "x-ratelimit-limit": "60", "x-ratelimit-resource": "core" };

function prFixtureRoutes() {
	const comments = (page) => Array.from({ length: page === 3 ? 2 : 30 }, (_, i) => ({
		user: { login: i === 1 && page === 3 ? "maint" : `u${page}_${i}`, type: "User" },
		author_association: i === 1 && page === 3 ? "OWNER" : "NONE",
		created_at: `2026-11-${String(10 + page).padStart(2, "0")}T00:00:${String(i).padStart(2, "0")}Z`,
		body: i === 1 && page === 3 ? "Final decision: shipping in 2.0" : `comment ${page}-${i}`,
	}));
	return [
		[/\/repos\/o\/r\/pulls\/5$/, () => jsonResponse({
			number: 5, title: "Add feature", state: "open", draft: true, merged: false, merged_at: null,
			user: { login: "dev" }, author_association: "CONTRIBUTOR", body: "<!-- template -->Implements X",
			base: { ref: "main", repo: { private: false } }, head: { label: "dev:feat" },
			commits: 3, changed_files: 4, additions: 10, deletions: 2, comments: 62, review_comments: 1,
			created_at: "2026-11-01T00:00:00Z", updated_at: "2026-11-20T00:00:00Z", html_url: "https://github.com/o/r/pull/5",
		}, { headers: RATE_HEADERS })],
		[/\/repos\/o\/r\/issues\/5\/comments\?per_page=30&page=(\d)/, (u) => {
			const page = Number(u.match(/page=(\d)$/)[1]);
			return jsonResponse(comments(page), { headers: RATE_HEADERS });
		}],
		[/\/repos\/o\/r\/pulls\/5\/commits/, () => jsonResponse([
			{ sha: "aaaaaaa1", commit: { message: "first", committer: { date: "2026-11-02T00:00:00Z" } }, author: { login: "dev" } },
			{ sha: "bbbbbbb2", commit: { message: "fix review", committer: { date: "2026-11-19T00:00:00Z" } }, author: { login: "dev" } },
		], { headers: RATE_HEADERS })],
		[/\/repos\/o\/r\/pulls\/5\/reviews/, () => jsonResponse([
			{ user: { login: "maint" }, author_association: "OWNER", state: "CHANGES_REQUESTED", submitted_at: "2026-11-15T00:00:00Z" },
		], { headers: RATE_HEADERS })],
		[/\/repos\/o\/r\/issues\/5$/, () => jsonResponse({ number: 5, pull_request: {}, comments: 62 }, { headers: RATE_HEADERS })],
	];
}

test("GitHub PR: state/draft, latest comments from the last pages, newest commits, roles", async () => {
	fs.rmSync(path.join(TMP, "github-state.json"), { force: true });
	const mock = installFetch(prFixtureRoutes());
	try {
		const res = await fetchPage("https://github.com/o/r/pull/5", { config: BASE_CONFIG, maxChars: 40000, store: freshStore() });
		assert.equal(res.source, "github");
		assert.equal(res.githubKind, "pull");
		assert.equal(res.meta.draft, true);
		assert.match(res.content, /\*\*PR · open · draft\*\*/);
		assert.match(res.content, /base `main` ← head `dev:feat` · 3 commits · 4 files · \+10\/−2/);
		assert.match(res.content, /Reviews: @maint \[OWNER\] CHANGES_REQUESTED/);
		// Latest activity at the top, with maintainer tag
		assert.match(res.content, /## Latest activity[\s\S]*@maint \[OWNER\][^\n]*Final decision/);
		assert.ok(res.content.indexOf("Final decision") < res.content.indexOf("## Description"));
		assert.match(res.content, /`bbbbbbb` [^\n]*fix review/);
		assert.ok(!res.content.includes("template"));
		// 62 comments -> last page 3 (2 items) -> also page 2
		assert.equal(mock.count(/comments\?per_page=30&page=3$/), 1);
		assert.equal(mock.count(/comments\?per_page=30&page=2$/), 1);
		assert.equal(mock.count(/comments\?per_page=30&page=1$/), 0);
		assert.equal(res.apiCalls, 5);
		assert.equal(res.private, false);
	} finally {
		mock.restore();
	}
});

test("GitHub issue URL that is actually a PR is rerouted to the PR view", async () => {
	fs.rmSync(path.join(TMP, "github-state.json"), { force: true });
	const mock = installFetch(prFixtureRoutes());
	try {
		const res = await fetchPage("https://github.com/o/r/issues/5", { config: BASE_CONFIG, store: freshStore() });
		assert.equal(res.githubKind, "pull");
	} finally {
		mock.restore();
	}
});

test("GitHub quota exhausted: skips the API and falls back to the next reader", async () => {
	fs.writeFileSync(path.join(TMP, "github-state.json"), JSON.stringify({ anon: { remaining: 0, reset: Math.floor(Date.now() / 1000) + 600, limit: 60, at: Date.now() } }));
	const mock = installFetch([
		[/api\.github\.com/, () => { throw new Error("must not call API"); }],
		[/^https:\/\/github\.com\/o\/r\/issues\/9/, () => new Response(longArticleHtml(30), { headers: { "content-type": "text/html" } })],
	]);
	try {
		const res = await fetchPage("https://github.com/o/r/issues/9", { config: BASE_CONFIG, store: freshStore() });
		assert.equal(res.source, "local");
		assert.match(res.fallbacks[0], /^github: GitHub API quota low/);
		assert.equal(mock.count(/api\.github\.com/), 0);
	} finally {
		mock.restore();
		fs.rmSync(path.join(TMP, "github-state.json"), { force: true });
	}
});

test("GitHub blob: raw file (0 API calls), line anchors applied after caching", async () => {
	const file = Array.from({ length: 50 }, (_, i) => `const line${i + 1} = ${i + 1};`).join("\n");
	const mock = installFetch([[/^https:\/\/raw\.githubusercontent\.com\/o\/r\/main\/src\/a\.js$/, () => new Response(file, { headers: { "content-type": "text/plain" } })]]);
	const store = freshStore();
	try {
		const a = await fetchPage("https://github.com/o/r/blob/main/src/a.js#L10-L12", { config: BASE_CONFIG, store });
		assert.equal(a.content, "10  const line10 = 10;\n11  const line11 = 11;\n12  const line12 = 12;");
		assert.deepEqual(a.lineRange, { from: 10, to: 12, totalLines: 50 });
		const b = await fetchPage("https://github.com/o/r/blob/main/src/a.js", { config: BASE_CONFIG, store });
		assert.equal(b.cached, true);
		assert.equal(b.content, file);
		assert.equal(mock.count(/api\.github\.com/), 0);
		assert.equal(mock.count(/raw\.githubusercontent/), 1);
	} finally {
		mock.restore();
	}
});

test("GitHub private blob fetched with a token is kept in memory only", async () => {
	const mock = installFetch([[/raw\.githubusercontent\.com/, (_u, init) =>
		init.headers?.authorization ? new Response("secret code", { headers: { "content-type": "text/plain" } }) : new Response("404", { status: 404 })]]);
	const dir = fs.mkdtempSync(path.join(TMP, "priv-"));
	const store = createStore({ dir });
	try {
		const res = await fetchPage("https://github.com/o/private/blob/main/x.txt", { config: { ...BASE_CONFIG, keys: { github: "tok" } }, store });
		assert.equal(res.private, true);
		assert.equal(res.content, "secret code");
		assert.equal(fs.readdirSync(dir).filter((f) => f.endsWith(".json")).length, 0);
	} finally {
		mock.restore();
	}
});

test("gh CLI token is only consulted when explicitly enabled", async () => {
	let spawned = 0;
	_setGhCliRunner(async () => {
		spawned++;
		return "gho_cli_token";
	});
	try {
		assert.deepEqual(await resolveGithubToken(BASE_CONFIG), { token: "", source: "anonymous" });
		assert.equal(spawned, 0);
		assert.deepEqual(await resolveGithubToken({ ...BASE_CONFIG, keys: { github: "env_tok" }, github: { useGhCli: true } }), { token: "env_tok", source: "env" });
		assert.equal(spawned, 0);
		const optIn = { ...BASE_CONFIG, github: { useGhCli: true } };
		assert.deepEqual(await resolveGithubToken(optIn), { token: "gho_cli_token", source: "gh-cli" });
		await resolveGithubToken(optIn);
		assert.equal(spawned, 1, "cached in memory");

		_setGhCliRunner(async () => "");
		assert.deepEqual(await resolveGithubToken(optIn), { token: "", source: "anonymous" }, "gh missing/logged out -> silent anonymous");
	} finally {
		_setGhCliRunner(null);
	}
});

test("parseReleasesAtom reads the quota-free releases feed", () => {
	const xml = `<feed><entry><id>tag:github.com,2008:Repository/1/v1.0.0</id><updated>2026-11-30T00:00:00Z</updated><link rel="alternate" type="text/html" href="https://github.com/o/r/releases/tag/v1.0.0"/><title>v1.0.0</title><content type="html">&lt;p&gt;Notes &amp;amp; fixes&lt;/p&gt;</content></entry></feed>`;
	const [e] = parseReleasesAtom(xml);
	assert.equal(e.title, "v1.0.0");
	assert.equal(e.link, "https://github.com/o/r/releases/tag/v1.0.0");
	assert.match(e.html, /<p>Notes &amp; fixes<\/p>/);
});

// ---------------------------------------------------------------------------
// Review fixes (pre-release)
// ---------------------------------------------------------------------------

test("--no-cache bypasses the read but refreshes the cache so a bad entry self-heals", async () => {
	let version = "first";
	const mock = installFetch([[/^https:\/\/heal\.test\//, () => new Response(longArticleHtml(20).replace("Paragraph 1:", `Paragraph 1 ${version}:`), { headers: { "content-type": "text/html" } })]]);
	const dir = fs.mkdtempSync(path.join(TMP, "heal-"));
	try {
		await fetchPage("https://heal.test/a", { config: BASE_CONFIG, store: createStore({ dir }) });
		version = "second";
		const forced = await fetchPage("https://heal.test/a", { config: BASE_CONFIG, noCache: true, store: createStore({ dir }) });
		assert.equal(forced.cached, false);
		assert.match(forced.content, /Paragraph 1 second/);
		const later = await fetchPage("https://heal.test/a", { config: BASE_CONFIG, store: createStore({ dir }) });
		assert.equal(later.cached, true);
		assert.match(later.content, /Paragraph 1 second/);
		assert.equal(mock.count(/heal\.test/), 2);
	} finally {
		mock.restore();
	}
});

test("degraded fallback from a specialized route is never persisted to disk", async () => {
	let rawUp = false;
	const mock = installFetch([
		[/raw\.githubusercontent\.com/, () => (rawUp ? new Response("a\nb\nc", { headers: { "content-type": "text/plain" } }) : new Response("boom", { status: 502 }))],
		[/^https:\/\/github\.com\/o\/r\/blob/, () => new Response(longArticleHtml(30), { headers: { "content-type": "text/html" } })],
	]);
	const dir = fs.mkdtempSync(path.join(TMP, "degraded-"));
	try {
		const bad = await fetchPage("https://github.com/o/r/blob/main/f.txt#L1-L2", { config: BASE_CONFIG, store: createStore({ dir }) });
		assert.equal(bad.source, "local");
		assert.equal(fs.readdirSync(dir).filter((f) => f.endsWith(".json")).length, 0);
		rawUp = true;
		// next CLI process: no stale shell on disk, the structured route is retried
		const good = await fetchPage("https://github.com/o/r/blob/main/f.txt#L2-L3", { config: BASE_CONFIG, store: createStore({ dir }) });
		assert.equal(good.source, "github");
		assert.equal(good.content, "2  b\n3  c");
	} finally {
		mock.restore();
	}
});

test("cache entries can carry a shorter per-entry TTL", () => {
	let t = 0;
	const store = createStore({ dir: fs.mkdtempSync(path.join(TMP, "ttl2-")), ttlMs: 10_000, now: () => t });
	store.set("short", { content: "x" }, { disk: false, ttlMs: 1000 });
	store.set("long", { content: "y" });
	t = 2000;
	assert.equal(store.get("short"), null);
	assert.ok(store.get("long"));
});

test("with a token, issue/release visibility comes from one cached /repos lookup (public → disk cache)", async () => {
	fs.rmSync(path.join(TMP, "github-state.json"), { force: true });
	const issue = (n) => ({ number: n, title: `t${n}`, state: "open", comments: 0, user: { login: "a" }, author_association: "NONE", html_url: `https://github.com/pub/repo/issues/${n}`, body: "hi", created_at: "2026-11-01T00:00:00Z", updated_at: "2026-11-02T00:00:00Z" });
	const mock = installFetch([
		[/\/repos\/pub\/repo$/, () => jsonResponse({ private: false }, { headers: RATE_HEADERS })],
		[/\/repos\/pub\/repo\/issues\/(\d+)$/, (u) => jsonResponse(issue(Number(u.split("/").pop())), { headers: RATE_HEADERS })],
		[/\/repos\/sec\/repo$/, () => new Response("nope", { status: 500 })],
		[/\/repos\/sec\/repo\/issues\/1$/, () => jsonResponse({ ...issue(1), html_url: "https://github.com/sec/repo/issues/1" }, { headers: RATE_HEADERS })],
	]);
	const dir = fs.mkdtempSync(path.join(TMP, "vis-"));
	const config = { ...BASE_CONFIG, keys: { github: "tok" } };
	try {
		const a = await fetchPage("https://github.com/pub/repo/issues/1", { config, store: createStore({ dir }) });
		assert.equal(a.private, false);
		const b = await fetchPage("https://github.com/pub/repo/issues/2", { config, store: createStore({ dir }) });
		assert.equal(b.private, false);
		assert.equal(mock.count(/\/repos\/pub\/repo$/), 1, "visibility cached");
		assert.equal(fs.readdirSync(dir).filter((f) => f.endsWith(".json")).length, 2);

		const c = await fetchPage("https://github.com/sec/repo/issues/1", { config, store: createStore({ dir }) });
		assert.equal(c.private, true, "lookup failure → conservative private");
		assert.equal(fs.readdirSync(dir).filter((f) => f.endsWith(".json")).length, 2);
	} finally {
		mock.restore();
		fs.rmSync(path.join(TMP, "github-state.json"), { force: true });
	}
});

test("keenable lazy expansion grows without total_chars and stops once upstream is exhausted", async () => {
	const ceiling = 60000;
	const full = "Z".repeat(90000);
	const mock = installFetch([
		[/^https:\/\/spa2\.test\//, () => new Response("<html><body><div id=app></div></body></html>", { headers: { "content-type": "text/html" } })],
		[/api\.keenable\.ai\/v1\/fetch/, (_u, init) => {
			const max = Math.min(JSON.parse(init.body).content.max_chars, ceiling);
			return jsonResponse({ results: [{ url: "https://spa2.test/d", title: "SPA", content: full.slice(0, max), truncated: true }] });
		}],
	]);
	const store = freshStore();
	try {
		const p1 = await fetchPage("https://spa2.test/d", { config: BASE_CONFIG, maxChars: 40000, store });
		assert.equal(p1.totalChars, 60000);
		const p2 = await fetchPage("https://spa2.test/d", { config: BASE_CONFIG, maxChars: 40000, offset: 40000, store });
		assert.equal(p2.totalChars, 60000);
		assert.equal(JSON.parse(mock.calls.filter((c) => /keenable/.test(c.url))[1].init.body).content.max_chars, 120000);
		await fetchPage("https://spa2.test/d", { config: BASE_CONFIG, maxChars: 40000, offset: 45000, store });
		assert.equal(mock.count(/keenable/), 2, "exhausted upstream is not re-requested");
	} finally {
		mock.restore();
	}
});

test("GitHub blob finalUrl keeps the path percent-encoded", async () => {
	const mock = installFetch([[/raw\.githubusercontent\.com\/o\/r\/main\/docs\/my%20file\.md$/, () => new Response("hello", { headers: { "content-type": "text/plain" } })]]);
	try {
		const res = await fetchPage("https://github.com/o/r/blob/main/docs/my%20file.md", { config: BASE_CONFIG, store: freshStore() });
		assert.equal(res.finalUrl, "https://github.com/o/r/blob/main/docs/my%20file.md");
		assert.equal(res.content, "hello");
	} finally {
		mock.restore();
	}
});

function hangingFetch() {
	return (_u, init) => new Promise((_resolve, reject) => {
		init.signal?.addEventListener("abort", () => reject(init.signal.reason || new Error("aborted")), { once: true });
	});
}

test("fetchPage and search honor the caller's abort signal", async () => {
	const mock = installFetch([[/.*/, hangingFetch()]]);
	try {
		const ctrl = new AbortController();
		const t0 = Date.now();
		const p = fetchPage("https://slow.test/x", { config: BASE_CONFIG, store: freshStore(), signal: ctrl.signal });
		setTimeout(() => ctrl.abort(new Error("user cancelled")), 30);
		await assert.rejects(p, /user cancelled/);
		assert.ok(Date.now() - t0 < 2000);
		assert.equal(mock.calls.length, 1, "no fallback steps after cancel");

		const ctrl2 = new AbortController();
		const t1 = Date.now();
		const s = (await import("../packages/core/src/index.mjs")).search("hello", { config: BASE_CONFIG, provider: "keenable,exa", signal: ctrl2.signal });
		setTimeout(() => ctrl2.abort(new Error("user cancelled")), 30);
		await assert.rejects(s, /user cancelled/);
		assert.ok(Date.now() - t1 < 2000);
	} finally {
		mock.restore();
	}
});

// ---------------------------------------------------------------------------
// DeepSeek (paid, opt-in)
// ---------------------------------------------------------------------------

test("DeepSeek query building: ≤128 code points, native operators, no split surrogates", async () => {
	const { buildDeepseekQuery, DEEPSEEK_MAX_QUERY_CHARS } = await import("../packages/core/src/providers/deepseek.mjs");
	const q = buildDeepseekQuery(`${"最新动态😀".repeat(60)}`, { domains: ["a.com", "b.org"], excludeDomains: ["csdn.net"], recency: "week" });
	assert.ok(Array.from(q).length <= DEEPSEEK_MAX_QUERY_CHARS);
	assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(q));
	assert.match(q, /\(site:a\.com OR site:b\.org\) -site:csdn\.net after:\d{4}-\d{2}-\d{2}$/);
	assert.equal(buildDeepseekQuery("plain"), "plain");
});

test("DeepSeek gating: generic DEEPSEEK_API_KEY is on-demand only; free-web key joins auto", async () => {
	const { loadConfig, getDefaultSearchProviders, getProviderStatuses } = await import("../packages/core/src/config.mjs");
	const saved = { g: process.env.DEEPSEEK_API_KEY, e: process.env.FREE_WEB_DEEPSEEK_API_KEY, c: process.env.FREE_WEB_CONFIG };
	process.env.FREE_WEB_CONFIG = path.join(TMP, "no-config.json");
	try {
		delete process.env.FREE_WEB_DEEPSEEK_API_KEY;
		process.env.DEEPSEEK_API_KEY = "sk-llm";
		let cfg = loadConfig();
		assert.equal(cfg.deepseek.keySource, "env-generic");
		assert.ok(!getDefaultSearchProviders(cfg).includes("deepseek"));
		assert.equal(getProviderStatuses(cfg).find((r) => r.id === "deepseek").status, "on-demand (env key)");

		process.env.FREE_WEB_DEEPSEEK_API_KEY = "sk-fw";
		cfg = loadConfig();
		assert.equal(cfg.keys.deepseek, "sk-fw");
		assert.ok(getDefaultSearchProviders(cfg).includes("deepseek"));
		assert.equal(getProviderStatuses(cfg).find((r) => r.id === "deepseek").paid, true);
	} finally {
		for (const [k, v] of [["DEEPSEEK_API_KEY", saved.g], ["FREE_WEB_DEEPSEEK_API_KEY", saved.e], ["FREE_WEB_CONFIG", saved.c]]) {
			if (v === undefined) delete process.env[k];
			else process.env[k] = v;
		}
	}
});

test("DeepSeek search/fetch: request shape, summary snippets, dates, error hints, fetch chain placement", async () => {
	const { searchDeepseek } = await import("../packages/core/src/providers/deepseek.mjs");
	let lastBody;
	const mock = installFetch([
		[/api\.deepseek\.com\/v1\/tools\/search/, (_u, init) => {
			lastBody = JSON.parse(init.body);
			assert.equal(init.headers.authorization, "Bearer sk-fw");
			return jsonResponse({ results: [{ title: "T", url: "https://x.test/1", snippet: "short", summary: "long summary", date: "2026-11-30T08:00:00Z" }] });
		}],
		[/api\.deepseek\.com\/v1\/tools\/fetch/, () => jsonResponse({ title: "DS", content: "# Body\nfrom deepseek" })],
		[/^https:\/\/blocked\.test\//, () => new Response("forbidden", { status: 403 })],
	]);
	const authorized = { ...BASE_CONFIG, keys: { deepseek: "sk-fw" }, deepseek: { keySource: "explicit" } };
	try {
		const { hits } = await searchDeepseek("q", { config: authorized, num: 99, excludeDomains: ["csdn.net"] });
		assert.deepEqual(lastBody, { query: "q -site:csdn.net", count: 50, need_content: false });
		assert.equal(hits[0].snippet, "long summary");
		assert.equal(hits[0].publishedAt, "2026-11-30T08:00:00.000Z");

		// authorized: paid reader is the last resort of the auto chain
		const res = await fetchPage("https://blocked.test/p", { config: authorized, store: freshStore() });
		assert.equal(res.source, "deepseek");
		assert.equal(res.fallbacks.length, 5); // local, keenable, parallel, anysearch, jina failed first

		// generic env key: never in the auto chain
		const generic = { ...authorized, deepseek: { keySource: "env-generic" } };
		await assert.rejects(fetchPage("https://blocked.test/q", { config: generic, store: freshStore() }), (err) => !/deepseek/.test(err.message));
	} finally {
		mock.restore();
	}
	const mock402 = installFetch([[/api\.deepseek\.com/, () => new Response("{}", { status: 402 })]]);
	try {
		await assert.rejects(searchDeepseek("q", { config: { keys: { deepseek: "k" } } }), /insufficient balance.*top_up/);
	} finally {
		mock402.restore();
	}
});

// ---------------------------------------------------------------------------
// Update hint & help
// ---------------------------------------------------------------------------

test("update check: version compare, due logic, notice wording, background fetch writes state", async () => {
	const uc = await import("../packages/cli/src/update-check.mjs");
	assert.equal(uc.compareVersions("0.3.1", "0.3.0"), 1);
	assert.equal(uc.compareVersions("0.3.0", "0.3.0"), 0);
	assert.equal(uc.compareVersions("0.3.0-beta.1", "0.3.0"), -1);
	assert.equal(uc.compareVersions("0.10.0", "0.9.9"), 1);

	const now = Date.now();
	assert.equal(uc.isUpdateCheckDue(null, now), true);
	assert.equal(uc.isUpdateCheckDue({ checkedAt: now - 3_600_000, ok: true }, now), false);
	assert.equal(uc.isUpdateCheckDue({ checkedAt: now - 25 * 3_600_000, ok: true }, now), true);
	assert.equal(uc.isUpdateCheckDue({ checkedAt: now - 2 * 3_600_000, ok: false }, now), false);
	assert.equal(uc.isUpdateCheckDue({ checkedAt: now - 7 * 3_600_000, ok: false }, now), true);
	assert.equal(uc.isUpdateCheckDue({ checkedAt: 0, checkingAt: now - 1000 }, now), false);

	const gitDir = fs.mkdtempSync(path.join(TMP, "inst-"));
	fs.mkdirSync(path.join(gitDir, ".git"));
	// v0.4.5: only an oh-my-search checkout whose packages/cli is the CLI itself counts as a git install.
	fs.writeFileSync(path.join(gitDir, "package.json"), JSON.stringify({ name: "oh-my-search" }));
	fs.mkdirSync(path.join(gitDir, "packages", "cli"), { recursive: true });
	const cliDir = path.join(gitDir, "packages", "cli");
	assert.equal(uc.updateNotice({ currentVersion: "0.3.0", installDir: cliDir, state: { latestVersion: "0.3.0" } }), null);
	assert.match(uc.updateNotice({ currentVersion: "0.3.0", installDir: cliDir, state: { latestVersion: "0.3.1" } }), new RegExp(`v0\\.3\\.1 is available.*git -C ${gitDir} pull --ff-only.*OMS_NO_UPDATE_CHECK=1`));
	assert.match(uc.updateNotice({ currentVersion: "0.3.0", installDir: TMP + "/nope", state: { latestVersion: "1.0.0" } }), /npm i -g github:mameikagou\/oh-my-search/);

	const v = await uc.runUpdateCheck({ fetchImpl: async () => jsonResponse({ version: "9.9.9" }) });
	assert.equal(v, "9.9.9");
	assert.equal(uc.readUpdateState().latestVersion, "9.9.9");
	await uc.runUpdateCheck({ fetchImpl: async () => { throw new Error("offline"); } });
	const st = uc.readUpdateState();
	assert.equal(st.ok, false);
	assert.equal(st.latestVersion, "9.9.9", "failure keeps the last known version");
	fs.rmSync(path.join(TMP, "update-check.json"), { force: true });
	assert.equal(uc.maybeScheduleUpdateCheck("/nonexistent.mjs", { env: { FREE_WEB_NO_UPDATE_CHECK: "1" } }), false);
});

test("two-level help: compact main page, per-command pages, config page rendered from the catalog", async () => {
	const { execFileSync } = await import("node:child_process");
	const bin = new URL("../packages/cli/bin/oh-my-search.mjs", import.meta.url).pathname;
	const env = { ...process.env, FREE_WEB_NO_UPDATE_CHECK: "1", HTTPS_PROXY: "", HTTP_PROXY: "", https_proxy: "", http_proxy: "" };
	const run = (...args) => execFileSync(process.execPath, [bin, ...args], { env, encoding: "utf8" });
	const main = run("--help");
	assert.ok(main.trimEnd().split("\n").length <= 22, "main help stays short");
	assert.match(main, /help config/);
	assert.doesNotMatch(main, /fxtwitter|KEENABLE_API_KEY/);
	assert.match(run("search", "--help"), /--exclude-domain/);
	const fetchHelp = run("fetch", "--help");
	assert.match(fetchHelp, /--offset/);
	assert.doesNotMatch(fetchHelp, /fxtwitter|\| github/);
	const cfg = run("help", "config");
	const { PROVIDER_CATALOG } = await import("../packages/core/src/config.mjs");
	for (const p of PROVIDER_CATALOG) if (p.envVar) assert.ok(cfg.includes(p.envVar), p.envVar);
	assert.match(cfg, /OMS_GITHUB_USE_GH_CLI=1.*Default OFF/);
	assert.match(cfg, /OMS_NO_UPDATE_CHECK=1/);
	assert.match(cfg, /FREE_WEB_/, "legacy env names are still documented");
	assert.equal(run("config", "--help"), cfg);
});
