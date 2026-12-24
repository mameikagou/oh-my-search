// oh-my-search command line. Frontend only: argument parsing, terminal formatting, help, update.
// Everything else comes from @oh-my-search/core (resolved by ./core.mjs). No MCP code here.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { FETCH_SPEC, parseArgs, PROVIDERS_SPEC, QUOTA_SPEC, SEARCH_SPEC, UPDATE_SPEC, WIRE_SPEC } from "./cli-args.mjs";
import core from "./core.mjs";
import {
	compareVersions,
	detectInstall,
	isUpdateCheckDisabled,
	maybeScheduleUpdateCheck,
	runUpdateCheck,
	updateCommandFor,
	updateNotice,
} from "./update-check.mjs";

const {
	clampText,
	fetchPage,
	formatDateTag,
	formatPageFooter,
	getConfigPath,
	getProviderStatuses,
	getQuotaReport,
	loadConfig,
	PROVIDER_CATALOG,
	resolveProviderList,
	search,
	updateDisabledProviders,
	wire,
} = core;

const CLI_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const CLI_VERSION = JSON.parse(fs.readFileSync(path.join(CLI_DIR, "package.json"), "utf8")).version;
const KNOWN_CLI_NAMES = new Set(["oh-my-search", "oms"]);

/**
 * Command name shown in help and hints: OMS_CLI_NAME (wrappers such as `web` set it) >
 * the invoked bin name when it is one of ours (`oms` / `oh-my-search`) > "oh-my-search".
 */
export function resolveCliName(env = process.env, argv1 = process.argv[1]) {
	const override = String(env.OMS_CLI_NAME || "").trim();
	if (/^[A-Za-z0-9._-]{1,32}$/.test(override)) return override;
	const base = path.basename(String(argv1 || "")).replace(/\.(?:mjs|cjs|js)$/, "");
	return KNOWN_CLI_NAMES.has(base) ? base : "oh-my-search";
}

const NAME = resolveCliName();
const PROVIDER_WIDTH = Math.max(...PROVIDER_CATALOG.map(({ id }) => id.length));
const KEY_COOLDOWN_HINT = "During key cooldown, Keenable, Parallel, Exa, AnySearch and Jina use keyless access. Leave them enabled.";
const HELP_FOOTER = `More: ${NAME} <command> --help · ${NAME} help config`;

export function printMainHelp() {
	console.log(`${NAME} v${CLI_VERSION} (alias: oms) — zero-dependency multi-source web search & clean page fetch

Commands:
  search <query...>              multi-source search, consensus first            (alias: s)
  wire [options]                 financial headlines in English and Chinese      (alias: w)
  fetch <url>                    clean Markdown with honest pagination            (alias: f)
  providers [disable|enable id]  source status, quotas and preferences           (alias: status)
  quota [--offline]              usage of each key vs its free tier, run-out date
  update [--check]               check for / install a newer version
  help config                    environment variables, config file, optional keys

Examples:
  ${NAME} wire --minutes 15 --filter "Fed|利率"
  ${NAME} search "central bank" --news -r 1h
  ${NAME} search "vite hmr broken" -site:csdn.net --recency month
  ${NAME} fetch <url> --objective "refund policy"   # only the relevant passages
  ${NAME} providers disable <id>                    # manually exclude a source from auto routing

Leave --provider unset: auto already routes X posts, GitHub profile/repo/tree/issue/PR/release/file URLs and JS-heavy pages.
${KEY_COOLDOWN_HINT}
MCP server: oh-my-search-mcp (installed alongside), or npx -y --package github:mameikagou/oh-my-search oh-my-search-mcp
${HELP_FOOTER}`);
}

function printSearchHelp() {
	console.log(`${NAME} search <query...> [options]

  -n, --num <1-20>         Max results (default 5–10 by pool size)
  --domain <d1,d2>         Only these domains (inline site:example.com also works)
  --exclude-domain <d,..>  Drop these domains (inline -site:example.com also works)
  --news                   Search recent news without caching (default day, --sort time)
  -r, --recency <window>   ${core.RECENCY_VALUES.join(" | ")}
                           24h/1d, 7d and 30d alias day, week and month. Hourly news requires an exact publication time.
  --sort <order>           ${core.SORT_VALUES.join(" | ")} (time prioritizes query matches, then newest first)
  --max-snippet <chars>    Snippet length (default 600)
  --no-cache               Search again now instead of reusing the same query's results from the last 5 min
  --json                   Machine-readable output
  -p, --provider <spec>    auto (default) | free | dual | comma list, e.g. keenable,exa,hn,github
                           (see \`${NAME} providers\`; paid ones such as deepseek only when named or authorized)

Unknown -x/--xxx words are searched literally (e.g. --dangerously-skip-permissions); words after -- always are.
\`mkdir -p\` and \`grep -r foo\` stay query text. Unsupported windows like \`-r 3h\` and misnamed flags like \`--limit 8\` give a usage error.
Set OMS_DEBUG=1 to print per-source timings to stderr.

Examples:
  ${NAME} search "rust async cancel" site:github.com
  ${NAME} search "central bank" --news -r 6h --sort relevance
  ${NAME} search 回滚 公告 --recency week -n 8
  ${NAME} search "ERR_PNPM_PEER_DEP_ISSUES" -site:csdn.net --json`);
}

function printWireHelp() {
	console.log(`${NAME} wire [options]   (alias: w)

Read financial headlines newest first in UTC. [!] marks high priority. Tickers appear as (MU) before the title.

  --minutes <N>            Last N minutes (default 60, 0 keeps the full batch)
  --lang <en|zh|all>       Filter headlines by language (default all)
  --ticker <SYM1,SYM2>     Match symbols in general feeds and include ticker-specific news
  --filter "A|B"           Match any literal phrase, case-insensitive, across all headlines
  --source <s1,s2>         Select financialjuice, treeofalpha, jin10, wscn, wscn-us, yahoo or finnhub
  -n, --num <1-100>        Maximum headlines (default 30). Truncated results show counts on stderr.
  --no-cache               Refresh the selected feeds now, skipping the 30-second cache
  --json                   Hits, errors, warnings and the total when truncated

Use --source wscn-us for Wallstreetcn's US stock feed in Chinese. Only explicit selections include it.
Yahoo Finance RSS requires --ticker. Check Finnhub key configuration with ${NAME} providers.

Examples:
  ${NAME} wire --minutes 15 --filter "Fed|利率"
  ${NAME} w --ticker NVDA,QQQ --lang en -n 10 --json`);
}

function printFetchHelp() {
	console.log(`${NAME} fetch <url> [options]

  --max-chars <n>          Window size, 500–40000 (default 12000)
  --offset <n>             Continue reading at char n (the footer prints the next offset)
  --objective <goal>       Only the passages relevant to the goal (output says when not applied)
  --no-cache               Live page now: skip + refresh the 10-min local cache, ask readers to skip theirs
  --raw                    Local fetch without HTML→Markdown cleanup
  --json                   Machine-readable output (content + totalChars/offset/nextOffset/hasMore)
  -p, --provider <mode>    Troubleshooting only: auto (default) | local | keenable | parallel | anysearch | jina | tavily | deepseek

auto routes X/Twitter posts and GitHub profile/repo/tree/issue/PR/release/file URLs (#L10-L40 anchors) by itself.

Examples:
  ${NAME} fetch https://github.com/owner/repo/blob/main/src/index.ts#L10-L60
  ${NAME} fetch https://example.com/terms --objective "refund policy"
  ${NAME} fetch https://example.com/long-post --offset 12000`);
}

function printProvidersHelp() {
	console.log(`${NAME} providers [--json]                  (alias: status)
${NAME} providers disable <id...> [--json]
${NAME} providers enable <id...> [--json]

Lists every source with its status (on / on-demand / fallback / off / disabled / cooldown), whether
it is in the default search pool, search/fetch capability, env var, free quota and signup page.
Paid sources are marked. The separate wire section shows whether a Finnhub key is configured.

Disabling a source saves it to \`disabledProviders\` in ${getConfigPath()} (preserving existing keys,
mode 0600) so auto search, vertical routing, and fetch skip it. \`enable\` re-enables it and clears
any active cooldown. Explicit \`-p <id>\` still tries a disabled source with a note.

${KEY_COOLDOWN_HINT}

Configure keys: ${NAME} help config`);
}

function printQuotaHelp() {
	console.log(`${NAME} quota [--offline] [--json]

Usage of each configured key in its free-tier period (UTC day or calendar month), the average per day,
and the day the quota runs out at that rate ("collecting" until 2 days of history exist).
Counts come from a local ledger of successful calls on this machine; providers that report usage
themselves (tavily, keenable, deepseek balance, GitHub rate limit) are also asked unless --offline,
and their numbers win for the run-out date.`);
}

function printUpdateHelp() {
	console.log(`${NAME} update [--check] [--force]

  --check    Only ask GitHub for the latest version and print it next to yours (no changes)
  --force    Run the update command even when no newer version is known

Without flags: when a newer version exists, runs \`git pull --ff-only\` for a git checkout
or \`npm i -g github:mameikagou/oh-my-search\` otherwise. Nothing ever updates on its own;
the daily hint is read-only (silence it with OMS_NO_UPDATE_CHECK=1).`);
}

function printConfigHelp() {
	const lines = [
		`${NAME} configuration (all optional; ${NAME} works with no keys)`,
		``,
		`Config file: ${getConfigPath()}  (override path with OMS_CONFIG)`,
		`  JSON object of the config keys below, e.g. { "parallelApiKey": "..." }. Env vars win over the file.`,
		``,
		`Provider keys (env var / config key — quota — signup):`,
	];
	for (const p of PROVIDER_CATALOG) {
		if (!p.envVar && !p.configKey) continue;
		const keys = [p.envVar, p.configKey].filter(Boolean).join(" / ");
		lines.push(`  ${p.id.padEnd(PROVIDER_WIDTH)} ${keys}`);
		lines.push(`${" ".repeat(PROVIDER_WIDTH + 3)}${p.freeQuota}${p.signupUrl ? ` — ${p.signupUrl}` : ""}`);
	}
	lines.push(
		`  deepseek: a generic DEEPSEEK_API_KEY is only used with an explicit --provider deepseek (never by auto).`,
		`  github: GH_TOKEN also works.`,
		`  finnhub: FINNHUB_API_KEY / finnhubApiKey enables general and company news in wire only.`,
		``,
		`Behavior:`,
		`  OMS_GITHUB_USE_GH_CLI=1   reuse \`gh auth token\` (config: githubUseGhCli). Default OFF: gh credentials are never read.`,
		`  OMS_NO_CACHE=1            disable local page (10 min), search (5 min) and wire (30 s) cache reads and writes`,
		`  OMS_ALLOW_PRIVATE_NETWORK=1  let the MCP server fetch localhost/LAN/metadata URLs (refused by default; the CLI always may)`,
		`  OMS_CACHE_DIR=<dir>       cache/state location (default $XDG_CACHE_HOME/oh-my-search)`,
		`  OMS_NO_UPDATE_CHECK=1     no daily "new version available" hint (read-only, never auto-updates)`,
		`  config "rank": { "demoteHosts": [...], "preferHosts": [...] }   tune search ranking by host`,
		`  config "disabledProviders": []   skip listed sources in auto search/fetch (manage via \`${NAME} providers disable|enable <id>\`)`,
		`  config "fallbackProviders": ["tavily", ...]   second tier, asked only when the others return < 5 results or < 2 answer (default tavily, baidu, deepseek; [] = always ask)`,
		`  SEARXNG_TOKEN, SEARXNG_BASIC_USERNAME/PASSWORD   auth for a self-hosted SearXNG endpoint`,
		`  HTTPS_PROXY / HTTP_PROXY  honored automatically (Node ≥ 22.16)`,
		`  Legacy FREE_WEB_* variables and ~/.config/free-web/config.json are still read (OMS_* wins).`,
		``,
		`Out of credits / invalid key: HTTP 402 cools the key down for 6h and HTTP 401 for 24h. Rotating the key lifts its cooldown immediately.`,
		KEY_COOLDOWN_HINT,
		``,
		`Helping a user add a free key: run \`${NAME} providers\` and share the clickable signup URLs and`,
		`free quotas from "Optional free-tier API keys" directly in chat so the user can click to grab one,`,
		`then save it to the config file above (chmod 600) or export the env var. Never echo keys back.`,
		`Paid sources (deepseek) bill per request — never pitch them as free; only enable when asked.`,
	);
	console.log(lines.join("\n"));
}

const HELP_BY_TOPIC = {
	search: printSearchHelp,
	s: printSearchHelp,
	wire: printWireHelp,
	w: printWireHelp,
	fetch: printFetchHelp,
	f: printFetchHelp,
	providers: printProvidersHelp,
	status: printProvidersHelp,
	quota: printQuotaHelp,
	update: printUpdateHelp,
	config: printConfigHelp,
	env: printConfigHelp,
};

class UsageError extends Error {}

function usageError(message) {
	throw new UsageError(message);
}

function formatAge(ms) {
	const seconds = Math.max(0, Math.round(ms / 1000));
	return seconds < 60 ? `${seconds}s` : `${Math.round(seconds / 60)}m`;
}

function formatSearchMarkdown(result, maxSnippet) {
	const providerLabel = result.providers.join("+");
	const lines = [`# Search (${providerLabel}): ${result.query}`, ""];
	if (result.excludeDomains?.length) {
		lines.splice(1, 0, `Excluded: ${result.excludeDomains.join(", ")}`);
	}
	if (result.cached) {
		lines.splice(1, 0, `Cached: ${formatAge(result.cacheAgeMs)} ago (--no-cache for fresh results)`);
	}
	if (!result.hits.length) {
		lines.push("(no results)");
		return lines.join("\n");
	}
	result.hits.forEach((h, idx) => {
		const title = String(h.title || h.url || "").replace(/\s+/g, " ").trim();
		const snip = String(h.snippet || "").replace(/\s+/g, " ").trim().slice(0, maxSnippet);
		const tag = Array.isArray(h.sources) && h.sources.length ? `[${h.sources.join("+")}] ` : "";
		lines.push(`${idx + 1}. ${tag}**${title}**${formatDateTag(h)}`);
		lines.push(`   URL: ${h.url}`);
		if (snip) lines.push(`   ${snip}`);
		lines.push("");
	});
	return clampText(lines.join("\n"), 14000);
}

function isTruthyEnv(v) {
	return /^(1|true|yes|on)$/i.test(String(v || "").trim());
}

export function formatTimings(timings) {
	return timings
		.map((t) => `${t.name} ${(t.ms / 1000).toFixed(1)}s ${t.status}${t.hits ? `(${t.hits})` : ""}`)
		.join(", ");
}

function splitList(value) {
	return value
		? String(value).split(",").map((s) => s.trim()).filter(Boolean)
		: undefined;
}

async function cmdSearch(argv) {
	const parsed = parseArgs(argv, SEARCH_SPEC, {
		accept: {
			"--provider": (v) => {
				try {
					return Boolean(resolveProviderList(v, loadConfig()));
				} catch {
					return false;
				}
			},
		},
	});
	if (parsed.error) usageError(parsed.error);
	const { flags, pos } = parsed;
	if (parsed.help || pos.length === 0) {
		printSearchHelp();
		if (!parsed.help) process.exitCode = 2;
		return;
	}
	for (const n of parsed.notices) console.error(`[note] ${n}`);

	const query = pos.join(" ").trim();
	let num;
	if (flags["--num"] !== undefined) {
		const rawNum = flags["--num"];
		const parsedNum = Number(rawNum);
		if (!Number.isInteger(parsedNum) || parsedNum < 1 || parsedNum > 20) {
			usageError(`Invalid --num "${rawNum}" (use 1–20)`);
		}
		num = parsedNum;
	}
	const maxSnippet = Math.max(100, Math.min(2000, Number(flags["--max-snippet"] ?? 600) || 600));
	let recency;
	if (flags["--recency"] !== undefined) {
		try {
			recency = core.normalizeRecency(flags["--recency"]);
		} catch {
			usageError(`Invalid --recency "${flags["--recency"].toLowerCase()}" (use ${core.RECENCY_VALUES.join(", ")})`);
		}
	}
	const sort = flags["--sort"]?.toLowerCase();
	if (sort && !core.SORT_VALUES.includes(sort)) usageError(`Invalid --sort "${sort}" (use ${core.SORT_VALUES.join(", ")})`);

	let result;
	try {
		result = await search(query, {
			provider: flags["--provider"] || "auto",
			num,
			domains: splitList(flags["--domain"]),
			excludeDomains: splitList(flags["--exclude-domain"]),
			recency,
			news: Boolean(flags["--news"]),
			sort,
			maxSnippet,
			noCache: Boolean(flags["--no-cache"]),
		});
	} catch (err) {
		if (err?.code === "OMS_EMPTY_QUERY") usageError(err.message);
		throw err;
	}

	if (!flags["--json"]) {
		if (result.errors.length) console.error(`[warn] partial fallback (${result.errors.join(" | ")})`);
		if (result.skipped?.length) console.error(`[warn] skipped ${result.skipped.join("; ")}`);
		for (const n of result.notes || []) console.error(`[note] ${n}`);
		if (isTruthyEnv(process.env.OMS_DEBUG) && result.timings?.length) {
			console.error(`[debug] timings: ${formatTimings(result.timings)}`);
		}
	}
	if (flags["--json"]) {
		console.log(JSON.stringify(result, null, 2));
		return;
	}
	console.log(formatSearchMarkdown(result, maxSnippet));
}

async function cmdWire(argv) {
	const { flags, pos, help, error } = parseArgs(argv, WIRE_SPEC);
	if (error) usageError(error);
	if (help) return printWireHelp();
	if (pos.length) usageError("wire takes options only. Use --filter for keywords.");
	const minutes = Number(flags["--minutes"] ?? 60);
	let result;
	try {
		result = await wire({
			minutes,
			lang: flags["--lang"], ticker: flags["--ticker"], filter: flags["--filter"], source: flags["--source"],
			num: flags["--num"] === undefined ? undefined : Number(flags["--num"]),
			noCache: Boolean(flags["--no-cache"]),
		});
	} catch (err) {
		if (err instanceof RangeError) usageError(err.message);
		throw err;
	}
	if (flags["--json"]) return console.log(JSON.stringify(result, null, 2));
	const lines = result.hits.map((hit) => {
		const time = hit.publishedAt.slice(0, 19).replace("T", " ");
		const source = hit.sources.join("+") + (hit.origin ? ` · ${hit.origin}` : "");
		const ticker = hit.ticker ? `(${hit.ticker}) ` : "";
		return `${time}Z [${source}] ${hit.important ? "[!] " : ""}${ticker}${hit.title}${hit.url ? `\n  ${hit.url}` : ""}`;
	});
	console.log(lines.join("\n") || (minutes ? `(no results within ${minutes}m; try --minutes 0)` : "(no results)"));
	if (result.total) {
		const counts = {};
		for (const source of result.hits.flatMap((hit) => hit.sources)) counts[source] = (counts[source] || 0) + 1;
		const summary = Object.entries(counts).map(([name, count]) => `${name}=${count}`).join(", ");
		console.error(`[info] showing ${lines.length}/${result.total} (${summary})`);
	}
	const warnings = [...(result.warnings || []), ...result.errors];
	if (warnings.length) console.error(`[warn] ${warnings.join(" | ")}`);
}

async function cmdFetch(argv) {
	const parsed = parseArgs(argv, FETCH_SPEC);
	if (parsed.error) usageError(parsed.error);
	const { flags, pos } = parsed;
	if (parsed.help || pos.length === 0) {
		printFetchHelp();
		if (!parsed.help) process.exitCode = 2;
		return;
	}
	if (pos.length > 1) usageError(`fetch takes one URL (got ${pos.length}: ${pos.join(" ")})`);

	const url = pos[0];
	const rawMaxChars = flags["--max-chars"] !== undefined ? Number(flags["--max-chars"]) : NaN;
	const maxChars = Math.max(500, Math.min(40000, Number.isFinite(rawMaxChars) ? rawMaxChars : 12000));
	const res = await fetchPage(url, {
		provider: flags["--provider"] || "auto",
		maxChars,
		offset: flags["--offset"] ? Number(flags["--offset"]) : 0,
		objective: flags["--objective"],
		raw: Boolean(flags["--raw"]),
		noCache: Boolean(flags["--no-cache"]),
	});

	if (flags["--json"]) {
		console.log(JSON.stringify(res, null, 2));
		return;
	}
	if (res.fallbacks.length) {
		console.error(`[info] fetch fallback -> ${res.source} (${res.fallbacks.join(" | ")})`);
	}
	const header = [`# ${res.title}`, `URL: ${res.finalUrl}`, `Source: ${res.source}${res.cached ? " (cached)" : ""}`];
	if (res.publishedAt) header.push(`Published: ${res.publishedAt}`);
	else if (res.updatedAt) header.push(`Updated: ${res.updatedAt}`);
	for (const w of res.warnings || []) header.push(`Warning: ${w}`);
	if (res.lineRange) header.push(`Lines: ${res.lineRange.from}–${res.lineRange.to} of ${res.lineRange.totalLines}`);
	if (res.objectiveNote) header.push(`Note: ${res.objectiveNote}`);
	let body = String(res.content || "").replace(/\s+$/, "");
	if (!body && res.totalChars > 0 && res.offset >= res.totalChars) {
		body = `(offset ${res.offset} is past the end; the document has ${res.totalChars} chars)`;
	}
	const footer = formatPageFooter(res, { style: "cli" });
	console.log(`${header.join("\n")}\n\n${body}${footer ? `\n\n${footer}` : ""}`);
}

function cmdProviders(argv) {
	const parsed = parseArgs(argv, PROVIDERS_SPEC);
	if (parsed.error) usageError(parsed.error);
	if (parsed.help) {
		printProvidersHelp();
		return;
	}
	const { flags, pos } = parsed;
	if (pos.length > 0) {
		const action = String(pos[0] || "").toLowerCase();
		if (action !== "disable" && action !== "enable") {
			usageError(`Unexpected argument: ${pos[0]} (use "${NAME} providers", "${NAME} providers disable <id...>", or "${NAME} providers enable <id...>")`);
		}
		const targets = pos.slice(1);
		if (!targets.length) usageError(`Usage: ${NAME} providers ${action} <provider...>`);
		let res;
		try {
			res = updateDisabledProviders(action, targets);
		} catch (err) {
			if (err?.code === "OMS_INVALID_PROVIDER") usageError(err.message);
			throw err;
		}
		if (flags["--json"]) {
			console.log(JSON.stringify({ action, ...res }, null, 2));
			return;
		}
		if (action === "disable") {
			console.log(`Disabled: ${res.ids.join(", ")} (saved to ${res.configPath})`);
			console.log(`Re-enable after refilling credits or rotating the key: ${NAME} providers enable ${res.ids.join(" ")}`);
		} else {
			console.log(`Enabled: ${res.ids.join(", ")} (cooldown cleared; saved to ${res.configPath})`);
		}
		return;
	}

	const config = loadConfig();
	const rows = getProviderStatuses(config);
	const finnhubConfigured = Boolean(config.keys.finnhub);
	if (flags["--json"]) {
		console.log(JSON.stringify({ configPath: getConfigPath(), providers: rows, wire: { finnhubConfigured } }, null, 2));
		return;
	}

	console.log(`${NAME} providers (config: ${getConfigPath()})\n`);
	console.log(`${"Provider".padEnd(PROVIDER_WIDTH)}  Status                   Default    Capabilities   Env Var`);
	console.log(`${"-".repeat(PROVIDER_WIDTH)}  -----------------------  ---------  -------------  ----------------`);
	for (const r of rows) {
		const caps = [r.supportsSearch ? "search" : null, r.supportsFetch ? "fetch" : null]
			.filter(Boolean)
			.join("+");
		let pool = "no";
		if (r.inDefaultPool) pool = r.tier === "fallback" ? "2nd tier" : "yes";
		console.log(
			`${r.id.padEnd(PROVIDER_WIDTH)}  ${r.status.padEnd(23)}  ${pool.padEnd(9)}  ${caps.padEnd(13)}  ${r.envVar || "-"}`,
		);
	}
	if (rows.some((r) => r.inDefaultPool && r.tier === "fallback")) {
		console.log("\n2nd tier: asked only when the other sources return fewer than 5 results or fewer than 2 answer");
		console.log("  (scarce or paid quota). Change the list with `fallbackProviders` in the config file ([] = always ask).");
	}

	console.log(`\nWire feeds: finnhub ${finnhubConfigured ? "configured" : "not configured"} (FINNHUB_API_KEY / finnhubApiKey)`);
	const disabledRows = rows.filter((r) => r.disabled);
	if (disabledRows.length) {
		console.log(`\nDisabled in config: ${disabledRows.map((r) => r.id).join(", ")}`);
		console.log(`  Re-enable with: ${NAME} providers enable ${disabledRows.map((r) => r.id).join(" ")}`);
	}
	const quotaCooldownRows = rows.filter((r) => r.cooldown?.kind === "quota");
	if (quotaCooldownRows.length) {
		console.log(`\nCooling down due to credits/key errors: ${quotaCooldownRows.map((r) => `${r.id} (${r.cooldown.reason})`).join(", ")}`);
		console.log(`  ${KEY_COOLDOWN_HINT}`);
	}

	const upgradeable = rows.filter(
		(r) => !r.paid && !r.disabled && r.recommendKey !== false && r.signupUrl && !config.keys?.[r.id] && !r.status.includes("configured"),
	);
	if (upgradeable.length) {
		console.log("\nOptional free-tier API keys (set env var or add to config file):");
		for (const r of upgradeable) {
			console.log(`  - ${r.id.padEnd(PROVIDER_WIDTH)} ${r.envVar.padEnd(17)} ${r.signupUrl}  (${r.freeQuota})`);
		}
	}
	const paid = rows.filter((r) => r.paid);
	if (paid.length) {
		console.log(`\nPaid (no free tier; never used by auto unless authorized for ${NAME}):`);
		for (const r of paid) {
			console.log(`  - ${r.id.padEnd(PROVIDER_WIDTH)} ${r.envVar}  ${r.signupUrl}  (${r.freeQuota})`);
		}
	}
	const gh = rows.find((r) => r.id === "github");
	if (gh) {
		console.log(`\nGitHub: ${gh.freeQuota}.`);
		console.log(
			config.github?.useGhCli
				? "  OMS_GITHUB_USE_GH_CLI is ON: `gh auth token` is used when GITHUB_TOKEN/GH_TOKEN are unset."
				: "  `gh auth token` is NOT read by default; set OMS_GITHUB_USE_GH_CLI=1 to reuse a local gh login.",
		);
	}
	console.log(`\nAll env vars and config keys: ${NAME} help config`);
}

function formatAmount(value, unit) {
	if (value === null || value === undefined) return "-";
	return unit === "usd" ? `$${Number(value).toFixed(2)}` : String(Math.round(value * 10) / 10);
}

async function cmdQuota(argv) {
	const parsed = parseArgs(argv, QUOTA_SPEC);
	if (parsed.error) usageError(parsed.error);
	if (parsed.help) {
		printQuotaHelp();
		return;
	}
	if (parsed.pos.length) usageError(`Unexpected argument: ${parsed.pos[0]} (quota takes only --offline / --json)`);
	const rows = await getQuotaReport(loadConfig(), { offline: Boolean(parsed.flags["--offline"]) });
	if (parsed.flags["--json"]) {
		console.log(JSON.stringify({ providers: rows }, null, 2));
		return;
	}
	if (!rows.length) {
		console.log("No usage recorded yet and no keys with a free-tier quota configured.");
		return;
	}
	console.log(`${"Provider".padEnd(PROVIDER_WIDTH)}  Key       Period  Used      Limit     Per day   Runs out     Provider says`);
	console.log(`${"-".repeat(PROVIDER_WIDTH)}  --------  ------  --------  --------  --------  -----------  ------------------------------`);
	for (const r of rows) {
		let said = r.live?.text || "";
		if (r.live?.error) said = `error: ${r.live.error}`;
		console.log(
			[
				r.provider.padEnd(PROVIDER_WIDTH),
				r.keyId.padEnd(8),
				(r.period || "-").padEnd(6),
				formatAmount(r.used, r.unit).padEnd(8),
				formatAmount(r.limit, r.unit).padEnd(8),
				formatAmount(r.perDay, r.unit).padEnd(8),
				(r.runsOut || "-").padEnd(11),
				said,
			].join("  ").trimEnd(),
		);
	}
	console.log(`\nUsed / per day: successful calls from this machine (cache hits excluded); "Provider says" is the provider's own count.`);
}

/**
 * `update [--check] [--force]`: explicit, user-initiated only.
 * deps (tests): { checkLatest, run, install }
 */
export async function cmdUpdate(argv, deps = {}) {
	const parsed = parseArgs(argv, UPDATE_SPEC);
	if (parsed.error) usageError(parsed.error);
	if (parsed.help) {
		printUpdateHelp();
		return;
	}
	const { flags } = parsed;
	if (parsed.pos.length) usageError(`Unexpected argument: ${parsed.pos[0]} (update takes only --check / --force)`);
	const checkLatest = deps.checkLatest || (() => runUpdateCheck({ throwOnError: true }));
	const install = deps.install || detectInstall(CLI_DIR);
	const command = updateCommandFor(install);

	let latest = null;
	let checkError = null;
	try {
		latest = await checkLatest();
	} catch (err) {
		checkError = err?.message || String(err);
	}
	const newer = latest ? compareVersions(latest, CLI_VERSION) > 0 : false;
	console.log(`${NAME} ${CLI_VERSION} (installed via ${install.kind === "git" ? `git checkout ${install.dir}` : "npm"})`);
	console.log(latest ? `latest:  ${latest}${newer ? "  ← newer version available" : "  (up to date)"}` : `latest:  unknown (${checkError || "check failed"})`);

	if (flags["--check"]) {
		if (newer) console.log(`update:  ${NAME} update   (runs: ${command.display})`);
		if (!latest) process.exitCode = 1; // the check itself failed: scripts must be able to tell
		return;
	}
	if (!newer && !flags["--force"]) {
		if (!latest) {
			console.log(`Could not confirm a newer version. To update anyway: ${NAME} update --force`);
			process.exitCode = 1;
		}
		return;
	}
	console.log(`Running: ${command.display}`);
	const run = deps.run || ((file, args, opts) => spawnSync(file, args, { stdio: "inherit", ...opts }).status);
	const status = run(command.file, command.args, { shell: command.shell });
	if (status !== 0) {
		console.error(`Update command failed (exit ${status ?? "?"}). Run it yourself: ${command.display}`);
		process.exitCode = 1;
	}
}

function wantsJsonOutput(args) {
	let json = false;
	for (const raw of args) {
		const arg = String(raw);
		if (arg === "--") break;
		if (arg === "--json") {
			json = true;
		} else if (arg.startsWith("--json=")) {
			const val = arg.slice(7).toLowerCase();
			if (val === "true" || val === "1" || val === "yes") json = true;
			else if (val === "false" || val === "0" || val === "no") json = false;
		}
	}
	return json;
}

/** Run the CLI. `scriptPath` is the bin file (used to spawn the detached update checker). */
export async function main(argv, { scriptPath } = {}) {
	const [cmd, ...rest] = argv;
	if (cmd === "--internal-update-check") {
		await runUpdateCheck();
		return;
	}

	const wantsJson = wantsJsonOutput(rest);
	try {
		if (!cmd || cmd === "-h" || cmd === "--help") {
			printMainHelp();
		} else if (cmd === "-v" || cmd === "--version") {
			console.log(CLI_VERSION);
		} else if (cmd === "help") {
			(HELP_BY_TOPIC[String(rest[0] || "").toLowerCase()] || printMainHelp)();
		} else if (cmd === "config" || cmd === "env") {
			printConfigHelp();
		} else if (cmd === "search" || cmd === "s") {
			await cmdSearch(rest);
		} else if (cmd === "wire" || cmd === "w") {
			await cmdWire(rest);
		} else if (cmd === "fetch" || cmd === "f") {
			await cmdFetch(rest);
		} else if (cmd === "providers" || cmd === "status") {
			cmdProviders(rest);
		} else if (cmd === "quota") {
			await cmdQuota(rest);
		} else if (cmd === "update" || cmd === "upgrade") {
			await cmdUpdate(rest);
			return; // no extra "new version" hint after an explicit update
		} else if (cmd === "mcp") {
			// Deliberately not bundled: the CLI never loads MCP server code.
			console.error(
				`The MCP server is a separate command. Run it with:\n  oh-my-search-mcp            (installed with this CLI from GitHub)\n  npx -y --package github:mameikagou/oh-my-search oh-my-search-mcp\n  node packages/mcp/bin/oh-my-search-mcp.mjs   (from a checkout)`,
			);
			process.exitCode = 2;
			return;
		} else {
			usageError(`Unknown subcommand: ${cmd}`);
		}
	} catch (err) {
		if (err instanceof UsageError) {
			console.error(`${err.message}\nRun "${NAME} --help" for usage.`);
			process.exitCode = 2;
		} else {
			console.error(`Error: ${err?.message || err}`);
			process.exitCode = 1;
		}
	}

	// Update hint: local file read only (no network on this path); refresh happens in a detached child.
	if (!isUpdateCheckDisabled()) {
		if (!wantsJson && process.exitCode !== 2) {
			const notice = updateNotice({ currentVersion: CLI_VERSION, installDir: CLI_DIR, cliName: NAME });
			if (notice) console.error(notice);
		}
		if (scriptPath) maybeScheduleUpdateCheck(scriptPath);
	}
}
