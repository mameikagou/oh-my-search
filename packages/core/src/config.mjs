import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { updateJsonFile } from "./state-file.mjs";

export const APP_NAME = "oh-my-search";
const LEGACY_APP_NAME = "free-web";

/**
 * Read a setting from the environment: `OMS_<suffix>` wins, the legacy `FREE_WEB_<suffix>` still works.
 * Empty / whitespace-only values count as unset.
 */
export function readEnv(suffix, env = process.env) {
	for (const name of [`OMS_${suffix}`, `FREE_WEB_${suffix}`]) {
		const v = env[name];
		if (v !== undefined && String(v).trim() !== "") return String(v).trim();
	}
	return "";
}

export function isTruthy(v) {
	return v === true || ["1", "true", "yes", "on"].includes(String(v ?? "").trim().toLowerCase());
}

/**
 * Config file: OMS_CONFIG → FREE_WEB_CONFIG → ~/.config/oh-my-search/config.json (if present)
 * → legacy ~/.config/free-web/config.json (if present) → ~/.config/oh-my-search/config.json.
 */
export function getConfigPath(env = process.env) {
	const explicit = readEnv("CONFIG", env);
	if (explicit) return explicit;
	const base = env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
	const current = path.join(base, APP_NAME, "config.json");
	const legacy = path.join(base, LEGACY_APP_NAME, "config.json");
	if (fs.existsSync(current)) return current;
	if (fs.existsSync(legacy)) return legacy;
	return current;
}

/** Cache/state dir: OMS_CACHE_DIR → FREE_WEB_CACHE_DIR → $XDG_CACHE_HOME/oh-my-search. */
export function getCacheDir(env = process.env) {
	const explicit = readEnv("CACHE_DIR", env);
	if (explicit) return explicit;
	const base = env.XDG_CACHE_HOME || path.join(os.homedir(), ".cache");
	return path.join(base, APP_NAME);
}

function normalizeHostList(value) {
	if (!Array.isArray(value)) return [];
	const out = [];
	for (const v of value) {
		const h = String(v || "").trim().toLowerCase().replace(/^https?:\/\//, "").replace(/^\*\./, "").replace(/^www\./, "").replace(/\/.*$/, "");
		if (h && !out.includes(h)) out.push(h);
	}
	return out;
}

export function readJsonSafe(filePath) {
	try {
		return JSON.parse(fs.readFileSync(filePath, "utf8"));
	} catch {
		return null;
	}
}

const warnedConfigProblems = new Set();

/** One stderr line per distinct problem per process (MCP/Pi hosts call loadConfig on every request). */
function warnConfigOnce(message) {
	if (warnedConfigProblems.has(message)) return;
	warnedConfigProblems.add(message);
	try {
		process.stderr.write(`[oh-my-search] ${message}\n`);
	} catch {}
}

/** Test hook. */
export function _resetConfigWarnings() {
	warnedConfigProblems.clear();
}

/**
 * Read the config file. Missing file → {} silently. Unparseable JSON or a non-object → {} plus one warning, so a
 * typo doesn't silently drop every key. Never throws.
 */
export function readConfigFile(filePath = getConfigPath()) {
	let text;
	try {
		text = fs.readFileSync(filePath, "utf8");
	} catch (err) {
		if (err?.code !== "ENOENT" && err?.code !== "ENOTDIR") warnConfigOnce(`cannot read config ${filePath}: ${err?.message || err}; using defaults`);
		return {};
	}
	if (!text.trim()) return {};
	let parsed;
	try {
		parsed = JSON.parse(text);
	} catch (err) {
		warnConfigOnce(`ignoring config ${filePath}: invalid JSON (${err?.message || err})`);
		return {};
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		warnConfigOnce(`ignoring config ${filePath}: expected a JSON object`);
		return {};
	}
	return parsed;
}

export function loadConfig() {
	const configPath = getConfigPath();
	const fileCfg = readConfigFile(configPath);
	// Wrong-typed values (e.g. "keenableApiKey": 123 or an object) are ignored with one warning each.
	const cfgString = (cfgKey) => {
		const v = fileCfg[cfgKey];
		if (v === undefined || v === null || v === "") return "";
		if (typeof v === "string") return v;
		warnConfigOnce(`ignoring ${cfgKey} in ${configPath}: expected a string`);
		return "";
	};

	const pick = (envName, cfgKey) =>
		String(process.env[envName] || cfgString(cfgKey) || "").trim();
	// DeepSeek is paid: only an oh-my-search-specific key authorizes default use; a generic DEEPSEEK_API_KEY
	// (often present for LLM work) is honored on demand only (explicit --provider deepseek).
	const deepseekExplicit = readEnv("DEEPSEEK_API_KEY") || cfgString("deepseekApiKey").trim();
	const deepseekGeneric = String(process.env.DEEPSEEK_API_KEY || "").trim();
	const truthy = isTruthy;
	if (fileCfg.rank !== undefined && (!fileCfg.rank || typeof fileCfg.rank !== "object" || Array.isArray(fileCfg.rank))) {
		warnConfigOnce(`ignoring rank in ${configPath}: expected an object`);
	}
	const rank = fileCfg.rank && typeof fileCfg.rank === "object" && !Array.isArray(fileCfg.rank) ? fileCfg.rank : {};
	if (rank.demoteHosts !== undefined && !Array.isArray(rank.demoteHosts)) {
		warnConfigOnce(`ignoring rank.demoteHosts in ${configPath}: expected an array`);
	}
	if (rank.preferHosts !== undefined && !Array.isArray(rank.preferHosts)) {
		warnConfigOnce(`ignoring rank.preferHosts in ${configPath}: expected an array`);
	}
	const parseProviderList = (cfgKey) => {
		const value = fileCfg[cfgKey];
		if (value === undefined) return null;
		if (!Array.isArray(value)) {
			warnConfigOnce(`ignoring ${cfgKey} in ${configPath}: expected an array`);
			return null;
		}
		const ids = [];
		for (const item of value) {
			const id = resolveCanonicalProviderId(item);
			if (!id) {
				warnConfigOnce(`ignoring unknown provider "${item}" in ${cfgKey} (${configPath})`);
				continue;
			}
			if (!ids.includes(id)) ids.push(id);
		}
		return ids;
	};
	const disabledProviders = parseProviderList("disabledProviders") || [];

	return {
		keys: {
			keenable: pick("KEENABLE_API_KEY", "keenableApiKey"),
			parallel: pick("PARALLEL_API_KEY", "parallelApiKey"),
			exa: pick("EXA_API_KEY", "exaApiKey"),
			anysearch: pick("ANYSEARCH_API_KEY", "anysearchApiKey"),
			tavily: pick("TAVILY_API_KEY", "tavilyApiKey"),
			baidu: pick("BAIDU_API_KEY", "baiduApiKey"),
			github: String(process.env.GITHUB_TOKEN || process.env.GH_TOKEN || cfgString("githubToken") || "").trim(),
			finnhub: pick("FINNHUB_API_KEY", "finnhubApiKey"),
			jina: pick("JINA_API_KEY", "jinaApiKey"),
			deepseek: deepseekExplicit || deepseekGeneric,
		},
		deepseek: {
			// "explicit" = joins the default search pool + fetch fallback chain; "env-generic" = on demand only.
			keySource: deepseekExplicit ? "explicit" : deepseekGeneric ? "env-generic" : "",
		},
		github: {
			// Opt-in only: never read `gh auth token` unless explicitly enabled.
			useGhCli: truthy(readEnv("GITHUB_USE_GH_CLI")) || truthy(fileCfg.githubUseGhCli),
		},
		searxng: {
			endpoint: pick("SEARXNG_ENDPOINT", "searxngEndpoint"),
			token: pick("SEARXNG_TOKEN", "searxngToken"),
			basicUsername: pick("SEARXNG_BASIC_USERNAME", "searxngBasicUsername"),
			basicPassword: pick("SEARXNG_BASIC_PASSWORD", "searxngBasicPassword"),
		},
		clientName: String(readEnv("CLIENT_NAME") || cfgString("clientName") || APP_NAME).trim(),
		// Search ranking overrides (config file only): extra hosts to demote / prefer.
		rank: {
			demoteHosts: normalizeHostList(rank.demoteHosts),
			preferHosts: normalizeHostList(rank.preferHosts),
		},
		disabledProviders,
		// null = catalog default (`tier: "fallback"` entries); an array replaces it ([] = everyone in the first tier).
		fallbackProviders: parseProviderList("fallbackProviders"),
	};
}

/**
 * `quota`: numeric free-tier limit with a key (`oms quota` compares usage against it).
 * `tier: "fallback"`: scarce (< 2k/mo) or paid source; `auto` asks it only when the first tier comes up short.
 */
export const PROVIDER_CATALOG = [
	{
		id: "keenable",
		aliases: ["kn", "keenable"],
		defaultGroup: "general",
		requiresToken: false,
		recommendKey: false,
		supportsSearch: true,
		supportsFetch: true,
		envVar: "KEENABLE_API_KEY",
		configKey: "keenableApiKey",
		freeQuota: "Keyless 1,000 req/h/IP (optional key uses account monthly credits; auto-falls back to keyless on 402)",
		signupUrl: "https://app.keenable.ai/console",
		note: "Keyless /v1/search/public & /v1/fetch/public (1,000 req/h/IP, ready without a key); optional API key switches to authenticated endpoints with account-dependent monthly credits and falls back to keyless on HTTP 402",
	},
	{
		id: "parallel",
		aliases: ["pl", "parallel"],
		defaultGroup: "general",
		requiresToken: false,
		supportsSearch: true,
		supportsFetch: true,
		envVar: "PARALLEL_API_KEY",
		configKey: "parallelApiKey",
		freeQuota: "5,000 req/mo free (lifts anonymous 429)",
		quota: { limit: 5000, period: "month", unit: "req" },
		signupUrl: "https://platform.parallel.ai/",
		note: "Keyless MCP (mcp.parallel.ai + search.parallel.ai fallback); optional PARALLEL_API_KEY switches to native REST API",
	},
	{
		id: "exa",
		aliases: ["exa"],
		defaultGroup: "general",
		requiresToken: false,
		supportsSearch: true,
		supportsFetch: false,
		envVar: "EXA_API_KEY",
		configKey: "exaApiKey",
		freeQuota: "$10/mo free credits (switches to REST API & avoids anonymous 429)",
		quota: { limit: 10, period: "month", unit: "usd" },
		signupUrl: "https://dashboard.exa.ai/api-keys",
		note: "Keyless MCP web_search_exa with 429 cooldown; optional EXA_API_KEY uses native REST /search",
	},
	{
		id: "anysearch",
		aliases: ["as", "anysearch"],
		defaultGroup: "general",
		requiresToken: false,
		supportsSearch: true,
		supportsFetch: true,
		envVar: "ANYSEARCH_API_KEY",
		configKey: "anysearchApiKey",
		freeQuota: "1,000 req/day free (resets 00:00 UTC; lifts anonymous IP cap)",
		quota: { limit: 1000, period: "day", unit: "req" },
		signupUrl: "https://www.anysearch.com/console/api-keys",
		note: "Keyless REST /v1/search & /v1/extract with 402/429 cooldown; optional free ANYSEARCH_API_KEY gives 1,000 req/day",
	},
	{
		id: "google-news",
		aliases: [],
		defaultGroup: "on-demand",
		requiresToken: false,
		supportsSearch: true,
		supportsFetch: false,
		envVar: null,
		configKey: null,
		freeQuota: "Keyless RSS",
		signupUrl: null,
		note: "Google News RSS (--news or --provider google-news)",
	},
	{
		id: "ddg",
		aliases: ["ddg", "duckduckgo"],
		defaultGroup: "fallback",
		requiresToken: false,
		supportsSearch: true,
		supportsFetch: false,
		envVar: null,
		configKey: null,
		freeQuota: "Keyless HTML fallback",
		signupUrl: null,
		note: "Keyless DuckDuckGo HTML fallback (used automatically only if all primary sources fail)",
	},
	{
		id: "v2ex",
		aliases: ["v2ex", "sov2ex"],
		defaultGroup: "on-demand",
		requiresToken: false,
		supportsSearch: true,
		supportsFetch: false,
		envVar: null,
		configKey: null,
		freeQuota: "Keyless public API",
		signupUrl: null,
		note: "Keyless SOV2EX search for V2EX forum (auto-routed on site:v2ex.com / --domain v2ex.com, or --provider v2ex)",
	},
	{
		id: "hn",
		aliases: ["hn", "hackernews", "yc"],
		defaultGroup: "on-demand",
		requiresToken: false,
		supportsSearch: true,
		supportsFetch: false,
		envVar: null,
		configKey: null,
		freeQuota: "Keyless Algolia HN API",
		signupUrl: null,
		note: "Keyless Hacker News Algolia search (auto-routed on site:news.ycombinator.com, or --provider hn)",
	},
	{
		id: "github",
		aliases: ["github", "gh"],
		defaultGroup: "on-demand",
		requiresToken: false,
		supportsSearch: true,
		supportsFetch: true,
		envVar: "GITHUB_TOKEN",
		configKey: "githubToken",
		freeQuota: "Keyless: search 10 req/min, REST 60 req/h (GITHUB_TOKEN/GH_TOKEN: 30/min, 5,000/h)",
		signupUrl: null,
		note: "Keyless GitHub repo & issue/PR search (auto-routed on site:github.com) + structured fetch of user/repo/tree/issue/PR/release/blob URLs (auto). Reuse a local `gh` login only via OMS_GITHUB_USE_GH_CLI=1 (off by default)",
	},
	{
		id: "arxiv",
		aliases: ["arxiv"],
		defaultGroup: "on-demand",
		requiresToken: false,
		supportsSearch: true,
		supportsFetch: false,
		envVar: null,
		configKey: null,
		freeQuota: "Keyless public Atom API",
		signupUrl: null,
		note: "Keyless arXiv paper search (auto-routed on site:arxiv.org, or --provider arxiv)",
	},
	{
		id: "wikipedia",
		aliases: ["wikipedia", "wiki"],
		defaultGroup: "on-demand",
		requiresToken: false,
		supportsSearch: true,
		supportsFetch: false,
		envVar: null,
		configKey: null,
		freeQuota: "Keyless MediaWiki API",
		signupUrl: null,
		note: "Keyless Wikipedia search with auto EN/ZH detection (auto-routed on site:wikipedia.org, or --provider wiki)",
	},
	{
		id: "fxtwitter",
		aliases: ["fxtwitter", "x", "twitter"],
		defaultGroup: "fetch-only",
		requiresToken: false,
		supportsSearch: false,
		supportsFetch: true,
		envVar: null,
		configKey: null,
		freeQuota: "Keyless public API",
		signupUrl: null,
		note: "Keyless X/Twitter post reader (auto-used by fetch on x.com/twitter.com status URLs)",
	},
	{
		id: "jina",
		aliases: ["jina"],
		defaultGroup: "fetch-only",
		requiresToken: false,
		supportsSearch: false,
		supportsFetch: true,
		envVar: "JINA_API_KEY",
		configKey: "jinaApiKey",
		freeQuota: "Keyless 20 RPM (10M free tokens with key)",
		signupUrl: "https://jina.ai/reader/",
		note: "Keyless r.jina.ai Markdown reader fallback in fetch chain",
	},
	{
		id: "tavily",
		aliases: ["tavily", "tvly"],
		defaultGroup: "opt-in-token",
		requiresToken: true,
		supportsSearch: true,
		supportsFetch: true,
		envVar: "TAVILY_API_KEY",
		configKey: "tavilyApiKey",
		freeQuota: "1,000 credits/mo free",
		quota: { limit: 1000, period: "month", unit: "req" },
		tier: "fallback",
		signupUrl: "https://app.tavily.com/home",
		note: "OFF by default. Auto-enabled when TAVILY_API_KEY is set (1,000 credits/mo free tier)",
	},
	{
		id: "baidu",
		aliases: ["baidu", "qianfan"],
		defaultGroup: "opt-in-token",
		requiresToken: true,
		supportsSearch: true,
		supportsFetch: false,
		envVar: "BAIDU_API_KEY",
		configKey: "baiduApiKey",
		freeQuota: "1,500 req/mo free (Qianfan v2)",
		quota: { limit: 1500, period: "month", unit: "req" },
		tier: "fallback",
		signupUrl: "https://console.bce.baidu.com/iam/#/iam/apikey/list",
		note: "OFF by default. Auto-enabled when BAIDU_API_KEY is set (Baidu Qianfan v2, 1,500 req/mo free)",
	},
	{
		id: "deepseek",
		aliases: ["deepseek", "ds"],
		defaultGroup: "paid-opt-in",
		requiresToken: true,
		paid: true,
		supportsSearch: true,
		supportsFetch: true,
		envVar: "OMS_DEEPSEEK_API_KEY",
		configKey: "deepseekApiKey",
		freeQuota: "paid: ¥5 / 1k successful requests (no free tier; shares the DeepSeek chat balance)",
		tier: "fallback",
		signupUrl: "https://platform.deepseek.com/api_keys",
		note: "PAID. Joins auto only with OMS_DEEPSEEK_API_KEY / deepseekApiKey; a generic DEEPSEEK_API_KEY is used only with an explicit --provider deepseek",
	},
	{
		id: "searxng",
		aliases: ["searxng", "sxng"],
		defaultGroup: "opt-in-endpoint",
		requiresToken: true,
		supportsSearch: true,
		supportsFetch: false,
		envVar: "SEARXNG_ENDPOINT",
		configKey: "searxngEndpoint",
		freeQuota: "Self-hosted instance",
		signupUrl: null,
		note: "OFF by default. Auto-enabled when SEARXNG_ENDPOINT is set (optional SEARXNG_TOKEN or basic auth)",
	},
];

export const KEY_OPTIONAL_PROVIDERS = new Set(["keenable", "parallel", "exa", "anysearch", "jina"]);
export const ALL_PROVIDER_IDS = PROVIDER_CATALOG.map((p) => p.id);

const PROVIDER_ALIAS_MAP = new Map();
for (const p of PROVIDER_CATALOG) {
	PROVIDER_ALIAS_MAP.set(p.id, p.id);
	for (const alias of p.aliases || []) PROVIDER_ALIAS_MAP.set(alias, p.id);
}

export function resolveCanonicalProviderId(raw) {
	const key = String(raw || "").trim().toLowerCase();
	return key ? PROVIDER_ALIAS_MAP.get(key) || null : null;
}

export function isProviderDisabled(id, config) {
	return Boolean(config?.disabledProviders?.includes(id));
}

/** Second-tier search source: scarce or paid, queried only when the first tier comes up short. */
export function isFallbackProvider(id, config) {
	if (Array.isArray(config?.fallbackProviders)) return config.fallbackProviders.includes(id);
	return PROVIDER_CATALOG.find((p) => p.id === id)?.tier === "fallback";
}

/**
 * Add or remove canonical provider IDs in `config.json`'s `disabledProviders` list.
 * Uses a strict cross-process locked read-modify-write so existing API keys are preserved and
 * corrupt config files are never overwritten.
 */
export function updateDisabledProviders(action, rawIds, { configPath = getConfigPath() } = {}) {
	if (action !== "disable" && action !== "enable") {
		throw new Error(`Invalid action "${action}" (expected "disable" or "enable")`);
	}
	const ids = [];
	const unknown = [];
	for (const raw of rawIds || []) {
		const id = resolveCanonicalProviderId(raw);
		if (!id) unknown.push(String(raw));
		else if (!ids.includes(id)) ids.push(id);
	}
	if (unknown.length) {
		const err = new Error(
			`Unknown provider${unknown.length > 1 ? "s" : ""}: ${unknown.join(", ")}. Valid providers: ${ALL_PROVIDER_IDS.join(", ")}`,
		);
		err.code = "OMS_INVALID_PROVIDER";
		throw err;
	}
	if (!ids.length) {
		const err = new Error(`Specify at least one provider (${ALL_PROVIDER_IDS.join(", ")})`);
		err.code = "OMS_INVALID_PROVIDER";
		throw err;
	}

	let changed = [];
	let finalList = [];
	updateJsonFile(
		configPath,
		(current) => {
			const existing = [];
			if (Array.isArray(current.disabledProviders)) {
				for (const item of current.disabledProviders) {
					const canonical = resolveCanonicalProviderId(item);
					if (canonical && !existing.includes(canonical)) existing.push(canonical);
				}
			}
			const next = [...existing];
			if (action === "disable") {
				for (const id of ids) {
					if (!next.includes(id)) {
						next.push(id);
						changed.push(id);
					}
				}
			} else {
				for (const id of ids) {
					const idx = next.indexOf(id);
					if (idx !== -1) {
						next.splice(idx, 1);
						changed.push(id);
					}
				}
			}
			finalList = next;
			const updated = { ...current };
			if (next.length) updated.disabledProviders = next;
			else delete updated.disabledProviders;
			return updated;
		},
		{ strict: true, pretty: true },
	);
	return { configPath, ids, changed, disabledProviders: finalList };
}

export function formatCooldownLeft(until, now = Date.now()) {
	const mins = Math.max(1, Math.ceil((until - now) / 60_000));
	return mins >= 60 ? `${Math.ceil(mins / 60)}h` : `${mins}m`;
}

function formatShortCooldownStatus(cd, now) {
	const left = formatCooldownLeft(cd.until, now);
	const httpMatch = String(cd.reason || "").match(/\bHTTP \d{3}\b/);
	const reason = httpMatch ? httpMatch[0] : String(cd.reason || "errors");
	return `cooldown ${left}: ${reason}`;
}

export function getProviderStatuses(config = loadConfig(), { getCooldown, now = Date.now() } = {}) {
	return PROVIDER_CATALOG.map((p) => {
		const hasKey = Boolean(config.keys?.[p.id]);
		const disabled = isProviderDisabled(p.id, config);
		const cd = !disabled && getCooldown ? getCooldown(p.id, config, now) : null;
		let status;
		let inDefaultPool = false;

		if (disabled) {
			status = "disabled";
		} else if (p.defaultGroup === "general") {
			status = hasKey ? "on (keyed)" : "on (keyless)";
			inDefaultPool = true;
		} else if (p.defaultGroup === "fallback") {
			status = "fallback (keyless)";
		} else if (p.defaultGroup === "on-demand") {
			status = hasKey
				? "on-demand (keyed)"
				: p.id === "github" && config.github?.useGhCli
					? "on-demand (gh-cli)"
					: "on-demand (keyless)";
		} else if (p.defaultGroup === "fetch-only") {
			status = hasKey ? "fetch (keyed)" : "fetch (keyless)";
		} else if (p.defaultGroup === "opt-in-endpoint") {
			const hasEndpoint = Boolean(config.searxng?.endpoint);
			status = hasEndpoint ? "on (configured)" : "off (no endpoint)";
			inDefaultPool = hasEndpoint;
		} else if (p.defaultGroup === "paid-opt-in") {
			const src = config.deepseek?.keySource;
			status = src === "explicit" ? "on (paid key)" : src === "env-generic" ? "on-demand (env key)" : "off (paid, no key)";
			inDefaultPool = src === "explicit";
		} else if (hasKey) {
			status = "on (key configured)";
			inDefaultPool = true;
		} else {
			status = "off (no token)";
		}

		if (cd) {
			status = formatShortCooldownStatus(cd, now);
			if (cd.kind === "quota" && hasKey && KEY_OPTIONAL_PROVIDERS.has(p.id)) {
				status = `${p.defaultGroup === "fetch-only" ? "fetch" : "on"} (keyless · key ${status})`;
			}
		}

		return {
			id: p.id,
			status,
			disabled,
			...(cd ? { cooldown: { until: cd.until, reason: cd.reason, kind: cd.kind || "transient" } } : {}),
			inDefaultPool,
			...(inDefaultPool ? { tier: isFallbackProvider(p.id, config) ? "fallback" : "primary" } : {}),
			supportsSearch: p.supportsSearch,
			supportsFetch: p.supportsFetch,
			envVar: p.envVar,
			configKey: p.configKey,
			freeQuota: p.freeQuota,
			quota: p.quota,
			paid: Boolean(p.paid),
			...(p.recommendKey === false ? { recommendKey: false } : {}),
			signupUrl: p.signupUrl,
			note: p.note,
		};
	});
}

export function getDefaultSearchProviders(config = loadConfig()) {
	const list = ["keenable", "parallel", "exa", "anysearch"];
	if (config.keys?.tavily) list.push("tavily");
	if (config.keys?.baidu) list.push("baidu");
	if (config.searxng?.endpoint) list.push("searxng");
	if (config.deepseek?.keySource === "explicit") list.push("deepseek");
	return list.filter((id) => !isProviderDisabled(id, config));
}
