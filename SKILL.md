---
name: oh-my-search
description: Zero-dependency multi-source web search and clean page extraction CLI & MCP toolkit (`oh-my-search` / `oms`). Use when searching the live web, checking docs/news/forums, or fetching readable Markdown from URLs without API keys.
---

# oh-my-search

Use `oh-my-search` (short alias: `oms`) for fast multi-source web search and clean page extraction.

## Core usage

```bash
oms search "<query>"                 # keyless multi-source search, consensus-first
oms search <words> -site:csdn.net    # site: restricts / -site: excludes; flags & error codes work unquoted
oms search "site:x.com/<handle> <topic>"  # short focused words beat long boolean OR chains
oms fetch "<url>"                    # clean Markdown; footer shows total length + next --offset
oms fetch "<url>" --offset <n>       # continue a long page (served from a 10-minute local cache)
oms fetch "<url>" --objective "<q>"  # relevant passages only (remote or local zero-dep BM25; output says if not applied)
oms providers                        # active providers, quotas, env var names, signup links
oms providers disable <id>           # stop retrying an out-of-credit / invalid-key provider
oms providers enable <id>            # re-enable a provider and clear its cooldown
oms quota                            # each key's usage this period + projected run-out day
oms update --check                   # check for newer releases on GitHub
```

Flags and settings live in the CLI, not here — don't guess them from memory: **`oms --help`** (overview) → **`oms <command> --help`** (that command's flags) → **`oms help config`** (every env var, config key, quota and signup link). For MCP clients, use the decoupled **`oh-my-search-mcp`** stdio server (`npx -y --package github:mameikagou/oh-my-search oh-my-search-mcp`; refuses private-network URLs by default unless `OMS_ALLOW_PRIVATE_NETWORK=1`).

## Principles

- **Leave `--provider` unset (auto).** Search pools and fetch routes are automatic: X/Twitter posts (`fxtwitter`), GitHub profile/repo/issue/PR/release/file URLs (structured profile repos, README, state, latest comments & commits, `#L10-L40` anchors, `ETag 304` reuse), JS-heavy pages. Override only to troubleshoot a failing page.
- **Out-of-credit or invalid-key providers:** HTTP 402 cools down automatically for 6h and HTTP 401 for 24h (lifted immediately when a new key is set). When a provider repeatedly fails with HTTP 402 / quota exhausted / invalid key, proactively run `oms providers disable <id>` and tell the user to run `oms providers enable <id>` after refilling credits or rotating the key.
- **Trust the pagination footer.** `[oh-my-search: chars a–b of N · next: --offset X]` is the real document length; "source text truncated upstream" means the rest is genuinely unavailable from that reader.
- **Time-sensitive questions:** add `--recency day|week|month` (buckets in-window dates first) and check dates shown next to each hit (`published`, `updated …`, or `crawled …` = when the engine last saw it). Prices, flash sales and stock change by the minute: a snippet is only a crawler snapshot — verify on the target page with `oms fetch <url> --no-cache` before concluding.
- **Repeated searches:** an identical search within 5 minutes is answered from a local cache (header says `Cached`); pass `--no-cache` (`noCache: true` in tools) only when you need fresh results.
- **GitHub API quota:** anonymous is 60 req/h (`ETag 304` hits cost 0 quota). `gh auth token` is **never read by default**; suggest `GITHUB_TOKEN`, or `OMS_GITHUB_USE_GH_CLI=1` to reuse an existing `gh` login, if the user hits GitHub quota messages.

## Optional free keys (proactive onboarding)

`oh-my-search` works without keys — **never block a search to ask for one**. When the user first sets it up, keeps hitting anonymous `402`/`429` limits, or gets weak recall on Chinese / long-tail queries, run `oms providers` once yourself and **paste the unconfigured free-tier signup links + free quotas directly in chat so the user can just click and grab a key** (e.g. Keenable 100k/mo, AnySearch 1k/day, Exa $10/mo, Parallel 5k/mo, Tavily 1k/mo, Baidu 1.5k/mo — all free, no credit card required). Ask at most once unless they bring it up.

When the user pastes a key (prefer your harness's private secret-input tool if available), write it into `~/.config/oh-my-search/config.json` (mode `0600`, exact key names in `oms help config`) or their shell profile, never echo the key back or commit it, and re-run `oms providers` to confirm `on (keyed)`.

**DeepSeek is paid** (¥5 / 1k requests, no free tier): never recommend it as a free key; only enable it (`OMS_DEEPSEEK_API_KEY`) when the user explicitly asks. A generic `DEEPSEEK_API_KEY` is never used unless you pass `--provider deepseek`.

If stderr shows `[oh-my-search] vX is available`, tell the user and run `oms update` only with their consent.
