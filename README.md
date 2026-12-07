<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/logo-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="assets/logo-light.svg">
  <img alt="oh-my-search" src="assets/logo-dark.svg" width="420">
</picture>

<p>
  <strong>Zero-dependency multi-source web search &amp; clean page fetch for humans and AI agents.</strong><br>
  Decoupled <strong>CLI</strong>, <strong>Stdio MCP Server</strong>, <strong>Pi Extension</strong>, and <strong>ESM Core</strong> — works out of the box with no API keys.
</p>

<p>
  <a href="https://github.com/mameikagou/oh-my-search/blob/main/package.json"><img src="https://img.shields.io/badge/version-v0.4.0-2563eb?style=flat-square" alt="version"></a>
  <img src="https://img.shields.io/badge/node-%3E%3D20-059669?style=flat-square" alt="node >=20">
  <img src="https://img.shields.io/badge/dependencies-0-10b981?style=flat-square" alt="zero dependencies">
  <img src="https://img.shields.io/badge/providers-15-6366f1?style=flat-square" alt="15 providers">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-475569?style=flat-square" alt="MIT license"></a>
</p>

<p>
  <a href="README.zh-CN.md">简体中文</a>
  &nbsp;·&nbsp;
  <a href="#quick-start">Quick Start</a>
  &nbsp;·&nbsp;
  <a href="#mcp-server">MCP Server</a>
  &nbsp;·&nbsp;
  <a href="#packages">Packages</a>
  &nbsp;·&nbsp;
  <a href="#providers">Providers</a>
  &nbsp;·&nbsp;
  <a href="SKILL.md">SKILL.md</a>
</p>

</div>

> **Origin** — Google Antigravity's built-in search runs a small model to summarize results and never returns raw web content. Pairing a flagship model like Gemini 4 Neon with Antigravity's native search felt like **"Lü Bu riding a dog"** (*吕布骑狗* — a top-tier warrior crippled by an absurdly weak mount). So I wired together a handful of free search and extraction backends, and it ended up completely outclassing search-giant Google's own agent search. That's how **`oh-my-search`** was born.

---

## Architecture

<div align="center">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/architecture-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="assets/architecture-light.svg">
  <img alt="oh-my-search architecture" src="assets/architecture-dark.svg" width="840">
</picture>
</div>

## Why `oh-my-search`?

- **Zero dependencies, zero install friction** — pure Node.js (`>= 20`) ESM. Works straight from `git clone` with no `node_modules` required.
- **Cleanly decoupled surfaces** — [`@oh-my-search/core`](packages/core), [`@oh-my-search/cli`](packages/cli), and [`@oh-my-search/mcp`](packages/mcp) are isolated workspace packages. CLI never imports MCP code; MCP never drags in CLI chrome.
- **Multi-source consensus + vertical fast-paths** — races free general engines (`Exa`, `Keenable`, `Parallel`, `DDG`) with quorum merging, recency bucketing, and low-SNR host demotion; auto-routes `site:` queries directly to native APIs (`GitHub`, `Hacker News`, `arXiv`, `Wikipedia`, `V2EX`).
- **Agent-grade page fetching** — structured native reads for GitHub Issues/PRs/Releases/Blobs (with `#L10-L40` line slices & `ETag 304` zero-quota caching) and X/Twitter posts (`FxTwitter`), clean Markdown cascade (`local → keenable → parallel → jina`), honest `--offset` pagination from a 10-minute full-doc cache, and **local zero-dependency BM25 `--objective` extraction** on any page.
- **Shell-safe for coding agents** — searches with raw CLI flags (`--dangerously-skip-permissions`), error codes, and `-site:csdn.net` work unquoted without breaking option parsing.

---

## Quick Start

### Install

```bash
# Install globally directly from GitHub (gives you: oh-my-search, oms, oh-my-search-mcp, oms-mcp)
npm i -g github:mameikagou/oh-my-search

# Or clone and run directly with ZERO npm install
git clone https://github.com/mameikagou/oh-my-search.git
node oh-my-search/packages/cli/bin/oh-my-search.mjs search "Node.js 24 release notes"
```

### Everyday CLI (`oms` / `oh-my-search`)

```bash
# Multi-source keyless search (consensus-ranked)
oms search "Model Context Protocol stdio spec"

# site: vertical fast-path & -site: exclusion (flags & error codes need no quoting)
oms search site:github.com/pingdotgg/t3code usage limits
oms search --dangerously-skip-permissions claude code -site:csdn.net

# Time-sensitive queries with recency bucketing
oms search "Anthropic latest release" --recency week

# Clean Markdown fetch + honest pagination + local BM25 objective extraction
oms fetch "https://github.com/pingdotgg/t3code/pull/43026"
oms fetch "https://docs.python.org/3/library/asyncio.html" --objective "TaskGroup exception handling"
oms fetch "https://docs.python.org/3/library/asyncio.html" --offset 8000

# Inspect active providers, quotas, env vars, and check/apply updates
oms providers
oms quota            # each key's usage this period and the day it runs out
oms help config
oms update --check
```

> **Single source of truth for flags & config:** run `oms --help` → `oms <command> --help` → `oms help config`.

---

## MCP Server

`@oh-my-search/mcp` is a standalone, zero-dependency Stdio MCP server (`JSON-RPC 2.0` over NDJSON) exposing `web_search` and `fetch_content` with cancellation (`notifications/cancelled`) and optional `--tools search,fetch` filtering.

Private-network URLs (`localhost`, LAN, cloud metadata) are refused by `fetch_content` in MCP mode by default; set `OMS_ALLOW_PRIVATE_NETWORK=1` if you intentionally want MCP clients to read internal hosts.

Add it to **Claude Code**, **Cursor**, **Windsurf**, **Codex**, or any MCP client (after `npm i -g github:mameikagou/oh-my-search`):

```json
{
  "mcpServers": {
    "oh-my-search": {
      "command": "oh-my-search-mcp"
    }
  }
}
```

Or run zero-install via `npx` directly from GitHub:

```json
{
  "mcpServers": {
    "oh-my-search": {
      "command": "npx",
      "args": ["-y", "--package", "github:mameikagou/oh-my-search", "oh-my-search-mcp"]
    }
  }
}
```

Or point directly at a local clone:

```json
{
  "mcpServers": {
    "oh-my-search": {
      "command": "node",
      "args": ["/path/to/oh-my-search/packages/mcp/bin/oh-my-search-mcp.mjs"]
    }
  }
}
```

---

## AI Agent Integrations

- **Agent Skill (`SKILL.md`)** — symlink or copy this repo into `~/.agents/skills/oh-my-search` (or `~/.claude/skills/oh-my-search`). See [`SKILL.md`](SKILL.md).
- **Pi Coding Agent Extension** — symlink [`integrations/pi/oh-my-search.ts`](integrations/pi/oh-my-search.ts) into `~/.pi/agent/extensions/oh-my-search.ts` for native `web_search` & `fetch_content` tools.

---

## Packages

| Package | Path | Entrypoint / Bin | Responsibility |
| --- | --- | --- | --- |
| `@oh-my-search/core` | [`packages/core`](packages/core) | ESM API (`search`, `fetchPage`, `runWebSearch`, `runFetchContent`) | Search routing, quorum merge, BM25 `--objective`, cache, ETag, 16 providers. Zero CLI, zero MCP. |
| `@oh-my-search/cli` | [`packages/cli`](packages/cli) | `oh-my-search`, `oms` | Argument parser, two-level `--help`, terminal formatting, `update [--check]`. Zero MCP imports. |
| `@oh-my-search/mcp` | [`packages/mcp`](packages/mcp) | `oh-my-search-mcp` (root also links `oms-mcp`) | Standalone Stdio MCP server (`web_search`, `fetch_content`). Zero CLI imports. |
| Pi Extension | [`integrations/pi`](integrations/pi) | `oh-my-search.ts` | Native Pi agent tool adapter over core. |

---

## Providers

Run `oms providers` or `oms help config` for live status, exact env vars, config keys, and free-tier signup links.

| Category | Providers | Notes |
| --- | --- | --- |
| **Zero-Key General Pool** | `keenable`, `exa` (anon), `parallel` (MCP), `anysearch` (anon), `ddg` | Enabled out of the box, parallel fan-out + consensus merge |
| **Zero-Key Vertical Fast-Path** | `github`, `hn` (Algolia), `arxiv`, `wikipedia`, `v2ex`, `fxtwitter` | Auto-routed on matching `site:` or URL; GitHub supports `ETag 304` + optional `GITHUB_TOKEN` / `OMS_GITHUB_USE_GH_CLI=1` |
| **Zero-Key Fetch Cascade** | `local`, `keenable`, `parallel`, `anysearch`, `jina` | Clean Markdown extraction + GBK/GB18030 decoding + anti-bot fallback |
| **Optional Free-Tier BYOK** | `anysearch` (1k/day), `exa` (API key), `tavily`, `parallel` (REST), `baidu` | Optional free keys lift anonymous caps and boost recall |
| **Self-Hosted / Paid Opt-In** | `searxng`, `deepseek` | `searxng` via `SEARXNG_ENDPOINT`; `deepseek` (paid ¥5/1k) stays opt-in only |

Sources with a small monthly quota or a per-call price (`tavily`, `baidu`, `deepseek`) are a **second tier**: they are asked only when the other sources return fewer than 5 results or fewer than 2 of them answer (about 1 in 4 searches, roughly 2 s extra). With fewer than two other usable sources they run with the first tier. Set `"fallbackProviders": []` in the config file to always ask them, or list the ids you want held back. An identical search within 5 minutes is answered from a local cache (`--no-cache` / `noCache: true` to search again).

---

## License

[MIT](LICENSE)
