import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "oms-v048-"));
process.env.OMS_CACHE_DIR = TMP;
process.env.OMS_NO_UPDATE_CHECK = "1";
delete process.env.OMS_NO_CACHE;

const core = await import("../packages/core/src/index.mjs");
const { createStore } = await import("../packages/core/src/cache.mjs");
const config = await import("../packages/core/src/config.mjs");
const health = await import("../packages/core/src/health.mjs");
const usage = await import("../packages/core/src/usage.mjs");
const { parseArgs, SEARCH_SPEC, QUOTA_SPEC } = await import("../packages/cli/src/cli-args.mjs");

const LEDGER = path.join(TMP, "usage-ledger.json");
const FAST_BUDGET = { hardTimeoutMs: 2500, softTotalMs: 150, graceMs: 50, soloTotalMs: 300 };
// keenable + searxng are the first tier, tavily (catalog tier "fallback") the second.
const TIER_CONFIG = Object.freeze({
	keys: { keenable: "k-test", tavily: "t-test" },
	searxng: { endpoint: "https://searx.test/" },
	disabledProviders: ["parallel", "exa", "anysearch"],
	github: { useGhCli: false },
	clientName: "oms-test",
	rank: {},
});

function installFetch(routes) {
	const calls = [];
	const original = globalThis.fetch;
	globalThis.fetch = async (input, init = {}) => {
		const url = typeof input === "string" ? input : input.url;
		calls.push({ url, init });
		for (const [matcher, handler] of routes) {
			if (matcher.test(url)) return handler(url, init);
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
const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
const results = (name, n) => ({
	results: Array.from({ length: n }, (_, i) => ({ url: `https://${name}-${i}.example.org/page`, title: `${name} result ${i}`, content: `${name} text ${i}`, snippet: `${name} text ${i}` })),
});
const KEENABLE = /api\.keenable\.ai/;
const SEARX = /searx\.test/;
const TAVILY = /api\.tavily\.com/;

function tierRoutes({ keenable = 3, searx = 3, tavily = 2, searxStatus = 200 } = {}) {
	return installFetch([
		[KEENABLE, () => json(results("keenable", keenable))],
		[SEARX, () => (searxStatus === 200 ? json(results("searx", searx)) : new Response("boom", { status: searxStatus }))],
		[TAVILY, () => json(results("tavily", tavily))],
	]);
}

function reset() {
	health._resetProviderHealthMemory();
	fs.rmSync(path.join(TMP, "provider-health.json"), { force: true });
	fs.rmSync(LEDGER, { force: true });
}

const freshSearchStore = () => createStore({ dir: fs.mkdtempSync(path.join(TMP, "searches-")), ttlMs: 5 * 60_000 });
const run = (query, cfg = TIER_CONFIG, extra = {}) =>
	core.search(query, { config: cfg, budget: FAST_BUDGET, num: 8, searchStore: freshSearchStore(), ...extra });

// ---------- second tier ----------

test("tier: catalog marks tavily, baidu, deepseek as fallback; config list overrides", () => {
	const base = { keys: {} };
	assert.deepEqual(
		config.PROVIDER_CATALOG.filter((p) => config.isFallbackProvider(p.id, base)).map((p) => p.id).sort(),
		["baidu", "deepseek", "tavily"],
	);
	assert.equal(config.isFallbackProvider("tavily", { fallbackProviders: [] }), false);
	assert.equal(config.isFallbackProvider("exa", { fallbackProviders: ["exa"] }), true);
});

test("tier: enough first-tier results -> tavily is not asked", async () => {
	reset();
	const f = tierRoutes({ keenable: 3, searx: 3 });
	try {
		const res = await run("tier enough results");
		assert.equal(f.count(TAVILY), 0);
		assert.deepEqual(res.providers.sort(), ["keenable", "searxng"]);
		assert.equal(res.hits.length, 6);
	} finally {
		f.restore();
	}
});

test("tier: fewer than 5 distinct results -> tavily is asked and merged", async () => {
	reset();
	const f = tierRoutes({ keenable: 2, searx: 1 });
	try {
		const res = await run("tier short results");
		assert.equal(f.count(TAVILY), 1);
		assert.ok(res.providers.includes("tavily"));
		assert.ok(res.hits.some((h) => h.sources.includes("tavily")));
	} finally {
		f.restore();
	}
});

test("tier: only one first-tier source answers -> tavily is asked even with 5+ results", async () => {
	reset();
	const f = tierRoutes({ keenable: 8, searxStatus: 500 });
	try {
		const res = await run("tier one source");
		assert.equal(f.count(TAVILY), 1);
		assert.ok(res.providers.includes("tavily"));
	} finally {
		f.restore();
	}
});

test("tier: fewer than two usable first-tier sources -> tavily joins the first tier", async () => {
	reset();
	const thin = { ...TIER_CONFIG, searxng: {} };
	const f = tierRoutes({ keenable: 8 });
	try {
		const res = await run("tier thin pool", thin);
		assert.equal(f.count(TAVILY), 1);
		assert.deepEqual(res.providers.sort(), ["keenable", "tavily"]);
	} finally {
		f.restore();
	}
});

test("tier: fallbackProviders [] puts tavily in the first tier; explicit -p tavily is unaffected", async () => {
	reset();
	const f = tierRoutes({ keenable: 3, searx: 3 });
	try {
		await run("tier all first", { ...TIER_CONFIG, fallbackProviders: [] });
		assert.equal(f.count(TAVILY), 1);
		const explicit = await run("tier explicit", TIER_CONFIG, { provider: "tavily" });
		assert.deepEqual(explicit.providers, ["tavily"]);
		assert.equal(f.count(TAVILY), 2);
	} finally {
		f.restore();
	}
});

// ---------- search cache ----------

test("cache: same query within TTL is served locally; noCache searches again and refreshes", async () => {
	reset();
	const store = freshSearchStore();
	const f = tierRoutes({ keenable: 3, searx: 3 });
	try {
		const opts = { config: TIER_CONFIG, budget: FAST_BUDGET, num: 8, searchStore: store };
		const first = await core.search("cache  me", opts);
		assert.equal(first.cached, false);
		const calls = f.calls.length;
		const second = await core.search("cache me", opts);
		assert.equal(second.cached, true);
		assert.ok(second.cacheAgeMs >= 0);
		assert.equal(second.query, "cache me");
		assert.equal(f.calls.length, calls);
		assert.deepEqual(second.hits, first.hits);
		const third = await core.search("cache me", { ...opts, noCache: true });
		assert.equal(third.cached, false);
		assert.ok(f.calls.length > calls);
		const differentNum = await core.search("cache me", { ...opts, num: 3 });
		assert.equal(differentNum.cached, false);
	} finally {
		f.restore();
	}
});

test("cache: a result with a failed source is not stored", async () => {
	reset();
	const store = freshSearchStore();
	const f = tierRoutes({ keenable: 3, searxStatus: 500 });
	try {
		const opts = { config: TIER_CONFIG, budget: FAST_BUDGET, num: 8, searchStore: store };
		await core.search("cache partial", opts);
		const again = await core.search("cache partial", opts);
		assert.equal(again.cached, false);
	} finally {
		f.restore();
	}
});

// ---------- usage ledger ----------

test("ledger: successful keyed calls are counted per provider and key; cache hits are not", async () => {
	reset();
	const store = freshSearchStore();
	const f = tierRoutes({ keenable: 3, searx: 3 });
	try {
		const opts = { config: TIER_CONFIG, budget: FAST_BUDGET, num: 8, searchStore: store };
		await core.search("ledger count", opts);
		await core.search("ledger count", opts);
		const ledger = JSON.parse(fs.readFileSync(LEDGER, "utf8"));
		const today = new Date().toISOString().slice(0, 10);
		const keenableId = health.providerKeyId("keenable", TIER_CONFIG);
		assert.deepEqual(ledger.days[today][`keenable:${keenableId}`], { req: 1 });
		assert.equal(ledger.days[today][`searxng:anon`].req, 1);
		assert.equal(Object.keys(ledger.days[today]).some((k) => k.startsWith("tavily:")), false);
	} finally {
		f.restore();
	}
});

test("ledger: usd is summed, old days are dropped, month usage and per-day rate come from the ledger", () => {
	reset();
	const cfg = { keys: { exa: "e-test" } };
	const exaId = health.providerKeyId("exa", cfg);
	const day = (iso) => Date.parse(`${iso}T12:00:00Z`);
	usage.recordUsage([{ provider: "exa", keyId: exaId, usd: 0.01 }], day("2026-09-01"));
	usage.recordUsage([{ provider: "exa", keyId: exaId, usd: 0.007 }, { provider: "exa", keyId: exaId, usd: 0.007 }], day("2026-12-01"));
	usage.recordUsage([{ provider: "exa", keyId: exaId, usd: 0.006 }], day("2026-12-04"));
	const ledger = JSON.parse(fs.readFileSync(LEDGER, "utf8"));
	assert.equal(ledger.days["2026-09-01"], undefined);
	assert.deepEqual(ledger.days["2026-12-01"][`exa:${exaId}`], { req: 2, usd: 0.014 });

	const [row] = usage.summarizeUsage(cfg, day("2026-12-04")).filter((r) => r.provider === "exa");
	assert.equal(row.unit, "usd");
	assert.equal(row.limit, 10);
	assert.equal(row.used, 0.02);
	assert.equal(row.observedDays, 4);
	assert.equal(row.perDay, 0.005);
});

test("projection: collecting under 2 days, exhausted, after reset, or a date", () => {
	const now = Date.parse("2026-12-10T12:00:00Z");
	assert.equal(usage.projectRunOut({ limit: 1000, used: 50, perDay: null, period: "month" }, now), "collecting");
	assert.equal(usage.projectRunOut({ limit: 1000, used: 1000, perDay: 10, period: "month" }, now), "exhausted");
	assert.equal(usage.projectRunOut({ limit: 1000, used: 100, perDay: 10, period: "month" }, now), "after reset");
	assert.equal(usage.projectRunOut({ limit: 1000, used: 800, perDay: 50, period: "month" }, now), "2026-12-14");
	assert.equal(usage.projectRunOut({ limit: 1000, used: 10, perDay: 10, period: "day" }, now), null);
	assert.equal(usage.projectRunOut({ limit: null, used: 10, perDay: 10, period: "month" }, now), null);
});

test("quota report: provider-reported usage wins for the projection", async () => {
	reset();
	const cfg = { keys: { tavily: "t-test" }, github: { useGhCli: false } };
	const f = installFetch([
		[TAVILY, () => json({ account: { plan_usage: 990, plan_limit: 1000 } })],
		[/api\.github\.com\/rate_limit/, () => json({ resources: { core: { limit: 60, remaining: 59, reset: Math.floor(Date.now() / 1000) + 600 } } })],
	]);
	try {
		const rows = await usage.getQuotaReport(cfg);
		const tavily = rows.find((r) => r.provider === "tavily");
		assert.equal(tavily.used, 0);
		assert.equal(tavily.live.used, 990);
		assert.equal(tavily.runsOut, "collecting");
		const offline = await usage.getQuotaReport(cfg, { offline: true });
		assert.equal(offline.find((r) => r.provider === "tavily").live, undefined);
	} finally {
		f.restore();
	}
});

// ---------- CLI flags ----------

test("cli: search --no-cache is a flag; quota takes --offline / --json only", () => {
	const s = parseArgs(["--no-cache", "rust", "async"], SEARCH_SPEC);
	assert.equal(s.flags["--no-cache"], true);
	assert.deepEqual(s.pos, ["rust", "async"]);
	const q = parseArgs(["--offline", "--json"], QUOTA_SPEC);
	assert.equal(q.flags["--offline"], true);
	assert.equal(q.flags["--json"], true);
	assert.ok(parseArgs(["--bogus"], QUOTA_SPEC).error);
});

test("review fixes: per-key firstSeen, key rotation cache bust, recency stale tier-2 trigger, keenable billing, sub-minute tool age", async () => {
	reset();
	const day = (iso) => Date.parse(`${iso}T12:00:00Z`);
	const cfg = { keys: { exa: "exa-old", tavily: "tv-1" }, github: { useGhCli: false } };
	// exa active since Dec 1; tavily has 0 local calls -> tavily must NOT inherit exa's observedDays=10.
	usage.recordUsage([{ provider: "exa", keyId: health.providerKeyId("exa", cfg), usd: 0.07 }], day("2026-12-01"));
	const rows = usage.summarizeUsage(cfg, day("2026-12-10"));
	const tavRow = rows.find((r) => r.provider === "tavily");
	assert.equal(tavRow.observedDays, 0);
	assert.equal(tavRow.perDay, null);

	// Cache key includes key fingerprints so rotating/adding a key busts the 5m cache immediately.
	const store = freshSearchStore();
	const f = tierRoutes({ keenable: 3, searx: 3 });
	try {
		const r1 = await core.search("key bust test", { config: TIER_CONFIG, budget: FAST_BUDGET, num: 8, searchStore: store });
		assert.equal(r1.cached, false);
		const r2 = await core.search("key bust test", {
			config: { ...TIER_CONFIG, keys: { ...TIER_CONFIG.keys, keenable: "k-rotated" } },
			budget: FAST_BUDGET,
			num: 8,
			searchStore: store,
		});
		assert.equal(r2.cached, false);
	} finally {
		f.restore();
	}

	// Recency cutoff: 6 stale 2022 results in Tier 1 must still trigger Tier 2 (tavily) under recency=day.
	const staleResults = (name, n) => ({
		results: Array.from({ length: n }, (_, i) => ({
			url: `https://${name}-stale-${i}.example.org/p`,
			title: `${name} stale ${i}`,
			content: `old`,
			published_at: "2022-01-01",
			publishedDate: "2022-01-01",
		})),
	});
	const fRec = installFetch([
		[KEENABLE, () => json(staleResults("keenable", 3))],
		[SEARX, () => json(staleResults("searx", 3))],
		[TAVILY, () => json(results("tavily", 2))],
	]);
	try {
		const res = await run("stale recency trigger", TIER_CONFIG, { recency: "day" });
		assert.equal(fRec.count(TAVILY), 1);
		assert.ok(res.providers.includes("tavily"));
	} finally {
		fRec.restore();
	}

	// Keenable live usage includes /v1/billing available balance & Tavily shows percentage.
	const fLive = installFetch([
		[TAVILY, () => json({ account: { plan_usage: 803, plan_limit: 1000 } })],
		[/api\.keenable\.ai\/v1\/usage/, () => json({ days: 30, keys: [{ credits_total: 1003 }] })],
		[/api\.keenable\.ai\/v1\/billing/, () => json({ account: { balance: { available: { amount: 0 } } } })],
		[/api\.github\.com\/rate_limit/, () => json({ resources: { core: { limit: 60, remaining: 58, reset: Math.floor(Date.now() / 1000) + 600 } } })],
	]);
	try {
		const rep = await usage.getQuotaReport({ keys: { tavily: "t-1", keenable: "k-1" }, github: { useGhCli: false } });
		assert.match(rep.find((r) => r.provider === "tavily").live.text, /803\/1000 \(80%\)/);
		assert.match(rep.find((r) => r.provider === "keenable").live.text, /1003 credits.*\(\$0\.00 left\)/);
	} finally {
		fLive.restore();
	}

	// Sub-minute cached tool output shows seconds instead of "0 min ago".
	const toolText = core.formatSearchResultForTool({ query: "x", providers: ["exa"], hits: [], cached: true, cacheAgeMs: 12_000 });
	assert.match(toolText, /12s ago/);
});
