import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { CORE_VERSION, fetchPage, search } from "../packages/core/src/index.mjs";
import { formatDateTag, runWebSearch } from "../packages/core/src/agent-tools.mjs";
import { createStore, canonicalCacheUrl } from "../packages/core/src/cache.mjs";
import { getProviderStatuses } from "../packages/core/src/config.mjs";
import { classifyProviderFailureDetail, providerCooldown, recordProviderFailure } from "../packages/core/src/health.mjs";
import { decodeHtmlEntities, htmlToMarkdown } from "../packages/core/src/html.mjs";
import { fetchTextGuarded } from "../packages/core/src/http.mjs";
import { filterAnysearchByDomains } from "../packages/core/src/providers/anysearch.mjs";
import { filterExaByDomains } from "../packages/core/src/providers/exa.mjs";
import { resolveGoogleNews } from "../packages/core/src/providers/google-news.mjs";
import { buildKeywordQuery, parseSearchQuery } from "../packages/core/src/query.mjs";
import { summarizeUsage } from "../packages/core/src/usage.mjs";
import { parseArgs, SEARCH_SPEC } from "../packages/cli/src/cli-args.mjs";
import { main as cliMain } from "../packages/cli/src/main.mjs";

const REPO_ROOT = path.resolve(new URL("..", import.meta.url).pathname);

function makeTempDir(prefix) {
	return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function withIsolatedCache(fn) {
	return async () => {
		const dir = makeTempDir("oms-v059-");
		const prevCache = process.env.OMS_CACHE_DIR;
		const prevConfig = process.env.OMS_CONFIG;
		process.env.OMS_CACHE_DIR = dir;
		process.env.OMS_CONFIG = path.join(dir, "config.json");
		try {
			await fn(dir);
		} finally {
			if (prevCache === undefined) delete process.env.OMS_CACHE_DIR;
			else process.env.OMS_CACHE_DIR = prevCache;
			if (prevConfig === undefined) delete process.env.OMS_CONFIG;
			else process.env.OMS_CONFIG = prevConfig;
			fs.rmSync(dir, { recursive: true, force: true });
		}
	};
}

async function withMockFetch(mock, fn) {
	const orig = globalThis.fetch;
	globalThis.fetch = mock;
	try {
		return await fn();
	} finally {
		globalThis.fetch = orig;
	}
}

async function captureCli(argv) {
	const out = [];
	const err = [];
	const origLog = console.log;
	const origErr = console.error;
	const origExit = process.exitCode;
	process.exitCode = undefined;
	console.log = (...args) => out.push(args.join(" "));
	console.error = (...args) => err.push(args.join(" "));
	try {
		await cliMain(argv);
		return { stdout: out.join("\n"), stderr: err.join("\n"), exitCode: process.exitCode ?? 0 };
	} finally {
		console.log = origLog;
		console.error = origErr;
		process.exitCode = origExit;
	}
}

// ---------------------------------------------------------------------------
// 1. Lazy cache expansion SSRF guard + health success recording
// ---------------------------------------------------------------------------

test(
	"fetchPage lazy keenable expansion blocks private and non-http finalUrl outside catch and records success on public expansion",
	withIsolatedCache(async (dir) => {
		const url = "https://public.example/article";
		const key = `${canonicalCacheUrl(url)}|keenable|md`;
		const publicLookup = async () => [{ address: "93.184.216.34", family: 4 }];
		const config = { keys: {}, disabledProviders: [], fallbackProviders: null, github: { useGhCli: false } };

		// 1a: private finalUrl throws OMS_PRIVATE_NETWORK and does NOT poison cache
		{
			const store = createStore({ dir: path.join(dir, "s1"), ttlMs: 60_000 });
			store.set(key, {
				title: "Short",
				finalUrl: url,
				content: "A".repeat(600),
				source: "keenable",
				extraction: "full",
				upstreamTruncated: true,
				upstreamTotalChars: 5000,
			});
			await withMockFetch(
				async () =>
					new Response(
						JSON.stringify({
							results: [{ url: "http://127.0.0.1/admin", title: "Secret", content: "S".repeat(2000) }],
						}),
						{ status: 200, headers: { "content-type": "application/json" } },
					),
				async () => {
					await assert.rejects(
						fetchPage(url, {
							provider: "keenable",
							offset: 500,
							maxChars: 1000,
							allowPrivateNetwork: false,
							lookup: publicLookup,
							store,
							config,
						}),
						(err) => err?.code === "OMS_PRIVATE_NETWORK",
					);
				},
			);
			assert.equal(store.get(key).value.content.length, 600);
		}

		// 1b: non-http finalUrl (file://) also throws instead of falling back to cached prefix
		{
			const store = createStore({ dir: path.join(dir, "s2"), ttlMs: 60_000 });
			store.set(key, {
				title: "Short",
				finalUrl: url,
				content: "A".repeat(600),
				source: "keenable",
				extraction: "full",
				upstreamTruncated: true,
				upstreamTotalChars: 5000,
			});
			await withMockFetch(
				async () =>
					new Response(
						JSON.stringify({
							results: [{ url: "file:///etc/passwd", title: "Local", content: "X".repeat(2000) }],
						}),
						{ status: 200, headers: { "content-type": "application/json" } },
					),
				async () => {
					await assert.rejects(
						fetchPage(url, {
							provider: "keenable",
							offset: 500,
							maxChars: 1000,
							allowPrivateNetwork: false,
							lookup: publicLookup,
							store,
							config,
						}),
						/Unsupported URL protocol: file:/,
					);
				},
			);
			assert.equal(store.get(key).value.content.length, 600);
		}

		// 1c: valid public expansion succeeds, records provider success (clears transient strike), and updates cache
		{
			const store = createStore({ dir: path.join(dir, "s3"), ttlMs: 60_000 });
			store.set(key, {
				title: "Short",
				finalUrl: url,
				content: "A".repeat(600),
				source: "keenable",
				extraction: "full",
				upstreamTruncated: true,
				upstreamTotalChars: 5000,
			});
			// 1 transient failure (below 2-strike threshold) then successful expansion should reset strike count.
			recordProviderFailure("keenable", new Error("HTTP 503"), Date.now(), "anon");
			await withMockFetch(
				async () =>
					new Response(
						JSON.stringify({
							results: [{ url: "https://public.example/article?full=1", title: "Full", content: "B".repeat(2000) }],
						}),
						{ status: 200, headers: { "content-type": "application/json" } },
					),
				async () => {
					const res = await fetchPage(url, {
						provider: "keenable",
						offset: 500,
						maxChars: 1000,
						allowPrivateNetwork: false,
						lookup: publicLookup,
						store,
						config,
					});
					assert.equal(res.cached, false);
					assert.equal(res.totalChars, 2000);
					assert.equal(store.get(key).value.content.length, 2000);
				},
			);
			// A single new transient error should NOT immediately trip the 2-strike breaker because success cleared prior strike.
			recordProviderFailure("keenable", new Error("HTTP 503"), Date.now(), "anon");
			assert.equal(providerCooldown("keenable", Date.now(), "anon"), null);
		}
	}),
);

// ---------------------------------------------------------------------------
// 2. resolveGoogleNews forwards lookup to decodeArticle and assertPublicUrl
// ---------------------------------------------------------------------------

test(
	"resolveGoogleNews forwards custom lookup to both decodeArticle and target assertPublicUrl",
	withIsolatedCache(async (dir) => {
		const gnewsUrl = "https://news.google.com/rss/articles/CBMiTestLookup123";
		const store = createStore({ dir: path.join(dir, "gn"), ttlMs: 60_000 });
		const lookedUpHosts = [];

		await withMockFetch(
			async (u) => {
				const s = String(u);
				if (s === gnewsUrl) {
					return new Response('<div data-n-a-id="abc" data-n-a-ts="1700000000" data-n-a-sg="sig123"></div>', { status: 200 });
				}
				if (s.includes("batchexecute")) {
					const inner = JSON.stringify(["garturlres", "https://rebind.example/secret"]);
					const frame = JSON.stringify([["wrb.fr", "Fbv4je", inner]]);
					return new Response(`)]}'\n\n${frame}`, { status: 200 });
				}
				throw new Error(`unexpected fetch: ${s}`);
			},
			async () => {
				const lookup = async (host) => {
					lookedUpHosts.push(host);
					if (host === "rebind.example") return [{ address: "127.0.0.1", family: 4 }];
					return [{ address: "142.250.190.46", family: 4 }];
				};
				const resolved = await resolveGoogleNews(gnewsUrl, { store, bypassRead: true, lookup });
				assert.equal(resolved, gnewsUrl);
				assert.ok(lookedUpHosts.includes("news.google.com"));
				assert.ok(lookedUpHosts.includes("rebind.example"));

				// And fetchPage with lookup rejects unresolved private Google News target instead of fetching it
				await assert.rejects(
					fetchPage(gnewsUrl, { store, bypassRead: true, lookup, noCache: true }),
					/Could not resolve the publisher URL/,
				);
			},
		);
	}),
);

// ---------------------------------------------------------------------------
// 3. Single-source exa/parallel -n 10 + -site: stays capped at 10
// ---------------------------------------------------------------------------

test(
	"single-source exa and parallel cap numResults at 10 when num <= 10 with -site: exclusions, while num > 10 keeps explicit size",
	withIsolatedCache(async () => {
		const seenExaNums = [];
		const seenParallelNums = [];
		const config = {
			keys: { exa: "exa-test-key", parallel: "par-test-key" },
			disabledProviders: [],
			fallbackProviders: null,
			github: { useGhCli: false },
		};

		await withMockFetch(
			async (u, init) => {
				const s = String(u);
				const body = JSON.parse(init.body);
				if (s.includes("api.exa.ai")) {
					seenExaNums.push(body.numResults);
					return new Response(
						JSON.stringify({ results: [{ title: "Exa Hit", url: "https://example.com/1", text: "ok" }] }),
						{ status: 200, headers: { "content-type": "application/json" } },
					);
				}
				if (s.includes("api.parallel.ai")) {
					seenParallelNums.push(body.advanced_settings?.max_results);
					return new Response(
						JSON.stringify({ results: [{ title: "Par Hit", url: "https://example.com/2", excerpts: ["ok"] }] }),
						{ status: 200, headers: { "content-type": "application/json" } },
					);
				}
				throw new Error(`unexpected fetch: ${s}`);
			},
			async () => {
				await search("rust async", { provider: "exa", num: 10, excludeDomains: ["csdn.net"], noCache: true, config });
				await search("rust async", { provider: "exa", num: 15, excludeDomains: ["csdn.net"], noCache: true, config });
				await search("rust async", { provider: "parallel", num: 10, excludeDomains: ["csdn.net"], noCache: true, config });
				await search("rust async", { provider: "parallel", num: 12, excludeDomains: ["csdn.net"], noCache: true, config });
			},
		);

		assert.deepEqual(seenExaNums, [10, 17]);
		assert.deepEqual(seenParallelNums, [10, 14]);
	}),
);

// ---------------------------------------------------------------------------
// 4. runWebSearch({ includeContent: true }) budget, warnings/footers, failure reporting
// ---------------------------------------------------------------------------

test("runWebSearch includeContent uses 24k budget, dynamic perPageCap, warnings/footers, and surfaces failed fetches", async () => {
	// 4a: 1 query + 3 full 4000-char pages + footers fit completely without clipping page #3
	const seenCaps = [];
	const res1 = await runWebSearch(
		{ query: "node streams", includeContent: true },
		{
			deps: {
				search: async () => ({
					query: "node streams",
					providers: ["keenable"],
					errors: [],
					hits: [
						{ title: "One", url: "https://a.example/1", snippet: "S".repeat(300) },
						{ title: "Two", url: "https://b.example/2", snippet: "S".repeat(300) },
						{ title: "Three", url: "https://c.example/3", snippet: "S".repeat(300) },
					],
				}),
				fetchPage: async (u, opts) => {
					seenCaps.push(opts.maxChars);
					return {
						title: `Page ${u}`,
						finalUrl: u,
						source: "local",
						content: "X".repeat(opts.maxChars),
						totalChars: 9000,
						shownChars: opts.maxChars,
						offset: 0,
						nextOffset: opts.maxChars,
						hasMore: true,
					};
				},
			},
		},
	);
	assert.deepEqual(seenCaps, [4000, 4000, 4000]);
	assert.match(res1.text, /\[more: fetch_content url=https:\/\/a\.example\/1 offset=4000\]/);
	assert.match(res1.text, /\[more: fetch_content url=https:\/\/b\.example\/2 offset=4000\]/);
	assert.match(res1.text, /\[more: fetch_content url=https:\/\/c\.example\/3 offset=4000\]/);
	assert.ok(res1.text.length <= 24000);

	// 4b: 4 verbose queries (>16k search text) still clamp search block at 16k and preserve all 3 pages + footers
	const multiCaps = [];
	const resMulti = await runWebSearch(
		{ queries: ["q1", "q2", "q3", "q4"], includeContent: true },
		{
			deps: {
				search: async (q) => ({
					query: q,
					providers: ["keenable"],
					errors: [],
					hits: Array.from({ length: 10 }, (_, i) => ({
						title: `${q} Hit ${i}`,
						url: `https://${q}.example/${i}`,
						snippet: "Z".repeat(550),
					})),
				}),
				fetchPage: async (u, opts) => {
					multiCaps.push(opts.maxChars);
					return {
						title: `Page ${u}`,
						finalUrl: u,
						source: "local",
						content: "Y".repeat(opts.maxChars),
						totalChars: 9000,
						shownChars: opts.maxChars,
						offset: 0,
						nextOffset: opts.maxChars,
						hasMore: true,
					};
				},
			},
		},
	);
	assert.equal(multiCaps.length, 3);
	assert.ok(multiCaps.every((c) => c >= 500 && c < 4000), `expected dynamic cap < 4000, got ${multiCaps}`);
	assert.match(resMulti.text, /### Fetched: Page https:\/\/q1\.example\/2/);
	assert.match(resMulti.text, /\[more: fetch_content url=https:\/\/q1\.example\/2 offset=/);

	// 4c: warnings, local-bm25 footer, upstreamTruncated (both !hasMore and hasMore), and failed fetch with redacted creds
	const resMeta = await runWebSearch(
		{ query: "meta test", includeContent: true, objective: "limits" },
		{
			deps: {
				search: async () => ({
					query: "meta test",
					providers: ["keenable"],
					errors: [],
					hits: [
						{ title: "BM25", url: "https://bm25.example/doc", snippet: "s" },
						{ title: "Trunc", url: "https://trunc.example/doc", snippet: "s" },
						{ title: "Fail", url: "https://user:secret@fail.example/doc", snippet: "s" },
					],
				}),
				fetchPage: async (u) => {
					if (u.includes("bm25.example")) {
						return {
							title: "BM25 Doc",
							finalUrl: u,
							source: "local",
							content: "excerpt text",
							totalChars: 12,
							shownChars: 12,
							offset: 0,
							nextOffset: null,
							hasMore: false,
							objectiveSource: "local-bm25",
							excerptOf: { totalChars: 8000, totalBlocks: 20, matchedBlocks: 2 },
							warnings: ["redirected to locale path"],
						};
					}
					if (u.includes("trunc.example")) {
						return {
							title: "Trunc Doc",
							finalUrl: u,
							source: "keenable",
							content: "partial body",
							totalChars: 5000,
							shownChars: 12,
							offset: 0,
							nextOffset: 12,
							hasMore: true,
							upstreamTruncated: true,
						};
					}
					throw new Error("HTTP 502 from https://user:secret@fail.example/doc");
				},
			},
		},
	);
	assert.match(resMeta.text, /_Warning: redirected to locale path_/);
	assert.match(resMeta.text, /objective excerpt: 2 of 20 passages/);
	assert.match(resMeta.text, /\[more: fetch_content url=https:\/\/trunc\.example\/doc offset=12\]/);
	assert.match(resMeta.text, /_Source text was truncated upstream\._/);
	assert.equal((resMeta.text.match(/offset=12/g) || []).length, 1, "must not duplicate offset line");
	assert.match(resMeta.text, /### Fetch failed: https:\/\/\*\*\*@fail\.example\/doc/);
	assert.match(resMeta.text, /Error: HTTP 502 from https:\/\/\*\*\*@fail\.example\/doc/);
	assert.ok(!resMeta.text.split("### Fetch failed:")[1].includes("secret"));

	// 4d: upstreamTruncated && !hasMore uses formatPageFooter directly
	const resTruncDone = await runWebSearch(
		{ query: "trunc done", includeContent: true },
		{
			deps: {
				search: async () => ({
					query: "trunc done",
					providers: ["keenable"],
					errors: [],
					hits: [{ title: "T", url: "https://done.example/doc", snippet: "s" }],
				}),
				fetchPage: async (u) => ({
					title: "Done Doc",
					finalUrl: u,
					source: "keenable",
					content: "all fetched",
					totalChars: 11,
					shownChars: 11,
					offset: 0,
					nextOffset: null,
					hasMore: false,
					upstreamTruncated: true,
				}),
			},
		},
	);
	assert.match(resTruncDone.text, /source text truncated upstream/);
	assert.doesNotMatch(resTruncDone.text, /\[more: fetch_content/);
});

// ---------------------------------------------------------------------------
// 5. Keenable recommendKey: false in config, providers, and help config
// ---------------------------------------------------------------------------

test(
	"keenable is omitted from optional free-tier key recommendations and help config example",
	withIsolatedCache(async () => {
		const statuses = getProviderStatuses({ keys: {}, disabledProviders: [], github: { useGhCli: false } });
		const kn = statuses.find((r) => r.id === "keenable");
		assert.equal(kn.recommendKey, false);
		const par = statuses.find((r) => r.id === "parallel");
		assert.equal(par.recommendKey, undefined);

		const prov = await captureCli(["providers"]);
		assert.equal(prov.exitCode, 0);
		assert.match(prov.stdout, /^keenable\s+on \(keyless\)/m);
		const optSection = prov.stdout.split("Optional free-tier API keys")[1] || "";
		assert.ok(optSection.includes("PARALLEL_API_KEY"));
		assert.ok(!optSection.includes("KEENABLE_API_KEY"));

		const helpCfg = await captureCli(["help", "config"]);
		assert.equal(helpCfg.exitCode, 0);
		assert.match(helpCfg.stdout, /\{ "parallelApiKey": "\.\.\." \}/);
		assert.ok(helpCfg.stdout.includes("KEENABLE_API_KEY / keenableApiKey"));
	}),
);

// ---------------------------------------------------------------------------
// 6. buildKeywordQuery falls back to domains on empty query + --domain
// ---------------------------------------------------------------------------

test("buildKeywordQuery falls back to domains when query is empty with explicit --domain", () => {
	assert.equal(buildKeywordQuery(parseSearchQuery("", ["example.com"])), "example.com");
	assert.equal(buildKeywordQuery(parseSearchQuery("", ["example.com", "docs.rs"])), "example.com docs.rs");
	assert.equal(buildKeywordQuery(parseSearchQuery("", ["github.com"]), { hostFallback: false }), "");
	assert.equal(buildKeywordQuery(parseSearchQuery("-site:csdn.net")), "");
});

// ---------------------------------------------------------------------------
// 7. formatDateTag shows crawledAt alongside publisherHost when publishedAt/updatedAt absent
// ---------------------------------------------------------------------------

test("formatDateTag shows crawledAt even when publisherHost is set, unless publishedAt or updatedAt exists", () => {
	const now = Date.parse("2026-12-24T12:00:00Z");
	assert.equal(
		formatDateTag({ publisherHost: "reuters.com", crawledAt: "2026-12-24T11:50:00Z" }, now),
		" (reuters.com, crawled 10m ago)",
	);
	assert.equal(
		formatDateTag({ publisherHost: "reuters.com", publishedAt: "2026-12-24T10:00:00Z", crawledAt: "2026-12-24T11:50:00Z" }, now),
		" (reuters.com, 2026-12-24 10:00Z)",
	);
	assert.equal(
		formatDateTag({ publisherHost: "reuters.com", updatedAt: "2026-12-24", crawledAt: "2026-12-24T11:50:00Z" }, now),
		" (reuters.com, updated 2026-12-24)",
	);
});

// ---------------------------------------------------------------------------
// 8. summarizeUsage ignores future ledger dates
// ---------------------------------------------------------------------------

test(
	"summarizeUsage enforces day <= today upper bound and never reports negative observedDays",
	withIsolatedCache(async (dir) => {
		const ledger = {
			version: 1,
			days: {
				"2026-12-20": { "parallel:anon": { req: 10 } },
				"2026-12-24": { "parallel:anon": { req: 5 } },
				"2026-12-29": { "parallel:anon": { req: 999 } },
			},
		};
		fs.writeFileSync(path.join(dir, "usage-ledger.json"), JSON.stringify(ledger));
		const now = Date.parse("2026-12-24T12:00:00Z");
		const rows = summarizeUsage({ keys: {}, disabledProviders: [] }, now);
		const par = rows.find((r) => r.provider === "parallel");
		assert.ok(par);
		assert.equal(par.used, 15);
		assert.equal(par.used30, 15);
		assert.equal(par.observedDays, 5);

		// Ledger with ONLY a future day yields 0 rows rather than negative observedDays
		fs.writeFileSync(
			path.join(dir, "usage-ledger.json"),
			JSON.stringify({ version: 1, days: { "2026-12-29": { "parallel:anon": { req: 99 } } } }),
		);
		const futureOnly = summarizeUsage({ keys: {}, disabledProviders: [] }, now);
		assert.equal(futureOnly.find((r) => r.provider === "parallel"), undefined);
	}),
);

// ---------------------------------------------------------------------------
// 9. filterExaByDomains & filterAnysearchByDomains delegate to urlMatchesTargetDomains
// ---------------------------------------------------------------------------

test("filterExaByDomains and filterAnysearchByDomains share mobile Wikipedia, X mirror, and punycode matching", () => {
	const wikiHits = [
		{ url: "https://en.m.wikipedia.org/wiki/Node.js" },
		{ url: "https://en.wikipedia.org/wiki/JavaScript" },
		{ url: "https://evil-wikipedia.org/wiki/Fake" },
	];
	assert.deepEqual(
		filterExaByDomains(wikiHits, ["en.wikipedia.org"]).map((h) => h.url),
		["https://en.m.wikipedia.org/wiki/Node.js", "https://en.wikipedia.org/wiki/JavaScript"],
	);
	assert.deepEqual(
		filterAnysearchByDomains(wikiHits, ["en.wikipedia.org"]).map((h) => h.url),
		["https://en.m.wikipedia.org/wiki/Node.js", "https://en.wikipedia.org/wiki/JavaScript"],
	);

	const xHits = [
		{ url: "https://fxtwitter.com/user/status/1" },
		{ url: "https://vxtwitter.com/user/status/2" },
		{ url: "https://xcancel.com/user/status/3" },
		{ url: "https://notx.example/status/4" },
	];
	assert.equal(filterExaByDomains(xHits, ["x.com"]).length, 3);
	assert.equal(filterAnysearchByDomains(xHits, ["x.com"]).length, 3);
});

// ---------------------------------------------------------------------------
// 10. CLI -n/--num normalization, 1–20 range validation, and wantsJson
// ---------------------------------------------------------------------------

test(
	"CLI normalizes -n to --num (last wins), rejects --num outside 1–20, and handles --json=true/false and --",
	withIsolatedCache(async (dir) => {
		const a = parseArgs(["foo", "-n", "5", "--num", "10"], SEARCH_SPEC);
		assert.equal(a.flags["--num"], "10");
		const b = parseArgs(["foo", "--num", "10", "-n", "5"], SEARCH_SPEC);
		assert.equal(b.flags["--num"], "5");
		const c = parseArgs(["grep", "-n", "含义"], SEARCH_SPEC);
		assert.deepEqual(c.pos, ["grep", "-n", "含义"]);
		assert.equal(c.flags["--num"], undefined);

		const zero = await captureCli(["search", "foo", "-n", "0"]);
		assert.equal(zero.exitCode, 2);
		assert.match(zero.stderr, /Invalid --num "0" \(use 1–20\)/);

		const over = await captureCli(["search", "foo", "--num", "21"]);
		assert.equal(over.exitCode, 2);
		assert.match(over.stderr, /Invalid --num "21" \(use 1–20\)/);

		// Verify wantsJsonOutput suppresses/emits update-check notice across --json=true, --json=false, and -- --json
		fs.writeFileSync(
			path.join(dir, "update-check.json"),
			JSON.stringify({ latestVersion: "9.9.9", checkedAt: Date.now() }),
		);
		const prevNoUpdate = process.env.OMS_NO_UPDATE_CHECK;
		delete process.env.OMS_NO_UPDATE_CHECK;
		try {
			const jsonTrue = await captureCli(["providers", "--json=true"]);
			assert.equal(jsonTrue.exitCode, 0);
			assert.doesNotMatch(jsonTrue.stderr, /9\.9\.9/);

			const jsonFalse = await captureCli(["providers", "--json", "--json=false"]);
			assert.equal(jsonFalse.exitCode, 0);
			assert.match(jsonFalse.stderr, /9\.9\.9/);

			await withMockFetch(
				async () =>
					new Response(
						JSON.stringify({ results: [{ title: "Hit", url: "https://example.com/1", content: "ok" }] }),
						{ status: 200, headers: { "content-type": "application/json" } },
					),
				async () => {
					const afterDash = await captureCli(["search", "-p", "keenable", "--no-cache", "foo", "--", "--json"]);
					assert.equal(afterDash.exitCode, 0);
					assert.match(afterDash.stderr, /9\.9\.9/);
				},
			);
		} finally {
			if (prevNoUpdate === undefined) delete process.env.OMS_NO_UPDATE_CHECK;
			else process.env.OMS_NO_UPDATE_CHECK = prevNoUpdate;
		}
	}),
);

// ---------------------------------------------------------------------------
// 11. fetchTextGuarded cancels 3xx body without reading and shares total timeoutMs deadline
// ---------------------------------------------------------------------------

test("fetchTextGuarded cancels 3xx response bodies without reading and enforces shared timeoutMs across hops", async () => {
	const publicLookup = async () => [{ address: "93.184.216.34", family: 4 }];
	let canceled = false;
	let readRedirectBody = false;

	await withMockFetch(
		async (u) => {
			if (String(u) === "https://start.example/a") {
				return {
					status: 302,
					ok: false,
					headers: new Headers({ location: "https://end.example/b" }),
					body: {
						cancel: async () => {
							canceled = true;
						},
						getReader: () => {
							readRedirectBody = true;
							throw new Error("should not read 3xx body");
						},
					},
				};
			}
			return new Response("final ok", { status: 200 });
		},
		async () => {
			const res = await fetchTextGuarded("https://start.example/a", { timeoutMs: 2000 }, false, { lookup: publicLookup });
			assert.equal(res.body, "final ok");
			assert.equal(res.finalUrl, "https://end.example/b");
			assert.equal(canceled, true);
			assert.equal(readRedirectBody, false);
		},
	);

	// Shared deadline across redirect hops
	let hops = 0;
	await withMockFetch(
		async (_u, init) => {
			hops += 1;
			await new Promise((resolve, reject) => {
				const timer = setTimeout(resolve, 45);
				init?.signal?.addEventListener("abort", () => {
					clearTimeout(timer);
					reject(init.signal.reason || new Error("aborted"));
				});
			});
			return new Response("", { status: 302, headers: { location: `https://hop${hops}.example/next` } });
		},
		async () => {
			await assert.rejects(
				fetchTextGuarded("https://hop0.example/start", { timeoutMs: 65 }, false, { lookup: publicLookup }),
				/timeout|abort/i,
			);
			assert.ok(hops <= 2, `expected shared timeout by hop 2, got ${hops}`);
		},
	);
});

// ---------------------------------------------------------------------------
// 12. HTML lone surrogates, dynamic <pre> fence, health err.status fallback
// ---------------------------------------------------------------------------

test("HTML blocks lone UTF-16 surrogates, uses dynamic <pre> fences, and health classifies err.status fallback", () => {
	assert.equal(decodeHtmlEntities("&#xD800;&#55296;&#xDFFF;&#x1F600;"), "&#xD800;&#55296;&#xDFFF;😀");

	const { content } = htmlToMarkdown("<article><pre>```js\nconst a = 1;\n```</pre></article>", "https://example.com");
	assert.match(content, /````\n```js\nconst a = 1;\n```\n````/);

	assert.equal(classifyProviderFailureDetail(Object.assign(new Error("out of credits"), { status: 402 }))?.kind, "quota");
	assert.equal(classifyProviderFailureDetail(Object.assign(new Error("bad gateway"), { status: 502 }))?.kind, "transient");
	assert.equal(classifyProviderFailureDetail(Object.assign(new Error("forbidden"), { status: 403 })), null);
	assert.equal(classifyProviderFailureDetail(Object.assign(new Error("rate limited"), { status: 429 })), null);
	assert.equal(classifyProviderFailureDetail(Object.assign(new Error("target fail"), { status: 402, targetError: true })), null);
});

// ---------------------------------------------------------------------------
// 13. Version 0.5.9 sync across packages and READMEs
// ---------------------------------------------------------------------------

test("all package versions and README badges match 0.5.9", () => {
	const pkgs = [
		"package.json",
		"packages/core/package.json",
		"packages/cli/package.json",
		"packages/mcp/package.json",
	].map((p) => JSON.parse(fs.readFileSync(path.join(REPO_ROOT, p), "utf8")));
	for (const pkg of pkgs) assert.equal(pkg.version, "0.5.9");
	assert.equal(CORE_VERSION, "0.5.9");
	assert.match(fs.readFileSync(path.join(REPO_ROOT, "README.md"), "utf8"), /version-v0\.5\.9/);
	assert.match(fs.readFileSync(path.join(REPO_ROOT, "README.zh-CN.md"), "utf8"), /version-v0\.5\.9/);
});
