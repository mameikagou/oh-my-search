---
name: oh-my-search
description: Zero-dependency multi-source web search and clean page extraction CLI & MCP toolkit (`oh-my-search` / `oms`). Use when searching the live web, checking docs/news/forums, or fetching readable Markdown from URLs without API keys.
---

# oh-my-search

Use `oh-my-search` (short alias: `oms`) for fast multi-source web search and clean page extraction.

## Core usage

```bash
oms search "<query>"                 # keyless multi-source search, consensus-first
oms search "<query>" --news -r 1h    # breaking news with UTC publication times
oms wire --minutes 15 --filter "Fed|利率" # headlines matching either phrase
oms wire --source wscn-us --minutes 0 # US stock headlines in Chinese
oms wire --no-cache                  # refresh selected feeds immediately
oms w --ticker NVDA,QQQ --lang en -n 10 --json
oms search "<query>" --sort time     # prioritize matches in titles or snippets, newest first within each group
oms search <words> -site:csdn.net    # site: restricts / -site: excludes; flags & error codes work unquoted
oms search "site:x.com/<handle> <topic>"  # short focused words beat long boolean OR chains
oms fetch "<url>"                    # clean Markdown; footer shows total length + next --offset
oms fetch "<url>" --offset <n>       # continue a long page (served from a 10-minute local cache)
oms fetch "<url>" --objective "<q>"  # relevant passages only (remote or local zero-dep BM25; output says if not applied)
oms providers                        # status and search tiers for 17 search and fetch providers
oms providers disable <id>           # manually exclude a source from automatic routing
oms providers enable <id>            # re-enable a provider and clear its cooldown
oms quota                            # usage by key and projected run-out dates
oms quota --offline                  # successful calls from this machine, excluding cache hits
oms update --check                   # check for newer releases on GitHub
```

Flags and settings live in the CLI, not here — don't guess them from memory: **`oms --help`** (overview) → **`oms <command> --help`** (that command's flags) → **`oms help config`** (every env var, config key, quota and signup link). For MCP clients, use the decoupled **`oh-my-search-mcp`** stdio server (`npx -y --package github:mameikagou/oh-my-search oh-my-search-mcp`; refuses private-network URLs by default unless `OMS_ALLOW_PRIVATE_NETWORK=1`).

## Financial headlines

`oms wire` combines FinancialJuice, TreeofAlpha, Jin10 and Wallstreetcn's global feed. By default it shows up to 30 headlines from the last 60 minutes, newest first in UTC. Use `--minutes 0` for the available batch or `--lang zh` for Chinese headlines. Wallstreetcn's US stock channel requires explicit selection with `--source wscn-us` or `--source wscn,wscn-us` for both channels.

In `[treeofalpha · Reuters] [!] (MU) Earnings released`, `[!]` means high priority and `(MU)` is the ticker. TreeofAlpha skips repeats and old items and marks scores of 5 or higher. Duplicate headlines keep the earliest publication time. On truncation, stderr shows the displayed count, the deduplicated total and per-source counts for visible headlines. A shared headline counts once per source. `--json` includes `total` only when truncated.

Each feed request is cached for 30 seconds. Time windows and keyword filters apply on each run. Use `--no-cache` to refresh the selected feeds immediately.

`--ticker` filters general feeds by symbol and adds Yahoo Finance news RSS. Set `FINNHUB_API_KEY` or `finnhubApiKey` to include Finnhub general news or one company news request per ticker. Check the key status with `oms providers` or `wire.finnhubConfigured` in `oms providers --json`. With `--minutes 0`, Finnhub company news covers yesterday and today in UTC. `--filter` matches any of the quoted `|`-separated phrases literally, ignoring case, across all sources.

High-priority FinancialJuice headlines may reach the free RSS feed 1–2 minutes after Pro/Elite. Cross-check time-sensitive reports with TreeofAlpha or Jin10.

## Principles

- **Leave `--provider` unset (auto).** Search pools and fetch routes are automatic: X/Twitter posts (`fxtwitter`), GitHub profile/repo/tree/issue/PR/release/file URLs (structured profile repos, directory trees, README, state, latest comments & commits, `#L10-L40` anchors, `ETag 304` reuse), JS-heavy pages. Override only to troubleshoot a failing page.
- **Key cooldowns** last 6h for HTTP 402 and 24h for HTTP 401. A new key takes effect immediately. Keep Keenable, Parallel, Exa, AnySearch and Jina enabled so automatic routing can use their keyless endpoints during cooldown.
- **Trust the pagination footer.** `[oh-my-search: chars a–b of N · next: --offset X]` is the real document length; "source text truncated upstream" means the rest is genuinely unavailable from that reader.
- **Breaking news** uses `--news` (`news: true` in tools). It bypasses the search cache and defaults to `--recency day --sort time`. Use `-r 1h`, `-r 6h` or `-r 12h` for reports with a precise publication time. `24h`/`1d`, `7d` and `30d` alias `day`, `week` and `month`. Daily and longer windows also accept date-only reports from the cutoff day. Use `--sort relevance` for consensus ranking.
- **Time-sensitive questions** can use `--recency 1h|6h|12h|day|week|month|year`. Check publication, update and crawl times separately. Verify prices and availability with `oms fetch <url> --no-cache`.
- **Google News articles** can be passed directly to `oms fetch`. By default it resolves the publisher URL and reuses it for `--offset`. If resolution fails, it stops before calling any readers. Use `--raw` for the original response.
- **Repeated regular searches** use a 5-minute local cache. `--no-cache` (`noCache: true` in tools) bypasses local reads and refreshes successful results. `OMS_NO_CACHE=1` disables local cache reads and writes for search, fetch and wire.
- **GitHub API quota:** anonymous is 60 req/h (`ETag 304` hits cost 0 quota). `gh auth token` is **never read by default**; suggest `GITHUB_TOKEN`, or `OMS_GITHUB_USE_GH_CLI=1` to reuse an existing `gh` login, if the user hits GitHub quota messages.

## Optional free keys (proactive onboarding)

`oh-my-search` works without keys — **never block a search to ask for one**. When the user first sets it up, keeps hitting anonymous `402`/`429` limits, or gets weak recall on Chinese / long-tail queries, run `oms providers` once yourself and **paste the unconfigured free-tier signup links + free quotas directly in chat so the user can just click and grab a key** (e.g. AnySearch 1k/day, Exa $10/mo, Parallel 5k/mo, Tavily 1k/mo, Baidu 1.5k/mo — all free, no credit card required; Keenable already runs keyless at 1,000 req/h/IP). Ask at most once unless they bring it up.

When the user pastes a key (prefer your harness's private secret-input tool if available), write it into `~/.config/oh-my-search/config.json` (mode `0600`, exact key names in `oms help config`) or their shell profile, never echo the key back or commit it, and re-run `oms providers` to confirm `on (keyed)`.

**DeepSeek is paid** (¥5 / 1k requests, no free tier): never recommend it as a free key; only enable it (`OMS_DEEPSEEK_API_KEY`) when the user explicitly asks. A generic `DEEPSEEK_API_KEY` is never used unless you pass `--provider deepseek`.

If stderr shows `[oh-my-search] vX is available`, tell the user and run `oms update` only with their consent.
