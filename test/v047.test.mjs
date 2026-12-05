import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

const core = await import("../packages/core/src/index.mjs");
const query = await import("../packages/core/src/query.mjs");
const health = await import("../packages/core/src/health.mjs");
const cache = await import("../packages/core/src/cache.mjs");
const configMod = await import("../packages/core/src/config.mjs");
const { extractGithubScope } = await import("../packages/core/src/providers/github.mjs");
const { parseGithubUrl, GithubQuotaError } = await import("../packages/core/src/providers/github-fetch.mjs");

const CLI_BIN = path.resolve(import.meta.dirname, "../packages/cli/bin/oh-my-search.mjs");
const RATE_HEADERS = {
	"x-ratelimit-remaining": "50",
	"x-ratelimit-reset": String(Math.floor(Date.now() / 1000) + 3600),
	"x-ratelimit-limit": "60",
	"x-ratelimit-resource": "core",
};

function installFetch(routes) {
	const orig = globalThis.fetch;
	globalThis.fetch = async (input, init = {}) => {
		const url = typeof input === "string" ? input : input.url;
		for (const [match, handler] of routes) {
			if (typeof match === "string" ? url.includes(match) : match.test(url)) {
				return handler(url, init);
			}
		}
		throw new Error(`unexpected fetch in test: ${url}`);
	};
	return {
		restore() {
			globalThis.fetch = orig;
		},
	};
}

function jsonResp(body, status = 200, headers = {}) {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json", ...headers },
	});
}

function textResp(body, status = 200, headers = {}) {
	return new Response(body, {
		status,
		headers: { "content-type": "text/plain; charset=utf-8", ...headers },
	});
}

function withIsolatedEnv(fn) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oms-v047-"));
	const prevCache = process.env.OMS_CACHE_DIR;
	const prevCfg = process.env.OMS_CONFIG;
	const prevGhCli = process.env.OMS_GITHUB_USE_GH_CLI;
	const prevGhTok = process.env.GITHUB_TOKEN;
	const prevGhTok2 = process.env.GH_TOKEN;
	process.env.OMS_CACHE_DIR = path.join(dir, "cache");
	process.env.OMS_CONFIG = path.join(dir, "config.json");
	process.env.OMS_GITHUB_USE_GH_CLI = "0";
	delete process.env.GITHUB_TOKEN;
	delete process.env.GH_TOKEN;
	cache.setPageStore(null);
	health._resetProviderHealthMemory();
	const cleanup = () => {
		if (prevCache === undefined) delete process.env.OMS_CACHE_DIR;
		else process.env.OMS_CACHE_DIR = prevCache;
		if (prevCfg === undefined) delete process.env.OMS_CONFIG;
		else process.env.OMS_CONFIG = prevCfg;
		if (prevGhCli === undefined) delete process.env.OMS_GITHUB_USE_GH_CLI;
		else process.env.OMS_GITHUB_USE_GH_CLI = prevGhCli;
		if (prevGhTok === undefined) delete process.env.GITHUB_TOKEN;
		else process.env.GITHUB_TOKEN = prevGhTok;
		if (prevGhTok2 === undefined) delete process.env.GH_TOKEN;
		else process.env.GH_TOKEN = prevGhTok2;
		cache.setPageStore(null);
		health._resetProviderHealthMemory();
		fs.rmSync(dir, { recursive: true, force: true });
	};
	return Promise.resolve()
		.then(() => fn(dir))
		.finally(cleanup);
}

const BASE_CONFIG = {
	keys: {},
	disabledProviders: [],
	http: { timeoutMs: 3000, maxRetries: 0, proxy: null },
	search: { defaultCount: 5, softQuorum: 2, softDeadlineMs: 1200 },
	fetch: { maxChars: 12000, chain: ["local", "jina"], allowPrivateNetwork: true },
	rank: { demoteHosts: [], preferHosts: [] },
};

// ---------------------------------------------------------------------------
// 1. GitHub search: site:github.com/<owner>, empty q skip, fallback path filter
// ---------------------------------------------------------------------------

test("extractGithubScope resolves repo, user, reserved owners, and exclusions", () => {
	assert.equal(extractGithubScope("site:github.com/LofiSu"), "user:LofiSu");
	assert.equal(extractGithubScope("site:github.com/LofiSu agent"), "user:LofiSu");
	assert.equal(extractGithubScope("site:github.com/LofiSu/demo bug"), "repo:LofiSu/demo");
	assert.equal(extractGithubScope("site:github.com"), null);
	assert.equal(extractGithubScope("site:github.com/settings"), null);
	assert.equal(extractGithubScope("site:github.com/explore"), null);
	assert.equal(extractGithubScope("site:github.com/search"), null);
	assert.equal(extractGithubScope("site:github.com/issues"), null);
	assert.equal(extractGithubScope("site:github.com/pulls"), null);
	assert.equal(extractGithubScope("-site:github.com/LofiSu agent"), null);
	assert.equal(extractGithubScope("site:github.com/LofiSu?tab=repositories"), "user:LofiSu");
});

test("GitHub vertical: site:github.com/<owner> searches repos sorted by updated; with keywords interleaves repos + issues", async () => {
	await withIsolatedEnv(async () => {
		const seen = [];
		const mock = installFetch([
			[/api\.github\.com\/search\/repositories/, (url) => {
				seen.push(url);
				return jsonResp({
					items: [
						{ full_name: "LofiSu/alpha", html_url: "https://github.com/LofiSu/alpha", description: "alpha repo", stargazers_count: 12, language: "TypeScript", updated_at: "2026-12-01T00:00:00Z" },
					],
				});
			}],
			[/api\.github\.com\/search\/issues/, (url) => {
				seen.push(url);
				return jsonResp({
					items: [
						{ number: 7, title: "agent issue", html_url: "https://github.com/LofiSu/alpha/issues/7", state: "open", comments: 2, body: "body", created_at: "2026-12-02T00:00:00Z", updated_at: "2026-12-03T00:00:00Z" },
					],
				});
			}],
		]);
		try {
			const r1 = await core.search("site:github.com/LofiSu", { config: BASE_CONFIG, count: 5 });
			assert.equal(seen.length, 1, "owner-only query should only hit /search/repositories");
			const u1 = new URL(seen[0]);
			assert.equal(u1.pathname, "/search/repositories");
			assert.equal(u1.searchParams.get("q"), "user:LofiSu");
			assert.equal(u1.searchParams.get("sort"), "updated");
			assert.equal(r1.hits.length, 1);
			assert.equal(r1.hits[0].url, "https://github.com/LofiSu/alpha");

			seen.length = 0;
			const r2 = await core.search("site:github.com/LofiSu agent", { config: BASE_CONFIG, count: 5 });
			assert.equal(seen.length, 2, "owner + keyword should query both repositories and issues");
			const repoUrl = new URL(seen.find((u) => u.includes("/search/repositories")));
			const issueUrl = new URL(seen.find((u) => u.includes("/search/issues")));
			assert.equal(repoUrl.searchParams.get("q"), "agent user:LofiSu");
			assert.equal(repoUrl.searchParams.get("sort"), null);
			assert.equal(issueUrl.searchParams.get("q"), "agent user:LofiSu");
			assert.equal(r2.hits.length, 2);
		} finally {
			mock.restore();
		}
	});
});

test("GitHub vertical: empty q (bare site:github.com) skips GitHub API and goes directly to general pool", async () => {
	await withIsolatedEnv(async () => {
		let githubCalled = 0;
		let tavilyCalled = 0;
		const mock = installFetch([
			[/api\.github\.com/, () => {
				githubCalled++;
				return jsonResp({ message: "Validation Failed" }, 422);
			}],
			[/api\.tavily\.com\/search/, () => {
				tavilyCalled++;
				return jsonResp({
					results: [{ title: "GitHub", url: "https://github.com/explore", content: "Explore" }],
				});
			}],
		]);
		try {
			const config = {
				...BASE_CONFIG,
				keys: { tavily: "tvly-test" },
				disabledProviders: ["anysearch", "exa", "parallel", "duckduckgo", "keenable"],
			};
			const res = await core.search("site:github.com", { config, count: 3 });
			assert.equal(githubCalled, 0, "must not call GitHub API with an empty q");
			assert.equal(tavilyCalled, 1);
			assert.equal(res.hits.length, 1);
			assert.equal(res.hits[0].url, "https://github.com/explore");
		} finally {
			mock.restore();
		}
	});
});

test("GitHub fallback enforces case-insensitive segment-boundary path prefix filtering", async () => {
	await withIsolatedEnv(async () => {
		const mock = installFetch([
			[/api\.github\.com\/search\//, () => jsonResp({ items: [] })],
			[/api\.tavily\.com\/search/, () => jsonResp({
				results: [
					{ title: "exact case-insensitive", url: "https://github.com/lofisu/my-agent", content: "match" },
					{ title: "prefix collision", url: "https://github.com/LofiSuX/my-agent", content: "wrong owner" },
					{ title: "other owner", url: "https://github.com/jenssegers/agent", content: "wrong owner" },
				],
			})],
		]);
		try {
			const config = {
				...BASE_CONFIG,
				keys: { tavily: "tvly-test" },
				disabledProviders: ["anysearch", "exa", "parallel", "duckduckgo", "keenable"],
			};
			const res = await core.search("site:github.com/LofiSu agent", { config, count: 5 });
			assert.deepEqual(
				res.hits.map((h) => h.url),
				["https://github.com/lofisu/my-agent"],
			);
		} finally {
			mock.restore();
		}
	});
});

// ---------------------------------------------------------------------------
// 2. github-fetch: user / org / repo routes + tab handling + quota fallback
// ---------------------------------------------------------------------------

test("parseGithubUrl handles user, user?tab=repositories, repo root, and ignores other tabs/reserved routes", () => {
	assert.deepEqual(parseGithubUrl("https://github.com/LofiSu"), {
		kind: "user",
		owner: "LofiSu",
		reposOnly: false,
		fragment: "",
	});
	assert.deepEqual(parseGithubUrl("https://github.com/LofiSu?tab=repositories"), {
		kind: "user",
		owner: "LofiSu",
		reposOnly: true,
		fragment: "",
	});
	assert.equal(parseGithubUrl("https://github.com/LofiSu?tab=stars"), null);
	assert.equal(parseGithubUrl("https://github.com/LofiSu?tab=followers"), null);
	assert.equal(parseGithubUrl("https://github.com/LofiSu?tab=projects"), null);
	assert.equal(parseGithubUrl("https://github.com/settings"), null);
	assert.equal(parseGithubUrl("https://github.com/explore"), null);
	assert.equal(parseGithubUrl("https://github.com/orgs"), null);
	assert.deepEqual(parseGithubUrl("https://github.com/vercel/next.js#readme"), {
		kind: "repo",
		owner: "vercel",
		repo: "next.js",
		fragment: "#readme",
	});
	assert.equal(parseGithubUrl("https://github.com/vercel/next.js/stargazers"), null);
});

test("github-fetch user & org routes: profile + README + pushed repos, tab=repositories omits profile, fork/archived tagged", async () => {
	await withIsolatedEnv(async () => {
		const seen = [];
		const mock = installFetch([
			[/api\.github\.com\/users\/LofiSu\/repos/, (url) => {
				seen.push(url);
				return jsonResp([
					{ name: "public-tool", description: "CLI tool", stargazers_count: 42, language: "JavaScript", pushed_at: "2026-12-01T00:00:00Z", fork: false, archived: false, private: false },
					{ name: "forked-lib", description: "A fork", stargazers_count: 1, language: "Python", pushed_at: "2026-11-20T00:00:00Z", fork: true, archived: true, private: false },
					{ name: "secret-repo", description: "Should never appear", stargazers_count: 0, language: "Go", pushed_at: "2026-12-05T00:00:00Z", fork: false, archived: false, private: true },
				], 200, RATE_HEADERS);
			}],
			[/api\.github\.com\/users\/LofiSu$/, (url) => {
				seen.push(url);
				return jsonResp({
					login: "LofiSu",
					name: "Lofi Su",
					type: "User",
					bio: "Building tools",
					location: "Shanghai",
					blog: "https://lofisu.example",
					followers: 120,
					following: 15,
					public_repos: 28,
					created_at: "2020-05-01T00:00:00Z",
				}, 200, RATE_HEADERS);
			}],
			[/raw\.githubusercontent\.com\/LofiSu\/LofiSu\/HEAD\/README\.md/, (url) => {
				seen.push(url);
				return textResp("# Hello from LofiSu\nWelcome to my profile.");
			}],
			[/api\.github\.com\/users\/acme-org\/repos/, (url) => {
				seen.push(url);
				return jsonResp([
					{ name: "sdk", description: "Acme SDK", stargazers_count: 99, language: "Rust", pushed_at: "2026-12-04T00:00:00Z", fork: false, archived: false, private: false },
				], 200, RATE_HEADERS);
			}],
			[/api\.github\.com\/users\/acme-org$/, (url) => {
				seen.push(url);
				return jsonResp({
					login: "acme-org",
					name: "Acme Org",
					type: "Organization",
					bio: "Org bio",
					followers: 500,
					public_repos: 10,
					created_at: "2019-01-01T00:00:00Z",
				}, 200, RATE_HEADERS);
			}],
			[/raw\.githubusercontent\.com\/acme-org\/\.github\/HEAD\/profile\/README\.md/, (url) => {
				seen.push(url);
				return textResp("We build open source.");
			}],
		]);
		try {
			const userPage = await core.fetchPage("https://github.com/LofiSu", { config: BASE_CONFIG });
			assert.equal(userPage.source, "github");
			assert.match(userPage.content, /Building tools/);
			assert.match(userPage.content, /Welcome to my profile/);
			assert.match(userPage.content, /public-tool/);
			assert.match(userPage.content, /https:\/\/github\.com\/LofiSu\/public-tool/);
			assert.match(userPage.content, /forked-lib.*fork · archived/);
			assert.doesNotMatch(userPage.content, /secret-repo/);
			assert.ok(seen.some((u) => u.includes("sort=pushed&per_page=30")));

			const reposOnlyPage = await core.fetchPage("https://github.com/LofiSu?tab=repositories", { config: BASE_CONFIG });
			assert.equal(reposOnlyPage.source, "github");
			assert.match(reposOnlyPage.content, /public-tool/);
			assert.doesNotMatch(reposOnlyPage.content, /Welcome to my profile/);
			assert.doesNotMatch(reposOnlyPage.content, /Building tools/);

			const orgPage = await core.fetchPage("https://github.com/acme-org", { config: BASE_CONFIG });
			assert.equal(orgPage.source, "github");
			assert.match(orgPage.content, /We build open source/);
			assert.match(orgPage.content, /sdk/);
			assert.ok(seen.some((u) => u.includes("acme-org/.github/HEAD/profile/README.md")));
		} finally {
			mock.restore();
		}
	});
});

test("github-fetch repo route: parallel raw README (1 REST), /readme fallback on 404, private repo not disk-cached", async () => {
	await withIsolatedEnv(async () => {
		const calls = [];
		const mock = installFetch([
			[/api\.github\.com\/repos\/pub\/demo$/, (url) => {
				calls.push(url);
				return jsonResp({
					full_name: "pub/demo",
					description: "Public demo",
					private: false,
					stargazers_count: 100,
					forks_count: 10,
					open_issues_count: 3,
					language: "TypeScript",
					license: { spdx_id: "MIT" },
					topics: ["cli", "search"],
					pushed_at: "2026-12-05T00:00:00Z",
				}, 200, RATE_HEADERS);
			}],
			[/raw\.githubusercontent\.com\/pub\/demo\/HEAD\/README\.md/, (url) => {
				calls.push(url);
				return textResp("# Demo\nFast readme.");
			}],
			[/api\.github\.com\/repos\/priv\/secret\/readme$/, (url) => {
				calls.push(url);
				return textResp("# Secret\nPrivate README content");
			}],
			[/api\.github\.com\/repos\/priv\/secret$/, (url) => {
				calls.push(url);
				return jsonResp({
					full_name: "priv/secret",
					description: "Private repo",
					private: true,
					stargazers_count: 0,
					forks_count: 0,
					open_issues_count: 1,
					language: "Go",
					pushed_at: "2026-12-05T00:00:00Z",
				}, 200, RATE_HEADERS);
			}],
			[/raw\.githubusercontent\.com\/priv\/secret\/HEAD\/README\.md/, (url) => {
				calls.push(url);
				return textResp("Not Found", 404);
			}],
		]);
		try {
			const pub = await core.fetchPage("https://github.com/pub/demo", { config: BASE_CONFIG });
			assert.equal(pub.source, "github");
			assert.match(pub.content, /Public demo/);
			assert.match(pub.content, /Fast readme/);
			assert.match(pub.content, /MIT/);
			assert.equal(calls.filter((u) => u.includes("api.github.com/repos/pub/demo")).length, 1, "happy path uses 1 REST call");

			const priv = await core.fetchPage("https://github.com/priv/secret", { config: BASE_CONFIG });
			assert.equal(priv.source, "github");
			assert.match(priv.content, /Private README content/);
			assert.ok(calls.some((u) => u.endsWith("/repos/priv/secret/readme")));

			const cacheDir = process.env.OMS_CACHE_DIR;
			const files = fs.existsSync(cacheDir) ? fs.readdirSync(cacheDir).filter((f) => f.endsWith(".json") && f !== "health.json") : [];
			assert.equal(files.length, 1, "only public repo should be written to disk cache");
		} finally {
			mock.restore();
		}
	});
});

// ---------------------------------------------------------------------------
// 3. Quota/Auth cooldown, 403 non-trigger, keyId invalidation, disable/enable
// ---------------------------------------------------------------------------

test("health: 402 trips 6h cooldown on first hit, 401 trips 24h, 403 does not trip, keyId change clears cooldown", async () => {
	await withIsolatedEnv(async () => {
		const now = Date.parse("2026-12-06T00:00:00Z");
		assert.equal(health.classifyProviderFailure(new Error("keenable: HTTP 403: Cloudflare challenge")), "");
		assert.equal(health.classifyProviderFailureDetail(new Error("keenable: HTTP 402: Insufficient credits"))?.kind, "quota");
		assert.equal(health.classifyProviderFailureDetail(new Error("tavily: HTTP 401: invalid api key"))?.kind, "quota");

		// 403 does not trip circuit
		const keyA = health.providerKeyId("keenable", { keys: { keenable: "key-A" } });
		const keyB = health.providerKeyId("keenable", { keys: { keenable: "key-B" } });
		assert.notEqual(keyA, keyB);
		assert.equal(health.recordProviderFailure("keenable", new Error("keenable: HTTP 403: Forbidden"), now, keyA), false);
		assert.equal(health.providerCooldown("keenable", now, keyA), null);

		// 402 trips immediately (6h)
		assert.equal(health.recordProviderFailure("keenable", new Error('keenable: HTTP 402: {"error":"Insufficient credits"}'), now, keyA), true);
		const cdA = health.providerCooldown("keenable", now + 1000, keyA);
		assert.ok(cdA);
		assert.equal(cdA.kind, "quota");
		assert.ok(cdA.until - now === health.QUOTA_COOLDOWN_MS);
		assert.equal(health.providerCooldown("keenable", now + 1000, keyB), null, "rotating key clears cooldown immediately");

		// 401 trips immediately (24h)
		assert.equal(health.recordProviderFailure("tavily", new Error("tavily: HTTP 401: Unauthorized"), now, "k1"), true);
		const cd401 = health.providerCooldown("tavily", now + 1000, "k1");
		assert.ok(cd401);
		assert.equal(cd401.until - now, health.AUTH_COOLDOWN_MS);
	});
});

test("search 402 emits in-band disable hint in notes and skips provider on next call", async () => {
	await withIsolatedEnv(async () => {
		let keenableCalls = 0;
		const mock = installFetch([
			[/api\.keenable\.ai/, () => {
				keenableCalls++;
				return jsonResp({ error: "Insufficient credits" }, 402);
			}],
			[/api\.tavily\.com\/search/, () => jsonResp({
				results: [{ title: "ok", url: "https://example.com/ok", content: "body" }],
			})],
		]);
		try {
			const config = {
				...BASE_CONFIG,
				keys: { keenable: "kn-test-1", tavily: "tvly-test" },
				disabledProviders: ["anysearch", "exa", "parallel", "duckduckgo"],
			};
			const r1 = await core.search("test query", { config, count: 3 });
			assert.equal(keenableCalls, 1);
			assert.ok(r1.notes?.some((n) => n.includes("keenable") && n.includes("oms providers disable keenable")), `expected disable hint in notes, got: ${JSON.stringify(r1.notes)}`);

			const r2 = await core.search("test query 2", { config, count: 3 });
			assert.equal(keenableCalls, 1, "cooling provider must not be called again");
			assert.ok(r2.skipped?.some((s) => String(s).includes("keenable") && String(s).includes("HTTP 402")));
		} finally {
			mock.restore();
		}
	});
});

test("disabledProviders excludes default pool, vertical routes, and fetch chain; explicit -p still runs with note", async () => {
	await withIsolatedEnv(async () => {
		const cfg = {
			...BASE_CONFIG,
			keys: { keenable: "kn-1", tavily: "tv-1" },
			disabledProviders: ["keenable", "github", "fxtwitter", "hackernews"],
		};
		assert.ok(!configMod.getDefaultSearchProviders(cfg).includes("keenable"));
		assert.ok(configMod.getDefaultSearchProviders(cfg).includes("tavily"));

		// Vertical routes respect disabledProviders
		let ghSearchCalls = 0;
		let keenableCalls = 0;
		let tavilyCalls = 0;
		const mock = installFetch([
			[/api\.github\.com/, () => {
				ghSearchCalls++;
				return jsonResp({ items: [] });
			}],
			[/api\.fxtwitter\.com/, () => {
				throw new Error("fxtwitter should not be called when disabled");
			}],
			[/api\.keenable\.ai/, () => {
				keenableCalls++;
				return jsonResp({ results: [{ title: "K", url: "https://example.com/k", snippet: "s" }] });
			}],
			[/api\.tavily\.com\/search/, () => {
				tavilyCalls++;
				return jsonResp({ results: [{ title: "T", url: "https://github.com/o/r", content: "repo" }] });
			}],
			[/^https:\/\/github\.com\/o\/r$/, () => new Response(`<html><title>o/r</title><body><main><p>${"Local fallback content for repository page. ".repeat(12)}</p></main></body></html>`, { status: 200, headers: { "content-type": "text/html" } })],
		]);
		try {
			const noGh = { ...cfg, disabledProviders: ["keenable", "github", "anysearch", "exa", "parallel", "duckduckgo"] };
			const r1 = await core.search("site:github.com/o/r bug", { config: noGh, count: 3 });
			assert.equal(ghSearchCalls, 0, "disabled github vertical must be skipped");
			assert.equal(tavilyCalls, 1);
			assert.equal(r1.hits.length, 1);

			// Explicit -p keenable still runs and adds note
			const r2 = await core.search("explicit test", { config: noGh, provider: "keenable", count: 3 });
			assert.equal(keenableCalls, 1);
			assert.ok(r2.notes?.some((n) => n.includes("keenable is disabled in config; trying anyway because it was requested explicitly")));

			// Fetch chain skips disabled github fast-path and falls back to local
			const page = await core.fetchPage("https://github.com/o/r", { config: noGh });
			assert.equal(page.source, "local");
			assert.equal(ghSearchCalls, 0);
		} finally {
			mock.restore();
		}
	});
});

test("providers disable/enable persists safely with 0600, preserves keys, rejects invalid JSON & unknown ids, clears cooldown", async () => {
	await withIsolatedEnv(async (dir) => {
		const cfgPath = process.env.OMS_CONFIG;
		fs.writeFileSync(cfgPath, JSON.stringify({ keenableApiKey: "secret-key-123", timeoutMs: 9000 }, null, 2), { mode: 0o600 });

		// Record a cooldown first
		health.recordProviderFailure("keenable", new Error("keenable: HTTP 402: Insufficient credits"), Date.now(), "x");
		assert.ok(health.providerCooldown("keenable", Date.now(), "x"));

		// Disable via CLI (including alias normalization: duckduckgo -> ddg)
		const outDisable = execFileSync(process.execPath, [CLI_BIN, "providers", "disable", "keenable", "duckduckgo"], {
			encoding: "utf8",
			env: process.env,
		});
		assert.match(outDisable, /Disabled: keenable, ddg/);

		const saved = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
		assert.equal(saved.keenableApiKey, "secret-key-123", "existing keys must be preserved");
		assert.equal(saved.timeoutMs, 9000, "existing settings must be preserved");
		assert.deepEqual(saved.disabledProviders, ["keenable", "ddg"]);
		if (process.platform !== "win32") {
			assert.equal(fs.statSync(cfgPath).mode & 0o777, 0o600);
		}

		// `oms providers` shows disabled status
		const statusOut = execFileSync(process.execPath, [CLI_BIN, "providers"], {
			encoding: "utf8",
			env: process.env,
		});
		assert.match(statusOut, /keenable.*disabled/);

		// Enable via CLI clears cooldown too
		const outEnable = execFileSync(process.execPath, [CLI_BIN, "providers", "enable", "keenable"], {
			encoding: "utf8",
			env: process.env,
		});
		assert.match(outEnable, /Enabled: keenable/);
		assert.equal(health.providerCooldown("keenable", Date.now(), "x"), null, "enable must clear health cooldown");

		// Unknown provider exits with code 2 and lists valid ids
		let errCode = 0;
		let errMsg = "";
		try {
			execFileSync(process.execPath, [CLI_BIN, "providers", "disable", "not-a-provider"], {
				encoding: "utf8",
				env: process.env,
				stdio: ["ignore", "pipe", "pipe"],
			});
		} catch (e) {
			errCode = e.status;
			errMsg = String(e.stderr || e.message);
		}
		assert.equal(errCode, 2);
		assert.match(errMsg, /Unknown provider/i);
		assert.match(errMsg, /keenable/);

		// Corrupted config.json is refused and NOT overwritten
		const badPath = path.join(dir, "bad.json");
		fs.writeFileSync(badPath, "{broken json", { mode: 0o600 });
		assert.throws(() => configMod.updateDisabledProviders("disable", ["keenable"], { configPath: badPath }), /Refusing to overwrite invalid JSON/);
		assert.equal(fs.readFileSync(badPath, "utf8"), "{broken json");

		// Help surfaces include agent disable/enable guidance
		const mainHelp = execFileSync(process.execPath, [CLI_BIN, "--help"], { encoding: "utf8", env: process.env });
		const provHelp = execFileSync(process.execPath, [CLI_BIN, "providers", "--help"], { encoding: "utf8", env: process.env });
		const cfgHelp = execFileSync(process.execPath, [CLI_BIN, "help", "config"], { encoding: "utf8", env: process.env });
		assert.match(mainHelp, /providers disable/);
		assert.match(provHelp, /providers disable/);
		assert.match(cfgHelp, /disabledProviders/);
	});
});

test("fetchPage 402 trips cooldown with disable hint in warnings and skips reader on next call", async () => {
	await withIsolatedEnv(async () => {
		let keenableCalls = 0;
		const mock = installFetch([
			[/api\.keenable\.ai/, () => {
				keenableCalls++;
				return jsonResp({ error: "Insufficient credits" }, 402);
			}],
			[/^https:\/\/example\.com\/article$/, () => new Response(`<html><title>Art</title><body><article><p>${"Readable local article paragraph. ".repeat(12)}</p></article></body></html>`, { status: 200, headers: { "content-type": "text/html" } })],
			[/^https:\/\/example\.com\/article-2$/, () => new Response(`<html><title>Art 2</title><body><article><p>${"Second readable local article paragraph. ".repeat(12)}</p></article></body></html>`, { status: 200, headers: { "content-type": "text/html" } })],
		]);
		try {
			const config = {
				...BASE_CONFIG,
				keys: { keenable: "kn-fetch-key" },
				disabledProviders: ["parallel", "anysearch", "jina"],
			};
			const p1 = await core.fetchPage("https://example.com/article", { config, objective: "read summary" });
			assert.equal(keenableCalls, 1);
			assert.equal(p1.source, "local");
			assert.ok(p1.warnings?.some((w) => w.includes("keenable") && w.includes("oms providers disable keenable")), `got warnings: ${JSON.stringify(p1.warnings)}`);

			const p2 = await core.fetchPage("https://example.com/article-2", { config, objective: "read summary" });
			assert.equal(keenableCalls, 1, "cooling reader must be skipped on next fetch");
			assert.equal(p2.source, "local");
		} finally {
			mock.restore();
		}
	});
});

test("review blockers: GithubQuotaError, keyless 401/402, and fetch timeouts do not trigger breaker", async () => {
	await withIsolatedEnv(async () => {
		const now = Date.parse("2026-12-06T00:00:00Z");

		// 1. Authenticated GithubQuotaError must NOT trip quota cooldown
		const ghErr = new GithubQuotaError("GitHub API quota low (remaining 1/5000): authenticated quota exhausted");
		assert.equal(health.classifyProviderFailureDetail(ghErr), null);
		assert.equal(health.recordProviderFailure("github", ghErr, now, "ghkey123"), false);
		assert.equal(health.providerCooldown("github", now + 1000, "ghkey123"), null);

		// 2. Keyless fxtwitter 401 (protected tweet) and keyless keenable 402 must NOT trip quota cooldown
		assert.equal(health.recordProviderFailure("fxtwitter", new Error("fxtwitter: HTTP 401: Unauthorized"), now, "anon"), false);
		assert.equal(health.providerCooldown("fxtwitter", now + 1000, "anon"), null);
		assert.equal(health.recordProviderFailure("keenable", new Error("keenable: HTTP 402: Insufficient credits"), now, "anon"), false);
		assert.equal(health.providerCooldown("keenable", now + 1000, "anon"), null);

		// 3. Two consecutive fetch timeouts on jina must NOT put jina into cooldown or drop it from fetch chain
		let jinaCalls = 0;
		const mock = installFetch([
			[/r\.jina\.ai/, () => {
				jinaCalls++;
				const err = new Error("network timeout");
				err.name = "TimeoutError";
				throw err;
			}],
			[/^https:\/\/example\.com\/slow-[12]$/, () => new Response(`<html><title>Slow</title><body><article><p>${"Slow fallback article content. ".repeat(12)}</p></article></body></html>`, { status: 200, headers: { "content-type": "text/html" } })],
			[/^https:\/\/example\.com\/slow-3$/, () => new Response("<html><title>Just a moment...</title><body>Enable JavaScript</body></html>", { status: 403, headers: { "content-type": "text/html" } })],
		]);
		try {
			const config = {
				...BASE_CONFIG,
				disabledProviders: ["keenable", "parallel", "anysearch"],
			};
			// Force jina via explicit mode twice to simulate two timeouts
			await assert.rejects(() => core.fetchPage("https://example.com/slow-1", { config, provider: "jina" }));
			await assert.rejects(() => core.fetchPage("https://example.com/slow-2", { config, provider: "jina" }));
			assert.equal(jinaCalls, 2);
			assert.equal(health.providerCooldown("jina", Date.now(), "anon"), null, "fetch timeouts must not open breaker");

			// Third fetch in auto mode where local fails with 403 still tries jina (chain not emptied)
			await assert.rejects(() => core.fetchPage("https://example.com/slow-3", { config }));
			assert.equal(jinaCalls, 3, "jina must remain in auto fetch chain after earlier fetch timeouts");
		} finally {
			mock.restore();
		}
	});
});

test("review fixes: fetchUser profile README stays anonymous, repos error is reported, extra reserved owners skipped", async () => {
	await withIsolatedEnv(async () => {
		for (const slug of ["advisories", "copilot", "dashboard", "stars", "watching", "readme", "resources", "solutions", "site", "contact", "account", "events"]) {
			assert.equal(parseGithubUrl(`https://github.com/${slug}`), null, `${slug} should be reserved in parseGithubUrl`);
			assert.equal(extractGithubScope(`site:github.com/${slug}`), null, `${slug} should be reserved in extractGithubScope`);
		}

		process.env.GITHUB_TOKEN = "ghp_testtoken123";
		let rawAuthSeen = false;
		const mock = installFetch([
			[/api\.github\.com\/users\/privuser\/repos/, () => jsonResp({ message: "Server Error" }, 500, RATE_HEADERS)],
			[/api\.github\.com\/users\/privuser$/, () => jsonResp({
				login: "privuser",
				name: "Priv User",
				type: "User",
				public_repos: 5,
				followers: 10,
				following: 2,
				created_at: "2022-01-01T00:00:00Z",
			}, 200, RATE_HEADERS)],
			[/raw\.githubusercontent\.com\/privuser\/privuser\/HEAD\/README\.md/, (_u, init) => {
				const authHdr = init?.headers?.Authorization || init?.headers?.authorization;
				if (authHdr) {
					rawAuthSeen = true;
					return textResp("TOP SECRET PRIVATE README");
				}
				return textResp("Not Found", 404);
			}],
		]);
		try {
			const page = await core.fetchPage("https://github.com/privuser", { config: BASE_CONFIG });
			assert.equal(page.source, "github");
			assert.equal(rawAuthSeen, false, "profile README must never retry with auth token");
			assert.doesNotMatch(page.content, /TOP SECRET PRIVATE README/);
			assert.match(page.content, /Repository list unavailable:/);
		} finally {
			mock.restore();
		}
	});
});

test("review blocker 2: key rotation after 402 never carries old quota until into transient failure or cut", async () => {
	await withIsolatedEnv(async () => {
		const now = Date.now();
		// 1. 402 on key A opens 6h quota cooldown, then rotated key B hits a single transient error
		assert.equal(health.recordProviderFailure("keenable", new Error("keenable HTTP 402: credits"), now, "aaaa1111"), true);
		assert.equal(health.providerCooldown("keenable", now + 1000, "bbbb2222"), null);
		assert.equal(health.recordProviderFailure("keenable", new Error("fetch failed"), now + 2000, "bbbb2222"), false);
		assert.equal(
			health.providerCooldown("keenable", now + 3000, "bbbb2222"),
			null,
			"single transient error on rotated key must not inherit old 6h quota until",
		);

		// 2. 402 on key A, then a cut (with key B or without keyId) must not inherit old 6h quota until
		assert.equal(health.recordProviderFailure("exa", new Error("exa HTTP 402: credits"), now, "aaaa1111"), true);
		assert.equal(health.recordProviderCut("exa", now + 2000, "bbbb2222"), false);
		assert.equal(health.providerCooldown("exa", now + 3000, "bbbb2222"), null);

		assert.equal(health.recordProviderFailure("anysearch", new Error("anysearch HTTP 402: credits"), now, "aaaa1111"), true);
		assert.equal(health.recordProviderCut("anysearch", now + 2000), false);
		assert.equal(health.providerCooldown("anysearch", now + 3000, "bbbb2222"), null);

		// 3. Same key A still in active quota cooldown stays protected against transient/cut downgrade
		assert.equal(health.recordProviderFailure("tavily", new Error("tavily HTTP 402: credits"), now, "aaaa1111"), true);
		assert.equal(health.recordProviderFailure("tavily", new Error("fetch failed"), now + 2000, "aaaa1111"), false);
		assert.equal(health.recordProviderCut("tavily", now + 2500, "aaaa1111"), false);
		const sameKeyCd = health.providerCooldown("tavily", now + 3000, "aaaa1111");
		assert.equal(sameKeyCd?.kind, "quota");
		assert.equal(sameKeyCd?.keyId, "aaaa1111");

		// 4. Upgrading an active transient cooldown to a quota 402 still reports tripped=true
		health.recordProviderFailure("parallel", new Error("fetch failed"), now, "cccc3333");
		health.recordProviderFailure("parallel", new Error("fetch failed"), now + 1000, "cccc3333");
		assert.equal(health.providerCooldown("parallel", now + 2000, "cccc3333")?.kind, "transient");
		assert.equal(
			health.recordProviderFailure("parallel", new Error("parallel HTTP 402: credits"), now + 3000, "cccc3333"),
			true,
			"upgrading from transient cooldown to 402 quota must trip so disable hint is emitted",
		);
	});
});
