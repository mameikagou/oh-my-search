import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { FETCH_SPEC, parseArgs, WIRE_SPEC } from "../packages/cli/src/cli-args.mjs";
import { runUpdateCheck } from "../packages/cli/src/update-check.mjs";
import { runFetchContent, runWebSearch } from "../packages/core/src/agent-tools.mjs";
import { createStore } from "../packages/core/src/cache.mjs";
import {
	classifyProviderFailureDetail,
	clearProviderHealth,
	providerCooldown,
	providerKeyId,
	recordProviderCut,
	recordProviderFailure,
	recordProviderSuccess,
} from "../packages/core/src/health.mjs";
import { assertPublicUrl, BOT_USER_AGENT, isPrivateIp, redactUrlCredentials } from "../packages/core/src/http.mjs";
import { fetchPage, search } from "../packages/core/src/index.mjs";
import { applyRecencyCutoff, mergeMultiHits, newestFirst, recencyBucket } from "../packages/core/src/merge.mjs";
import { extractByObjective, splitMarkdownBlocks } from "../packages/core/src/objective.mjs";
import { fetchGithub } from "../packages/core/src/providers/github-fetch.mjs";
import { fetchJina } from "../packages/core/src/providers/jina.mjs";
import { updateJsonFile } from "../packages/core/src/state-file.mjs";
import { fetchLiveUsage } from "../packages/core/src/usage.mjs";
import { wire, wireStore } from "../packages/core/src/wire.mjs";
import { createMcpServer, serveStdio } from "../packages/mcp/src/server.mjs";

const NOW = Date.parse("2026-12-23T18:00:00Z");

test.beforeEach((t) => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oms-056-"));
	process.env.OMS_CACHE_DIR = dir;
	process.env.OMS_CONFIG = path.join(dir, "config.json");
	process.env.OMS_NO_UPDATE_CHECK = "1";
	delete process.env.OMS_NO_CACHE;
	for (const id of ["keenable", "parallel", "anysearch", "jina", "tavily", "deepseek", "exa", "searxng"]) {
		clearProviderHealth(id);
	}
	wireStore.clearMemory();
	t.after(() => {
		fs.rmSync(dir, { recursive: true, force: true });
	});
});

test("shared page cache blocks cross-trust-boundary SSRF on read and keeps private pages off disk", async (t) => {
	const dir = path.join(process.env.OMS_CACHE_DIR, "ssrf-pages");
	const store = createStore({ namespace: "ssrf-pages", dir });

	// 1. CLI (allowPrivateNetwork: true, default auto mode) fetching a public URL that redirects to loopback
	//    succeeds in memory, but never persists the redirected private document to shared disk cache.
	t.mock.method(globalThis, "fetch", async () => {
		const res = new Response("<html><title>Internal</title><body><article>" + "secret internal panel ".repeat(12) + "</article></body></html>", {
			status: 200,
			headers: { "content-type": "text/html" },
		});
		Object.defineProperty(res, "url", { value: "http://127.0.0.1:8080/admin" });
		return res;
	});

	const cliPage = await fetchPage("https://public-redir.example/start", { allowPrivateNetwork: true, store });
	assert.match(cliPage.content, /secret internal panel/);
	assert.equal(cliPage.finalUrl, "http://127.0.0.1:8080/admin");
	const filesOnDisk = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith(".json")) : [];
	assert.deepEqual(filesOnDisk, [], "redirected private finalUrl must not be written to disk");

	// 2. Same-process MCP/untrusted caller (allowPrivateNetwork: false) must be blocked on cache hit,
	//    never served the cached loopback content.
	let fetchCalls = 0;
	t.mock.method(globalThis, "fetch", async () => {
		fetchCalls++;
		throw new Error("should not fetch");
	});
	await assert.rejects(
		() => fetchPage("https://public-redir.example/start", { allowPrivateNetwork: false, store }),
		(err) => err.code === "OMS_PRIVATE_NETWORK",
	);
	assert.equal(fetchCalls, 0);

	// 3. Lazy-expansion path also checks cached finalUrl before issuing a network fetch.
	store.set(
		"https://public-redir.example/truncated|auto|md",
		{
			url: "https://public-redir.example/truncated",
			finalUrl: "http://169.254.169.254/latest/meta-data/",
			title: "Meta",
			content: "x".repeat(500),
			source: "keenable",
			truncated: true,
			truncatedAt: 500,
		},
		{ disk: false },
	);
	await assert.rejects(
		() => fetchPage("https://public-redir.example/truncated", { offset: 400, maxChars: 500, allowPrivateNetwork: false, store }),
		(err) => err.code === "OMS_PRIVATE_NETWORK",
	);
	assert.equal(fetchCalls, 0);

	// 4. Direct localhost fetch in CLI mode still succeeds in memory and stays off disk.
	t.mock.method(globalThis, "fetch", async () => {
		return new Response("<html><title>Dev</title><body><main>" + "local dev docs ".repeat(15) + "</main></body></html>", {
			status: 200,
			headers: { "content-type": "text/html" },
		});
	});
	const localDoc = await fetchPage("http://127.0.0.1:3000/docs", { provider: "local", allowPrivateNetwork: true, store });
	assert.match(localDoc.content, /local dev docs/);
	const filesAfterLocal = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith(".json")) : [];
	assert.deepEqual(filesAfterLocal, [], "direct private host fetch must not persist to disk");
});

test("cache.set with disk:false unlinks stale disk file so old public data cannot resurrect", () => {
	const dir = path.join(process.env.OMS_CACHE_DIR, "ghost-cache");
	const store = createStore({ namespace: "ghost-cache", dir });

	store.set("page-1", { secret: false, text: "old public copy" });
	assert.equal(fs.readdirSync(dir).filter((f) => f.endsWith(".json")).length, 1);

	store.set("page-1", { secret: true, text: "new private copy" }, { disk: false });
	assert.equal(store.get("page-1")?.value?.text, "new private copy");
	assert.deepEqual(fs.readdirSync(dir).filter((f) => f.endsWith(".json")), []);

	// Clearing memory or opening a fresh process store must not resurrect the stale public file.
	store.clearMemory();
	assert.equal(store.get("page-1"), null);
	const freshStore = createStore({ namespace: "ghost-cache", dir });
	assert.equal(freshStore.get("page-1"), null);
});

test("searchCacheKey redacts SearXNG credentials on disk and partitions by SearXNG auth, rank hosts, and gh-cli", async (t) => {
	let calls = 0;
	t.mock.method(globalThis, "fetch", async () => {
		calls++;
		return Response.json({
			results: [{ title: `Hit ${calls}`, url: `https://example.com/${calls}`, content: "result snippet" }],
		});
	});

	const baseConfig = {
		keys: {},
		disabledProviders: [],
		searxng: {
			endpoint: "https://alice:s3cr@t-pass@searx.example/search",
			token: "bearer-top-secret-42",
			basicUsername: "alice",
			basicPassword: "basic-password-99",
		},
		rank: { demoteHosts: ["csdn.net"], preferHosts: ["docs.example.com"] },
		github: { useGhCli: false },
	};

	await search("cache key test", { provider: "searxng", config: baseConfig });
	assert.equal(calls, 1);

	// Verify zero plaintext credentials in any disk cache file.
	const searchDir = path.join(process.env.OMS_CACHE_DIR, "searches");
	const files = fs.readdirSync(searchDir).filter((f) => f.endsWith(".json"));
	assert.equal(files.length, 1);
	const rawDisk = fs.readFileSync(path.join(searchDir, files[0]), "utf8");
	for (const leak of ["s3cr@t-pass", "bearer-top-secret-42", "basic-password-99", "alice:s3cr"]) {
		assert.equal(rawDisk.includes(leak), false, `cache file must not contain ${leak}`);
	}
	assert.ok(rawDisk.includes("https://***@searx.example/search"));

	// Identical config hits cache.
	await search("cache key test", { provider: "searxng", config: baseConfig });
	assert.equal(calls, 1);

	// Changing SearXNG token, rank.demoteHosts, rank.preferHosts, or github.useGhCli each bust the key.
	await search("cache key test", {
		provider: "searxng",
		config: { ...baseConfig, searxng: { ...baseConfig.searxng, token: "bearer-rotated" } },
	});
	assert.equal(calls, 2);

	await search("cache key test", {
		provider: "searxng",
		config: { ...baseConfig, rank: { ...baseConfig.rank, demoteHosts: ["jb51.net"] } },
	});
	assert.equal(calls, 3);

	await search("cache key test", {
		provider: "searxng",
		config: { ...baseConfig, rank: { ...baseConfig.rank, preferHosts: ["rust-lang.org"] } },
	});
	assert.equal(calls, 4);

	await search("cache key test", {
		provider: "searxng",
		config: { ...baseConfig, github: { useGhCli: true } },
	});
	assert.equal(calls, 5);
});

test("redactUrlCredentials handles @ inside passwords and preserves path/email @", () => {
	assert.equal(
		redactUrlCredentials("https://user:p@ss@word@searx.example:8443/search?q=a@b"),
		"https://***@searx.example:8443/search?q=a@b",
	);
	assert.equal(
		redactUrlCredentials("Error fetching https://alice:s3cr@t@proxy.local/api — contact ops@example.com"),
		"Error fetching https://***@proxy.local/api — contact ops@example.com",
	);
	assert.equal(redactUrlCredentials("https://medium.com/@author/story"), "https://medium.com/@author/story");
});

test("IPv6 RFC 2765 (::ffff:0:a.b.c.d) and RFC 6666 (100::/64) are blocked as private", async () => {
	for (const ip of ["::ffff:0:127.0.0.1", "::ffff:0:10.0.0.1", "::ffff:0:169.254.169.254", "::ffff:0:7f00:1", "100::", "100::1", "100::dead:beef"]) {
		assert.equal(isPrivateIp(ip), true, `expected private: ${ip}`);
	}
	for (const ip of ["::ffff:0:8.8.8.8", "100:0:0:1::1", "2606:4700:4700::1111"]) {
		assert.equal(isPrivateIp(ip), false, `expected public: ${ip}`);
	}
	await assert.rejects(() => assertPublicUrl("http://[::ffff:0:127.0.0.1]/"), (err) => err.code === "OMS_PRIVATE_NETWORK");
	await assert.rejects(() => assertPublicUrl("http://[100::1]/"), (err) => err.code === "OMS_PRIVATE_NETWORK");
});

test("keyed API calls set redirect:error, quota respects DeepSeek env-generic opt-in and sends GitHub BOT_USER_AGENT", async (t) => {
	const seen = [];
	t.mock.method(globalThis, "fetch", async (url, init = {}) => {
		seen.push({ url: String(url), redirect: init.redirect, headers: init.headers });
		const u = String(url);
		if (u.startsWith("https://r.jina.ai/")) {
			return new Response("Title: OK\n\n" + "valid article content ".repeat(15), { status: 200 });
		}
		if (u === "https://api.github.com/rate_limit") {
			return Response.json({ resources: { core: { limit: 5000, used: 10, remaining: 4990, reset: Math.floor(NOW / 1000) + 3600 } } });
		}
		if (u === "https://api.deepseek.com/user/balance") {
			return Response.json({ is_available: true, balance_infos: [{ currency: "USD", total_balance: "5.00" }] });
		}
		if (u.startsWith("https://finnhub.io/")) {
			return Response.json([{ headline: "NVDA beats", url: "https://example.com/1", datetime: Math.floor(NOW / 1000) - 60, source: "Reuters" }]);
		}
		if (u.includes("financialjuice.com")) {
			return new Response("<rss><channel><item><title>FJ Item</title><link>https://fj.example/1</link><pubDate>Thu, 24 Dec 2026 00:00:00 GMT</pubDate></item></channel></rss>", {
				status: 200,
			});
		}
		throw new Error(`unexpected url: ${u}`);
	});

	await fetchJina("https://example.com/article", { config: { keys: { jina: "jina-key" } } });
	assert.equal(seen.at(-1).redirect, "error");

	// env-generic DeepSeek key must NOT be called by fetchLiveUsage; GitHub must send BOT_USER_AGENT + redirect:error.
	seen.length = 0;
	const skipped = await fetchLiveUsage(
		{
			keys: { github: "ghp_test", deepseek: "ds-generic" },
			deepseek: { keySource: "env-generic" },
		},
		{ githubToken: "ghp_test" },
	);
	assert.equal(seen.length, 1);
	assert.equal(seen[0].url, "https://api.github.com/rate_limit");
	assert.equal(seen[0].redirect, "error");
	assert.equal(seen[0].headers["user-agent"], BOT_USER_AGENT);
	assert.equal("deepseek" in skipped, false);
	assert.equal(skipped.github?.used, 10);
	assert.equal(skipped.github?.limit, 5000);
	assert.match(skipped.github?.text || "", /4990\/5000/);

	// Synthetic config without config.deepseek (or with explicit opt-in) still queries DeepSeek with redirect:error.
	seen.length = 0;
	const active = await fetchLiveUsage({ keys: { deepseek: "ds-opted-in" } });
	assert.equal(seen.length, 2);
	const dsReq = seen.find((r) => r.url === "https://api.deepseek.com/user/balance");
	assert.equal(dsReq?.redirect, "error");
	assert.equal(active.deepseek?.text, "balance 5.00 USD");

	// Wire sets redirect:error on Finnhub, leaves public feeds untouched.
	seen.length = 0;
	await wire({ source: "finnhub,financialjuice", ticker: "NVDA", minutes: 60, config: { keys: { finnhub: "fh-k" } } });
	const fhReq = seen.find((r) => r.url.startsWith("https://finnhub.io/"));
	const fjReq = seen.find((r) => r.url.includes("financialjuice.com"));
	assert.equal(fhReq?.redirect, "error");
	assert.equal(fjReq?.redirect, undefined);
});

test("update-check semver regex requires end anchor", async () => {
	const bad = await runUpdateCheck({
		fetchImpl: async () => Response.json({ version: "9.9.9-beta\nevil-trailing" }),
		now: () => NOW,
	});
	assert.equal(bad, null);

	const badSpace = await runUpdateCheck({
		fetchImpl: async () => Response.json({ version: "9.9.9 evil" }),
		now: () => NOW,
	});
	assert.equal(badSpace, null);

	const good = await runUpdateCheck({
		fetchImpl: async () => Response.json({ version: "9.9.9-rc.1" }),
		now: () => NOW,
	});
	assert.equal(good, "9.9.9-rc.1");
});

test("UTC+8 date-only timestamps stay in-window while true future dates are excluded from rank and backfill", () => {
	// 2026-12-23T18:00:00Z == 2026-12-24 02:00 UTC+8.
	const now = Date.parse("2026-12-23T18:00:00Z");
	const cutoff = "2026-12-22T18:00:00.000Z";

	const utcPlus8Today = { title: "CN article", url: "https://a.example/1", publishedAt: "2026-12-24" };
	const yesterday = { title: "Yesterday", url: "https://a.example/2", publishedAt: "2026-12-22" };
	const farFutureDateOnly = { title: "Far future", url: "https://a.example/3", publishedAt: "2026-12-25" };
	const bogusFuture = { title: "Bogus 2099", url: "https://a.example/4", publishedAt: "2099-01-01" };
	const preciseFuture = { title: "Precise +5m", url: "https://a.example/5", publishedAt: "2026-12-23T18:05:00Z" };

	assert.equal(recencyBucket(utcPlus8Today, cutoff, now), 0);
	assert.equal(recencyBucket(farFutureDateOnly, cutoff, now), 2);
	assert.equal(recencyBucket(bogusFuture, cutoff, now), 2);
	assert.equal(recencyBucket(preciseFuture, cutoff, now), 2);

	// Date-only UTC+8 today ranks above yesterday (clamped to now), while true future dates sink to bottom.
	const ordered = [bogusFuture, yesterday, preciseFuture, utcPlus8Today].sort((a, b) => newestFirst(a, b, now));
	assert.equal(ordered[0].url, utcPlus8Today.url);
	assert.equal(ordered[1].url, yesterday.url);

	// applyRecencyCutoff backfill keeps near-stale hit and drops 2099-01-01.
	const nearStale = { title: "3d ago", url: "https://a.example/stale", publishedAt: "2026-12-20" };
	const backfilled = applyRecencyCutoff([utcPlus8Today, bogusFuture, nearStale], "day", 5, now);
	assert.deepEqual(
		backfilled.map((h) => h.url),
		[utcPlus8Today.url, nearStale.url],
	);
	assert.equal(backfilled[1].recencyBackfilled, true);

	// When zero hits are in-window, non-future stale hits are preferred over 2099-01-01.
	const allStale = applyRecencyCutoff([bogusFuture, nearStale], "day", 5, now);
	assert.deepEqual(
		allStale.map((h) => h.url),
		[nearStale.url],
	);
});

test("old recurring columns never hijack today's Google News while same-day date-only originals still enrich", () => {
	const now = Date.parse("2026-12-24T00:00:00Z");
	const hits = mergeMultiHits(
		[
			{
				ok: true,
				provider: "exa",
				hits: [
					{
						title: "Daily Market Recap",
						url: "https://reuters.com/2025/daily-market-recap",
						snippet: "Old 2025 archive snippet",
						publishedAt: "2025-11-01",
					},
					{
						title: "Fed Holds Rates Steady",
						url: "https://reuters.com/2026/12/23/fed-holds",
						snippet: "Fresh same-day Reuters snippet",
						publishedAt: "2026-12-23",
					},
				],
			},
			{
				ok: true,
				provider: "google-news",
				hits: [
					{
						title: "Daily Market Recap",
						url: "https://news.google.com/rss/articles/CBMiTODAYRECAP",
						publisherHost: "reuters.com",
						publishedAt: "2026-12-23T23:45:00.000Z",
					},
					{
						title: "Fed Holds Rates Steady",
						url: "https://news.google.com/rss/articles/CBMiFEDHOLDS",
						publisherHost: "reuters.com",
						publishedAt: "2026-12-23T23:30:00.000Z",
					},
				],
			},
		],
		10,
		{ rank: { news: true, recency: "6h", sort: "time", now } },
	);

	const recap = hits.find((h) => h.title === "Daily Market Recap");
	assert.equal(recap?.url, "https://news.google.com/rss/articles/CBMiTODAYRECAP");
	assert.equal(recap?.snippet || "", "");

	const fed = hits.find((h) => h.title === "Fed Holds Rates Steady");
	assert.equal(fed?.url, "https://reuters.com/2026/12/23/fed-holds");
	assert.equal(fed?.snippet, "Fresh same-day Reuters snippet");
	assert.equal(fed?.publishedAt, "2026-12-23T23:30:00.000Z");
});

test("mergeMultiHits enforces maxPerHost globally across bands", () => {
	const now = Date.parse("2026-12-24T00:00:00Z");
	const hits = mergeMultiHits(
		[
			{
				ok: true,
				provider: "google-news",
				hits: [
					{ title: "NVDA surges 1", url: "https://reuters.com/1", publishedAt: "2026-12-23T23:55:00.000Z" },
					{ title: "NVDA surges 2", url: "https://reuters.com/2", publishedAt: "2026-12-23T23:50:00.000Z" },
					{ title: "Market wrap 3", url: "https://reuters.com/3", publishedAt: "2026-12-23T23:49:00.000Z" },
					{ title: "Market wrap 4", url: "https://reuters.com/4", publishedAt: "2026-12-23T23:48:00.000Z" },
					{ title: "Tech close A", url: "https://cnbc.com/a", publishedAt: "2026-12-23T23:40:00.000Z" },
					{ title: "Tech close B", url: "https://cnbc.com/b", publishedAt: "2026-12-23T23:39:00.000Z" },
				],
			},
		],
		4,
		{ maxPerHost: 2, rank: { sort: "time", query: "nvda", now } },
	);

	assert.deepEqual(
		hits.map((h) => h.url),
		["https://reuters.com/1", "https://reuters.com/2", "https://cnbc.com/a", "https://cnbc.com/b"],
	);
});

test("health breaker clears stale quota cooldown on real key rotation while preserving it across anonymous fallback", () => {
	const keyA = providerKeyId("keenable", { keys: { keenable: "key-A" } });
	const keyB = providerKeyId("keenable", { keys: { keenable: "key-B" } });

	recordProviderFailure("keenable", new Error("HTTP 402 Payment Required"), NOW, keyA);
	assert.equal(providerCooldown("keenable", NOW, keyA)?.kind, "quota");

	// Anonymous fallback success or failure must NOT erase key A's quota cooldown (preserves v0.4.9).
	recordProviderSuccess("keenable", NOW + 1000, "anon");
	recordProviderSuccess("keenable", NOW + 2000);
	assert.equal(providerCooldown("keenable", NOW + 2000, keyA)?.kind, "quota");

	// Rotating to a different real key B supersedes key A's stale quota entry on success.
	recordProviderSuccess("keenable", NOW + 3000, keyB);
	assert.equal(providerCooldown("keenable", NOW + 3000, keyA), null);
	assert.equal(providerCooldown("keenable", NOW + 3000, keyB), null);

	// Rotating to key B also supersedes key A's quota entry on transient failure or soft-cut.
	recordProviderFailure("keenable", new Error("HTTP 402 Payment Required"), NOW + 4000, keyA);
	recordProviderCut("keenable", NOW + 5000, keyB);
	assert.equal(providerCooldown("keenable", NOW + 5000, keyA), null);

	recordProviderFailure("keenable", new Error("HTTP 402 Payment Required"), NOW + 6000, keyA);
	recordProviderFailure("keenable", new Error("HTTP 503 Service Unavailable"), NOW + 7000, keyB);
	assert.equal(providerCooldown("keenable", NOW + 7000, keyA), null);
});

test("Jina tags target-site 4xx/5xx as targetError so origin errors never cool down Jina", async (t) => {
	t.mock.method(Date, "now", () => NOW);
	const config = { keys: { jina: "jina-test-key" } };
	const store = createStore({ namespace: "v056-jina", dir: path.join(process.env.OMS_CACHE_DIR, "jina") });

	// 1. Target-site 402 reported inside Jina body: targetError=true, no cooldown.
	t.mock.method(globalThis, "fetch", async () => new Response("Target URL returned error 402: Payment Required", { status: 402 }));
	await assert.rejects(
		() => fetchJina("https://paywall.example/story", { config }),
		(err) => err.targetError === true && err.status === 402 && classifyProviderFailureDetail(err) === null,
	);
	await assert.rejects(() => fetchPage("https://paywall.example/story", { provider: "jina", config, store }));
	assert.equal(providerCooldown("jina", NOW, providerKeyId("jina", config)), null);

	// 2. Target-site 404 inside HTTP 422 preserves both notFound and targetError.
	t.mock.method(globalThis, "fetch", async () => new Response("Target URL returned error 404: Not Found", { status: 422 }));
	await assert.rejects(
		() => fetchJina("https://example.com/missing", { config }),
		(err) => err.targetError === true && err.notFound === true && err.status === 404,
	);

	// 3. Jina's own HTTP 402 balance exhaustion still trips quota cooldown.
	t.mock.method(globalThis, "fetch", async () => new Response("Insufficient balance on your Jina API key", { status: 402 }));
	await assert.rejects(() => fetchPage("https://example.com/ok", { provider: "jina", config, store }));
	assert.equal(providerCooldown("jina", NOW, providerKeyId("jina", config))?.kind, "quota");
});

test("GitHub isolates quota per token fingerprint and propagates AbortError on secondary fetches", async (t) => {
	const reset = Math.floor(Date.now() / 1000) + 3600;
	let apiCalls = 0;

	t.mock.method(globalThis, "fetch", async (url, init = {}) => {
		const u = String(url);
		if (u.startsWith("https://raw.githubusercontent.com/")) return new Response("Not Found", { status: 404 });
		apiCalls++;
		const auth = init.headers?.authorization || "";
		const remaining = auth.includes("tok-A") ? "0" : "4500";
		if (u.endsWith("/readme")) return new Response("Not Found", { status: 404, headers: { "x-ratelimit-remaining": remaining, "x-ratelimit-reset": String(reset) } });
		return Response.json(
			{ full_name: "acme/demo", description: "demo", private: false, stargazers_count: 1, forks_count: 0, open_issues_count: 0 },
			{ status: 200, headers: { "x-ratelimit-remaining": remaining, "x-ratelimit-reset": String(reset) } },
		);
	});

	// Token A exhausts its own rate bucket.
	await fetchGithub("https://github.com/acme/demo", { config: { keys: { github: "tok-A" } } });
	const callsAfterA = apiCalls;
	await assert.rejects(
		() => fetchGithub("https://github.com/acme/demo", { config: { keys: { github: "tok-A" } } }),
		/quota low/,
	);
	assert.equal(apiCalls, callsAfterA, "exhausted Token A must fail without making another API call");

	// Token B has its own independent rate bucket and succeeds.
	const repoB = await fetchGithub("https://github.com/acme/demo", { config: { keys: { github: "tok-B" } } });
	assert.match(repoB.content, /acme\/demo/);

	// Secondary request abort must propagate AbortError rather than caching a partial issue without comments.
	const ac = new AbortController();
	const store = createStore({ namespace: "gh-abort", dir: path.join(process.env.OMS_CACHE_DIR, "gh-abort") });
	t.mock.method(globalThis, "fetch", async (url) => {
		const u = String(url);
		if (u.includes("/comments")) {
			ac.abort();
			const err = new Error("aborted");
			err.name = "AbortError";
			throw err;
		}
		return Response.json(
			{ number: 7, title: "Bug", state: "open", comments: 3, body: "details", user: { login: "alice" }, created_at: "2026-12-23T00:00:00Z" },
			{ status: 200, headers: { "x-ratelimit-remaining": "4500", "x-ratelimit-reset": String(reset) } },
		);
	});

	await assert.rejects(
		() => fetchPage("https://github.com/acme/demo/issues/7", { provider: "github", config: { keys: { github: "tok-B" } }, signal: ac.signal, store }),
		(err) => err.name === "AbortError",
	);
	assert.equal(store.get("https://github.com/acme/demo/issues/7"), null, "aborted partial GitHub issue must not be cached");
});

test("wire maps .SH/.SZ/.A cleanly, rejects empty --source, guards non-array bodies, and propagates AbortSignal", async (t) => {
	const now = Date.now();
	await assert.rejects(() => wire({ source: "," }), RangeError);
	await assert.rejects(() => wire({ source: "   " }), RangeError);

	// Pre-aborted signal rejects immediately.
	const aborted = new AbortController();
	aborted.abort();
	await assert.rejects(() => wire({ source: "financialjuice", signal: aborted.signal }), (err) => err.name === "AbortError");

	// Yahoo .SH -> .SS, .SZ preserved, BRK.A -> BRK-A; non-array JSON bodies produce clean errors (no TypeError).
	const requestedUrls = [];
	t.mock.method(globalThis, "fetch", async (url) => {
		const u = String(url);
		requestedUrls.push(u);
		if (u.includes("feeds.finance.yahoo.com")) {
			return new Response(
				`<rss><channel><item><title>BRK.A update</title><link>https://finance.yahoo.com/1</link><pubDate>${new Date(now - 10_000).toUTCString()}</pubDate></item></channel></rss>`,
				{ status: 200 },
			);
		}
		if (u.includes("finnhub.io")) return Response.json({ error: "Invalid API key" }, { status: 200 });
		if (u.includes("jin10.com")) return Response.json({ data: null, message: "jin10 bad payload" }, { status: 200 });
		if (u.includes("awtmt.com")) return Response.json({ data: {} }, { status: 200 });
		if (u.includes("treeofalpha.com")) {
			return Response.json([
				{ title: "Berkshire BRK.A rallies", url: "https://t.example/a", time: now - 10_000, source: "Reuters", mainStock: "BRK-A" },
				{ title: "Berkshire BRK.B moves", url: "https://t.example/b", time: now - 20_000, source: "Reuters", mainStock: "BRK-B" },
			]);
		}
		throw new Error(`unexpected url: ${u}`);
	});

	const yahooRes = await wire({ source: "yahoo", ticker: "600519.SH,000001.SZ,BRK.A", minutes: 60 });
	const yahooUrl = decodeURIComponent(requestedUrls.find((u) => u.includes("feeds.finance.yahoo.com")) || "");
	assert.ok(yahooUrl.includes("s=600519.SS,000001.SZ,BRK-A"), `unexpected Yahoo URL: ${yahooUrl}`);
	assert.equal(yahooRes.errors.length, 0);

	// BRK.A matches BRK-A and does NOT collide with BRK-B.
	const toaRes = await wire({ source: "treeofalpha", ticker: "BRK.A", minutes: 60 });
	assert.deepEqual(
		toaRes.hits.map((h) => h.url),
		["https://t.example/a"],
	);

	// Non-array responses turn into clean errors instead of throwing TypeError.
	const badRes = await wire({ source: "finnhub,jin10,wscn", ticker: "NVDA", minutes: 60, config: { keys: { finnhub: "fh-k" } } });
	assert.ok(badRes.errors.some((e) => /finnhub.*Invalid API key/.test(e)));
	assert.ok(badRes.errors.some((e) => /jin10.*jin10 bad payload/.test(e)));
	assert.ok(badRes.errors.some((e) => /wscn.*Invalid WSCN response/.test(e)));

	// Mid-flight abort during wire() rejects with AbortError.
	const midAc = new AbortController();
	t.mock.method(globalThis, "fetch", async () => {
		midAc.abort();
		const err = new Error("aborted");
		err.name = "AbortError";
		throw err;
	});
	await assert.rejects(() => wire({ source: "financialjuice", noCache: true, signal: midAc.signal }), (err) => err.name === "AbortError");
});

test("runWebSearch filters bare '-' domains, forwards noCache to includeContent, and throws on abort", async (t) => {
	let capturedSearchOpts;
	const capturedFetchOpts = [];

	await runWebSearch(
		{ query: "node test", domainFilter: ["-", "--", "-spam.example", "docs.example"], includeContent: true, noCache: true },
		{
			deps: {
				search: async (_q, opts) => {
					capturedSearchOpts = opts;
					return {
						query: "node test",
						hits: [{ title: "Doc", url: "https://docs.example/a", snippet: "ok", sources: ["exa"] }],
						providers: [{ provider: "exa", count: 1 }],
					};
				},
				fetchPage: async (u, opts) => {
					capturedFetchOpts.push({ u, opts });
					return { title: "Doc", url: u, content: "body text", source: "local" };
				},
			},
		},
	);

	assert.deepEqual(capturedSearchOpts.excludeDomains, ["spam.example"]);
	assert.deepEqual(capturedSearchOpts.domains, ["docs.example"]);
	assert.equal(capturedFetchOpts.length, 1);
	assert.equal(capturedFetchOpts[0].opts.noCache, true);

	// Aborting during includeContent rejects with AbortError.
	const ac = new AbortController();
	await assert.rejects(
		() =>
			runWebSearch(
				{ query: "node test", includeContent: true },
				{
					signal: ac.signal,
					deps: {
						search: async () => ({
							query: "node test",
							hits: [{ title: "Doc", url: "https://docs.example/a", snippet: "ok", sources: ["exa"] }],
							providers: [{ provider: "exa", count: 1 }],
						}),
						fetchPage: async () => {
							ac.abort();
							const err = new Error("aborted");
							err.name = "AbortError";
							throw err;
						},
					},
				},
			),
		(err) => err.name === "AbortError",
	);
});

test("BM25 objective extractor keeps 4-backtick code blocks containing nested triple-backtick fences intact", () => {
	const filler = "Unrelated background paragraph about gardening and meteorology.\n\n".repeat(30);
	const md = [
		"# Guide",
		"",
		filler,
		"````markdown",
		"```js",
		"const sentinelAlpha = 'nested-code-example';",
		"```",
		"",
		"Explanation line right after inner fence mentioning sentinelBeta.",
		"````",
		"",
		filler,
	].join("\n");

	const blocks = splitMarkdownBlocks(md);
	const fenced = blocks.find((b) => b.text.includes("sentinelAlpha"));
	assert.ok(fenced, "expected fenced block containing sentinelAlpha");
	assert.match(fenced.text, /sentinelBeta/, "4-backtick block must stay intact past nested triple-backtick line");

	// Inline backticks on a fence-like line must not open an unclosed code block.
	const inlineBlocks = splitMarkdownBlocks("```inline```\n\nNext paragraph.");
	assert.equal(inlineBlocks.length, 2);

	const out = extractByObjective(md, "sentinelAlpha", { maxChars: 1200 });
	assert.match(out.content, /sentinelAlpha/);
	assert.match(out.content, /sentinelBeta/);
});

test("MCP validates progressToken type, caps oversized stdin lines, and handles stdin errors without crashing", async (t) => {
	const sent = [];
	const srv = createMcpServer({
		send: (msg) => sent.push(msg),
		tools: [
			{
				name: "web_search",
				title: "Search",
				description: "Search",
				inputSchema: {},
				run: async (_params, { onProgress }) => {
					onProgress?.("step 1");
					return { text: "ok", details: {} };
				},
			},
		],
	});

	// progressToken: null must NOT emit notifications/progress.
	srv.handleLine(
		JSON.stringify({
			jsonrpc: "2.0",
			id: 1,
			method: "tools/call",
			params: { name: "web_search", arguments: { query: "hi" }, _meta: { progressToken: null } },
		}),
	);
	await srv.idle();
	assert.equal(sent.some((m) => m.method === "notifications/progress"), false);

	// Numeric progressToken: 0 MUST emit notifications/progress.
	sent.length = 0;
	srv.handleLine(
		JSON.stringify({
			jsonrpc: "2.0",
			id: 2,
			method: "tools/call",
			params: { name: "web_search", arguments: { query: "hi" }, _meta: { progressToken: 0 } },
		}),
	);
	await srv.idle();
	const prog = sent.find((m) => m.method === "notifications/progress");
	assert.equal(prog?.params?.progressToken, 0);

	// serveStdio line size cap rejects oversized line and still handles subsequent valid lines.
	const input = new EventEmitter();
	const outChunks = [];
	const logs = [];
	const { done } = serveStdio({
		input,
		output: { write: (s) => outChunks.push(s) },
		errorOutput: { write: (m) => logs.push(m) },
		maxLineBytes: 120,
	});

	input.emit("data", `${"x".repeat(200)}\n{"jsonrpc":"2.0","id":9,"method":"ping"}\n`);
	input.emit("end");
	await done;

	const parsed = outChunks.join("").trim().split("\n").map((l) => JSON.parse(l));
	assert.equal(parsed[0].error?.code, -32600);
	assert.equal(parsed[1].id, 9);
	assert.deepEqual(parsed[1].result, {});
	assert.ok(logs.some((l) => l.includes("oversized input line")));

	// serveStdio handles input 'error' event cleanly and aborts in-flight work.
	const errInput = new EventEmitter();
	let abortedInFlight = false;
	let fetchStarted;
	const fetchReady = new Promise((r) => {
		fetchStarted = r;
	});
	t.mock.method(globalThis, "fetch", async (_url, init = {}) => {
		fetchStarted();
		await new Promise((_, reject) => {
			if (init.signal?.aborted) {
				abortedInFlight = true;
				const err = new Error("aborted");
				err.name = "AbortError";
				reject(err);
				return;
			}
			init.signal?.addEventListener("abort", () => {
				abortedInFlight = true;
				const err = new Error("aborted");
				err.name = "AbortError";
				reject(err);
			});
		});
	});
	const errLogs = [];
	const { done: errDone } = serveStdio({
		input: errInput,
		output: { write() {} },
		errorOutput: { write: (m) => errLogs.push(m) },
		allowPrivateNetwork: true,
	});
	errInput.emit(
		"data",
		'{"jsonrpc":"2.0","id":10,"method":"tools/call","params":{"name":"fetch_content","arguments":{"url":"https://example.com/hang","provider":"local"}}}\n',
	);
	await fetchReady;
	errInput.emit("error", new Error("EPIPE"));
	await errDone;
	assert.equal(abortedInFlight, true);
	assert.ok(errLogs.some((l) => l.includes("stdin error: EPIPE")));
});

test("state-file refuses lockless overwrite when contended and checks lock ownership token before unlink", () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oms-lock-"));
	const file = path.join(dir, "state.json");
	const lock = `${file}.lock`;
	try {
		fs.writeFileSync(file, JSON.stringify({ count: 1 }));
		fs.writeFileSync(lock, "999999:foreign-owner");

		// Contended fresh lock: must not invoke mutator or overwrite file.
		let called = false;
		const res = updateJsonFile(file, (cur) => {
			called = true;
			return { count: (cur.count || 0) + 1 };
		});
		assert.equal(res.ok, false);
		assert.equal(called, false);
		assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).count, 1);

		// Remove foreign lock; simulate another process replacing the lock while mutator runs.
		fs.unlinkSync(lock);
		const res2 = updateJsonFile(file, (cur) => {
			fs.writeFileSync(lock, "888888:replacement-owner");
			return { count: (cur.count || 0) + 1 };
		});
		assert.equal(res2.ok, true);
		assert.equal(fs.readFileSync(lock, "utf8"), "888888:replacement-owner", "release must not unlink a replaced lock");
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("runFetchContent redacts credentials in failed URLs, skipped URLs, and page metadata", async () => {
	const cred1 = "https://alice:top-s3cr@t1@example.com/private";
	const credSkipped = "https://bob:skip-s3cr@t2@example.com/overflow";

	// 1. All-failed call throws ToolInputError with redacted URL.
	await assert.rejects(
		() =>
			runFetchContent(
				{ url: cred1 },
				{
					deps: {
						fetchPage: async () => {
							throw new Error(`refused ${cred1}`);
						},
					},
				},
			),
		(err) => {
			assert.equal(err.message.includes("top-s3cr@t1"), false, `leaked credential in error: ${err.message}`);
			assert.match(err.message, /https:\/\/\*\*\*@example\.com\/private/);
			return true;
		},
	);

	// 2. Mixed success + failure + skipped (>5 URLs) redacts all credentials in text and details.
	const urls = [
		"https://u:ok-p@ss@example.com/ok",
		cred1,
		"https://example.com/3",
		"https://example.com/4",
		"https://example.com/5",
		credSkipped,
	];
	const res = await runFetchContent(
		{ urls },
		{
			deps: {
				fetchPage: async (u) => {
					if (u === cred1) throw new Error("URLs with embedded credentials are not supported");
					return {
						title: "Page",
						url: u,
						finalUrl: u,
						source: "local",
						content: "clean body",
						totalChars: 10,
						offset: 0,
						shownChars: 10,
						nextOffset: null,
						hasMore: false,
						cached: false,
					};
				},
			},
		},
	);

	for (const leak of ["ok-p@ss", "top-s3cr@t1", "skip-s3cr@t2"]) {
		assert.equal(res.text.includes(leak), false, `leaked ${leak} in text`);
		assert.equal(JSON.stringify(res.details).includes(leak), false, `leaked ${leak} in details`);
	}
	assert.equal(res.details.pages[0].url, "https://***@example.com/ok");
	assert.equal(res.details.pages[0].finalUrl, "https://***@example.com/ok");
	assert.equal(res.details.pages[1].url, "https://***@example.com/private");
	assert.deepEqual(res.details.skipped, ["https://***@example.com/overflow"]);
	assert.match(res.text, /skipped: https:\/\/\*\*\*@example\.com\/overflow/);
});

test("strict CLI value flags refuse swallowing known option tokens while preserving dash-prefixed values, and MCP --tools validates its value", () => {
	for (const [argv, spec, flag] of [
		[["https://example.com", "--objective", "--json"], FETCH_SPEC, "--objective"],
		[["--provider", "--json", "https://example.com"], FETCH_SPEC, "--provider"],
		[["-p", "--json", "https://example.com"], FETCH_SPEC, "-p"],
		[["https://example.com", "--objective", "--"], FETCH_SPEC, "--objective"],
		[["--ticker", "--json"], WIRE_SPEC, "--ticker"],
		[["--filter", "-h"], WIRE_SPEC, "--filter"],
	]) {
		const parsed = parseArgs(argv, spec);
		assert.equal(parsed.error, `Missing value for ${flag}`, `expected missing value for ${argv.join(" ")}`);
	}

	// Legitimate dash-prefixed values remain accepted.
	const okObj = parseArgs(["https://example.com", "--objective", "-O2 optimization"], FETCH_SPEC);
	assert.equal(okObj.error, null);
	assert.equal(okObj.flags["--objective"], "-O2 optimization");

	const okFilter = parseArgs(["--filter", "-0.5%"], WIRE_SPEC);
	assert.equal(okFilter.error, null);
	assert.equal(okFilter.flags["--filter"], "-0.5%");

	// MCP CLI --tools followed by another flag or empty value exits 2.
	const mcpBin = path.resolve("packages/mcp/bin/oh-my-search-mcp.mjs");
	for (const args of [["--tools", "--version"], ["--tools", "-h"], ["--tools="]]) {
		const proc = spawnSync(process.execPath, [mcpBin, ...args], { encoding: "utf8" });
		assert.equal(proc.status, 2, `expected exit 2 for ${args.join(" ")}`);
		assert.match(proc.stderr, /--tools needs a value/);
	}
});

test("Pi adapter enforces signal.throwIfAborted() symmetrically before returning", async (t) => {
	const stubRoot = fs.mkdtempSync(path.join(os.tmpdir(), "oms-pi-abort-"));
	const prevOmsHome = process.env.OMS_HOME;
	t.after(() => {
		if (prevOmsHome === undefined) delete process.env.OMS_HOME;
		else process.env.OMS_HOME = prevOmsHome;
		fs.rmSync(stubRoot, { recursive: true, force: true });
	});

	const coreDir = path.join(stubRoot, "packages/core/src");
	fs.mkdirSync(coreDir, { recursive: true });
	fs.writeFileSync(
		path.join(coreDir, "index.mjs"),
		`export const WEB_SEARCH_TOOL = { name: "web_search", title: "S", description: "S", promptSnippet: "S", promptGuidelines: [], inputSchema: {} };
export const FETCH_CONTENT_TOOL = { name: "fetch_content", title: "F", description: "F", promptSnippet: "F", promptGuidelines: [], inputSchema: {} };
export async function runWebSearch(_params, { onProgress }) {
	onProgress?.("done");
	return { text: "stale-after-abort", details: {} };
}
export async function runFetchContent() { return { text: "", details: {} }; }
`,
	);
	process.env.OMS_HOME = stubRoot;

	const piPath = `${pathToFileURL(path.resolve("integrations/pi/oh-my-search.ts")).href}?v056-abort-test`;
	const { default: register } = await import(piPath);
	const tools = new Map();
	await register({ registerTool: (def) => tools.set(def.name, def) });

	const ac = new AbortController();
	await assert.rejects(
		() =>
			tools.get("web_search").execute(
				"call-1",
				{ query: "hi" },
				ac.signal,
				() => {
					// Abort fires right before runWebSearch returns, exercising the Pi adapter's post-run guard.
					ac.abort();
				},
			),
		(err) => err.name === "AbortError",
	);
});

