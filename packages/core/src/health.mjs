import { createHash } from "node:crypto";
import path from "node:path";

import { formatCooldownLeft, getCacheDir, KEY_OPTIONAL_PROVIDERS } from "./config.mjs";
import { readJsonFile, updateJsonFile } from "./state-file.mjs";

export { formatCooldownLeft };

/**
 * Circuit breaker for search/fetch providers, keyed by canonical provider id (e.g. "v2ex", not "sov2ex").
 *
 * - Quota / auth failures (HTTP 402 → 6h, HTTP 401 → 24h; plain HTTP 403 never counts to avoid Cloudflare/WAF
 *   false positives; only keyed providers trigger quota cooldowns so keyless 401/402 like protected tweets or
 *   anonymous free-tier caps are never banned long-term) open the breaker on the FIRST hit and bind to `keyId`
 *   (sha256 prefix of the configured key) so swapping keys lifts the cooldown immediately.
 * - Server-side / transport failures (HTTP 5xx, connection resets, DNS failures, network timeouts, 9s
 *   hard-timeout / 12s single-timeout) count as strikes: STRIKES_TO_TRIP (2) within STRIKE_WINDOW_MS (10m)
 *   open the breaker for HEALTH_COOLDOWN_MS (5m).
 * - Repeated no-response cuts (soft-timeout or hedge-cut after >= softTotalMs) count as cuts: CUTS_TO_TRIP (3)
 *   consecutive cuts within STRIKE_WINDOW_MS open the breaker for HEALTH_COOLDOWN_MS with reason "no response (cut)".
 * - Query problems (HTTP 400/404/422), caller aborts and fast hedge-cuts never count. Any success clears transient strikes and cuts.
 */
export const HEALTH_COOLDOWN_MS = 5 * 60_000;
export const QUOTA_COOLDOWN_MS = 6 * 60 * 60_000;
export const AUTH_COOLDOWN_MS = 24 * 60 * 60_000;
const STRIKES_TO_TRIP = 2;
export const CUTS_TO_TRIP = 3;
const STRIKE_WINDOW_MS = 10 * 60_000;
const FILE_NAME = "provider-health.json";

function stateFile() {
	return path.join(getCacheDir(), FILE_NAME);
}

/** Test hook (kept for API compatibility; health now re-reads disk on every call). */
export function _resetProviderHealthMemory() {}

/** Short non-reversible fingerprint of a provider's active credential ("anon" when keyless). */
export function providerKeyId(name, config) {
	const raw = String(config?.keys?.[name] || "").trim();
	if (!raw) return "anon";
	return createHash("sha256").update(raw).digest("hex").slice(0, 8);
}

/**
 * Structured classification of a provider error, or null when it should not affect breaker state.
 * @returns {null | { kind: "quota"|"transient", reason: string, cooldownMs: number }}
 */
export function classifyProviderFailureDetail(err) {
	if (err?.targetError) return null;
	const msg = String(err?.message || err || "");
	const statusMatch = msg.match(/\bHTTP (\d{3})\b/);
	const errStatus = Number(err?.status);
	const status = statusMatch
		? Number(statusMatch[1])
		: Number.isInteger(errStatus) && errStatus >= 100 && errStatus <= 599
			? errStatus
			: 0;

	if (status === 402) {
		return { kind: "quota", reason: "HTTP 402 out of credits", cooldownMs: QUOTA_COOLDOWN_MS };
	}
	if (status === 401) {
		return { kind: "quota", reason: "HTTP 401 invalid key", cooldownMs: AUTH_COOLDOWN_MS };
	}
	// Plain HTTP 403 (Cloudflare, geo-blocks, WAF, GitHub rate limits) must never trip a long auth cooldown.
	if (status === 403) return null;
	if (status) {
		return status >= 500 ? { kind: "transient", reason: `HTTP ${status}`, cooldownMs: HEALTH_COOLDOWN_MS } : null;
	}
	if (/^(?:hard-timeout|timeout)$/i.test(msg.trim()) || /aborted due to timeout|TimeoutError/i.test(msg) || err?.name === "TimeoutError") {
		return { kind: "transient", reason: "network timeout", cooldownMs: HEALTH_COOLDOWN_MS };
	}
	if (/fetch failed|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EPIPE|socket hang up|UND_ERR/i.test(msg)) {
		return { kind: "transient", reason: "network error", cooldownMs: HEALTH_COOLDOWN_MS };
	}
	return null;
}

/** Returns a short reason when `err` is a provider-side failure worth tripping/striking, else "". */
export function classifyProviderFailure(err) {
	return classifyProviderFailureDetail(err)?.reason || "";
}

function quotaProtectsEntry(prev, now, keyId) {
	if (prev?.kind !== "quota" || typeof prev.until !== "number" || prev.until <= now) return false;
	// Rotating to a different real key supersedes the old key's quota cooldown; anonymous fallback
	// (!keyId || keyId === "anon") preserves the active key's quota cooldown until cleared or rotated.
	if (keyId && keyId !== "anon" && prev.keyId && prev.keyId !== keyId) return false;
	return true;
}

function applyTransientStrike(prev, detail, now) {
	const fresh = typeof prev.lastStrikeAt === "number" && now - prev.lastStrikeAt <= STRIKE_WINDOW_MS;
	const strikes = (fresh ? prev.strikes || 0 : 0) + 1;
	const next = { ...prev, kind: "transient", strikes, lastStrikeAt: now, reason: detail.reason };
	delete next.keyId;
	let tripped = false;
	if (strikes >= STRIKES_TO_TRIP) {
		next.until = now + detail.cooldownMs;
		next.tripCount = strikes;
		tripped = !(typeof prev.until === "number" && prev.until > now);
	}
	return { next, tripped };
}

function applyTransientCut(prev, now) {
	const fresh = typeof prev.lastCutAt === "number" && now - prev.lastCutAt <= STRIKE_WINDOW_MS;
	const cuts = (fresh ? prev.cuts || 0 : 0) + 1;
	const next = { ...prev, kind: "transient", cuts, lastCutAt: now };
	let tripped = false;
	if (cuts >= CUTS_TO_TRIP) {
		next.until = now + HEALTH_COOLDOWN_MS;
		next.reason = "no response (cut)";
		next.tripCount = cuts;
		tripped = !(typeof prev.until === "number" && prev.until > now);
	}
	return { next, tripped };
}

export function recordProviderSuccess(name, now = Date.now(), keyId) {
	updateJsonFile(stateFile(), (state) => {
		const prev = state[name];
		if (!prev) return null;
		if (quotaProtectsEntry(prev, now, keyId)) {
			if ((!keyId || keyId === "anon") && prev.transient) {
				const next = { ...prev };
				delete next.transient;
				state[name] = next;
				return state;
			}
			return null;
		}
		delete state[name];
		return state;
	});
}

export function clearProviderHealth(name) {
	updateJsonFile(stateFile(), (state) => {
		if (!state[name]) return null;
		delete state[name];
		return state;
	});
}

/** Records a provider-side failure; returns true when this call opened the breaker. */
export function recordProviderFailure(name, err, now = Date.now(), keyId) {
	const detail = classifyProviderFailureDetail(err);
	if (!detail) return false;
	// Only keyed providers trip long quota/auth cooldowns (prevents keyless 401 on protected tweets or
	// anonymous 402 free-tier caps from triggering 6h/24h bans or disable-config hints).
	if (detail.kind === "quota" && (!keyId || keyId === "anon")) return false;
	let tripped = false;
	updateJsonFile(stateFile(), (state) => {
		const prev0 = state[name] || {};
		if (detail.kind === "quota") {
			const sameKey = !keyId || !prev0.keyId || prev0.keyId === keyId;
			const alreadyOpen =
				prev0.kind === "quota" && typeof prev0.until === "number" && prev0.until > now && sameKey;
			tripped = !alreadyOpen;
			const next = {
				kind: "quota",
				strikes: 1,
				tripCount: 1,
				lastStrikeAt: now,
				until: now + detail.cooldownMs,
				reason: detail.reason,
			};
			if (keyId) next.keyId = keyId;
			state[name] = next;
			return state;
		}
		if (quotaProtectsEntry(prev0, now, keyId)) {
			if (keyId && keyId !== "anon") return null;
			const res = applyTransientStrike(prev0.transient || {}, detail, now);
			tripped = res.tripped;
			state[name] = { ...prev0, transient: res.next };
			return state;
		}
		const prev = prev0.kind === "quota" ? {} : prev0;
		const res = applyTransientStrike(prev, detail, now);
		tripped = res.tripped;
		state[name] = res.next;
		return state;
	});
	return tripped;
}

/**
 * Records a no-response cut (soft-timeout or slow hedge-cut).
 * CUTS_TO_TRIP consecutive cuts within STRIKE_WINDOW_MS open the breaker for HEALTH_COOLDOWN_MS.
 * Returns true when this cut opened the breaker.
 */
export function recordProviderCut(name, now = Date.now(), keyId) {
	let tripped = false;
	updateJsonFile(stateFile(), (state) => {
		const prev0 = state[name] || {};
		if (quotaProtectsEntry(prev0, now, keyId)) {
			if (keyId && keyId !== "anon") return null;
			const res = applyTransientCut(prev0.transient || {}, now);
			tripped = res.tripped;
			state[name] = { ...prev0, transient: res.next };
			return state;
		}
		const prev = prev0.kind === "quota" ? {} : prev0;
		const res = applyTransientCut(prev, now);
		tripped = res.tripped;
		state[name] = res.next;
		return state;
	});
	return tripped;
}

/** `{ until, reason, strikes, kind, keyId? }` while the breaker is open for `keyId`, else null. */
export function providerCooldown(name, now = Date.now(), keyId) {
	const entry = readJsonFile(stateFile())[name];
	if (!entry) return null;
	if (typeof entry.until === "number" && entry.until > now) {
		if (!entry.keyId || !keyId || entry.keyId === keyId) {
			return {
				until: entry.until,
				reason: entry.reason || "errors",
				strikes: entry.tripCount || entry.strikes || entry.cuts || STRIKES_TO_TRIP,
				kind: entry.kind || "transient",
				...(entry.keyId ? { keyId: entry.keyId } : {}),
			};
		}
	}
	if ((!keyId || keyId === "anon") && entry.transient && typeof entry.transient.until === "number" && entry.transient.until > now) {
		const t = entry.transient;
		return {
			until: t.until,
			reason: t.reason || "errors",
			strikes: t.tripCount || t.strikes || t.cuts || STRIKES_TO_TRIP,
			kind: "transient",
		};
	}
	return null;
}

export function describeCooldown(name, cd, now = Date.now()) {
	const left = formatCooldownLeft(cd.until, now);
	if (cd.kind === "quota") {
		return `${name} (cooling down: ${cd.reason}, ${left} left)`;
	}
	return `${name} (cooling down: ${cd.reason} x${cd.strikes}, ${left} left)`;
}

export function formatQuotaDisableHint(name, detail) {
	const hrs = Math.max(1, Math.round((detail?.cooldownMs || QUOTA_COOLDOWN_MS) / 3_600_000));
	const reason = detail?.reason || "quota exhausted";
	if (KEY_OPTIONAL_PROVIDERS.has(name)) {
		return `${name}: ${reason}; falling back to keyless for ${hrs}h (rotate the key or run \`oms providers enable ${name}\` to restore early)`;
	}
	return `${name}: ${reason}, skipped for ${hrs}h; to stop retrying: oms providers disable ${name}`;
}

/** Returns a shallow copy of `config` with quota-cooled optional provider keys cleared for keyless fallback. */
export function stripQuotaCooledKeys(config, nowMs = Date.now()) {
	let effective = config;
	for (const id of KEY_OPTIONAL_PROVIDERS) {
		if (!config?.keys?.[id] || providerCooldown(id, nowMs, providerKeyId(id, config))?.kind !== "quota") continue;
		if (effective === config) effective = { ...config, keys: { ...config.keys } };
		effective.keys[id] = "";
	}
	return effective;
}
