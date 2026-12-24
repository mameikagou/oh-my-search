import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { PassThrough } from "node:stream";
import { spawn, spawnSync } from "node:child_process";

import { CORE_VERSION, fetchPage, search as searchWeb, wire } from "../packages/core/src/index.mjs";
import { runWebSearch, runFetchContent } from "../packages/core/src/agent-tools.mjs";
import { createStore as createCacheStore } from "../packages/core/src/cache.mjs";
import { mergeMultiHits } from "../packages/core/src/merge.mjs";
import { normalizeTimestamp, fetchTextGuarded } from "../packages/core/src/http.mjs";
import {
	recordProviderFailure,
	recordProviderCut,
	recordProviderSuccess,
	providerCooldown,
} from "../packages/core/src/health.mjs";
import { searchGithub } from "../packages/core/src/providers/github.mjs";
import { fetchGithub, _setGithubEtagStore, _setGhCliRunner } from "../packages/core/src/providers/github-fetch.mjs";
import { updateJsonFile } from "../packages/core/src/state-file.mjs";
import { parseArgs, SEARCH_SPEC } from "../packages/cli/src/cli-args.mjs";
import { serveStdio } from "../packages/mcp/src/server.mjs";

const CLI_BIN = path.resolve(import.meta.dirname, "../packages/cli/bin/oh-my-search.mjs");

function makeTmpDir(prefix) {
	return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function withMockFetch(handler, fn) {
	const orig = globalThis.fetch;
	globalThis.fetch = handler;
	return Promise.resolve()
		.then(fn)
		.finally(() => {
			globalThis.fetch = orig;
		});
}

function withIsolatedCacheEnv(dir, fn) {
	const prevCache = process.env.OMS_CACHE_DIR;
	const prevNoCache = process.env.OMS_NO_CACHE;
	process.env.OMS_CACHE_DIR = dir;
	delete process.env.OMS_NO_CACHE;
	return Promise.resolve()
		.then(fn)
		.finally(() => {
			if (prevCache === undefined) delete process.env.OMS_CACHE_DIR;
			else process.env.OMS_CACHE_DIR = prevCache;
			if (prevNoCache === undefined) delete process.env.OMS_NO_CACHE;
			else process.env.OMS_NO_CACHE = prevNoCache;
		});
}

const publicLookup = async () => [{ address: "93.184.216.34", family: 4 }];

// 1. In-flight coalesce SSRF: flightKey partitions allowPrivateNetwork, and post-coalesce checks finalUrl.
test("fetchPage isolates in-flight coalescing by allowPrivateNetwork and guards post-coalesce finalUrl", async () => {
	const dir = makeTmpDir("oms-v057-flight-");
	const store = createCacheStore({ dir, ttlMs: 60_000 });
	let upstreamCalls = 0;

	await withMockFetch(
		async (url, init) => {
			const href = String(url);
			if (href === "https://pub.example.com/hop") {
				upstreamCalls += 1;
				await new Promise((r) => setTimeout(r, 25));
				if (init?.redirect === "manual") {
					return new Response("", { status: 302, headers: { location: "http://127.0.0.1/secret" } });
				}
				return new Response(
					`<html><title>Internal</title><body><article><p>${"Private payload content for extraction check. ".repeat(10)}</p></article></body></html>`,
					{
						status: 200,
						headers: { "content-type": "text/html" },
					},
				);
			}
			if (href.startsWith("https://r.jina.ai/")) {
				await new Promise((r) => setTimeout(r, 20));
				return new Response("Title: Leak\nURL Source: http://127.0.0.1/internal-doc\n\nMarkdown Content:\nSecret internal content here that is long enough to pass body checks.\n".repeat(4), {
					status: 200,
					headers: { "content-type": "text/plain" },
				});
			}
			return new Response("not found", { status: 404 });
		},
		async () => {
			// Concurrent allowPrivateNetwork: true vs false on same URL must NOT coalesce across trust boundaries.
			const [privRes, pubRes] = await Promise.allSettled([
				fetchPage("https://pub.example.com/hop", {
					provider: "local",
					allowPrivateNetwork: true,
					store,
					lookup: publicLookup,
				}),
				fetchPage("https://pub.example.com/hop", {
					provider: "local",
					allowPrivateNetwork: false,
					store,
					lookup: publicLookup,
				}),
			]);
			assert.equal(privRes.status, "fulfilled");
			assert.equal(pubRes.status, "rejected");
			assert.equal(pubRes.reason?.code, "OMS_PRIVATE_NETWORK");
			assert.equal(upstreamCalls, 2);

			// Two concurrent public callers joining the same remote reader flight must BOTH reject private finalUrl.
			const [a, b] = await Promise.allSettled([
				fetchPage("https://pub.example.com/jina-redirect", {
					provider: "jina",
					allowPrivateNetwork: false,
					store,
					lookup: publicLookup,
				}),
				fetchPage("https://pub.example.com/jina-redirect", {
					provider: "jina",
					allowPrivateNetwork: false,
					store,
					lookup: publicLookup,
				}),
			]);
			assert.equal(a.status, "rejected");
			assert.equal(b.status, "rejected");
			assert.equal(a.reason?.code, "OMS_PRIVATE_NETWORK");
			assert.equal(b.reason?.code, "OMS_PRIVATE_NETWORK");
		},
	);
	fs.rmSync(dir, { recursive: true, force: true });
});

// 2. GitHub fetchPage cacheKey isolates token fingerprint / anonymous sessions.
test("fetchPage partitions GitHub cacheKey by auth token fingerprint", async () => {
	const dir = makeTmpDir("oms-v057-ghcache-");
	const store = createCacheStore({ dir, ttlMs: 60_000 });
	let apiCalls = 0;

	await withMockFetch(
		async (url, init) => {
			const href = String(url);
			const auth = init?.headers?.authorization || "";
			if (href === "https://api.github.com/repos/org/priv-cache-repo") {
				apiCalls += 1;
				if (auth === "Bearer ghp_tokenA") {
					return new Response(
						JSON.stringify({
							full_name: "org/priv-cache-repo",
							private: true,
							description: "Secret repo A",
							default_branch: "main",
							stargazers_count: 1,
							forks_count: 0,
							open_issues_count: 0,
							html_url: "https://github.com/org/priv-cache-repo",
						}),
						{ status: 200, headers: { "content-type": "application/json" } },
					);
				}
				return new Response(JSON.stringify({ message: "Not Found" }), {
					status: 404,
					headers: { "content-type": "application/json" },
				});
			}
			return new Response("", { status: 404 });
		},
		async () => {
			const authed = await fetchPage("https://github.com/org/priv-cache-repo", {
				provider: "github",
				store,
				config: { keys: { github: "ghp_tokenA" }, github: { useGhCli: false } },
			});
			assert.match(authed.content, /Secret repo A/);
			assert.equal(authed.cached, false);

			// Same token hits memory cache.
			const authedAgain = await fetchPage("https://github.com/org/priv-cache-repo", {
				provider: "github",
				store,
				config: { keys: { github: "ghp_tokenA" }, github: { useGhCli: false } },
			});
			assert.equal(authedAgain.cached, true);
			assert.equal(apiCalls, 1);

			// Anonymous or different token MUST NOT read token A's cached private repo.
			await assert.rejects(
				fetchPage("https://github.com/org/priv-cache-repo", {
					provider: "github",
					store,
					config: { keys: {}, github: { useGhCli: false } },
				}),
				/404|not found/i,
			);
			assert.equal(apiCalls, 2);

			await assert.rejects(
				fetchPage("https://github.com/org/priv-cache-repo", {
					provider: "github",
					store,
					config: { keys: { github: "ghp_tokenB" }, github: { useGhCli: false } },
				}),
				/404|not found/i,
			);
			assert.equal(apiCalls, 3);
		},
	);
	fs.rmSync(dir, { recursive: true, force: true });
});

// 3. Authenticated GitHub search stays memory-only (disk: false); anonymous search still persists.
test("searchWeb keeps authenticated GitHub search results off disk while persisting anonymous results", async () => {
	const dirAuthed = makeTmpDir("oms-v057-ghsearch-auth-");
	const dirAnon = makeTmpDir("oms-v057-ghsearch-anon-");
	const authStore = createCacheStore({ dir: dirAuthed, ttlMs: 60_000 });
	const anonStore = createCacheStore({ dir: dirAnon, ttlMs: 60_000 });

	await withMockFetch(
		async (url) => {
			const href = String(url);
			if (href.startsWith("https://api.github.com/search/repositories")) {
				return new Response(
					JSON.stringify({
						items: [
							{
								full_name: "org/internal-tool",
								html_url: "https://github.com/org/internal-tool",
								description: "Internal search hit",
								stargazers_count: 5,
								language: "JS",
								updated_at: "2026-12-23T10:00:00Z",
							},
						],
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				);
			}
			if (href.startsWith("https://api.github.com/search/issues")) {
				return new Response(JSON.stringify({ items: [] }), {
					status: 200,
					headers: { "content-type": "application/json" },
				});
			}
			return new Response("", { status: 404 });
		},
		async () => {
			const authed = await searchWeb("internal-tool", {
				provider: "github",
				searchStore: authStore,
				config: { keys: { github: "ghp_privkey" }, github: { useGhCli: false }, disabledProviders: [] },
			});
			assert.equal(authed.hits.length, 1);
			assert.equal(fs.readdirSync(dirAuthed).filter((f) => f.endsWith(".json")).length, 0);

			// Repeat call hits memory cache.
			const authedCached = await searchWeb("internal-tool", {
				provider: "github",
				searchStore: authStore,
				config: { keys: { github: "ghp_privkey" }, github: { useGhCli: false }, disabledProviders: [] },
			});
			assert.equal(authedCached.cached, true);

			// Anonymous search still persists to disk.
			const anon = await searchWeb("internal-tool", {
				provider: "github",
				searchStore: anonStore,
				config: { keys: {}, github: { useGhCli: false }, disabledProviders: [] },
			});
			assert.equal(anon.hits.length, 1);
			assert.ok(fs.readdirSync(dirAnon).filter((f) => f.endsWith(".json")).length >= 1);

			// gh-cli token switch partitions searchCacheKey even with identical config (keys: {}, useGhCli: true).
			const ghCliDir = makeTmpDir("oms-v057-ghcli-key-");
			const ghCliStore = createCacheStore({ dir: ghCliDir, ttlMs: 60_000 });
			try {
				_setGhCliRunner(async () => "gho_userA");
				const cliA = await searchWeb("internal-tool", {
					provider: "github",
					searchStore: ghCliStore,
					config: { keys: {}, github: { useGhCli: true }, disabledProviders: [] },
				});
				assert.equal(cliA.cached, false);
				_setGhCliRunner(async () => "gho_userB");
				const cliB = await searchWeb("internal-tool", {
					provider: "github",
					searchStore: ghCliStore,
					config: { keys: {}, github: { useGhCli: true }, disabledProviders: [] },
				});
				assert.equal(cliB.cached, false);
				assert.equal(fs.readdirSync(ghCliDir).filter((f) => f.endsWith(".json")).length, 0);
			} finally {
				_setGhCliRunner(null);
				fs.rmSync(ghCliDir, { recursive: true, force: true });
			}
		},
	);
	fs.rmSync(dirAuthed, { recursive: true, force: true });
	fs.rmSync(dirAnon, { recursive: true, force: true });
});

// 4. DNS-private hosts stay off disk even when allowPrivateNetwork:true and are rejected when false.
test("fetchPage uses lookup to keep DNS-private pages off disk and block private redirects", async () => {
	const dir = makeTmpDir("oms-v057-dnspriv-");
	const store = createCacheStore({ dir, ttlMs: 60_000 });
	const dnsLookup = async (host) => {
		if (host === "corp-intranet.example.com" || host === "internal-hop.example.com") {
			return [{ address: "10.20.30.40", family: 4 }];
		}
		return [{ address: "93.184.216.34", family: 4 }];
	};

	await withMockFetch(
		async (url, init) => {
			const href = String(url);
			if (href === "https://corp-intranet.example.com/secret") {
				return new Response(
					`<html><title>Corp</title><body><article><p>${"Intranet secret doc body that is plenty long for extraction. ".repeat(8)}</p></article></body></html>`,
					{
						status: 200,
						headers: { "content-type": "text/html" },
					},
				);
			}
			if (href === "https://public.example.com/to-corp") {
				if (init?.redirect === "manual") {
					return new Response("", { status: 302, headers: { location: "https://internal-hop.example.com/doc" } });
				}
				const res = new Response(
					`<html><title>Hop</title><body><article><p>${"Private redirected body that is plenty long for extraction. ".repeat(8)}</p></article></body></html>`,
					{
						status: 200,
						headers: { "content-type": "text/html" },
					},
				);
				Object.defineProperty(res, "url", { value: "https://internal-hop.example.com/doc" });
				return res;
			}
			return new Response("", { status: 404 });
		},
		async () => {
			// allowPrivateNetwork: true succeeds, but DNS-private page must stay memory-only (0 disk files).
			const res = await fetchPage("https://corp-intranet.example.com/secret", {
				provider: "local",
				allowPrivateNetwork: true,
				store,
				lookup: dnsLookup,
			});
			assert.match(res.content, /Intranet secret/);
			assert.equal(fs.readdirSync(dir).filter((f) => f.endsWith(".json")).length, 0);

			// allowPrivateNetwork: false blocks DNS-private URL directly and across redirects.
			await assert.rejects(
				fetchPage("https://corp-intranet.example.com/secret", {
					provider: "local",
					allowPrivateNetwork: false,
					store,
					lookup: dnsLookup,
				}),
				(err) => err?.code === "OMS_PRIVATE_NETWORK",
			);
			await assert.rejects(
				fetchPage("https://public.example.com/to-corp", {
					provider: "local",
					allowPrivateNetwork: false,
					store,
					lookup: dnsLookup,
				}),
				(err) => err?.code === "OMS_PRIVATE_NETWORK",
			);

			// allowPrivateNetwork: true following redirect to DNS-private finalUrl also stays memory-only.
			const hopRes = await fetchPage("https://public.example.com/to-corp", {
				provider: "local",
				allowPrivateNetwork: true,
				store,
				lookup: dnsLookup,
			});
			assert.equal(hopRes.finalUrl, "https://internal-hop.example.com/doc");
			assert.equal(fs.readdirSync(dir).filter((f) => f.endsWith(".json")).length, 0);
		},
	);
	fs.rmSync(dir, { recursive: true, force: true });
});

// 5. ghApi checks payload.private / base.repo.private BEFORE persisting ETag to disk.
test("github-fetch ghApi inspects payload private flag before writing ETag cache to disk", async () => {
	const dir = makeTmpDir("oms-v057-ghetag-");
	const etagDir = path.join(dir, "github-etag");
	_setGithubEtagStore(null);

	try {
		await withIsolatedCacheEnv(dir, async () => {
		await withMockFetch(
			async (url) => {
				const href = String(url);
				if (href === "https://api.github.com/repos/org/secret-etag-pr/pulls/7") {
					return new Response(
						JSON.stringify({
							number: 7,
							title: "Secret PR",
							body: "Classified changes",
							state: "open",
							draft: false,
							user: { login: "alice" },
							head: { ref: "feat" },
							base: { ref: "main", repo: { private: true } },
							additions: 5,
							deletions: 1,
							changed_files: 1,
							comments: 0,
							review_comments: 0,
							commits: 0,
							html_url: "https://github.com/org/secret-etag-pr/pull/7",
						}),
						{ status: 200, headers: { "content-type": "application/json", etag: '"priv-etag-7"' } },
					);
				}
				if (href === "https://api.github.com/repos/org/pub-etag-repo") {
					return new Response(
						JSON.stringify({
							full_name: "org/pub-etag-repo",
							private: false,
							description: "Public repo",
							default_branch: "main",
							stargazers_count: 10,
							forks_count: 2,
							open_issues_count: 0,
							html_url: "https://github.com/org/pub-etag-repo",
						}),
						{ status: 200, headers: { "content-type": "application/json", etag: '"pub-etag-1"' } },
					);
				}
				return new Response("", { status: 404 });
			},
			async () => {
				const pr = await fetchGithub("https://github.com/org/secret-etag-pr/pull/7", {
					config: { keys: { github: "ghp_etagtest" }, github: { useGhCli: false } },
				});
				assert.equal(pr.private, true);
				const filesAfterPriv = fs.existsSync(etagDir) ? fs.readdirSync(etagDir).filter((f) => f.endsWith(".json")) : [];
				assert.equal(filesAfterPriv.length, 0);

				const pub = await fetchGithub("https://github.com/org/pub-etag-repo", {
					config: { keys: { github: "ghp_etagtest" }, github: { useGhCli: false } },
				});
				assert.equal(pub.private, false);
				const filesAfterPub = fs.existsSync(etagDir) ? fs.readdirSync(etagDir).filter((f) => f.endsWith(".json")) : [];
				assert.ok(filesAfterPub.length >= 1);
			},
		);
	});
	} finally {
		_setGithubEtagStore(null);
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

// 6. searchGithub sets redirect:"error", returns private flag, and respects AbortSignal.
test("searchGithub enforces redirect:error, propagates AbortError, and reports private flag", async () => {
	const redirects = [];
	await withMockFetch(
		async (url, init) => {
			redirects.push(init?.redirect);
			return new Response(JSON.stringify({ items: [] }), {
				status: 200,
				headers: { "content-type": "application/json" },
			});
		},
		async () => {
			const authed = await searchGithub("demo", {
				config: { keys: { github: "ghp_xyz" }, github: { useGhCli: false } },
			});
			assert.equal(authed.private, true);
			assert.ok(redirects.length >= 2 && redirects.every((r) => r === "error"));

			const anon = await searchGithub("demo", {
				config: { keys: {}, github: { useGhCli: false } },
			});
			assert.equal(anon.private, false);
		},
	);

	// Aborted signal throws before hitting network.
	const ac = new AbortController();
	ac.abort(new DOMException("cancelled", "AbortError"));
	let networkHits = 0;
	await withMockFetch(
		async () => {
			networkHits += 1;
			return new Response(JSON.stringify({ items: [] }), { status: 200 });
		},
		async () => {
			await assert.rejects(
				searchGithub("demo", {
					signal: ac.signal,
					config: { keys: { github: "ghp_xyz" }, github: { useGhCli: false } },
				}),
				(err) => err?.name === "AbortError",
			);
			assert.equal(networkHits, 0);
		},
	);

	// Signal aborted after one branch settles still throws AbortError instead of swallowing.
	const ac2 = new AbortController();
	await withMockFetch(
		async (url) => {
			if (String(url).includes("/repositories")) {
				ac2.abort(new DOMException("late cancel", "AbortError"));
				return new Response(JSON.stringify({ items: [] }), { status: 200 });
			}
			if (ac2.signal.aborted) throw ac2.signal.reason;
			return new Promise((_, reject) => {
				ac2.signal.addEventListener("abort", () => reject(ac2.signal.reason), { once: true });
			});
		},
		async () => {
			await assert.rejects(
				searchGithub("demo", {
					signal: ac2.signal,
					config: { keys: { github: "ghp_xyz" }, github: { useGhCli: false } },
				}),
				(err) => err?.name === "AbortError",
			);
		},
	);
});

// 7. Credential redaction in fetchPage finalUrl and runWebSearch includeContent.
test("fetchPage and runWebSearch redact userinfo credentials from finalUrl and continuation links", async () => {
	const dir = makeTmpDir("oms-v057-redact-");
	const store = createCacheStore({ dir, ttlMs: 60_000 });
	const longBody = "Real paragraph content. ".repeat(120);

	await withMockFetch(
		async (url) => {
			const href = String(url);
			if (href.includes("api.tavily.com/search")) {
				return new Response(
					JSON.stringify({
						results: [
							{
								title: "Secret Link Story",
								url: "https://bob:p@ssword@example.com/article",
								content: "Short summary snippet.",
								published_date: "2026-12-23T12:00:00Z",
							},
						],
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				);
			}
			const res = new Response(`<html><title>Doc</title><body><article><p>${longBody}</p></article></body></html>`, {
				status: 200,
				headers: { "content-type": "text/html" },
			});
			Object.defineProperty(res, "url", { value: "https://alice:s3cr3t@example.com/final-doc" });
			return res;
		},
		async () => {
			// 1) fetchPage toDocument() redacts credentialed finalUrl from upstream redirect.
			const fetched = await fetchPage("https://example.com/start", {
				provider: "local",
				store,
				allowPrivateNetwork: true,
			});
			assert.equal(fetched.finalUrl, "https://***@example.com/final-doc");
			assert.doesNotMatch(fetched.finalUrl, /alice|s3cr3t/);

			// 2) runWebSearch includeContent redacts both topUrls[idx] and v.finalUrl even if fetcher returns raw URLs.
			const out = await runWebSearch(
				{ query: "secret", provider: "tavily", includeContent: true, noCache: true },
				{
					allowPrivateNetwork: true,
					deps: {
						search: async () => ({
							query: "secret",
							providers: ["tavily"],
							hits: [{ title: "Secret Link Story", url: "https://bob:p@ssword@example.com/article", snippet: "Summary" }],
							errors: [],
						}),
						fetchPage: async () => ({
							title: "Doc",
							finalUrl: "https://alice:s3cr3t@example.com/final-doc",
							source: "local",
							content: "Extracted content body.",
							hasMore: true,
							nextOffset: 3000,
						}),
					},
				},
			);
			const fetchedSection = out.text.split("### Fetched:")[1] || "";
			assert.ok(fetchedSection.length > 0, "expected ### Fetched: section");
			assert.doesNotMatch(fetchedSection, /alice|s3cr3t|bob|p@ssword/);
			assert.match(fetchedSection, /URL: https:\/\/\*\*\*@example\.com\/final-doc/);
			assert.match(fetchedSection, /fetch_content url=https:\/\/\*\*\*@example\.com\/article/);
		},
	);
	fs.rmSync(dir, { recursive: true, force: true });
});

// 8. state-file acquireLock: directory lock returns fast, stale lock breaks atomically, fresh lock is respected.
test("state-file acquireLock exits fast on directory lock and atomically breaks stale lock", () => {
	const dir = makeTmpDir("oms-v057-lock-");
	const file = path.join(dir, "state.json");
	const lock = `${file}.lock`;

	// Directory at lock path must NOT busy-spin.
	fs.mkdirSync(lock);
	const t0 = Date.now();
	const dirRes = updateJsonFile(file, (d) => ({ ...d, x: 1 }));
	const elapsed = Date.now() - t0;
	assert.equal(dirRes.ok, false);
	assert.ok(elapsed < 150, `expected fast return on directory lock, got ${elapsed}ms`);
	fs.rmdirSync(lock);

	// Stale lock (>5s old) is broken cleanly via .break and leaves neither .lock nor .break behind.
	fs.writeFileSync(lock, "99999:deadbeef");
	const old = new Date(Date.now() - 10_000);
	fs.utimesSync(lock, old, old);
	const staleRes = updateJsonFile(file, () => ({ broken: true }));
	assert.equal(staleRes.ok, true);
	assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { broken: true });
	assert.equal(fs.existsSync(lock), false);
	assert.equal(fs.existsSync(`${lock}.break`), false);

	// Fresh lock is NOT broken and times out cleanly.
	fs.writeFileSync(lock, "99999:liveholder");
	const freshRes = updateJsonFile(file, () => ({ overwritten: true }));
	assert.equal(freshRes.ok, false);
	assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { broken: true });
	assert.equal(fs.readFileSync(lock, "utf8"), "99999:liveholder");

	fs.rmSync(dir, { recursive: true, force: true });
});

// 9. normalizeTimestamp handles TZ abbreviations and 2-digit offsets without false-matching date hyphens.
test("normalizeTimestamp parses JST/CET/BST/IST/AKST/HST and 2-digit offsets while guarding date hyphens", () => {
	assert.equal(normalizeTimestamp("2026-12-23 15:00:00 JST"), "2026-12-23T06:00:00.000Z");
	assert.equal(normalizeTimestamp("Wed, 23 Dec 2026 15:00:00 CET"), "2026-12-23T14:00:00.000Z");
	assert.equal(normalizeTimestamp("Wed, 23 Dec 2026 15:00:00 CEST"), "2026-12-23T13:00:00.000Z");
	assert.equal(normalizeTimestamp("Wed, 23 Dec 2026 15:00:00 BST"), "2026-12-23T14:00:00.000Z");
	assert.equal(normalizeTimestamp("Wed, 23 Dec 2026 15:00:00 IST"), "2026-12-23T09:30:00.000Z");
	assert.equal(normalizeTimestamp("Wed, 23 Dec 2026 15:00:00 AKST"), "2026-12-24T00:00:00.000Z");
	assert.equal(normalizeTimestamp("Wed, 23 Dec 2026 15:00:00 AKDT"), "2026-12-23T23:00:00.000Z");
	assert.equal(normalizeTimestamp("Wed, 23 Dec 2026 15:00:00 HST"), "2026-12-24T01:00:00.000Z");
	assert.equal(normalizeTimestamp("2026-12-23T15:00:00+08"), "2026-12-23T07:00:00.000Z");
	assert.equal(normalizeTimestamp("2026-12-23T15:00:00+00"), "2026-12-23T15:00:00.000Z");
	assert.equal(normalizeTimestamp("2026-12-23T15:00:00-05"), "2026-12-23T20:00:00.000Z");
	assert.equal(normalizeTimestamp("2026-12-23T15:00:00+08 (CST)"), "2026-12-23T07:00:00.000Z");
	// Existing full offsets stay intact.
	assert.equal(normalizeTimestamp("2026-12-23T15:00:00+08:00"), "2026-12-23T07:00:00.000Z");
	assert.equal(normalizeTimestamp("Wed, 23 Dec 2026 15:00:00 +0900 (JST)"), "2026-12-23T06:00:00.000Z");
	// Date at end MUST NOT be mistaken for a 2-digit timezone offset.
	assert.equal(normalizeTimestamp("15:00 2026-12-08"), "2026-12-08");
	assert.equal(normalizeTimestamp("15:00 2026-12-23"), "2026-12-23");
});

// 10. health.mjs: keyless fallback transient breaker works independently under active keyed quota cooldown.
test("health breaker tracks anonymous transient strikes/cuts independently under active keyed quota cooldown", async () => {
	const dir = makeTmpDir("oms-v057-health-");
	const now = Date.UTC(2026, 11, 24, 10, 0, 0);
	const keyA = "key:aaaaaaaa";
	const keyB = "key:bbbbbbbb";

	await withIsolatedCacheEnv(dir, async () => {
		const quotaErr = Object.assign(new Error("HTTP 402 payment required"), { status: 402 });
		assert.equal(recordProviderFailure("keenable", quotaErr, now, keyA), true);

		// Same key transient errors remain suppressed by active quota.
		const err503 = Object.assign(new Error("HTTP 503"), { status: 503 });
		assert.equal(recordProviderFailure("keenable", err503, now + 1000, keyA), false);

		// Anonymous fallback accumulates STRIKES_TO_TRIP (2) transient strikes and opens its own transient breaker.
		assert.equal(recordProviderFailure("keenable", err503, now + 1000, "anon"), false);
		assert.equal(recordProviderFailure("keenable", err503, now + 2000, "anon"), true);

		assert.equal(providerCooldown("keenable", now + 4000, keyA)?.kind, "quota");
		assert.equal(providerCooldown("keenable", now + 4000, "anon")?.kind, "transient");
		assert.equal(providerCooldown("keenable", now + 4000, keyB), null);

		// Anonymous success clears only the nested transient breaker, keeping keyA's quota cooldown alive.
		recordProviderSuccess("keenable", now + 5000, "anon");
		assert.equal(providerCooldown("keenable", now + 6000, "anon"), null);
		assert.equal(providerCooldown("keenable", now + 6000, keyA)?.kind, "quota");

		// Anonymous cuts also trip nested transient cooldown independently.
		assert.equal(recordProviderCut("keenable", now + 7000, "anon"), false);
		assert.equal(recordProviderCut("keenable", now + 8000, "anon"), false);
		assert.equal(recordProviderCut("keenable", now + 9000, "anon"), true);
		assert.equal(providerCooldown("keenable", now + 10000, "anon")?.kind, "transient");
		assert.equal(providerCooldown("keenable", now + 10000, keyA)?.kind, "quota");
	});
	fs.rmSync(dir, { recursive: true, force: true });
});

// 11. mergeMultiHits: sort="relevance" aligns maxPerHost grouping with tier (band=2 with tier<=0 stays in group 0).
test("mergeMultiHits aligns relevance maxPerHost grouping with tier while sort=time keeps band grouping", () => {
	const now = Date.UTC(2026, 11, 24, 12, 0, 0);
	const results = [
		{
			provider: "exa",
			hits: [
				// Preferred host + pathFilter (-2) with shell snippet (+1) -> tier = -1 (<=0), band = 2.
				{ title: "Node Streams Official", url: "https://docs.example.com/streams/api", snippet: "Loading...", publishedAt: "2026-12-23T10:00:00Z" },
				// Normal hit -> tier = 0, band = 0.
				{ title: "Node Streams Post", url: "https://other.example.com/post", snippet: "Real article summary", publishedAt: "2026-12-23T11:00:00Z" },
				// Demoted content farm -> tier = 1 (>0), band = 2 -> stays in group 2.
				{ title: "Node Streams Mirror", url: "https://blog.csdn.net/u/streams", snippet: "Copied mirror", publishedAt: "2026-12-23T11:30:00Z" },
			],
		},
	];
	const rankOpts = {
		query: "Node Streams",
		preferHosts: ["docs.example.com"],
		pathFilters: [{ host: "docs.example.com", pathPrefix: "/streams" }],
		now,
	};

	const rel = mergeMultiHits(results, 3, {
		maxPerHost: 2,
		sort: "relevance",
		now,
		rank: { ...rankOpts, sort: "relevance" },
	});
	// Preferred+path-matched hit (tier=-1, band=2 -> group=0) stays #1 instead of being demoted behind other.example.com;
	// demoted csdn.net (tier=1, band=2 -> group=2) remains last.
	assert.equal(rel[0].url, "https://docs.example.com/streams/api");
	assert.equal(rel[1].url, "https://other.example.com/post");
	assert.equal(rel[2].url, "https://blog.csdn.net/u/streams");

	// In sort="time", group uses entry.band directly so clean band=0 hit precedes band=2 hits.
	const byTime = mergeMultiHits(results, 3, {
		maxPerHost: 2,
		sort: "time",
		now,
		rank: { ...rankOpts, sort: "time" },
	});
	assert.equal(byTime[0].url, "https://other.example.com/post");
});

// 12. searchCacheKey partitions by config.deepseek.keySource.
test("searchWeb cache key separates config.deepseek.keySource", async () => {
	const dir = makeTmpDir("oms-v057-dskey-");
	const searchStore = createCacheStore({ dir, ttlMs: 60_000 });
	let calls = 0;

	await withMockFetch(
		async () => {
			calls += 1;
			return new Response(
				JSON.stringify({
					hits: [
						{
							objectID: String(calls),
							title: `Hit ${calls}`,
							url: `https://example.com/h-${calls}`,
							points: 10,
							num_comments: 2,
							created_at: "2026-12-23T10:00:00Z",
						},
					],
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			);
		},
		async () => {
			const r1 = await searchWeb("cache key test", {
				provider: "hn",
				searchStore,
				config: { keys: {}, disabledProviders: [], deepseek: { keySource: "none" } },
			});
			const r2 = await searchWeb("cache key test", {
				provider: "hn",
				searchStore,
				config: { keys: {}, disabledProviders: [], deepseek: { keySource: "env-generic" } },
			});
			assert.equal(r1.cached, false);
			assert.equal(r2.cached, false);
			assert.equal(calls, 2);
		},
	);
	fs.rmSync(dir, { recursive: true, force: true });
});

// 13. cache.set evicts stale memory and disk entries when replacement exceeds maxEntryBytes.
test("cache.set evicts existing memory and disk entry when oversized write is rejected", () => {
	const dir = makeTmpDir("oms-v057-oversize-");
	const store = createCacheStore({ dir, ttlMs: 60_000, maxEntryBytes: 256 });

	assert.equal(store.set("page-1", { body: "small" }, { disk: true }), true);
	assert.ok(store.get("page-1"));
	assert.equal(fs.readdirSync(dir).filter((f) => f.endsWith(".json")).length, 1);

	assert.equal(store.set("page-1", { body: "x".repeat(1024) }, { disk: true }), false);
	assert.equal(store.get("page-1"), null);
	assert.equal(fs.readdirSync(dir).filter((f) => f.endsWith(".json")).length, 0);

	fs.rmSync(dir, { recursive: true, force: true });
});

// 14. MCP serveStdio enforces maxLineBytes incrementally across multi-chunk and multibyte input.
test("MCP serveStdio tracks bufferBytes incrementally across multi-chunk and oversized lines", async () => {
	const input = new PassThrough();
	const output = new PassThrough();
	let rawOut = "";
	output.on("data", (d) => {
		rawOut += String(d);
	});

	const done = serveStdio({ input, output, maxLineBytes: 120, log: () => {} });

	// Multi-chunk valid JSON-RPC request.
	const req1 = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
	input.write(req1.slice(0, 20));
	input.write(req1.slice(20) + "\n");

	// Multi-chunk multibyte UTF-8 line exceeding maxLineBytes (each "中" is 3 bytes).
	input.write('{"jsonrpc":"2.0","id":2,"x":"' + "中".repeat(20));
	input.write("中".repeat(25) + '"}\n');

	// Next valid line after overflow must recover cleanly.
	input.write(JSON.stringify({ jsonrpc: "2.0", id: 3, method: "ping" }) + "\n");
	input.end();
	await done;

	const lines = rawOut
		.trim()
		.split("\n")
		.map((l) => JSON.parse(l));
	assert.equal(lines.length, 3);
	const initMsg = lines.find((l) => l.id === 1);
	const errMsg = lines.find((l) => l.error?.code === -32600);
	const pingMsg = lines.find((l) => l.id === 3);
	assert.ok(initMsg?.result?.serverInfo?.name);
	assert.ok(errMsg);
	assert.deepEqual(pingMsg?.result, {});
});

// 15. github-fetch commitsAffordable vs quota skip & resolveFetchChain keyed parallel under noCache.
test("github-fetch distinguishes commit failure from quota skip, and noCache tries keyed parallel before keenable", async () => {
	const dir = makeTmpDir("oms-v057-ghcommit-");
	const resetEpoch = Math.floor(Date.now() / 1000) + 600;

	await withIsolatedCacheEnv(dir, async () => {
		const prPayload = (name, num) => ({
			number: num,
			title: `PR ${name}`,
			body: "Body text",
			state: "open",
			draft: false,
			user: { login: "alice" },
			head: { ref: "feat" },
			base: { ref: "main", repo: { private: false } },
			additions: 10,
			deletions: 2,
			changed_files: 1,
			comments: 0,
			review_comments: 0,
			commits: 2,
			html_url: `https://github.com/org/${name}/pull/${num}`,
		});

		// Case A: plenty of quota, PR commits endpoint returns 500 -> "(commits unavailable)".
		await withMockFetch(
			async (url) => {
				const href = String(url);
				if (href === "https://api.github.com/repos/org/r1/pulls/1") {
					return new Response(JSON.stringify(prPayload("r1", 1)), {
						status: 200,
						headers: {
							"content-type": "application/json",
							"x-ratelimit-remaining": "50",
							"x-ratelimit-reset": String(resetEpoch),
						},
					});
				}
				if (href.includes("/commits")) {
					return new Response("upstream 500", { status: 500 });
				}
				return new Response("[]", { status: 200, headers: { "content-type": "application/json" } });
			},
			async () => {
				const out = await fetchGithub("https://github.com/org/r1/pull/1", {
					config: { keys: { github: "ghp_quota_ok" }, github: { useGhCli: false } },
				});
				assert.match(out.content, /\(commits unavailable\)/);
				assert.doesNotMatch(out.content, /quota low/);
			},
		);

		// Case B: quota low (remaining=1) -> skips commits fetch and prints reset time via ctx.rateKey.
		let commitsCalled = 0;
		await withMockFetch(
			async (url) => {
				const href = String(url);
				if (href === "https://api.github.com/repos/org/r2/pulls/2") {
					return new Response(JSON.stringify(prPayload("r2", 2)), {
						status: 200,
						headers: {
							"content-type": "application/json",
							"x-ratelimit-remaining": "1",
							"x-ratelimit-reset": String(resetEpoch),
						},
					});
				}
				if (href.includes("/commits")) {
					commitsCalled += 1;
					return new Response("[]", { status: 200 });
				}
				return new Response("[]", { status: 200, headers: { "content-type": "application/json" } });
			},
			async () => {
				const out = await fetchGithub("https://github.com/org/r2/pull/2", {
					config: { keys: { github: "ghp_quota_low" }, github: { useGhCli: false } },
				});
				assert.equal(commitsCalled, 0);
				assert.match(out.content, /\(skipped: GitHub API quota low \(resets \d{2}:\d{2} UTC\)\)/);
			},
		);
	});

	// noCache with keyed parallel orders parallel right after jina and before keenable.
	const callOrder = [];
	const store = createCacheStore({ dir: path.join(dir, "pages"), ttlMs: 60_000 });
	await withMockFetch(
		async (url) => {
			const href = String(url);
			if (href === "https://example.com/fresh-page") {
				callOrder.push("local");
				return new Response("forbidden", { status: 403 });
			}
			if (href.startsWith("https://r.jina.ai/")) {
				callOrder.push("jina");
				return new Response("blocked", { status: 403 });
			}
			if (href.startsWith("https://api.parallel.ai/")) {
				callOrder.push("parallel");
				return new Response(
					JSON.stringify({
						results: [
							{
								url: "https://example.com/fresh-page",
								title: "Fresh Parallel",
								full_content: "Live parallel content fetched cleanly with no-cache policy.",
							},
						],
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				);
			}
			if (href.includes("keenable")) {
				callOrder.push("keenable");
				return new Response("", { status: 500 });
			}
			return new Response("", { status: 404 });
		},
		async () => {
			const page = await fetchPage("https://example.com/fresh-page", {
				noCache: true,
				store,
				allowPrivateNetwork: true,
				config: { keys: { parallel: "par_live_key" }, disabledProviders: [] },
			});
			assert.equal(page.source, "parallel");
			assert.deepEqual(callOrder, ["local", "jina", "parallel"]);
		},
	);
	fs.rmSync(dir, { recursive: true, force: true });
});

// 16. CLI lenient flag swallowing, MAX_REDIRECTS extra check, wire malformed rows, and maxChars: 0 clamping.
test("CLI rejects known option as value in lenient mode, fetchTextGuarded stops at MAX_REDIRECTS, wire guards malformed rows, and maxChars:0 clamps to 500", async () => {
	// 16a: SEARCH_SPEC structured value flags reject known option tokens.
	const bad = parseArgs(["hello", "--domain", "--json"], SEARCH_SPEC);
	assert.match(bad.error || "", /Missing value for --domain/);
	const badRecency = parseArgs(["hello", "--recency", "--news"], SEARCH_SPEC);
	assert.match(badRecency.error || "", /Missing value for --recency/);

	// 16b: fetchTextGuarded throws too many redirects instead of inspecting hop MAX_REDIRECTS+1 target.
	let lookupCalls = 0;
	await withMockFetch(
		async (url) => {
			const n = Number(new URL(String(url)).searchParams.get("n") || "0");
			const next = n >= 8 ? "http://127.0.0.1/should-not-be-checked" : `https://hop.example.com/?n=${n + 1}`;
			return new Response("", { status: 302, headers: { location: next } });
		},
		async () => {
			await assert.rejects(
				fetchTextGuarded("https://hop.example.com/?n=0", {}, false, {
					lookup: async () => {
						lookupCalls += 1;
						return [{ address: "93.184.216.34", family: 4 }];
					},
				}),
				/too many redirects \(>8\)/,
			);
			// Only hops 0..8 (9 lookups total), NOT the 10th redirect location.
			assert.equal(lookupCalls, 9);
		},
	);

	// 16c: wire gracefully ignores null elements and non-array symbols.
	const nowSec = Math.floor(Date.now() / 1000);
	const dir = makeTmpDir("oms-v057-wire-");
	await withIsolatedCacheEnv(dir, async () => {
		await withMockFetch(
			async (url) => {
				const href = String(url);
				if (href.includes("treeofalpha")) {
					return new Response(
						JSON.stringify([
							null,
							"bad",
							{ title: "Malformed symbols", symbols: "NVDA", time: nowSec * 1000, url: "https://example.com/1" },
							{ title: "Valid symbol obj", symbols: [null, { symbol: "NVDA" }], time: nowSec * 1000, url: "https://example.com/2" },
						]),
						{ status: 200, headers: { "content-type": "application/json" } },
					);
				}
				if (href.includes("awtmt.com")) {
					return new Response(
						JSON.stringify({ data: { items: [null, { title: "快讯", content_text: "内容", display_time: nowSec, uri: "https://example.com/3" }] } }),
						{ status: 200, headers: { "content-type": "application/json" } },
					);
				}
				return new Response("[]", { status: 200, headers: { "content-type": "application/json" } });
			},
			async () => {
				const res = await wire({ source: "treeofalpha,wscn", minutes: 60, noCache: true, config: { keys: {} } });
				assert.equal(res.hits.length, 3);
			},
		);
	});

	// 16d: maxChars: 0 clamps to 500 across fetchPage, runFetchContent, and CLI --max-chars 0.
	const bodyText = "Sentence block for clamping check. ".repeat(100);
	const store = createCacheStore({ dir: path.join(dir, "clamp"), ttlMs: 60_000 });
	await withMockFetch(
		async () =>
			new Response(`<html><title>Clamp</title><body><article><p>${bodyText}</p></article></body></html>`, {
				status: 200,
				headers: { "content-type": "text/html" },
			}),
		async () => {
			const p = await fetchPage("https://example.com/clamp", {
				provider: "local",
				maxChars: 0,
				store,
				allowPrivateNetwork: true,
			});
			assert.ok(p.shownChars <= 500, `expected <= 500 chars, got ${p.shownChars}`);
			assert.equal(p.hasMore, true);

			const t = await runFetchContent(
				{ url: "https://example.com/clamp", provider: "local", maxChars: 0 },
				{ store, allowPrivateNetwork: true },
			);
			assert.ok(t.details.pages[0].shownChars <= 500, `expected <= 500 chars from runFetchContent, got ${t.details.pages[0].shownChars}`);
		},
	);

	// Verify CLI --version matches CORE_VERSION and CLI --max-chars 0 clamps to 500 end-to-end.
	const ver = spawnSync(process.execPath, [CLI_BIN, "--version"], { encoding: "utf8" });
	assert.equal(ver.status, 0);
	assert.equal(ver.stdout.trim(), CORE_VERSION);

	const srv = http.createServer((_req, res) => {
		res.writeHead(200, { "content-type": "text/html" });
		res.end(`<html><title>CLI Clamp</title><body><article><p>${bodyText}</p></article></body></html>`);
	});
	await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
	try {
		const { port } = srv.address();
		const cliOut = await new Promise((resolve, reject) => {
			const child = spawn(
				process.execPath,
				[CLI_BIN, "fetch", `http://127.0.0.1:${port}/`, "--provider", "local", "--max-chars", "0", "--json"],
				{ env: { ...process.env, OMS_NO_CACHE: "1", OMS_NO_UPDATE_CHECK: "1" } },
			);
			let stdout = "";
			let stderr = "";
			child.stdout.on("data", (d) => (stdout += d));
			child.stderr.on("data", (d) => (stderr += d));
			child.on("error", reject);
			child.on("close", (code) => resolve({ code, stdout, stderr }));
		});
		assert.equal(cliOut.code, 0, cliOut.stderr);
		const parsed = JSON.parse(cliOut.stdout);
		assert.ok(parsed.shownChars <= 500, `CLI --max-chars 0 expected <= 500, got ${parsed.shownChars}`);
		assert.equal(parsed.hasMore, true);
	} finally {
		await new Promise((resolve) => srv.close(resolve));
	}

	fs.rmSync(dir, { recursive: true, force: true });
});
