import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { FETCH_SPEC, parseArgs, SEARCH_SPEC, WIRE_SPEC } from "../packages/cli/src/cli-args.mjs";
import { main } from "../packages/cli/src/main.mjs";
import { createStore } from "../packages/core/src/cache.mjs";
import { clearProviderHealth } from "../packages/core/src/health.mjs";
import {
	fetchPage,
	normalizeRecency,
	RECENCY_ALIASES,
	RECENCY_VALUES,
	runWebSearch,
	search,
	WEB_SEARCH_TOOL,
} from "../packages/core/src/index.mjs";

const NOW = Date.parse("2026-12-24T00:00:00Z");
const CLEAN_CONFIG = { keys: {}, github: { useGhCli: false } };
const OK_ARTICLE = "<html><head><title>Real Page</title></head><body><main><h1>Real Page</h1><p>" +
	"Detailed article content that easily passes minimum length checks for readable page extraction. ".repeat(4) +
	"</p></main></body></html>";
const CHALLENGE_HTML = "<html><head><title>Just a moment...</title></head><body>Checking your browser before accessing the site.</body></html>";
const RSS_ONE = `<rss><channel><item><title>Rates decision - Reuters</title>
<link>https://news.google.com/rss/articles/CBMiA</link><source url="https://reuters.com">Reuters</source>
<pubDate>2026-12-23</pubDate></item></channel></rss>`;

test.beforeEach((t) => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oms-053-"));
	process.env.OMS_CACHE_DIR = dir;
	process.env.OMS_CONFIG = path.join(dir, "config.json");
	process.env.OMS_NO_UPDATE_CHECK = "1";
	delete process.env.OMS_NO_CACHE;
	for (const id of ["keenable", "parallel", "anysearch", "jina", "tavily", "deepseek"]) clearProviderHealth(id);
	t.mock.method(Date, "now", () => NOW);
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
});

function captureOutput(t) {
	const out = [], err = [];
	t.mock.method(console, "log", (text) => out.push(text));
	t.mock.method(console, "error", (text) => err.push(text));
	return { out, err };
}

test("misnamed search flags exit 2 for both space and = forms before any network call", async (t) => {
	const { out, err } = captureOutput(t);
	const request = t.mock.method(globalThis, "fetch", async () => new Response(RSS_ONE));
	const previous = process.exitCode;
	t.after(() => { process.exitCode = previous; });

	const cases = [
		[["--limit", "8"], /Unknown option: --limit.*-n \/ --num.*put --/],
		[["--limit=8"], /Unknown option: --limit.*-n \/ --num.*put --/],
		[["--max-results", "5"], /Unknown option: --max-results.*-n \/ --num/],
		[["--max-results=5"], /Unknown option: --max-results.*-n \/ --num/],
		[["--count", "10"], /Unknown option: --count.*-n \/ --num/],
		[["--count=10"], /Unknown option: --count.*-n \/ --num/],
		[["--max-chars", "500"], /Unknown option: --max-chars.*--max-snippet/],
		[["--max-chars=500"], /Unknown option: --max-chars.*--max-snippet/],
		[["--days", "14"], /Unknown option: --days.*-r \/ --recency/],
		[["--days=14"], /Unknown option: --days.*-r \/ --recency/],
		[["--freshness", "week"], /Unknown option: --freshness.*-r \/ --recency/],
		[["--freshness=pw"], /Unknown option: --freshness.*-r \/ --recency/],
		[["--time-range", "7d"], /Unknown option: --time-range.*-r \/ --recency/],
		[["--time-range=7d"], /Unknown option: --time-range.*-r \/ --recency/],
		[["--format", "json"], /Unknown option: --format.*--json/],
		[["--format=markdown"], /Unknown option: --format.*--json/],
	];

	for (const [flagArgs, pattern] of cases) {
		process.exitCode = 0;
		await main(["search", "query", ...flagArgs]);
		assert.equal(process.exitCode, 2, `expected exit 2 for ${flagArgs.join(" ")}`);
		assert.match(err.shift() || "", pattern);
	}
	assert.deepEqual([out, err, request.mock.callCount()], [[], [], 0]);
});

test("-- literal escape, technical query flags, and strict subcommand suggestions work safely", () => {
	const escaped = parseArgs(["--", "query", "--limit", "8", "--days=14", "--format", "json"], SEARCH_SPEC);
	assert.equal(escaped.error, null);
	assert.deepEqual(escaped.pos, ["query", "--limit", "8", "--days=14", "--format", "json"]);

	const literalQueries = [
		["mysql", "--limit"],
		["mysql", "--limit", "foo"],
		["curl", "--limit-rate", "100k"],
		["git", "log", "--days", "ago"],
		["git", "log", "--since", "2026"],
		["date", "--format", "%Y"],
		["claude", "--dangerously-skip-permissions"],
		["pnpm", "install", "--frozen-lockfile"],
	];
	for (const argv of literalQueries) {
		const parsed = parseArgs(argv, SEARCH_SPEC);
		assert.equal(parsed.error, null, `unexpected error for ${argv.join(" ")}`);
		assert.deepEqual(parsed.pos, argv);
		assert.deepEqual(parsed.notices, []);
	}

	const typo = parseArgs(["--max-snipet", "100", "foo"], SEARCH_SPEC);
	assert.equal(typo.error, null);
	assert.match(typo.notices.join("\n"), /--max-snippet/);

	// Strict subcommands get targeted suggestions from the shared table without breaking valid flags.
	const wireMistake = parseArgs(["--limit", "10"], WIRE_SPEC);
	assert.match(wireMistake.error || "", /Unknown option: --limit \(did you mean --num\?\)/);

	const fetchMistake = parseArgs(["https://example.com", "--format=json"], FETCH_SPEC);
	assert.match(fetchMistake.error || "", /Unknown option: --format \(did you mean --json\?\)/);

	const fetchValid = parseArgs(["https://example.com", "--max-chars", "500"], FETCH_SPEC);
	assert.equal(fetchValid.error, null);
	assert.equal(fetchValid.flags["--max-chars"], "500");
});

test("1d, 7d, 30d alias day, week, month in CLI, MCP/Pi schema, and cache keys while rejecting invalid windows", async (t) => {
	const { out, err } = captureOutput(t);
	const queries = [];
	t.mock.method(globalThis, "fetch", async (url) => {
		queries.push(new URL(url).searchParams.get("q"));
		return new Response(RSS_ONE);
	});

	assert.deepEqual(RECENCY_VALUES, ["1h", "6h", "12h", "day", "week", "month", "year"]);
	assert.deepEqual(RECENCY_ALIASES, { "24h": "day", "1d": "day", "7d": "week", "30d": "month" });
	for (const [alias, canonical] of [["24h", "day"], ["1d", "day"], ["7d", "week"], ["30d", "month"]]) {
		assert.equal(normalizeRecency(alias), canonical);
		assert.ok(WEB_SEARCH_TOOL.inputSchema.properties.recencyFilter.enum.includes(alias));
	}

	for (const [alias, canonical, expectedWhen] of [
		["1d", "day", "when:1d"],
		["7d", "week", "when:7d"],
		["30d", "month", "when:30d"],
	]) {
		const first = await search(`rates-${alias}`, { provider: "google-news", recency: alias });
		const second = await search(`rates-${alias}`, { provider: "google-news", recency: canonical });
		assert.equal(first.cached, false);
		assert.equal(second.cached, true);
		assert.equal(queries.pop(), `rates-${alias} ${expectedWhen}`);
	}

	await main(["search", "rates-cli", "-p", "google-news", "-r", "7d", "--json"]);
	assert.equal(JSON.parse(out.shift()).hits.length, 1);
	const toolRes = await runWebSearch({ query: "rates-mcp", provider: "google-news", recencyFilter: "30d" });
	assert.equal(toolRes.details.queries[0].hitCount, 1);

	const previous = process.exitCode;
	t.after(() => { process.exitCode = previous; });
	for (const bad of ["2d", "14d", "48h"]) {
		process.exitCode = 0;
		await main(["search", "rates", "-r", bad]);
		assert.equal(process.exitCode, 2);
		assert.match(err.shift() || "", /Invalid --recency/);
	}
	assert.deepEqual([out, err], [[], []]);
});

test("GitHub raw/blob/API/Atom 404 short-circuits immediately with private-repo hint; non-404 still falls back", async (t) => {
	const seen = [];
	t.mock.method(globalThis, "fetch", async (url, init) => {
		const u = String(url);
		seen.push({ url: u, auth: init?.headers?.authorization || "" });
		if (u.startsWith("https://raw.githubusercontent.com/owner/repo/main/_quarto.yml")) {
			return new Response("404: Not Found", { status: 404 });
		}
		if (u.startsWith("https://raw.githubusercontent.com/owner/repo/main/private.ts")) {
			return new Response("404: Not Found", { status: 404 });
		}
		if (u === "https://api.github.com/repos/owner/missing") {
			return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
		}
		if (u === "https://raw.githubusercontent.com/owner/missing/HEAD/README.md") {
			return new Response("404: Not Found", { status: 404 });
		}
		if (u === "https://api.github.com/repos/owner/atom404/releases?per_page=5") {
			return new Response("rate limited", { status: 403, headers: { "x-ratelimit-remaining": "0" } });
		}
		if (u === "https://github.com/owner/atom404/releases.atom") {
			return new Response("Not Found", { status: 404 });
		}
		if (u === "https://api.github.com/repos/owner/outage") {
			return new Response("Bad Gateway", { status: 502 });
		}
		if (u === "https://raw.githubusercontent.com/owner/outage/HEAD/README.md") {
			return new Response("404: Not Found", { status: 404 });
		}
		if (u === "https://github.com/owner/outage") {
			return new Response(OK_ARTICLE, { status: 200, headers: { "content-type": "text/html" } });
		}
		throw new Error(`unexpected fallback request: ${u}`);
	});

	// 1. Raw GitHub file 404 without token: single request + private repo hint.
	await assert.rejects(
		() => fetchPage("https://raw.githubusercontent.com/owner/repo/main/_quarto.yml", {
			config: CLEAN_CONFIG,
			store: createStore({ ttlMs: 60_000 }),
		}),
		/Fetch stopped \(not found\): github: raw\.githubusercontent HTTP 404 \(private repo\? set GITHUB_TOKEN\)/,
	);
	assert.equal(seen.length, 1);

	// 2. Blob 404 with token: anonymous + authorized raw attempts only, no private hint.
	seen.length = 0;
	await assert.rejects(
		() => fetchPage("https://github.com/owner/repo/blob/main/private.ts", {
			config: { keys: { github: "ghp_test" }, github: { useGhCli: false } },
			store: createStore({ ttlMs: 60_000 }),
		}),
		(err) => {
			assert.match(err.message, /Fetch stopped \(not found\): github: raw\.githubusercontent HTTP 404$/);
			return true;
		},
	);
	assert.equal(seen.length, 2);
	assert.equal(seen[0].auth, "");
	assert.equal(seen[1].auth, "Bearer ghp_test");

	// 3. GitHub repo API 404: stops inside github step (no local HTML or remote readers).
	seen.length = 0;
	await assert.rejects(
		() => fetchPage("https://github.com/owner/missing", {
			config: CLEAN_CONFIG,
			store: createStore({ ttlMs: 60_000 }),
		}),
		/Fetch stopped \(not found\): github: GitHub API 404 for \/repos\/owner\/missing \(private repo\? set GITHUB_TOKEN\)/,
	);
	assert.deepEqual(
		seen.map((s) => s.url).sort(),
		["https://api.github.com/repos/owner/missing", "https://raw.githubusercontent.com/owner/missing/HEAD/README.md"],
	);

	// 4. GitHub API 502 is not a 404: normal fallback to local still succeeds.
	seen.length = 0;
	const degraded = await fetchPage("https://github.com/owner/outage", {
		config: CLEAN_CONFIG,
		store: createStore({ ttlMs: 60_000 }),
	});
	assert.equal(degraded.source, "local");
	assert.ok(seen.some((s) => s.url === "https://api.github.com/repos/owner/outage"));
	assert.ok(seen.some((s) => s.url === "https://github.com/owner/outage"));

	// 5. GitHub releases Atom fallback 404: stops without cascading to local/remote readers.
	seen.length = 0;
	await assert.rejects(
		() => fetchPage("https://github.com/owner/atom404/releases", {
			config: CLEAN_CONFIG,
			store: createStore({ ttlMs: 60_000 }),
		}),
		/Fetch stopped \(not found\): github: releases\.atom HTTP 404/,
	);
	assert.deepEqual(seen.map((s) => s.url), [
		"https://api.github.com/repos/owner/atom404/releases?per_page=5",
		"https://github.com/owner/atom404/releases.atom",
	]);
});

test("local clean 410 short-circuits immediately; clean 404 stops after one reachable remote reader", async (t) => {
	const hosts = [];
	t.mock.method(globalThis, "fetch", async (url) => {
		const u = new URL(url);
		hosts.push(u.hostname);
		if (u.hostname === "gone.example") return new Response("Gone", { status: 410 });
		if (u.hostname === "miss.example") return new Response("Not Found", { status: 404 });
		if (u.hostname === "api.keenable.ai") return Response.json({ results: [{ url: "https://miss.example/p", content: "" }] });
		throw new Error(`unexpected cascade to ${u.hostname}`);
	});

	await assert.rejects(
		() => fetchPage("https://gone.example/old", { config: CLEAN_CONFIG, store: createStore({ ttlMs: 60_000 }) }),
		/Fetch stopped \(not found\): local: HTTP 410/,
	);
	assert.deepEqual(hosts, ["gone.example"]);

	hosts.length = 0;
	await assert.rejects(
		() => fetchPage("https://miss.example/p", { config: CLEAN_CONFIG, store: createStore({ ttlMs: 60_000 }) }),
		/Fetch stopped \(not found\): local: HTTP 404 \| keenable: empty content/,
	);
	assert.deepEqual(hosts, ["miss.example", "api.keenable.ai"]);
});

test("local 404 does not burn its confirmation slot on remote 5xx or anti-bot 403/challenge", async (t) => {
	const hosts = [];
	t.mock.method(globalThis, "fetch", async (url) => {
		const u = new URL(url);
		hosts.push(u.hostname);
		if (u.hostname === "fake404.example") return new Response("Not Found", { status: 404 });
		if (u.hostname === "api.keenable.ai") return new Response("Upstream error", { status: 500 });
		if (u.hostname === "api.parallel.ai") {
			return Response.json({ results: [], errors: [{ error_type: "http_error", http_status_code: 403 }] });
		}
		if (u.hostname === "api.anysearch.com") {
			return Response.json({ code: 0, data: { title: "Recovered", url: "https://fake404.example/page", content: "Recovered article body" } });
		}
		throw new Error(`unexpected request to ${u.hostname}`);
	});

	const res = await fetchPage("https://fake404.example/page", {
		config: { keys: { parallel: "pl_test" }, github: { useGhCli: false } },
		store: createStore({ ttlMs: 60_000 }),
	});
	assert.equal(res.source, "anysearch");
	assert.deepEqual(hosts, ["fake404.example", "api.keenable.ai", "api.parallel.ai", "api.anysearch.com"]);
	assert.match(res.fallbacks.join(" | "), /parallel: http_error \(HTTP 403\)/);
});

test("local 404 with --no-cache does not burn confirmation on a Jina bot-check challenge", async (t) => {
	const hosts = [];
	t.mock.method(globalThis, "fetch", async (url) => {
		const u = new URL(url);
		hosts.push(u.hostname);
		if (u.hostname === "nc404.example") return new Response("Not Found", { status: 404 });
		if (u.hostname === "r.jina.ai") {
			return new Response("Title: Just a moment...\n\nMarkdown Content:\nChecking your browser before accessing.", { status: 200 });
		}
		if (u.hostname === "api.keenable.ai") {
			return Response.json({ results: [{ title: "Bypassed", url: "https://nc404.example/p", content: "Clean article recovered by Keenable." }] });
		}
		throw new Error(`unexpected request to ${u.hostname}`);
	});

	const res = await fetchPage("https://nc404.example/p", {
		noCache: true,
		config: CLEAN_CONFIG,
		store: createStore({ ttlMs: 60_000 }),
	});
	assert.equal(res.source, "keenable");
	assert.deepEqual(hosts, ["nc404.example", "r.jina.ai", "api.keenable.ai"]);
});

test("any remote reader explicit notFound stops cascade immediately, including Parallel HTTP 404 and Jina 422", async (t) => {
	// 1. local 403 challenge -> keenable "does not exist" -> stops before parallel/anysearch/jina.
	const hosts = [];
	t.mock.method(globalThis, "fetch", async (url) => {
		const u = new URL(url);
		hosts.push(u.hostname);
		if (u.hostname === "wrchina.example") return new Response(CHALLENGE_HTML, { status: 403 });
		if (u.hostname === "api.keenable.ai") {
			return Response.json({ results: [{ url: "https://wrchina.example/x", error: "The page does not exist at this URL" }] });
		}
		if (u.hostname === "parallel404.example") return new Response(CHALLENGE_HTML, { status: 403 });
		if (u.hostname === "api.parallel.ai") {
			return Response.json({ results: [], errors: [{ error_type: "http_error", http_status_code: 404 }] });
		}
		if (u.hostname === "jina422.example") return new Response(CHALLENGE_HTML, { status: 403 });
		if (u.hostname === "r.jina.ai") {
			return new Response(JSON.stringify({ message: "Target URL returned error 404: Not Found" }), { status: 422 });
		}
		throw new Error(`unexpected cascade to ${u.hostname}`);
	});

	await assert.rejects(
		() => fetchPage("https://wrchina.example/x", { config: CLEAN_CONFIG, store: createStore({ ttlMs: 60_000 }) }),
		/Fetch stopped \(not found\): local: HTTP 403 \(bot-check challenge\) \| keenable: The page does not exist at this URL/,
	);
	assert.deepEqual(hosts, ["wrchina.example", "api.keenable.ai"]);

	// 2. Parallel REST http_status_code=404 preserves "(HTTP 404)" and stops before anysearch/jina/tavily.
	hosts.length = 0;
	await assert.rejects(
		() => fetchPage("https://parallel404.example/x", {
			config: { keys: { parallel: "pl_test", tavily: "tvly_test" }, disabledProviders: ["keenable"], github: { useGhCli: false } },
			store: createStore({ ttlMs: 60_000 }),
		}),
		/Fetch stopped \(not found\): local: HTTP 403 \(bot-check challenge\) \| parallel: http_error \(HTTP 404\)/,
	);
	assert.deepEqual(hosts, ["parallel404.example", "api.parallel.ai"]);

	// 3. Jina 422 target 404 under --no-cache stops before keenable/parallel/anysearch.
	hosts.length = 0;
	await assert.rejects(
		() => fetchPage("https://jina422.example/x", {
			noCache: true,
			config: CLEAN_CONFIG,
			store: createStore({ ttlMs: 60_000 }),
		}),
		/Fetch stopped \(not found\): local: HTTP 403 \(bot-check challenge\) \| jina: HTTP 422/,
	);
	assert.deepEqual(hosts, ["jina422.example", "r.jina.ai"]);
});

test("local 404 challenge page is treated as bot-check, not clean 404, so cascade continues past a thin reader", async (t) => {
	const hosts = [];
	t.mock.method(globalThis, "fetch", async (url) => {
		const u = new URL(url);
		hosts.push(u.hostname);
		if (u.hostname === "cf404.example") return new Response(CHALLENGE_HTML, { status: 404 });
		if (u.hostname === "api.keenable.ai") return Response.json({ results: [{ url: "https://cf404.example/doc", content: "" }] });
		if (u.hostname === "api.parallel.ai") {
			return Response.json({
				results: [{ title: "Bypassed", url: "https://cf404.example/doc", full_content: "Clean body recovered by Parallel" }],
			});
		}
		throw new Error(`unexpected request to ${u.hostname}`);
	});

	const res = await fetchPage("https://cf404.example/doc", {
		config: { keys: { parallel: "pl_test" }, github: { useGhCli: false } },
		store: createStore({ ttlMs: 60_000 }),
	});
	assert.equal(res.source, "parallel");
	assert.deepEqual(hosts, ["cf404.example", "api.keenable.ai", "api.parallel.ai"]);
	assert.match(res.fallbacks[0], /local: HTTP 404 \(bot-check challenge\)/);
});

test("tavily explicit 404 stops before paid deepseek fallback", async (t) => {
	const hosts = [];
	t.mock.method(globalThis, "fetch", async (url) => {
		const u = new URL(url);
		hosts.push(u.hostname);
		if (u.hostname === "tvly404.example") return new Response(CHALLENGE_HTML, { status: 403 });
		if (u.hostname === "api.tavily.com") {
			return Response.json({ results: [], failed_results: [{ url: "https://tvly404.example/p", error: "HTTP 404 Not Found" }] });
		}
		throw new Error(`must not reach paid deepseek: ${u.hostname}`);
	});

	await assert.rejects(
		() => fetchPage("https://tvly404.example/p", {
			config: {
				keys: { tavily: "tvly_test", deepseek: "ds_test" },
				deepseek: { keySource: "explicit" },
				disabledProviders: ["keenable", "parallel", "anysearch", "jina"],
				github: { useGhCli: false },
			},
			store: createStore({ ttlMs: 60_000 }),
		}),
		/Fetch stopped \(not found\): local: HTTP 403 \(bot-check challenge\) \| tavily: HTTP 404 Not Found/,
	);
	assert.deepEqual(hosts, ["tvly404.example", "api.tavily.com"]);
});
