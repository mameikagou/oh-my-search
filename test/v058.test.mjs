import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
	CORE_VERSION,
	FETCH_CAP,
	FETCH_CAP_MAX,
	PROVIDER_CATALOG,
	WEB_SEARCH_TOOL,
	fetchPage,
	getCacheDir,
	getConfigPath,
	postprocessHits,
	resolveProviderList,
	runHedged,
	runWebSearch,
	search,
} from "../packages/core/src/index.mjs";
import * as fetchMod from "../packages/core/src/fetch.mjs";
import { providerKeyId, stripQuotaCooledKeys } from "../packages/core/src/health.mjs";
import * as searchMod from "../packages/core/src/search.mjs";
import { createStore } from "../packages/core/src/cache.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function jsonResponse(data, { status = 200, headers = {} } = {}) {
	return new Response(JSON.stringify(data), {
		status,
		headers: { "content-type": "application/json", ...headers },
	});
}

function makeHits(prefix, count) {
	return Array.from({ length: count }, (_, i) => ({
		title: `${prefix} article ${i + 1}`,
		url: `https://${prefix}-${i + 1}.example.com/post-${i + 1}`,
		snippet: `Detailed snippet for ${prefix} result ${i + 1} with enough content.`,
		publishedAt: "2026-12-14T10:00:00Z",
	}));
}

function withMockFetch(handler) {
	const orig = globalThis.fetch;
	globalThis.fetch = async (url, init) => handler(String(url), init || {});
	return () => {
		globalThis.fetch = orig;
	};
}

function freshSearchStore() {
	return createStore({ dir: path.join(getCacheDir(), `v058-s-${Math.random().toString(36).slice(2)}`), ttlMs: 60_000 });
}

function writeExaUsageLedger(config, dayMap) {
	const keyId = providerKeyId("exa", config);
	const days = {};
	for (const [day, usd] of Object.entries(dayMap)) {
		days[day] = { [`exa:${keyId}`]: { req: Math.max(1, Math.round(usd / 0.004)), usd } };
	}
	const file = path.join(getCacheDir(), "usage-ledger.json");
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, JSON.stringify({ v: 1, days }));
}

function removeUsageLedger() {
	fs.rmSync(path.join(getCacheDir(), "usage-ledger.json"), { force: true });
}

// ---------------------------------------------------------------------------
// 1. Test environment isolation (test/isolate-env.mjs)
// ---------------------------------------------------------------------------

test("isolate-env keeps each concurrent test worker off host cache/config and cleans up on exit", () => {
	const cacheDir = getCacheDir();
	const configPath = getConfigPath();
	assert.ok(cacheDir.startsWith(os.tmpdir()), `expected cacheDir in tmpdir, got ${cacheDir}`);
	assert.ok(configPath.startsWith(os.tmpdir()), `expected configPath in tmpdir, got ${configPath}`);
	assert.equal(process.env.OMS_NO_UPDATE_CHECK, "1");

	const probeDir = fs.mkdtempSync(path.join(os.tmpdir(), "oms-iso-probe-"));
	const decoyCache = path.join(probeDir, "decoy-cache");
	const decoyConfig = path.join(probeDir, "decoy-config.json");
	fs.mkdirSync(decoyCache, { recursive: true });
	fs.writeFileSync(decoyConfig, JSON.stringify({ tavilyApiKey: "must-not-leak" }));

	const t1 = path.join(probeDir, "w1.test.mjs");
	const t2 = path.join(probeDir, "w2.test.mjs");
	const configImport = JSON.stringify(path.join(REPO_ROOT, "packages/core/src/config.mjs"));
	const workerSrc = (label) => `
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { getCacheDir, getConfigPath, loadConfig } from ${configImport};

test("${label}", () => {
	const baseCache = getCacheDir();
	const baseConfig = getConfigPath();
	assert.equal(loadConfig().keys.tavily, "");
	process.env.OMS_CACHE_DIR = "/tmp/custom-oms-cache";
	assert.equal(getCacheDir(), "/tmp/custom-oms-cache");
	delete process.env.OMS_CACHE_DIR;
	process.env.FREE_WEB_CACHE_DIR = "/tmp/custom-legacy-cache";
	assert.equal(getCacheDir(), "/tmp/custom-legacy-cache");
	delete process.env.FREE_WEB_CACHE_DIR;
	assert.equal(getCacheDir(), baseCache);
	fs.writeFileSync(${JSON.stringify(path.join(probeDir, `${label}.json`))}, JSON.stringify({
		label: "${label}",
		cache: baseCache,
		config: baseConfig,
		root: path.dirname(path.dirname(baseCache)),
	}));
});
`;
	fs.writeFileSync(t1, workerSrc("w1"));
	fs.writeFileSync(t2, workerSrc("w2"));

	try {
		const childEnv = {
			...process.env,
			OMS_CACHE_DIR: decoyCache,
			OMS_CONFIG: decoyConfig,
			FREE_WEB_CACHE_DIR: decoyCache,
			FREE_WEB_CONFIG: decoyConfig,
		};
		delete childEnv.NODE_TEST_CONTEXT;
		const res = spawnSync(
			process.execPath,
			["--import", path.join(REPO_ROOT, "test/isolate-env.mjs"), "--test", t1, t2],
			{ encoding: "utf8", env: childEnv },
		);
		assert.equal(res.status, 0, res.stderr || res.stdout);
		const workers = ["w1", "w2"].map((label) => JSON.parse(fs.readFileSync(path.join(probeDir, `${label}.json`), "utf8")));
		assert.notEqual(workers[0].cache, workers[1].cache);
		assert.notEqual(workers[0].config, workers[1].config);
		assert.notEqual(workers[0].cache, decoyCache);
		assert.notEqual(workers[1].cache, decoyCache);
		for (const w of workers) {
			assert.equal(fs.existsSync(w.root), false, `expected temp root cleaned up: ${w.root}`);
		}
		assert.deepEqual(fs.readdirSync(decoyCache), []);
	} finally {
		fs.rmSync(probeDir, { recursive: true, force: true });
	}
});

// ---------------------------------------------------------------------------
// 2. Multi-source perSource <= 10 cap for exa & parallel
// ---------------------------------------------------------------------------

test("multi-source caps exa and parallel at 10 results (including -site: bump and secondTier), single-source keeps num", async () => {
	const calls = [];
	const config = {
		keys: { exa: "exa-cap-key", parallel: "par-cap-key", anysearch: "any-cap-key" },
		disabledProviders: [],
		fallbackProviders: null,
		github: { useGhCli: false },
	};
	let primarySparse = false;

	const restore = withMockFetch((url, init) => {
		const body = init.body ? JSON.parse(init.body) : {};
		if (url.includes("api.exa.ai/search")) {
			calls.push({ provider: "exa", requested: body.numResults });
			return jsonResponse({
				results: makeHits("exa", 5).map((h) => ({ title: h.title, url: h.url, text: h.snippet, publishedDate: h.publishedAt })),
			});
		}
		if (url.includes("api.parallel.ai/v1/search")) {
			calls.push({ provider: "parallel", requested: body.advanced_settings?.max_results });
			return jsonResponse({
				results: makeHits("par", primarySparse ? 1 : 5).map((h) => ({ title: h.title, url: h.url, excerpts: [h.snippet], publish_date: h.publishedAt })),
			});
		}
		if (url.includes("api.keenable.ai/v1/search/public")) {
			calls.push({ provider: "keenable", requested: body.max_results });
			return jsonResponse({
				results: makeHits("kn", primarySparse ? 1 : 5).map((h) => ({ title: h.title, url: h.url, snippet: h.snippet, published_at: h.publishedAt })),
			});
		}
		if (url.includes("api.anysearch.com/v1/search")) {
			calls.push({ provider: "anysearch", requested: body.max_results });
			return jsonResponse({
				code: 0,
				results: makeHits("any", primarySparse ? 0 : 5).map((h) => ({ title: h.title, url: h.url, content: h.snippet, published_at: h.publishedAt })),
			});
		}
		throw new Error(`unexpected URL: ${url}`);
	});

	try {
		// Default multi-source with num=15 + exclusion (-site: bumps perSource from 10 to 12).
		await search("rust tokio runtime -site:csdn.net", { config, num: 15, searchStore: freshSearchStore() });
		const byProvider = Object.fromEntries(calls.map((c) => [c.provider, c.requested]));
		assert.equal(byProvider.exa, 10);
		assert.equal(byProvider.parallel, 10);
		assert.equal(byProvider.keenable, 12);
		assert.equal(byProvider.anysearch, 12);

		// Explicit multi-source: exa,parallel still capped at 10.
		calls.length = 0;
		await search("rust tokio runtime", { config, provider: "exa,parallel", num: 15, searchStore: freshSearchStore() });
		assert.deepEqual(
			Object.fromEntries(calls.map((c) => [c.provider, c.requested])),
			{ exa: 10, parallel: 10 },
		);

		// Explicit single-source: honors num=15 without capping.
		calls.length = 0;
		await search("rust tokio runtime", { config, provider: "exa", num: 15, searchStore: freshSearchStore() });
		assert.deepEqual(calls, [{ provider: "exa", requested: 15 }]);

		calls.length = 0;
		await search("rust tokio runtime", { config, provider: "parallel", num: 15, searchStore: freshSearchStore() });
		assert.deepEqual(calls, [{ provider: "parallel", requested: 15 }]);

		// Solo secondTier fallback in multi-source default mode (Chinese query + sparse primary): exa still capped at 10.
		calls.length = 0;
		primarySparse = true;
		await search("中文 显卡 评测", { config, num: 15, searchStore: freshSearchStore() });
		const exaFallback = calls.find((c) => c.provider === "exa");
		assert.ok(exaFallback, "expected exa secondTier fallback on sparse primary");
		assert.equal(exaFallback.requested, 10);
	} finally {
		restore();
	}
});

// ---------------------------------------------------------------------------
// 3a. Conditional Exa demotion: Chinese queries (silent, guarded by !recency / !news / >=2 others)
// ---------------------------------------------------------------------------

test("keyed Exa demotes silently on non-time-sensitive Chinese queries and stays primary on recency, news, explicit fallbackProviders, keyless, or small pools", async () => {
	const called = [];
	let primaryCount = 5;
	const baseConfig = {
		keys: { exa: "exa-zh-key", parallel: "par-zh-key", anysearch: "any-zh-key" },
		disabledProviders: [],
		fallbackProviders: null,
		github: { useGhCli: false },
	};

	const restore = withMockFetch((url) => {
		if (url.includes("api.exa.ai/search") || url.includes("mcp.exa.ai")) {
			called.push("exa");
			if (url.includes("mcp.exa.ai")) {
				const text = makeHits("exa", 3).map((h) => `Title: ${h.title}\nURL: ${h.url}\nHighlights:\n${h.snippet}`).join("\n---\n");
				return jsonResponse({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text }] } });
			}
			return jsonResponse({
				results: makeHits("exa", 3).map((h) => ({ title: h.title, url: h.url, text: h.snippet, publishedDate: "2026-12-15T09:00:00Z" })),
			});
		}
		if (url.includes("api.parallel.ai/v1/search")) {
			called.push("parallel");
			return jsonResponse({
				results: makeHits("par", primaryCount).map((h) => ({ title: h.title, url: h.url, excerpts: [h.snippet], publish_date: "2026-12-15T08:00:00Z" })),
			});
		}
		if (url.includes("api.keenable.ai/v1/search/public")) {
			called.push("keenable");
			return jsonResponse({
				results: makeHits("kn", primaryCount).map((h) => ({ title: h.title, url: h.url, snippet: h.snippet, published_at: "2026-12-15T08:00:00Z" })),
			});
		}
		if (url.includes("api.anysearch.com/v1/search")) {
			called.push("anysearch");
			return jsonResponse({
				code: 0,
				results: makeHits("any", primaryCount).map((h) => ({ title: h.title, url: h.url, content: h.snippet, published_at: "2026-12-15T08:00:00Z" })),
			});
		}
		if (url.includes("news.google.com/rss/search")) {
			called.push("google-news");
			return new Response("<rss><channel></channel></rss>", { headers: { "content-type": "application/xml" } });
		}
		throw new Error(`unexpected URL: ${url}`);
	});

	try {
		removeUsageLedger();
		const now = Date.parse("2026-12-15T12:00:00Z");

		// 1. Plain Chinese query: Exa demoted silently when primary succeeds.
		called.length = 0;
		const zhRes = await search("七彩虹 RTX 5070 评测", { config: baseConfig, now, searchStore: freshSearchStore() });
		assert.equal(called.includes("exa"), false, `exa should stay in secondTier: ${called}`);
		assert.equal(zhRes.notes, undefined, "Chinese demotion must be silent");

		// 2. Sparse primary on Chinese query: Exa still runs as secondTier backfill.
		called.length = 0;
		primaryCount = 1;
		await search("极小众中文长尾词测试", { config: baseConfig, now, searchStore: freshSearchStore() });
		assert.equal(called.includes("exa"), true, "exa must backfill sparse primary");
		primaryCount = 5;

		// 3. Chinese query WITH recency: Exa stays in first tier.
		called.length = 0;
		await search("英伟达 最新 财报", { config: baseConfig, recency: "week", now, searchStore: freshSearchStore() });
		assert.equal(called.includes("exa"), true, "recency query must keep exa in first tier");

		// 4. Chinese query WITH news: true: Exa stays in first tier.
		called.length = 0;
		await search("英伟达 财报", { config: baseConfig, news: true, now, searchStore: freshSearchStore() });
		assert.equal(called.includes("exa"), true, "news mode must keep exa in first tier");

		// 5. English query (no burn): Exa stays in first tier.
		called.length = 0;
		await search("rust tokio async", { config: baseConfig, now, searchStore: freshSearchStore() });
		assert.equal(called.includes("exa"), true, "English query must keep exa in first tier");

		// 6. Explicit fallbackProviders in config: user choice wins, no automatic Exa demotion.
		called.length = 0;
		await search("七彩虹 RTX 5070 评测", {
			config: { ...baseConfig, fallbackProviders: [] },
			now,
			searchStore: freshSearchStore(),
		});
		assert.equal(called.includes("exa"), true, "explicit fallbackProviders must not auto-demote exa");

		// 7. Keyless Exa: never demoted on Chinese query.
		called.length = 0;
		await search("七彩虹 RTX 5070 评测", {
			config: { ...baseConfig, keys: { ...baseConfig.keys, exa: "" } },
			now,
			searchStore: freshSearchStore(),
		});
		assert.equal(called.includes("exa"), true, "keyless exa must not be demoted");

		// 8. Fewer than 2 other general sources left: keep Exa in first tier.
		called.length = 0;
		await search("七彩虹 RTX 5070 评测", {
			config: { ...baseConfig, disabledProviders: ["keenable", "anysearch"] },
			now,
			searchStore: freshSearchStore(),
		});
		assert.equal(called.includes("exa"), true, "must not demote exa when <2 other general sources remain");
	} finally {
		restore();
		removeUsageLedger();
	}
});

// ---------------------------------------------------------------------------
// 3b. Conditional Exa demotion: monthly burn rate + options.now + note
// ---------------------------------------------------------------------------

test("keyed Exa demotes with budget note on high monthly burn or >=85% usage, honors options.now, and skips note when vertical serves", async () => {
	const called = [];
	let primaryCount = 5;
	const config = {
		keys: { exa: "exa-burn-key", parallel: "par-burn-key", anysearch: "any-burn-key" },
		disabledProviders: [],
		fallbackProviders: null,
		github: { useGhCli: false },
	};

	const restore = withMockFetch((url) => {
		if (url.includes("api.exa.ai/search")) {
			called.push("exa");
			return jsonResponse({
				results: makeHits("exa", 3).map((h) => ({ title: h.title, url: h.url, text: h.snippet, publishedDate: "2026-12-15T09:00:00Z" })),
			});
		}
		if (url.includes("api.parallel.ai/v1/search")) {
			called.push("parallel");
			return jsonResponse({
				results: makeHits("par", primaryCount).map((h) => ({ title: h.title, url: h.url, excerpts: [h.snippet], publish_date: "2026-12-15T08:00:00Z" })),
			});
		}
		if (url.includes("api.keenable.ai/v1/search/public")) {
			called.push("keenable");
			return jsonResponse({
				results: makeHits("kn", primaryCount).map((h) => ({ title: h.title, url: h.url, snippet: h.snippet, published_at: "2026-12-15T08:00:00Z" })),
			});
		}
		if (url.includes("api.anysearch.com/v1/search")) {
			called.push("anysearch");
			return jsonResponse({
				code: 0,
				results: makeHits("any", primaryCount).map((h) => ({ title: h.title, url: h.url, content: h.snippet, published_at: "2026-12-15T08:00:00Z" })),
			});
		}
		if (url.includes("hn.algolia.com/api/v1/search")) {
			called.push("hn");
			return jsonResponse({
				hits: [{ objectID: "123", title: "Rust async discussion", url: "https://news.ycombinator.com/item?id=123", created_at: "2026-12-15T09:00:00Z" }],
			});
		}
		throw new Error(`unexpected URL: ${url}`);
	});

	try {
		// Case 1: Below 40% ($2.00/$10 over 2 days = $1/day -> projects 12-23, but <40% guard suppresses jitter).
		const dec15 = Date.parse("2026-12-15T12:00:00Z");
		writeExaUsageLedger(config, { "2026-12-14": 1.0, "2026-12-15": 1.0 });
		called.length = 0;
		const lowRes = await search("rust async runtime", { config, now: dec15, searchStore: freshSearchStore() });
		assert.equal(called.includes("exa"), true);
		assert.equal(lowRes.notes, undefined);

		// Case 2: >=40% ($4.80/$10 across 6 days = $0.80/day -> projects 2026-12-22 inside month): demoted with note.
		writeExaUsageLedger(config, { "2026-12-10": 2.4, "2026-12-15": 2.4 });
		called.length = 0;
		const burnRes = await search("rust async runtime", { config, now: dec15, searchStore: freshSearchStore() });
		assert.equal(called.includes("exa"), false);
		assert.ok(burnRes.notes?.some((n) => /exa moved to second tier.*\$4\.80\/\$10.*projected run-out 2026-12-22/.test(n)), String(burnRes.notes));

		// Case 3: >=40% ($5.00/$10 on Dec 25 across 25 days = $0.20/day -> "after reset"): NOT demoted.
		const dec25 = Date.parse("2026-12-25T12:00:00Z");
		writeExaUsageLedger(config, { "2026-12-01": 2.5, "2026-12-25": 2.5 });
		called.length = 0;
		const safeRes = await search("rust async runtime", { config, now: dec25, searchStore: freshSearchStore() });
		assert.equal(called.includes("exa"), true);
		assert.equal(safeRes.notes, undefined);

		// Case 4: >=85% ($8.60/$10 on Dec 29 -> "after reset"): still demoted via 85% hard floor with % note.
		const dec29 = Date.parse("2026-12-29T12:00:00Z");
		writeExaUsageLedger(config, { "2026-12-01": 4.3, "2026-12-29": 4.3 });
		called.length = 0;
		const floorRes = await search("rust async runtime", { config, now: dec29, searchStore: freshSearchStore() });
		assert.equal(called.includes("exa"), false);
		assert.ok(floorRes.notes?.some((n) => /exa moved to second tier.*\$8\.60\/\$10.*86% used/.test(n)), String(floorRes.notes));

		// Case 5: Exhausted ($10.00/$10): demoted with exhausted note.
		writeExaUsageLedger(config, { "2026-12-01": 5.0, "2026-12-29": 5.0 });
		called.length = 0;
		const exhRes = await search("rust async runtime", { config, now: dec29, searchStore: freshSearchStore() });
		assert.equal(called.includes("exa"), false);
		assert.ok(exhRes.notes?.some((n) => /exa moved to second tier.*\$10\.00\/\$10.*exhausted/.test(n)), String(exhRes.notes));

		// Case 6: Exclusive vertical serves the query while Exa burn is high -> no spurious general-pool burn note.
		called.length = 0;
		const vRes = await search("site:news.ycombinator.com rust async", { config, now: dec29, searchStore: freshSearchStore() });
		assert.deepEqual(vRes.providers, ["hn"]);
		assert.equal(vRes.notes, undefined);

		// Case 7: Sparse first tier under high burn still triggers Exa backfill in secondTier.
		primaryCount = 1;
		called.length = 0;
		await search("rare obscure query", { config, now: dec29, searchStore: freshSearchStore() });
		assert.equal(called.includes("exa"), true);
	} finally {
		restore();
		removeUsageLedger();
	}
});

// ---------------------------------------------------------------------------
// 4. Keenable quota copy accuracy
// ---------------------------------------------------------------------------

test("Keenable quota copy reflects keyless 1,000 req/h/IP and removes outdated 100k/mo claim", () => {
	const kn = PROVIDER_CATALOG.find((p) => p.id === "keenable");
	assert.ok(kn);
	assert.match(kn.freeQuota, /1,000 req\/h\/IP/);
	assert.match(kn.freeQuota, /402/);
	assert.doesNotMatch(kn.freeQuota, /100,000|100k/i);
	assert.match(kn.note, /1,000 req\/h\/IP/);
	assert.match(kn.note, /402/);
	assert.doesNotMatch(kn.note, /100,000|100k/i);

	const skill = fs.readFileSync(path.join(REPO_ROOT, "SKILL.md"), "utf8");
	assert.doesNotMatch(skill, /100,000|100k/i);
	assert.match(skill, /Keenable.*1,000 req\/h\/IP/);
});

// ---------------------------------------------------------------------------
// 5. Core split (search.mjs / fetch.mjs / health.mjs / facade index.mjs)
// ---------------------------------------------------------------------------

test("index.mjs facade re-exports split search.mjs and fetch.mjs identically with core package version", () => {
	const corePkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "packages/core/package.json"), "utf8"));
	assert.equal(CORE_VERSION, corePkg.version);
	assert.equal(search, searchMod.search);
	assert.equal(postprocessHits, searchMod.postprocessHits);
	assert.equal(resolveProviderList, searchMod.resolveProviderList);
	assert.equal(fetchPage, fetchMod.fetchPage);
	assert.equal(runHedged, fetchMod.runHedged);
	assert.equal(FETCH_CAP, fetchMod.FETCH_CAP);
	assert.equal(FETCH_CAP_MAX, fetchMod.FETCH_CAP_MAX);
	assert.equal(typeof stripQuotaCooledKeys, "function");
});

// ---------------------------------------------------------------------------
// 6. WEB_SEARCH_TOOL / runWebSearch objective support
// ---------------------------------------------------------------------------

test("runWebSearch exposes objective in schema, forwards it only when includeContent is true, and prints objectiveNote", async () => {
	assert.equal(WEB_SEARCH_TOOL.inputSchema.properties.objective?.type, "string");
	assert.equal(WEB_SEARCH_TOOL.inputSchema.properties.objective?.maxLength, 400);

	const searchCalls = [];
	const fetchCalls = [];
	const fakeSearch = async (q, opts) => {
		searchCalls.push({ q, opts });
		return {
			query: q,
			providers: ["keenable"],
			errors: [],
			hits: [{ title: "Pricing", url: "https://example.com/pricing", snippet: "Plans", sources: ["keenable"] }],
		};
	};
	const fakeFetch = async (url, opts) => {
		fetchCalls.push({ url, opts });
		return {
			title: "Pricing",
			finalUrl: url,
			source: "local-bm25",
			content: "Pro plan is $20/mo.",
			hasMore: false,
			objectiveNote: "matched 1 passage for pricing tiers",
		};
	};

	// Without includeContent: objective is ignored and doFetch is not called.
	await runWebSearch(
		{ query: "example pricing", objective: "pricing tiers" },
		{ deps: { search: fakeSearch, fetchPage: fakeFetch } },
	);
	assert.equal(fetchCalls.length, 0);
	assert.equal("objective" in searchCalls[0].opts, false);

	// With includeContent: true and objective: trimmed and forwarded to doFetch, objectiveNote rendered.
	const withObj = await runWebSearch(
		{ query: "example pricing", includeContent: true, objective: "  pricing tiers  " },
		{ deps: { search: fakeSearch, fetchPage: fakeFetch } },
	);
	assert.equal(fetchCalls.length, 1);
	assert.equal(fetchCalls[0].opts.objective, "pricing tiers");
	assert.match(withObj.text, /Note: matched 1 passage for pricing tiers/);

	// Whitespace-only objective is omitted.
	fetchCalls.length = 0;
	await runWebSearch(
		{ query: "example pricing", includeContent: true, objective: "   " },
		{ deps: { search: fakeSearch, fetchPage: fakeFetch } },
	);
	assert.equal(fetchCalls.length, 1);
	assert.equal("objective" in fetchCalls[0].opts, false);
});
