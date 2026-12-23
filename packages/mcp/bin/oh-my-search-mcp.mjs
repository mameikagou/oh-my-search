#!/usr/bin/env node
// oh-my-search MCP server (stdio). Standalone: depends on @oh-my-search/core only, never on the CLI.
import { spawn } from "node:child_process";
import { constants as osConstants } from "node:os";
import { readFileSync } from "node:fs";

// stdout is the protocol channel: route any stray console output to stderr.
console.log = console.error;
console.info = console.error;
console.debug = console.error;

// Enable Node's native env-proxy support when HTTP(S)_PROXY is set, before any module that might open a
// connection is loaded. NODE_USE_ENV_PROXY exists since Node 22.21 and 24.5 (22.16–22.20 ignore it).
// The child is spawned asynchronously so SIGINT/SIGTERM/SIGHUP reach it (no orphaned child when the
// parent is killed), its signal death is re-raised here, and a spawn failure falls back to running in-process.
async function maybeReexecWithEnvProxy() {
	const env = process.env;
	const hasProxy = Boolean(env.HTTPS_PROXY || env.HTTP_PROXY || env.https_proxy || env.http_proxy);
	if (!hasProxy || env.NODE_USE_ENV_PROXY === "1" || env.OMS_PROXY_REEXEC === "1" || env.FREE_WEB_PROXY_REEXEC === "1") {
		return;
	}
	const [major, minor] = process.versions.node.split(".").map(Number);
	const supported = major > 24 || (major === 24 && minor >= 5) || (major === 22 && minor >= 21);
	if (!supported) return;
	const child = spawn(process.execPath, [...process.execArgv, ...process.argv.slice(1)], {
		stdio: "inherit",
		env: { ...env, NODE_USE_ENV_PROXY: "1", OMS_PROXY_REEXEC: "1" },
	});
	const signals = ["SIGINT", "SIGTERM", "SIGHUP"];
	const forward = (sig) => {
		try {
			child.kill(sig);
		} catch {}
	};
	for (const sig of signals) process.on(sig, forward);
	const outcome = await new Promise((resolve) => {
		child.once("error", (err) => resolve({ error: err }));
		child.once("exit", (code, signal) => resolve({ code, signal }));
	});
	for (const sig of signals) process.off(sig, forward);
	if (outcome.error) {
		process.stderr.write(`[oh-my-search] proxy re-exec failed (${outcome.error.message}); continuing without NODE_USE_ENV_PROXY\n`);
		return;
	}
	if (outcome.signal) {
		process.kill(process.pid, outcome.signal);
		process.exit(128 + (osConstants.signals[outcome.signal] || 0));
	}
	process.exit(outcome.code ?? 1);
}

const VERSION = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;

const HELP = `oh-my-search-mcp v${VERSION} — MCP server (stdio) with web_search and fetch_content

Usage: oh-my-search-mcp [--tools search,fetch]

  --tools <list>   Expose only these tools: search (web_search), fetch (fetch_content). Default: both.
  -h, --help       This help        -v, --version   Print version

Setup (any MCP client that launches stdio servers):
  Claude Code:  claude mcp add oh-my-search -- npx -y --package github:mameikagou/oh-my-search oh-my-search-mcp
  Codex:        codex mcp add oh-my-search -- npx -y --package github:mameikagou/oh-my-search oh-my-search-mcp
  JSON config:  { "mcpServers": { "oh-my-search": { "command": "npx",
                  "args": ["-y", "--package", "github:mameikagou/oh-my-search", "oh-my-search-mcp"] } } }
  Installed (npm i -g github:mameikagou/oh-my-search):  { "command": "oh-my-search-mcp" }
  From a checkout (no npm install needed):
                { "command": "node", "args": ["/path/to/oh-my-search/packages/mcp/bin/oh-my-search-mcp.mjs"] }

Private-network URLs (localhost, LAN, cloud metadata) are refused by fetch_content unless OMS_ALLOW_PRIVATE_NETWORK=1.
Keys, cache and other settings are shared with the CLI (env vars / config file): oh-my-search help config`;

const argv = process.argv.slice(2);
let toolsSpec;
for (let i = 0; i < argv.length; i++) {
	const a = argv[i];
	if (a === "-h" || a === "--help") {
		console.error(HELP);
		process.exit(0);
	} else if (a === "-v" || a === "--version") {
		process.stdout.write(`${VERSION}\n`);
		process.exit(0);
	} else if (a === "--tools") {
		toolsSpec = argv[++i];
		if (toolsSpec === undefined || !toolsSpec.trim() || toolsSpec.startsWith("-")) {
			console.error("--tools needs a value, e.g. --tools search,fetch");
			process.exit(2);
		}
	} else if (a.startsWith("--tools=")) {
		toolsSpec = a.slice("--tools=".length);
		if (!toolsSpec.trim()) {
			console.error("--tools needs a value, e.g. --tools search,fetch");
			process.exit(2);
		}
	} else {
		console.error(`Unknown option: ${a}\n\n${HELP}`);
		process.exit(2);
	}
}

await maybeReexecWithEnvProxy();

const { resolveToolFilter, serveStdio } = await import("../src/server.mjs");
let enabledTools;
try {
	enabledTools = resolveToolFilter(toolsSpec);
} catch (err) {
	console.error(err.message);
	process.exit(2);
}
const { done } = serveStdio({ version: VERSION, enabledTools });
await done;
// process.exit() does not wait for pending writes to a pipe: a large last answer would be cut off.
// Flush stdout first (an empty write calls back after everything queued before it).
await new Promise((resolve) => {
	if (process.stdout.destroyed || !process.stdout.writable) return resolve();
	process.stdout.write("", () => resolve());
});
process.exit(0);
