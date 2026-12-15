import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "oms-v040-"));
process.env.OMS_CACHE_DIR = TMP;
for (const k of ["FREE_WEB_CACHE_DIR", "FREE_WEB_NO_CACHE", "OMS_NO_CACHE", "GITHUB_TOKEN", "GH_TOKEN", "FREE_WEB_GITHUB_USE_GH_CLI", "OMS_GITHUB_USE_GH_CLI"]) {
	delete process.env[k];
}

const core = await import("../packages/core/src/index.mjs");
const { createStore } = await import("../packages/core/src/cache.mjs");
const { getCacheDir, getConfigPath, readEnv } = await import("../packages/core/src/config.mjs");
const { htmlToMarkdown, stripNoiseElements } = await import("../packages/core/src/html.mjs");
const { mergeMultiHits, rankHits, recencyBucket } = await import("../packages/core/src/merge.mjs");
const { extractByObjective, tokenize } = await import("../packages/core/src/objective.mjs");
const { _setGithubEtagStore } = await import("../packages/core/src/providers/github-fetch.mjs");
const { createMcpServer, resolveToolFilter } = await import("../packages/mcp/src/server.mjs");
const { cmdUpdate } = await import("../packages/cli/src/main.mjs");

const BASE_CONFIG = Object.freeze({ keys: {}, github: { useGhCli: false }, clientName: "oms-test", rank: {} });
const CLEAN_ENV = {
	...process.env,
	OMS_NO_UPDATE_CHECK: "1",
	OMS_CACHE_DIR: TMP,
	HTTPS_PROXY: "",
	HTTP_PROXY: "",
	https_proxy: "",
	http_proxy: "",
};

function jsonResponse(data, { status = 200, headers = {} } = {}) {
	return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", ...headers } });
}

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
	return {
		calls,
		count: (re) => calls.filter((c) => re.test(c.url)).length,
		restore: () => {
			globalThis.fetch = original;
		},
	};
}

const freshStore = (extra = {}) => createStore({ dir: fs.mkdtempSync(path.join(TMP, "store-")), ...extra });
const nodeRun = (rel, args = [], opts = {}) =>
	spawnSync(process.execPath, [path.join(ROOT, rel), ...args], { env: CLEAN_ENV, encoding: "utf8", timeout: 20000, ...opts });

// ---------------------------------------------------------------------------
// Packaging: three decoupled packages, zero third-party deps, runnable without npm install
// ---------------------------------------------------------------------------

function listFiles(dir) {
	const out = [];
	for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
		const p = path.join(dir, entry.name);
		if (entry.isDirectory()) out.push(...listFiles(p));
		else if (/\.(mjs|js|ts)$/.test(entry.name)) out.push(p);
	}
	return out;
}

function importSpecifiers(file) {
	const src = fs.readFileSync(file, "utf8");
	const specs = [];
	for (const m of src.matchAll(/(?:^|[\s;])(?:import|export)\s[^'"]*?from\s*["']([^"']+)["']|import\(\s*["']([^"']+)["']\s*\)|^import\s+["']([^"']+)["']/gm)) {
		specs.push(m[1] || m[2] || m[3]);
	}
	return specs;
}

test("package manifests: workspaces, matching versions, only @oh-my-search/core as a dependency", () => {
	const read = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), "utf8"));
	const root = read("package.json");
	assert.equal(root.name, "oh-my-search");
	assert.match(root.version, /^\d+\.\d+\.\d+$/);
	assert.deepEqual(root.workspaces, ["packages/*"]);
	assert.equal(root.dependencies, undefined, "root has no runtime dependencies");
	for (const bin of ["oh-my-search", "oms", "oh-my-search-mcp"]) assert.ok(root.bin[bin], bin);
	for (const target of Object.values(root.bin)) assert.ok(fs.existsSync(path.join(ROOT, target)), target);

	const pkgs = { core: read("packages/core/package.json"), cli: read("packages/cli/package.json"), mcp: read("packages/mcp/package.json") };
	assert.equal(pkgs.core.name, "@oh-my-search/core");
	assert.equal(pkgs.cli.name, "@oh-my-search/cli");
	assert.equal(pkgs.mcp.name, "@oh-my-search/mcp");
	for (const [name, pkg] of Object.entries(pkgs)) {
		assert.equal(pkg.version, root.version, name);
		assert.equal(pkg.type, "module", name);
		const deps = Object.keys(pkg.dependencies || {});
		assert.deepEqual(deps, name === "core" ? [] : ["@oh-my-search/core"], `${name} deps`);
		if (name !== "core") assert.equal(pkg.dependencies["@oh-my-search/core"], root.version);
		for (const target of Object.values(pkg.bin || {})) assert.ok(fs.existsSync(path.join(ROOT, "packages", name, target)), target);
	}
	assert.deepEqual(Object.keys(pkgs.mcp.bin), ["oh-my-search-mcp"], "single bin so `npx -y @oh-my-search/mcp` resolves it");
});

test("decoupling: core imports neither CLI nor MCP; CLI never imports MCP; MCP never imports CLI", () => {
	const scan = (pkg) => listFiles(path.join(ROOT, "packages", pkg)).flatMap((f) => importSpecifiers(f).map((s) => ({ f, s })));
	const bad = (entries, re) => entries.filter(({ s }) => re.test(s)).map(({ f, s }) => `${path.relative(ROOT, f)} -> ${s}`);
	const coreImports = scan("core");
	assert.deepEqual(bad(coreImports, /(^|\/)(cli|mcp)(\/|$)|@oh-my-search\/(cli|mcp)/), []);
	assert.deepEqual(bad(coreImports, /^(?!node:|\.\.?\/)/), [], "core only uses node: builtins and relative imports");
	assert.deepEqual(bad(scan("cli"), /(^|\/)mcp(\/|$)|@oh-my-search\/mcp/), []);
	assert.deepEqual(bad(scan("mcp"), /(^|\/)cli(\/|$)|@oh-my-search\/cli/), []);
	// Pi adapter goes through core only.
	const piImports = importSpecifiers(path.join(ROOT, "integrations/pi/oh-my-search.ts"));
	assert.deepEqual(piImports.filter((s) => /cli|mcp/.test(s)), []);
});

test("all entry points run straight from the checkout (no node_modules needed)", () => {
	const ver = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")).version;
	for (const rel of ["packages/cli/bin/oh-my-search.mjs", "packages/mcp/bin/oh-my-search-mcp.mjs"]) {
		const r = nodeRun(rel, ["--version"]);
		assert.equal(r.status, 0, `${rel}: ${r.stderr}`);
		assert.ok(`${r.stdout}${r.stderr}`.includes(ver), rel);
	}
	// The loaders resolve the sibling core package first (same revision as the checkout).
	for (const pkg of ["cli", "mcp"]) {
		const src = fs.readFileSync(path.join(ROOT, `packages/${pkg}/src/core.mjs`), "utf8");
		assert.match(src, /\.\.\/\.\.\/core\/src\/index\.mjs/);
		assert.match(src, /@oh-my-search\/core/);
	}
});

test("CLI does not ship an MCP server: `oh-my-search mcp` only points at the separate package", () => {
	const r = nodeRun("packages/cli/bin/oh-my-search.mjs", ["mcp"]);
	assert.equal(r.status, 2);
	assert.equal(r.stdout, "");
	assert.match(r.stderr, /oh-my-search-mcp/);
	assert.doesNotMatch(r.stderr, /@oh-my-search\/mcp/, "the npm scope is not published: never suggest npx @oh-my-search/mcp");
	const help = nodeRun("packages/cli/bin/oh-my-search.mjs", ["--help"]).stdout;
	assert.ok(help.trimEnd().split("\n").length <= 22);
	assert.match(help, /oms/);
	assert.match(help, /update/);
});

// ---------------------------------------------------------------------------
// Brand + legacy compatibility
// ---------------------------------------------------------------------------

test("config path: OMS_CONFIG > FREE_WEB_CONFIG > new dir > legacy dir > new default", () => {
	const xdg = fs.mkdtempSync(path.join(TMP, "xdg-"));
	const env = { XDG_CONFIG_HOME: xdg };
	const fresh = path.join(xdg, "oh-my-search", "config.json");
	const legacy = path.join(xdg, "free-web", "config.json");
	assert.equal(getConfigPath(env), fresh, "default is the new location");
	fs.mkdirSync(path.dirname(legacy), { recursive: true });
	fs.writeFileSync(legacy, "{}");
	assert.equal(getConfigPath(env), legacy, "existing legacy config keeps working");
	fs.mkdirSync(path.dirname(fresh), { recursive: true });
	fs.writeFileSync(fresh, "{}");
	assert.equal(getConfigPath(env), fresh, "new config wins once it exists");
	assert.equal(getConfigPath({ ...env, FREE_WEB_CONFIG: "/x/legacy.json" }), "/x/legacy.json");
	assert.equal(getConfigPath({ ...env, FREE_WEB_CONFIG: "/x/legacy.json", OMS_CONFIG: "/x/new.json" }), "/x/new.json");
});

test("cache dir and env vars: OMS_* first, FREE_WEB_* fallback, empty counts as unset", () => {
	assert.equal(getCacheDir({ XDG_CACHE_HOME: "/c" }), path.join("/c", "oh-my-search"));
	assert.equal(getCacheDir({ XDG_CACHE_HOME: "/c", FREE_WEB_CACHE_DIR: "/legacy" }), "/legacy");
	assert.equal(getCacheDir({ FREE_WEB_CACHE_DIR: "/legacy", OMS_CACHE_DIR: "/new" }), "/new");
	assert.equal(readEnv("NO_CACHE", { FREE_WEB_NO_CACHE: "1" }), "1");
	assert.equal(readEnv("NO_CACHE", { OMS_NO_CACHE: "0", FREE_WEB_NO_CACHE: "1" }), "0");
	assert.equal(readEnv("NO_CACHE", { OMS_NO_CACHE: " ", FREE_WEB_NO_CACHE: "1" }), "1");
	assert.equal(readEnv("NO_CACHE", {}), "");
});

test("legacy FREE_WEB_GITHUB_USE_GH_CLI and FREE_WEB_DEEPSEEK_API_KEY still work; OMS_* wins", () => {
	const saved = { ...process.env };
	try {
		process.env.OMS_CONFIG = path.join(TMP, "none.json");
		process.env.FREE_WEB_GITHUB_USE_GH_CLI = "1";
		process.env.FREE_WEB_DEEPSEEK_API_KEY = "legacy-key";
		let cfg = core.loadConfig();
		assert.equal(cfg.github.useGhCli, true);
		assert.equal(cfg.keys.deepseek, "legacy-key");
		assert.equal(cfg.deepseek.keySource, "explicit");
		process.env.OMS_GITHUB_USE_GH_CLI = "0";
		process.env.OMS_DEEPSEEK_API_KEY = "new-key";
		cfg = core.loadConfig();
		assert.equal(cfg.github.useGhCli, false);
		assert.equal(cfg.keys.deepseek, "new-key");
		assert.equal(cfg.clientName, "oh-my-search");
	} finally {
		for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
		Object.assign(process.env, saved);
	}
});

// ---------------------------------------------------------------------------
// MCP server
// ---------------------------------------------------------------------------

function mcpHarness(options = {}) {
	const sent = [];
	const server = createMcpServer({ version: "0.4.0", send: (m) => sent.push(m), allowPrivateNetwork: true, ...options }); // offline mocks: skip DNS checks
	const call = async (msg) => {
		const before = sent.length;
		await server.handleLine(JSON.stringify(msg));
		return sent.slice(before);
	};
	return { server, sent, call };
}

test("MCP: initialize, ping, tools/list, unknown method, parse error, empty lists", async () => {
	const { server, sent, call } = mcpHarness();
	const [init] = await call({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t", version: "1" } } });
	assert.equal(init.result.protocolVersion, "2025-03-26");
	assert.deepEqual(Object.keys(init.result.capabilities), ["tools"]);
	assert.equal(init.result.serverInfo.name, "oh-my-search");
	assert.equal(init.result.serverInfo.version, "0.4.0");
	const [future] = await call({ jsonrpc: "2.0", id: 2, method: "initialize", params: { protocolVersion: "2099-01-01" } });
	assert.equal(future.result.protocolVersion, "2025-06-18", "unknown version → latest supported");

	assert.deepEqual(await call({ jsonrpc: "2.0", method: "notifications/initialized" }), [], "notifications get no reply");
	assert.equal(server.initialized, true);
	assert.deepEqual((await call({ jsonrpc: "2.0", id: 3, method: "ping" }))[0].result, {});

	const [list] = await call({ jsonrpc: "2.0", id: 4, method: "tools/list" });
	const names = list.result.tools.map((t) => t.name);
	assert.deepEqual(names, ["web_search", "fetch_content"]);
	const fetchTool = list.result.tools[1];
	assert.equal(fetchTool.inputSchema.type, "object");
	for (const p of ["url", "urls", "offset", "objective", "maxChars", "mode", "provider"]) assert.ok(fetchTool.inputSchema.properties[p], p);
	assert.ok(!fetchTool.inputSchema.properties.provider.enum.includes("github"), "internal routes are not offered");
	assert.equal(fetchTool.annotations.readOnlyHint, true);
	const searchProps = list.result.tools[0].inputSchema.properties;
	for (const p of ["query", "queries", "numResults", "provider", "domainFilter", "recencyFilter", "includeContent"]) assert.ok(searchProps[p], p);

	assert.equal((await call({ jsonrpc: "2.0", id: 5, method: "nope/x" }))[0].error.code, -32601);
	await server.handleLine("{not json");
	assert.equal(sent.at(-1).error.code, -32700);
	assert.equal(sent.at(-1).id, null);
	assert.deepEqual((await call({ jsonrpc: "2.0", id: 6, method: "resources/list" }))[0].result, { resources: [] });
	assert.deepEqual((await call({ jsonrpc: "2.0", id: 7, method: "prompts/list" }))[0].result, { prompts: [] });
	assert.equal((await call({ jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "nope" } }))[0].error.code, -32602);
});

test("MCP: tools/call returns text content; bad input is a tool error, not a protocol error", async () => {
	const mock = installFetch([[/^https:\/\/raw\.githubusercontent\.com\/o\/r\/main\/README\.md$/, () => new Response("# Hello\n\nworld", { headers: { "content-type": "text/plain" } })]]);
	try {
		const { call } = mcpHarness();
		const [ok] = await call({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "fetch_content", arguments: { url: "https://github.com/o/r/blob/main/README.md" } } });
		assert.equal(ok.result.isError, false);
		assert.equal(ok.result.content[0].type, "text");
		assert.match(ok.result.content[0].text, /# Hello/);
		const [bad] = await call({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "fetch_content", arguments: {} } });
		assert.equal(bad.result.isError, true);
		assert.match(bad.result.content[0].text, /No URL provided/);
	} finally {
		mock.restore();
	}
});

test("MCP: notifications/cancelled aborts the running call and suppresses its response", async () => {
	let sawAbort = false;
	const slow = {
		name: "web_search",
		title: "slow",
		description: "",
		inputSchema: { type: "object", properties: {} },
		run: (_args, { signal }) =>
			new Promise((_resolve, reject) => {
				signal.addEventListener("abort", () => {
					sawAbort = true;
					reject(signal.reason);
				});
			}),
	};
	const { server, sent } = mcpHarness({ tools: [slow] });
	const pending = server.handleLine(JSON.stringify({ jsonrpc: "2.0", id: "req-1", method: "tools/call", params: { name: "web_search", arguments: {} } }));
	await new Promise((r) => setImmediate(r));
	await server.handleLine(JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: "req-1", reason: "user" } }));
	await pending;
	await server.idle();
	assert.equal(sawAbort, true);
	assert.equal(sent.filter((m) => m.id === "req-1").length, 0);
});

test("MCP: --tools filter", () => {
	assert.equal(resolveToolFilter(undefined), null);
	assert.deepEqual(resolveToolFilter("search"), ["web_search"]);
	assert.deepEqual(resolveToolFilter("fetch,search,fetch_content"), ["fetch_content", "web_search"]);
	assert.throws(() => resolveToolFilter("search,shell"), /Unknown tool "shell"/);
	const { server } = mcpHarness({ enabledTools: ["fetch_content"] });
	assert.deepEqual(server.tools().map((t) => t.name), ["fetch_content"]);
});

test("MCP stdio binary: NDJSON handshake end to end, stdout carries protocol only", async () => {
	const child = spawn(process.execPath, [path.join(ROOT, "packages/mcp/bin/oh-my-search-mcp.mjs"), "--tools", "search"], { env: CLEAN_ENV });
	let out = "";
	let err = "";
	child.stdout.on("data", (d) => (out += d));
	child.stderr.on("data", (d) => (err += d));
	const lines = [
		{ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } },
		{ jsonrpc: "2.0", method: "notifications/initialized" },
		{ jsonrpc: "2.0", id: 2, method: "tools/list" },
		{ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "web_search", arguments: {} } },
	];
	child.stdin.end(`${lines.map((l) => JSON.stringify(l)).join("\n")}\n`);
	const code = await new Promise((resolve) => child.on("close", resolve));
	assert.equal(code, 0, err);
	const msgs = out.trim().split("\n").map((l) => JSON.parse(l));
	assert.deepEqual(msgs.map((m) => m.id).sort(), [1, 2, 3]);
	assert.deepEqual(msgs.find((m) => m.id === 2).result.tools.map((t) => t.name), ["web_search"]);
	const callRes = msgs.find((m) => m.id === 3).result;
	assert.equal(callRes.isError, true, "missing query is reported as a tool error");
});

// ---------------------------------------------------------------------------
// Local BM25 objective
// ---------------------------------------------------------------------------

const TERMS_DOC = [
	"# Terms of Service",
	"## 1. Accounts",
	"You must keep your password secret. Accounts are personal.",
	"## 2. Refunds",
	"Refund requests are accepted within 14 days of purchase. After 14 days no refund is possible.",
	"## 3. Termination",
	"We may terminate accounts that violate these terms.",
	"## 4. 数据保留",
	"账户注销后，我们会在 30 天内删除你的个人数据，日志最多保留 90 天。",
	"## 5. 争议解决",
	"争议由合同签订地法院管辖。",
].join("\n\n");

test("BM25 tokenizer: Latin words + CJK unigrams/bigrams", () => {
	const t = tokenize("Refund policy 数据保留");
	assert.ok(t.includes("refund"));
	assert.ok(t.includes("数据"));
	assert.ok(t.includes("保留"));
});

test("BM25 objective picks the right section (English and Chinese) with breadcrumbs and offsets", () => {
	const en = extractByObjective(TERMS_DOC, "how many days do I have to get a refund?");
	assert.equal(en.applied, true);
	assert.match(en.content, /Refund requests are accepted within 14 days/);
	assert.doesNotMatch(en.content, /terminate accounts/);
	assert.match(en.content, /Terms of Service › 2\. Refunds \[offset \d+\]/);
	const zh = extractByObjective(TERMS_DOC, "注销账户后数据保留多久");
	assert.equal(zh.applied, true);
	assert.match(zh.content, /30 天内删除/);
	assert.doesNotMatch(zh.content, /法院管辖/);
	const none = extractByObjective(TERMS_DOC, "kubernetes autoscaling");
	assert.equal(none.applied, false);
	assert.ok(none.note);
});

test("fetchPage: objective on a GitHub/local page uses local BM25 and never replaces the cached full text", async () => {
	const mock = installFetch([[/raw\.githubusercontent\.com\/o\/r\/main\/TERMS\.md$/, () => new Response(TERMS_DOC, { headers: { "content-type": "text/plain" } })]]);
	const store = freshStore();
	try {
		const url = "https://github.com/o/r/blob/main/TERMS.md";
		const a = await core.fetchPage(url, { config: BASE_CONFIG, store, objective: "refund deadline days" });
		assert.equal(a.objectiveApplied, true);
		assert.equal(a.objectiveSource, "local-bm25");
		assert.equal(a.extraction, "excerpt");
		assert.match(a.content, /14 days/);
		assert.doesNotMatch(a.content, /法院/);
		const b = await core.fetchPage(url, { config: BASE_CONFIG, store });
		assert.equal(b.cached, true);
		assert.equal(b.content, TERMS_DOC, "full document still cached");
		const c = await core.fetchPage(url, { config: BASE_CONFIG, store, objective: "kubernetes autoscaling" });
		assert.equal(c.objectiveApplied, false);
		assert.ok(c.objectiveNote);
		assert.equal(c.content, TERMS_DOC, "no match → full text, honestly labeled");
		const d = await core.fetchPage(url, { config: BASE_CONFIG, store, objective: "refund", offset: 50 });
		assert.equal(d.objectiveApplied, false, "offset wins over objective");
		assert.equal(mock.count(/raw\.githubusercontent/), 1);
	} finally {
		mock.restore();
	}
});

// ---------------------------------------------------------------------------
// Ranking: recency buckets + host demotion
// ---------------------------------------------------------------------------

const daysAgo = (n) => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);

test("recency buckets: dated-in-window < undated < stale, stable inside a bucket", () => {
	const hits = [
		{ url: "https://a.com/old", publishedAt: daysAgo(400) },
		{ url: "https://b.com/undated" },
		{ url: "https://c.com/new1", publishedAt: daysAgo(1) },
		{ url: "https://d.com/upd", updatedAt: daysAgo(2) },
		{ url: "https://e.com/crawled", crawledAt: daysAgo(0) },
		{ url: "https://f.com/new2", publishedAt: daysAgo(3) },
	];
	assert.equal(recencyBucket(hits[4], daysAgo(7)), 1, "crawl time is not a publish date");
	const ranked = rankHits(hits, { recency: "week", useDefaultDemotions: false });
	assert.deepEqual(ranked.map((h) => h.url.split("/")[2]), ["c.com", "d.com", "f.com", "b.com", "e.com", "a.com"]);
	assert.equal(rankHits(hits, { useDefaultDemotions: false }), hits, "no recency, no lists → untouched");
});

test("host demotion: built-in content farms sink, config lists apply, explicit site targets are exempt", () => {
	const hits = [
		{ url: "https://blog.csdn.net/x/1" },
		{ url: "https://www.jb51.net/2" },
		{ url: "https://v2ex.com/t/3" },
		{ url: "https://github.com/o/r/issues/4" },
		{ url: "https://spam.example/5" },
	];
	const hostOrder = (list) => list.map((h) => new URL(h.url).hostname);
	assert.deepEqual(hostOrder(rankHits(hits, {})), ["v2ex.com", "github.com", "spam.example", "blog.csdn.net", "www.jb51.net"]);
	assert.deepEqual(hostOrder(rankHits(hits, { demoteHosts: ["spam.example"] })), ["v2ex.com", "github.com", "blog.csdn.net", "www.jb51.net", "spam.example"]);
	assert.deepEqual(hostOrder(rankHits(hits, { domains: ["csdn.net"] })), ["blog.csdn.net", "v2ex.com", "github.com", "spam.example", "www.jb51.net"]);
	assert.equal(hostOrder(rankHits(hits, { preferHosts: ["jb51.net"] }))[0], "www.jb51.net", "prefer overrides the built-in demotion");
	// Demotion and recency add up: a fresh content-farm post ranks with undated originals, after fresh originals.
	const mixed = [
		{ url: "https://blog.csdn.net/fresh", publishedAt: daysAgo(1) },
		{ url: "https://v2ex.com/undated" },
		{ url: "https://linux.do/fresh", publishedAt: daysAgo(1) },
	];
	assert.deepEqual(hostOrder(rankHits(mixed, { recency: "week" })), ["linux.do", "blog.csdn.net", "v2ex.com"]);
});

test("mergeMultiHits applies the rank pass before cutting to the limit", () => {
	const src = (provider, hits) => ({ provider, hits });
	const merged = mergeMultiHits(
		[
			src("a", [{ title: "farm", url: "https://blog.csdn.net/p", snippet: "" }, { title: "orig", url: "https://v2ex.com/t/1", snippet: "" }]),
			src("b", [{ title: "farm", url: "https://blog.csdn.net/p", snippet: "" }]),
		],
		1,
		{ rank: {} },
	);
	assert.equal(merged.length, 1);
	assert.equal(merged[0].url, "https://v2ex.com/t/1", "consensus does not save a demoted host");
});

// ---------------------------------------------------------------------------
// GitHub ETag revalidation
// ---------------------------------------------------------------------------

const RATE = () => ({ "x-ratelimit-remaining": "50", "x-ratelimit-reset": String(Math.floor(Date.now() / 1000) + 3600), "x-ratelimit-limit": "60" });
const ISSUE = { number: 7, title: "Bug", state: "open", user: { login: "u" }, body: "It breaks", comments: 0, created_at: "2026-11-01T00:00:00Z", updated_at: "2026-11-02T00:00:00Z", html_url: "https://github.com/o/r/issues/7" };

function etagRoutes(seen, extra = []) {
	return [
		...extra,
		[/\/repos\/o\/r\/issues\/7$/, (_u, init) => {
			seen.push(init.headers?.["if-none-match"] || null);
			if (init.headers?.["if-none-match"] === '"v1"') return new Response(null, { status: 304, headers: { etag: '"v1"', ...RATE() } });
			return jsonResponse(ISSUE, { headers: { etag: '"v1"', ...RATE() } });
		}],
	];
}

test("GitHub ETag: second fetch sends If-None-Match, reuses the 304 body, reports etagHits; public ETags persist", async () => {
	fs.rmSync(path.join(TMP, "github-state.json"), { force: true });
	const etagDir = fs.mkdtempSync(path.join(TMP, "etag-"));
	_setGithubEtagStore(createStore({ namespace: "github-etag", dir: etagDir }));
	const seen = [];
	const mock = installFetch(etagRoutes(seen));
	try {
		const url = "https://github.com/o/r/issues/7";
		const a = await core.fetchPage(url, { config: BASE_CONFIG, store: freshStore() });
		assert.equal(a.source, "github");
		assert.equal(a.etagHits, undefined);
		const b = await core.fetchPage(url, { config: BASE_CONFIG, store: freshStore() });
		assert.deepEqual(seen, [null, '"v1"']);
		assert.equal(b.etagHits, 1);
		assert.equal(b.apiCalls, 1, "a 304 is still an API call (anonymous 304s count against the limit)");
		assert.equal(b.content, a.content);
		assert.ok(fs.readdirSync(etagDir).some((f) => f.endsWith(".json")), "anonymous (public) ETag stored on disk");
	} finally {
		mock.restore();
		_setGithubEtagStore(null);
	}
});

test("GitHub ETag: token responses for repos not confirmed public stay in memory only", async () => {
	fs.rmSync(path.join(TMP, "github-state.json"), { force: true });
	const etagDir = fs.mkdtempSync(path.join(TMP, "etag-priv-"));
	_setGithubEtagStore(createStore({ namespace: "github-etag", dir: etagDir }));
	const seen = [];
	const mock = installFetch(
		etagRoutes(seen, [[/\/repos\/o\/r$/, () => jsonResponse({ private: true }, { headers: { etag: '"repo"', ...RATE() } })]]),
	);
	try {
		const config = { ...BASE_CONFIG, keys: { github: "tok" } };
		const a = await core.fetchPage("https://github.com/o/r/issues/7", { config, store: freshStore() });
		assert.equal(a.private, true);
		const b = await core.fetchPage("https://github.com/o/r/issues/7", { config, store: freshStore() });
		assert.equal(b.etagHits, 1, "memory ETag still revalidates");
		assert.deepEqual(fs.readdirSync(etagDir).filter((f) => f.endsWith(".json")), []);
		const authCall = mock.calls.find((c) => /issues\/7$/.test(c.url));
		assert.equal(authCall.init.headers.authorization, "Bearer tok");
	} finally {
		mock.restore();
		_setGithubEtagStore(null);
		fs.rmSync(path.join(TMP, "github-state.json"), { force: true });
	}
});

// ---------------------------------------------------------------------------
// HTML denoise
// ---------------------------------------------------------------------------

test("html denoise: chrome inside <article> is removed, admonitions and big blocks are kept", () => {
	const para = (n) => `<p>Body paragraph ${n}. ${"Real article text goes here. ".repeat(6)}</p>`;
	const html = `<html><head><title>T</title></head><body><article>
		<nav class="breadcrumb">Home › Docs › Page</nav>
		<div class="cookie-banner">We use cookies. Accept all?</div>
		<h1>Title</h1>${para(1)}
		<div class="share-buttons">Share on X · Share on Facebook</div>
		<aside class="note">Note: keep this admonition.</aside>
		<aside class="related">Related: other posts</aside>
		<div aria-hidden="true">decorative icon text</div>
		<div hidden>hidden promo</div>
		<div role="dialog">Subscribe to our newsletter!</div>
		<div id="toc">1. Intro 2. Usage</div>
		${para(2)}
		<div class="sidebar-wrapper">${"<p>Huge wrapper text that is really the article. </p>".repeat(80)}</div>
		<pre><code>Vec&lt;T&gt; &lt;script&gt;</code></pre>
	</article></body></html>`;
	const md = htmlToMarkdown(html, "https://example.com/p").content;
	for (const noise of ["Home › Docs", "use cookies", "Share on X", "Related: other posts", "decorative icon", "hidden promo", "newsletter", "1. Intro 2. Usage"]) {
		assert.ok(!md.includes(noise), `removed: ${noise}`);
	}
	for (const keep of ["Body paragraph 1", "Body paragraph 2", "keep this admonition", "Huge wrapper text", "Vec<T> <script>"]) {
		assert.ok(md.includes(keep), `kept: ${keep}`);
	}
	// Words that merely contain a noise token are not matched (class="tocsin", "shareholder").
	const keepClasses = stripNoiseElements('<div class="tocsin shareholder-report">Q3 results</div>');
	assert.match(keepClasses, /Q3 results/);
});

// ---------------------------------------------------------------------------
// update command
// ---------------------------------------------------------------------------

async function captureLog(fn) {
	const lines = [];
	const orig = { log: console.log, error: console.error };
	console.log = (...a) => lines.push(a.join(" "));
	console.error = (...a) => lines.push(a.join(" "));
	const exitBefore = process.exitCode;
	try {
		await fn();
		return { out: lines.join("\n"), exitCode: process.exitCode };
	} finally {
		Object.assign(console, orig);
		process.exitCode = exitBefore;
	}
}

test("update --check reports versions without running anything; update runs only when newer or forced", async () => {
	const runs = [];
	const run = (file, args) => {
		runs.push([file, ...args].join(" "));
		return 0;
	};
	const npm = { kind: "npm" };
	const git = { kind: "git", dir: "/src/oms" };

	const ver = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")).version;
	let r = await captureLog(() => cmdUpdate(["--check"], { checkLatest: async () => "9.9.9", install: npm, run }));
	assert.ok(r.out.includes(`oh-my-search ${ver}`));
	assert.match(r.out, /latest:\s+9\.9\.9/);
	assert.match(r.out, /oh-my-search update/);
	assert.deepEqual(runs, []);

	r = await captureLog(() => cmdUpdate([], { checkLatest: async () => ver, install: npm, run }));
	assert.match(r.out, /up to date/);
	assert.deepEqual(runs, []);

	await captureLog(() => cmdUpdate([], { checkLatest: async () => "9.9.9", install: git, run }));
	assert.deepEqual(runs, ["git -C /src/oms pull --ff-only"]);

	r = await captureLog(() => cmdUpdate([], { checkLatest: async () => { throw new Error("offline"); }, install: npm, run }));
	assert.equal(r.exitCode, 1);
	assert.equal(runs.length, 1, "unknown latest without --force does nothing");
	await captureLog(() => cmdUpdate(["--force"], { checkLatest: async () => { throw new Error("offline"); }, install: npm, run }));
	assert.match(runs[1], /npm i(nstall)? -g github:mameikagou\/oh-my-search/);
});

// ---------------------------------------------------------------------------
// Pi adapter (TypeScript; loaded with Node's built-in type stripping when available)
// ---------------------------------------------------------------------------

test("Pi adapter registers both tools from core", { skip: !process.features?.typescript }, async () => {
	const mod = await import(path.join(ROOT, "integrations/pi/oh-my-search.ts"));
	const tools = {};
	await mod.default({ registerTool: (t) => (tools[t.name] = t) });
	assert.deepEqual(Object.keys(tools), ["web_search", "fetch_content"]);
	assert.equal(tools.fetch_content.parameters, core.FETCH_CONTENT_TOOL.inputSchema, "schema comes from core");
	await assert.rejects(tools.fetch_content.execute("1", {}, undefined, () => {}), /No URL provided/);
});
