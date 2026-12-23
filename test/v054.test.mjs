import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { main } from "../packages/cli/src/main.mjs";
import { createStore } from "../packages/core/src/cache.mjs";
import { getProviderStatuses } from "../packages/core/src/config.mjs";
import { clearProviderHealth } from "../packages/core/src/health.mjs";
import { isBlockedOrThinContent, looksLikeChallengePage } from "../packages/core/src/html.mjs";
import { fetchPage } from "../packages/core/src/index.mjs";
import { _setGithubEtagStore, parseGithubUrl } from "../packages/core/src/providers/github-fetch.mjs";
import { wire, wireStore } from "../packages/core/src/wire.mjs";

const NOW = Date.parse("2026-12-24T00:00:00Z");
const CLEAN_CONFIG = { keys: {}, github: { useGhCli: false } };
const RATE_HEADERS = {
	"x-ratelimit-remaining": "50",
	"x-ratelimit-reset": String(Math.floor(NOW / 1000) + 3600),
	"x-ratelimit-limit": "60",
	"x-ratelimit-resource": "core",
};

test.beforeEach((t) => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oms-054-"));
	process.env.OMS_CACHE_DIR = dir;
	process.env.OMS_CONFIG = path.join(dir, "config.json");
	process.env.OMS_NO_UPDATE_CHECK = "1";
	delete process.env.OMS_NO_CACHE;
	delete process.env.GITHUB_TOKEN;
	delete process.env.GH_TOKEN;
	delete process.env.OMS_GITHUB_USE_GH_CLI;
	delete process.env.FREE_WEB_GITHUB_USE_GH_CLI;
	for (const id of ["keenable", "parallel", "anysearch", "jina", "tavily", "deepseek"]) clearProviderHealth(id);
	_setGithubEtagStore(null);
	wireStore.clearMemory();
	t.mock.method(Date, "now", () => NOW);
	t.after(() => {
		_setGithubEtagStore(null);
		fs.rmSync(dir, { recursive: true, force: true });
	});
});

function captureOutput(t) {
	const out = [], err = [];
	t.mock.method(console, "log", (text) => out.push(text));
	t.mock.method(console, "error", (text) => err.push(text));
	return { out, err };
}

test("parseGithubUrl routes /tree/<ref>[/<path>] and rejects empty ref or traversal segments", () => {
	assert.deepEqual(parseGithubUrl("https://github.com/cursor/plugins/tree/main"), {
		kind: "tree",
		owner: "cursor",
		repo: "plugins",
		ref: "main",
		dirPath: "",
		segments: ["main"],
		fragment: "",
	});
	assert.deepEqual(parseGithubUrl("https://github.com/cursor/plugins/tree/main/pstack/sub%20dir"), {
		kind: "tree",
		owner: "cursor",
		repo: "plugins",
		ref: "main",
		dirPath: "pstack/sub dir",
		segments: ["main", "pstack", "sub dir"],
		fragment: "",
	});
	assert.deepEqual(parseGithubUrl("https://github.com/o/r/tree/feat/foo/src"), {
		kind: "tree",
		owner: "o",
		repo: "r",
		ref: "feat",
		dirPath: "foo/src",
		segments: ["feat", "foo", "src"],
		fragment: "",
	});
	assert.equal(parseGithubUrl("https://github.com/o/r/tree/"), null);
	assert.equal(parseGithubUrl("https://github.com/o/r/tree/main/..%2Fsecret"), null);
	assert.equal(parseGithubUrl("https://github.com/o/r/tree/main/a%2Fb"), null);
});

test("GitHub /tree renders dirs before files, caps at 200 entries, encodes segments, attaches raw README, and handles single-file/submodule responses", async (t) => {
	const seen = [];
	const bigEntries = [
		...Array.from({ length: 202 }, (_, i) => ({
			name: `file-${String(i).padStart(3, "0")}.js`,
			path: `sub dir/file-${String(i).padStart(3, "0")}.js`,
			type: "file",
			size: i === 0 ? 512 : 2048,
			html_url: `https://github.com/cursor/plugins/blob/main/sub%20dir/file-${String(i).padStart(3, "0")}.js`,
		})),
		{ name: "z-dir", path: "sub dir/z-dir", type: "dir", html_url: "https://github.com/cursor/plugins/tree/main/sub%20dir/z-dir" },
		{ name: "a-dir", path: "sub dir/a-dir", type: "dir", html_url: "https://github.com/cursor/plugins/tree/main/sub%20dir/a-dir" },
		{
			name: "README.md",
			path: "sub dir/README.md",
			type: "file",
			size: 120,
			html_url: "https://github.com/cursor/plugins/blob/main/sub%20dir/README.md",
		},
	];
	t.mock.method(globalThis, "fetch", async (url) => {
		const href = String(url);
		seen.push(href);
		if (href === "https://api.github.com/repos/cursor/plugins/contents/sub%20dir?ref=main") {
			return Response.json(bigEntries, { headers: RATE_HEADERS });
		}
		if (href === "https://raw.githubusercontent.com/cursor/plugins/main/sub%20dir/README.md") {
			return new Response("# Subdir Guide\n\nInstall with `oms`.", { headers: { "content-type": "text/plain" } });
		}
		if (href === "https://api.github.com/repos/cursor/plugins/contents/single.txt?ref=main") {
			return Response.json({ type: "file", name: "single.txt", path: "single.txt" }, { headers: RATE_HEADERS });
		}
		if (href === "https://raw.githubusercontent.com/cursor/plugins/main/single.txt") {
			return new Response("hello single file", { headers: { "content-type": "text/plain" } });
		}
		if (href === "https://api.github.com/repos/cursor/plugins/contents/vendor?ref=main") {
			return Response.json({
				type: "submodule",
				name: "vendor",
				path: "vendor",
				submodule_git_url: "https://github.com/example/vendor.git",
				html_url: "https://github.com/example/vendor/tree/abc123",
			}, { headers: RATE_HEADERS });
		}
		return new Response("unexpected", { status: 500 });
	});

	const dirRes = await fetchPage("https://github.com/cursor/plugins/tree/main/sub%20dir", {
		config: CLEAN_CONFIG,
		maxChars: 50000,
		store: createStore({ namespace: "v054-tree-dir" }),
	});
	assert.equal(dirRes.source, "github");
	assert.equal(dirRes.githubKind, "tree");
	assert.equal(dirRes.apiCalls, 1);
	assert.ok(dirRes.content.indexOf("`a-dir/`") < dirRes.content.indexOf("`z-dir/`"));
	assert.ok(dirRes.content.indexOf("`z-dir/`") < dirRes.content.indexOf("`file-000.js` (512 B)"));
	assert.match(dirRes.content, /`file-001\.js` \(2 KB\)/);
	assert.match(dirRes.content, /… \(5 more entries omitted; see https:\/\/github\.com\/cursor\/plugins\/tree\/main\/sub%20dir\)/);
	assert.match(dirRes.content, /## README\.md[\s\S]*Install with `oms`/);

	const fileRes = await fetchPage("https://github.com/cursor/plugins/tree/main/single.txt", {
		config: CLEAN_CONFIG,
		store: createStore({ namespace: "v054-tree-file" }),
	});
	assert.equal(fileRes.source, "github");
	assert.equal(fileRes.githubKind, "blob");
	assert.equal(fileRes.content, "hello single file");

	const subRes = await fetchPage("https://github.com/cursor/plugins/tree/main/vendor", {
		config: CLEAN_CONFIG,
		store: createStore({ namespace: "v054-tree-sub" }),
	});
	assert.equal(subRes.source, "github");
	assert.equal(subRes.githubKind, "tree");
	assert.match(subRes.content, /\*\*submodule\*\* → https:\/\/github\.com\/example\/vendor\.git/);
});

test("GitHub /tree retries slash-containing branches on 404, stops on non-404, short-circuits true 404, and keeps private repos off disk", async (t) => {
	const calls = [];
	t.mock.method(globalThis, "fetch", async (url) => {
		const href = String(url);
		calls.push(href);
		if (href === "https://api.github.com/repos/o/r/contents/foo/src?ref=feat") {
			return new Response("Not Found", { status: 404, headers: RATE_HEADERS });
		}
		if (href === "https://api.github.com/repos/o/r/contents/src?ref=feat%2Ffoo") {
			return Response.json([
				{ name: "README.md", path: "src/README.md", type: "file", size: 30, html_url: "https://github.com/o/r/blob/feat/foo/src/README.md" },
			], { headers: RATE_HEADERS });
		}
		if (href === "https://raw.githubusercontent.com/o/r/feat/foo/src/README.md") {
			return new Response("Slash branch readme", { headers: { "content-type": "text/plain" } });
		}
		if (href === "https://api.github.com/repos/o/r/contents/foo?ref=feat") {
			return new Response("Not Found", { status: 404, headers: RATE_HEADERS });
		}
		if (href === "https://api.github.com/repos/o/r/contents?ref=feat%2Ffoo") {
			return Response.json([
				{ name: "package.json", path: "package.json", type: "file", size: 42, html_url: "https://github.com/o/r/blob/feat/foo/package.json" },
			], { headers: RATE_HEADERS });
		}
		if (href === "https://api.github.com/repos/o/err/contents/b?ref=a") {
			return new Response("Not Found", { status: 404, headers: RATE_HEADERS });
		}
		if (href === "https://api.github.com/repos/o/err/contents?ref=a%2Fb") {
			return new Response("Upstream error", { status: 500, headers: RATE_HEADERS });
		}
		if (href === "https://api.github.com/repos/o/missing/contents/nope?ref=main" ||
			href === "https://api.github.com/repos/o/missing/contents?ref=main%2Fnope") {
			return new Response("Not Found", { status: 404, headers: RATE_HEADERS });
		}
		if (href === "https://api.github.com/repos/o/priv") {
			return Response.json({ full_name: "o/priv", private: true }, { headers: RATE_HEADERS });
		}
		if (href === "https://api.github.com/repos/o/priv/contents?ref=main") {
			return Response.json([
				{ name: "secret.txt", path: "secret.txt", type: "file", size: 12, html_url: "https://github.com/o/priv/blob/main/secret.txt" },
			], { headers: RATE_HEADERS });
		}
		return new Response("unexpected remote fallback", { status: 502 });
	});

	// 1. Slash branch with subpath: feat/foo + src
	const slashSub = await fetchPage("https://github.com/o/r/tree/feat/foo/src", {
		config: CLEAN_CONFIG,
		store: createStore({ namespace: "v054-slash-sub" }),
	});
	assert.equal(slashSub.githubKind, "tree");
	assert.equal(slashSub.finalUrl, "https://github.com/o/r/tree/feat/foo/src");
	assert.match(slashSub.content, /Slash branch readme/);

	// 2. Slash branch at repo root: feat/foo + ""
	const slashRoot = await fetchPage("https://github.com/o/r/tree/feat/foo", {
		config: CLEAN_CONFIG,
		store: createStore({ namespace: "v054-slash-root" }),
	});
	assert.equal(slashRoot.githubKind, "tree");
	assert.equal(slashRoot.finalUrl, "https://github.com/o/r/tree/feat/foo");
	assert.match(slashRoot.content, /`package\.json`/);

	// 3. Non-404 during retry must NOT masquerade as 404 short-circuit
	await assert.rejects(
		fetchPage("https://github.com/o/err/tree/a/b", {
			config: CLEAN_CONFIG,
			store: createStore({ namespace: "v054-slash-500" }),
		}),
		(err) => {
			assert.match(err.message, /GitHub API HTTP 500/);
			assert.doesNotMatch(err.message, /Fetch stopped \(not found\)/);
			return true;
		},
	);

	// 4. All splits 404 -> authoritative GitHub 404 short-circuit (no local/keenable fallback)
	const beforeMissing = calls.length;
	await assert.rejects(
		fetchPage("https://github.com/o/missing/tree/main/nope", {
			config: CLEAN_CONFIG,
			store: createStore({ namespace: "v054-tree-404" }),
		}),
		/Fetch stopped \(not found\): github: GitHub API 404/,
	);
	assert.equal(calls.slice(beforeMissing).filter((u) => !u.startsWith("https://api.github.com/")).length, 0);

	// 5. Private repo tree with token stays memory-only (never written to disk)
	const privStore = createStore({ namespace: "v054-priv-tree" });
	const privRes = await fetchPage("https://github.com/o/priv/tree/main", {
		config: { keys: { github: "ghp_secret" }, github: { useGhCli: false } },
		store: privStore,
	});
	assert.equal(privRes.private, true);
	assert.match(privRes.content, /`secret\.txt`/);
	privStore.clearMemory();
	const privDir = path.join(process.env.OMS_CACHE_DIR, "v054-priv-tree");
	const cacheFiles = fs.existsSync(privDir) ? fs.readdirSync(privDir, { recursive: true }) : [];
	assert.equal(cacheFiles.length, 0, "private tree response must never be persisted to disk");
	assert.equal(privStore.get("https://github.com/o/priv/tree/main|auto|md"), null);
});

test("wire --ticker avoids lowercase English and ALL-CAPS headline false positives while keeping explicit, CJK, and numeric tickers", async (t) => {
	const feed = [
		{ title: "Try it now on Tuesday", time: NOW - 10_000 },
		{ title: "SEC adopts rule on Reg NMS on December 28", time: NOW - 20_000 },
		{ title: "Wait (on) hold and see (it) below", time: NOW - 30_000 },
		{ title: "A drone hit an oil tanker near coast", time: NOW - 40_000 },
		{ title: "Stock jumps $50 after guidance raise", time: NOW - 50_000 },
		{ title: "TRUMP: TARIFFS ON CHINA EFFECTIVE NOW", time: NOW - 60_000 },
		{ title: "TRUMP: TARIFFS ON $NVDA (ON) NOW", time: NOW - 70_000 },
		{ title: "NVDA EARNINGS", time: NOW - 80_000 },
		{ title: "ON Semiconductor beats Q4 estimates", time: NOW - 90_000 },
		{ title: "Ford (F) and Agilent ($A) guide higher; NYSE: C rallies", time: NOW - 100_000 },
		{ title: "NASDAQ: on rebounds on margin beat", time: NOW - 110_000 },
		{ title: "0700.HK surges 5% while 7203.T and 600000.SS gain", time: NOW - 120_000 },
		{ title: "英伟达NVDA盘前涨3%，腾讯(0700.HK)发布财报", time: NOW - 130_000 },
		{ title: "lowercase headline backed by structured symbol", time: NOW - 140_000, symbols: [{ symbol: "on" }] },
	];
	t.mock.method(globalThis, "fetch", async () => Response.json(feed));

	const onIt = await wire({ source: "treeofalpha", minutes: 60, ticker: "ON,IT,NOW,A,F,C", noCache: true });
	assert.deepEqual(
		onIt.hits.map((h) => [h.title, h.ticker]),
		[
			["TRUMP: TARIFFS ON $NVDA (ON) NOW", "ON"],
			["ON Semiconductor beats Q4 estimates", "ON"],
			["Ford (F) and Agilent ($A) guide higher; NYSE: C rallies", undefined],
			["NASDAQ: on rebounds on margin beat", "ON"],
			["lowercase headline backed by structured symbol", "ON"],
		],
	);

	const singleChar = await wire({ source: "treeofalpha", minutes: 60, ticker: "A", noCache: true });
	assert.deepEqual(singleChar.hits.map((h) => [h.title, h.ticker]), [
		["Ford (F) and Agilent ($A) guide higher; NYSE: C rallies", "A"],
	]);

	const nvda = await wire({ source: "treeofalpha", minutes: 60, ticker: "NVDA", noCache: true });
	assert.deepEqual(nvda.hits.map((h) => h.title), [
		"TRUMP: TARIFFS ON $NVDA (ON) NOW",
		"NVDA EARNINGS",
		"英伟达NVDA盘前涨3%，腾讯(0700.HK)发布财报",
	]);

	const intl = await wire({ source: "treeofalpha", minutes: 60, ticker: "0700.HK,7203.T,600000.SS", noCache: true });
	assert.deepEqual(intl.hits.map((h) => h.title), [
		"0700.HK surges 5% while 7203.T and 600000.SS gain",
		"英伟达NVDA盘前涨3%，腾讯(0700.HK)发布财报",
	]);

	const dollarAmount = await wire({ source: "treeofalpha", minutes: 60, ticker: "50", noCache: true });
	assert.equal(dollarAmount.hits.length, 0, "$50 currency figure must not match ticker 50");
});

test("English slider verification pages are rejected as challenges without false positives on real articles", async (t) => {
	assert.equal(looksLikeChallengePage("Security Verification", "Security Verification  Slide to complete the puzzle"), true);
	assert.equal(looksLikeChallengePage("dlbh.net", "<div>Slide <span>to verify</span></div>"), true);
	assert.equal(looksLikeChallengePage("Check", "Please drag the slider to continue."), true);
	assert.equal(looksLikeChallengePage("Check", "Complete the security check below."), true);
	assert.equal(isBlockedOrThinContent("Security Verification", "Security Verification  Slide to complete the puzzle ".repeat(4)), true);

	// Legitimate articles must pass
	assert.equal(
		looksLikeChallengePage("Security Verification Guide for OAuth", "This short guide explains OAuth security verification tokens and PKCE flows."),
		false,
	);
	assert.equal(
		looksLikeChallengePage("Bot defense analysis", `${"Normal technical analysis paragraph. ".repeat(90)} Some sites show "Slide to complete the puzzle".`),
		false,
	);

	// End-to-end: anysearch returns English slider puzzle -> rejected -> falls back to jina
	const realBody = "# Real Article\n\n" + "Detailed factual content from the target site after bypassing slider check. ".repeat(5);
	t.mock.method(globalThis, "fetch", async (url) => {
		const href = String(url);
		if (href.startsWith("https://slider.example/")) return new Response("Forbidden", { status: 403 });
		if (href.includes("api.keenable.ai/")) return new Response("blocked", { status: 502 });
		if (href.includes("parallel.ai/")) return new Response("blocked", { status: 502 });
		if (href.includes("anysearch.com/")) {
			return Response.json({
				code: 0,
				data: { title: "Security Verification", content: "Security Verification  Slide to complete the puzzle" },
			});
		}
		if (href.startsWith("https://r.jina.ai/")) {
			return new Response(realBody, { headers: { "content-type": "text/plain" } });
		}
		return new Response("unexpected", { status: 500 });
	});

	const res = await fetchPage("https://slider.example/post", {
		config: CLEAN_CONFIG,
		store: createStore({ namespace: "v054-slider" }),
	});
	assert.equal(res.source, "jina");
	assert.match(res.content, /Detailed factual content/);
});

test("cold-cache --objective tries local first with local-bm25 and full-doc caching, falling back to keenable on 403", async (t) => {
	const html = `<html><head><title>Handbook</title></head><body><main>
		<h1>Handbook</h1>
		<h2>Overview</h2><p>${"General introduction text about company operations and architecture. ".repeat(12)}</p>
		<h2>Refund Policy</h2><p>Customers may request a full refund within 14 calendar days of purchase with receipt.</p>
		<h2>Legal</h2><p>${"Standard governing law and arbitration clauses for international users. ".repeat(12)}</p>
	</main></body></html>`;
	let localHits = 0;
	let keenableHits = 0;
	t.mock.method(globalThis, "fetch", async (url) => {
		const href = String(url);
		if (href === "https://docs.example/handbook") {
			localHits++;
			return new Response(html, { headers: { "content-type": "text/html" } });
		}
		if (href === "https://blocked.example/tos") {
			return new Response("Forbidden", { status: 403 });
		}
		if (href.includes("api.keenable.ai/v1/fetch")) {
			keenableHits++;
			return Response.json({ results: [{ url: "https://blocked.example/tos", title: "ToS", content: "Refund window: 30 days." }] });
		}
		return new Response("unexpected", { status: 500 });
	});

	const store = createStore({ namespace: "v054-objective" });
	const cold = await fetchPage("https://docs.example/handbook", {
		config: CLEAN_CONFIG,
		objective: "refund calendar days",
		store,
	});
	assert.equal(cold.source, "local");
	assert.equal(cold.objectiveApplied, true);
	assert.equal(cold.objectiveSource, "local-bm25");
	assert.match(cold.content, /\[offset \d+\]/);
	assert.match(cold.content, /14 calendar days/);
	assert.equal(localHits, 1);
	assert.equal(keenableHits, 0);

	// Subsequent full read hits disk cache with zero network requests
	const cached = await fetchPage("https://docs.example/handbook", { config: CLEAN_CONFIG, store });
	assert.equal(cached.cached, true);
	assert.equal(localHits, 1);
	assert.match(cached.content, /Standard governing law/);

	// When local is blocked (403), cascade falls back to keenable with objective
	const fallback = await fetchPage("https://blocked.example/tos", {
		config: CLEAN_CONFIG,
		objective: "refund window",
		store: createStore({ namespace: "v054-objective-fb" }),
	});
	assert.equal(fallback.source, "keenable");
	assert.equal(fallback.extraction, "excerpt");
	assert.equal(fallback.objectiveApplied, true);
	assert.equal(keenableHits, 1);
});

test("providers status reports on-demand (gh-cli) when OMS_GITHUB_USE_GH_CLI=1 and no token is set", async (t) => {
	const ghCliRows = getProviderStatuses({ keys: {}, github: { useGhCli: true } });
	assert.equal(ghCliRows.find((r) => r.id === "github")?.status, "on-demand (gh-cli)");

	const keyedRows = getProviderStatuses({ keys: { github: "ghp_tok" }, github: { useGhCli: true } });
	assert.equal(keyedRows.find((r) => r.id === "github")?.status, "on-demand (keyed)");

	const keylessRows = getProviderStatuses({ keys: {}, github: { useGhCli: false } });
	assert.equal(keylessRows.find((r) => r.id === "github")?.status, "on-demand (keyless)");

	process.env.OMS_GITHUB_USE_GH_CLI = "1";
	const textCap = captureOutput(t);
	await main(["providers"]);
	assert.match(textCap.out.join("\n"), /github\s+on-demand \(gh-cli\)/);

	const jsonCap = captureOutput(t);
	await main(["providers", "--json"]);
	const parsed = JSON.parse(jsonCap.out.join("\n"));
	assert.equal(parsed.providers.find((r) => r.id === "github")?.status, "on-demand (gh-cli)");
});
