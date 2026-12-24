import path from "node:path";

import { getCacheDir, PROVIDER_CATALOG } from "./config.mjs";
import { providerKeyId } from "./health.mjs";
import { BOT_USER_AGENT, fetchText } from "./http.mjs";
import { resolveGithubToken } from "./providers/github-fetch.mjs";
import { readJsonFile, updateJsonFile } from "./state-file.mjs";

/**
 * Local usage ledger behind `oms quota`: one UTC-day bucket per provider and key fingerprint, written once per
 * search / fetch call. Only successful upstream calls are counted (what free tiers bill); cache hits never get here.
 * Layout: { v: 1, days: { "2026-12-08": { "tavily:1a2b3c4d": { req: 3 }, "exa:5e6f7a8b": { req: 2, usd: 0.015 } } } }
 */
const FILE_NAME = "usage-ledger.json";
const RETAIN_DAYS = 62;
const DAY_MS = 86_400_000;
/** Fewer observed days than this gives no run-out projection (one busy hour would read as "runs out tomorrow"). */
const MIN_PROJECTION_DAYS = 2;

function ledgerFile() {
	return path.join(getCacheDir(), FILE_NAME);
}

const utcDay = (ms) => new Date(ms).toISOString().slice(0, 10);

/** @param {Array<{ provider: string, keyId: string, usd?: number }>} calls */
export function recordUsage(calls, now = Date.now()) {
	if (!calls.length) return;
	const today = utcDay(now);
	const oldest = utcDay(now - RETAIN_DAYS * DAY_MS);
	updateJsonFile(ledgerFile(), (state) => {
		const days = state.days && typeof state.days === "object" ? state.days : {};
		const bucket = (days[today] ||= {});
		for (const { provider, keyId, usd } of calls) {
			const slot = (bucket[`${provider}:${keyId}`] ||= { req: 0 });
			slot.req += 1;
			if (Number.isFinite(usd)) slot.usd = Math.round(((slot.usd || 0) + usd) * 1e6) / 1e6;
		}
		for (const day of Object.keys(days)) if (day < oldest) delete days[day];
		return { v: 1, days };
	});
}

/**
 * Per-provider usage of the active key in the current quota period (UTC day or calendar month), with the average
 * daily rate and the projected run-out day. Lists providers with a numeric free-tier quota and a key, plus any
 * provider seen in the ledger during the last 30 days.
 */
export function summarizeUsage(config, now = Date.now()) {
	const days = readJsonFile(ledgerFile())?.days || {};
	const dayKeys = Object.keys(days).sort();
	const today = utcDay(now);
	const monthStart = `${today.slice(0, 8)}01`;
	const last30 = utcDay(now - 29 * DAY_MS);
	const rows = [];
	for (const p of PROVIDER_CATALOG) {
		const keyId = providerKeyId(p.id, config);
		const slotKey = `${p.id}:${keyId}`;
		const keyed = keyId !== "anon";
		const quota = keyed ? p.quota : undefined;
		const unit = quota?.unit || "req";
		const sumFrom = (fromDay) => {
			let total = 0;
			for (const day of dayKeys) {
				if (day < fromDay || day > today) continue;
				const slot = days[day]?.[slotKey];
				if (slot) total += unit === "usd" ? slot.usd || 0 : slot.req || 0;
			}
			return total;
		};
		const used30 = sumFrom(last30);
		if (!quota && !used30) continue;
		const periodStart = quota?.period === "day" ? today : monthStart;
		const used = sumFrom(periodStart);
		const firstSeen = dayKeys.find((day) => day >= periodStart && day <= today && days[day]?.[slotKey]);
		const observedDays = firstSeen ? Math.round((Date.parse(today) - Date.parse(firstSeen)) / DAY_MS) + 1 : 0;
		const perDay = observedDays >= MIN_PROJECTION_DAYS ? used / observedDays : null;
		rows.push({
			provider: p.id,
			keyId,
			period: quota?.period || null,
			unit,
			limit: quota?.limit ?? null,
			used: Math.round(used * 1e4) / 1e4,
			used30: Math.round(used30 * 1e4) / 1e4,
			observedDays,
			perDay: perDay === null ? null : Math.round(perDay * 1e4) / 1e4,
		});
	}
	return rows;
}

/**
 * Run-out day for a monthly quota: today plus remaining / daily rate. "collecting" without enough history,
 * "after reset" when the quota outlasts the month, "exhausted" when nothing is left.
 */
export function projectRunOut({ limit, used, perDay, period }, now = Date.now()) {
	if (!limit || period !== "month") return null;
	if (used >= limit) return "exhausted";
	if (!perDay) return "collecting";
	const runOutMs = Date.parse(utcDay(now)) + Math.ceil((limit - used) / perDay) * DAY_MS;
	const date = new Date(now);
	const nextMonth = Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1);
	return runOutMs >= nextMonth ? "after reset" : utcDay(runOutMs);
}

async function getJson(url, headers, signal) {
	const { response, body } = await fetchText(url, {
		headers: { accept: "application/json", ...headers },
		timeoutMs: 8000,
		redirect: "error",
		signal,
	});
	if (!response.ok) throw new Error(`HTTP ${response.status}`);
	return JSON.parse(body);
}

/** Usage reported by the providers themselves (only those with a key and a usage endpoint). */
const LIVE_USAGE = {
	async tavily(key, signal) {
		const json = await getJson("https://api.tavily.com/usage", { authorization: `Bearer ${key}` }, signal);
		const used = Number(json?.account?.plan_usage ?? json?.key?.usage);
		if (!Number.isFinite(used)) throw new Error("unexpected usage response");
		const limit = Number(json?.account?.plan_limit ?? json?.key?.limit);
		const validLimit = Number.isFinite(limit) && limit > 0 ? limit : null;
		const pct = validLimit ? ` (${Math.round((used / validLimit) * 100)}%)` : "";
		return { used, limit: validLimit, text: `${used}/${validLimit || "?"}${pct} this plan period` };
	},
	async keenable(key, signal) {
		const headers = { authorization: `Bearer ${key}` };
		const [usageRes, billingRes] = await Promise.allSettled([
			getJson("https://api.keenable.ai/v1/usage", headers, signal),
			getJson("https://api.keenable.ai/v1/billing", headers, signal),
		]);
		if (usageRes.status !== "fulfilled") throw usageRes.reason;
		const json = usageRes.value;
		const used = (json?.keys || []).reduce((sum, k) => sum + (Number(k?.credits_total ?? k?.total) || 0), 0);
		const avail = billingRes.status === "fulfilled" ? Number(billingRes.value?.account?.balance?.available?.amount) : Number.NaN;
		const bal = Number.isFinite(avail) ? ` ($${avail.toFixed(2)} left)` : "";
		return { used, limit: null, text: `${used} credits in last ${json?.days || 30}d${bal}` };
	},
	async deepseek(key, signal) {
		const json = await getJson("https://api.deepseek.com/user/balance", { authorization: `Bearer ${key}` }, signal);
		const info = json?.balance_infos?.[0];
		return { used: null, limit: null, text: info ? `balance ${info.total_balance} ${info.currency}` : "balance unknown" };
	},
	async github(key, signal) {
		const headers = { "user-agent": BOT_USER_AGENT, ...(key ? { authorization: `Bearer ${key}` } : {}) };
		const json = await getJson("https://api.github.com/rate_limit", headers, signal);
		const core = json?.resources?.core || {};
		const limit = Number(core.limit);
		const remaining = Number(core.remaining);
		if (!Number.isFinite(limit) || !Number.isFinite(remaining)) throw new Error("unexpected rate_limit response");
		const resetMin = Math.max(0, Math.round((Number(core.reset) * 1000 - Date.now()) / 60_000));
		return { used: Number.isFinite(Number(core.used)) ? Number(core.used) : limit - remaining, limit, text: `REST ${remaining}/${limit} left, resets in ${resetMin}m` };
	},
};

/** @returns {Promise<Record<string, { used: number|null, limit: number|null, text: string } | { error: string }>>} */
export async function fetchLiveUsage(config, { signal, githubToken = "" } = {}) {
	const jobs = Object.entries(LIVE_USAGE).flatMap(([id, fn]) => {
		if (id === "deepseek" && config?.deepseek?.keySource === "env-generic") return [];
		const key = id === "github" ? githubToken : config?.keys?.[id];
		if (!key && id !== "github") return [];
		return [
			fn(key, signal).then(
				(value) => [id, value],
				(err) => [id, { error: String(err?.message || err) }],
			),
		];
	});
	return Object.fromEntries(await Promise.all(jobs));
}

/**
 * Rows for `oms quota`: local ledger usage, provider-reported usage (unless offline) and the run-out projection.
 * Provider-reported usage wins for quota math because the same key may be used elsewhere (other machines, console).
 */
export async function getQuotaReport(config, { offline = false, signal, now = Date.now() } = {}) {
	const rows = summarizeUsage(config, now);
	if (!offline) {
		const { token, source } = await resolveGithubToken(config);
		const live = await fetchLiveUsage(config, { signal, githubToken: token });
		for (const [id, value] of Object.entries(live)) {
			let row = rows.find((r) => r.provider === id);
			if (!row) {
				const keyId = id === "github" && source === "gh-cli" ? "gh-cli" : providerKeyId(id, config);
				row = { provider: id, keyId, period: null, unit: "req", limit: null, used: 0, used30: 0, observedDays: 0, perDay: null };
				rows.push(row);
			} else if (id === "github" && source === "gh-cli" && row.keyId === "anon") {
				row.keyId = "gh-cli";
			}
			row.live = value;
		}
	}
	for (const row of rows) {
		const live = Number.isFinite(row.live?.used) ? row.live : null;
		const effectiveLimit = live?.limit || row.limit;
		row.runsOut = effectiveLimit
			? projectRunOut({ limit: effectiveLimit, used: live ? live.used : row.used, perDay: row.perDay, period: row.period }, now)
			: null;
	}
	return rows;
}
