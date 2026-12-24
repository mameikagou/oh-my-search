/**
 * Two-tier short-TTL cache (in-process LRU + on-disk JSON files).
 *
 * - Memory tier: survives within a long-lived host (Pi extension, SDK use).
 * - Disk tier: survives across CLI invocations (each `oh-my-search fetch` is a new process).
 * - In-flight coalescing: concurrent requests for the same key share one promise.
 *
 * Disk layout: <cacheDir>/<namespace>/<sha256(key)>.json, dir 0700, files 0600,
 * written atomically (tmp + rename). Pruned opportunistically on write.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { getCacheDir, isTruthy, readEnv } from "./config.mjs";

export const PAGE_CACHE_TTL_MS = 10 * 60 * 1000;
const DEFAULT_MAX_ENTRIES = 50;
const DEFAULT_MAX_TOTAL_BYTES = 20 * 1024 * 1024;
const DEFAULT_MAX_ENTRY_BYTES = 2 * 1024 * 1024;

const TRACKING_PARAM_RE = /^(?:utm_[a-z0-9_]*|fbclid|gclid|dclid|msclkid|mc_cid|mc_eid|igshid|yclid|_hsenc|_hsmkt)$/i;

/**
 * Strict cache-key URL canonicalization.
 * Unlike normalizeUrlForDedup, this keeps every semantically meaningful query
 * param (e.g. ?page=2, ?ref=branch) and only drops tracking params + #fragment.
 */
export function canonicalCacheUrl(rawUrl) {
	try {
		const u = new URL(String(rawUrl || "").trim());
		u.hash = "";
		u.hostname = u.hostname.toLowerCase();
		for (const key of [...u.searchParams.keys()]) {
			if (TRACKING_PARAM_RE.test(key)) u.searchParams.delete(key);
		}
		if ((u.protocol === "https:" && u.port === "443") || (u.protocol === "http:" && u.port === "80")) {
			u.port = "";
		}
		return u.href;
	} catch {
		return String(rawUrl || "").trim();
	}
}

export function isCacheDisabledByEnv() {
	return isTruthy(readEnv("NO_CACHE"));
}

function sha256(text) {
	return crypto.createHash("sha256").update(text).digest("hex");
}

export function createStore(options = {}) {
	const namespace = options.namespace || "pages";
	const ttlMs = options.ttlMs ?? PAGE_CACHE_TTL_MS;
	const maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
	const maxTotalBytes = options.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES;
	const maxEntryBytes = options.maxEntryBytes ?? DEFAULT_MAX_ENTRY_BYTES;
	const now = options.now || (() => Date.now());
	const dirOverride = options.dir;

	const memory = new Map(); // key -> { storedAt, value, bytes, ttlMs?, memoryOnly? }
	let memoryBytes = 0;
	const inflight = new Map(); // key -> Promise

	const dir = () => dirOverride || path.join(getCacheDir(), namespace);
	const fileFor = (key) => path.join(dir(), `${sha256(key)}.json`);
	const disabled = () => options.disabled === true || isCacheDisabledByEnv();

	// An entry stored "in the future" (clock moved backwards, or a file from another machine) is not trusted for
	// longer than a minute of skew: otherwise it would stay fresh for the whole skew plus the TTL.
	const isExpired = (storedAt, entryTtl) => {
		const age = now() - storedAt;
		return age < -60_000 || age > (entryTtl ?? ttlMs);
	};

	function memoryDelete(key) {
		const old = memory.get(key);
		if (!old) return;
		memoryBytes -= old.bytes || 0;
		memory.delete(key);
	}

	function memoryGet(key) {
		const hit = memory.get(key);
		if (!hit) return null;
		if (isExpired(hit.storedAt, hit.ttlMs)) {
			memoryDelete(key);
			return null;
		}
		// LRU touch
		memory.delete(key);
		memory.set(key, hit);
		return hit;
	}

	function memorySet(key, record) {
		memoryDelete(key);
		memory.set(key, record);
		memoryBytes += record.bytes || 0;
		// Same entry-count and byte budget as the disk tier, so a long-lived MCP/Pi process can't grow without bound.
		while (memory.size > maxEntries || (memoryBytes > maxTotalBytes && memory.size > 1)) {
			memoryDelete(memory.keys().next().value);
		}
	}

	function diskGet(key) {
		try {
			const raw = JSON.parse(fs.readFileSync(fileFor(key), "utf8"));
			if (!raw || raw.key !== key || typeof raw.storedAt !== "number") return null;
			if (isExpired(raw.storedAt, raw.ttlMs)) return null;
			return raw;
		} catch {
			return null;
		}
	}

	function prune() {
		let entries;
		try {
			entries = fs.readdirSync(dir())
				.filter((name) => name.endsWith(".json") || name.endsWith(".tmp"))
				.map((name) => {
					const full = path.join(dir(), name);
					try {
						const st = fs.statSync(full);
						return { full, name, mtimeMs: st.mtimeMs, size: st.size };
					} catch {
						return null;
					}
				})
				.filter(Boolean);
		} catch {
			return;
		}
		const t = now();
		const alive = [];
		for (const e of entries) {
			const stale = e.name.endsWith(".tmp") ? t - e.mtimeMs > 60_000 : t - e.mtimeMs > ttlMs;
			if (stale) {
				try { fs.unlinkSync(e.full); } catch {}
			} else if (e.name.endsWith(".json")) {
				alive.push(e);
			}
		}
		alive.sort((a, b) => a.mtimeMs - b.mtimeMs); // oldest first
		let total = alive.reduce((s, e) => s + e.size, 0);
		while (alive.length && (alive.length > maxEntries || total > maxTotalBytes)) {
			const victim = alive.shift();
			total -= victim.size;
			try { fs.unlinkSync(victim.full); } catch {}
		}
	}

	function diskSet(key, record) {
		try {
			const d = dir();
			fs.mkdirSync(d, { recursive: true, mode: 0o700 });
			const target = fileFor(key);
			const tmp = `${target}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
			fs.writeFileSync(tmp, record.json, { mode: 0o600 });
			fs.renameSync(tmp, target);
			prune();
		} catch {
			// Cache write failure is never fatal
		}
	}

	return {
		ttlMs,
		/**
		 * @returns {{ value: any, storedAt: number, ttlMs: number, memoryOnly: boolean } | null} ttlMs is this entry's
		 *   lifetime and memoryOnly tells whether it was stored with disk=false, so a rewrite can keep the same policy.
		 */
		get(key) {
			if (disabled()) return null;
			const mem = memoryGet(key);
			if (mem) return { value: mem.value, storedAt: mem.storedAt, ttlMs: mem.ttlMs ?? ttlMs, memoryOnly: Boolean(mem.memoryOnly) };
			const disk = diskGet(key);
			if (disk) {
				const bytes = Buffer.byteLength(JSON.stringify(disk.value));
				memorySet(key, { storedAt: disk.storedAt, value: disk.value, bytes, ttlMs: disk.ttlMs });
				return { value: disk.value, storedAt: disk.storedAt, ttlMs: disk.ttlMs ?? ttlMs, memoryOnly: false };
			}
			return null;
		},
		/**
		 * @param {string} key
		 * @param {any} value JSON-serializable
		 * @param {{ disk?: boolean, ttlMs?: number }} [opts] disk=false keeps the entry in memory only (e.g. private
		 *   repos or degraded fallbacks); ttlMs shortens this entry's lifetime (never extends past the store TTL).
		 */
		set(key, value, opts = {}) {
			if (disabled()) return false;
			const storedAt = now();
			const entryTtl = Number.isFinite(opts.ttlMs) ? Math.min(opts.ttlMs, ttlMs) : undefined;
			const json = JSON.stringify({ v: 1, key, storedAt, ...(entryTtl !== undefined ? { ttlMs: entryTtl } : {}), value });
			const bytes = Buffer.byteLength(json);
			if (bytes > maxEntryBytes) {
				memoryDelete(key);
				try {
					fs.unlinkSync(fileFor(key));
				} catch {}
				return false;
			}
			memorySet(key, { storedAt, value, bytes, ttlMs: entryTtl, memoryOnly: opts.disk === false });
			if (opts.disk !== false) diskSet(key, { json });
			else {
				// Prevent a stale public disk copy from resurrecting after memory eviction or across processes.
				try {
					fs.unlinkSync(fileFor(key));
				} catch {}
			}
			return true;
		},
		delete(key) {
			memoryDelete(key);
			try { fs.unlinkSync(fileFor(key)); } catch {}
		},
		/** Share one in-flight promise per key across concurrent callers. */
		coalesce(key, fn) {
			const existing = inflight.get(key);
			if (existing) return existing;
			const p = Promise.resolve()
				.then(fn)
				.finally(() => inflight.delete(key));
			inflight.set(key, p);
			return p;
		},
		clearMemory() {
			memory.clear();
			memoryBytes = 0;
		},
		_dir: dir,
	};
}

let pageStore = null;
export function getPageStore() {
	if (!pageStore) pageStore = createStore({ namespace: "pages" });
	return pageStore;
}

/** Testing hook: swap the default page store. */
export function setPageStore(store) {
	pageStore = store;
}

/** Recent search results: an agent re-asking the same query within minutes gets the same answer without a refetch. */
export const SEARCH_CACHE_TTL_MS = 5 * 60 * 1000;
let searchStore = null;
export function getSearchStore() {
	if (!searchStore) searchStore = createStore({ namespace: "searches", ttlMs: SEARCH_CACHE_TTL_MS });
	return searchStore;
}

/** Testing hook: swap the default search store. */
export function setSearchStore(store) {
	searchStore = store;
}
