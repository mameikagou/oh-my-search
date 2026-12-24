import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/**
 * Read a JSON object from disk. Always returns a fresh plain object (never null/array).
 * Re-reads on every call so long-lived hosts (MCP / Pi) see cross-process updates.
 */
export function readJsonFile(file) {
	try {
		const raw = JSON.parse(fs.readFileSync(file, "utf8"));
		return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
	} catch {
		return {};
	}
}

/**
 * Atomically write a JSON file (dir 0700, file 0600, random temp suffix + rename).
 * Returns true on success, false if the directory/file could not be written.
 */
export function writeJsonFileAtomic(file, data, { pretty = false } = {}) {
	let tmp = "";
	try {
		fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
		tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
		const text = pretty ? `${JSON.stringify(data, null, 2)}\n` : JSON.stringify(data);
		fs.writeFileSync(tmp, text, { mode: 0o600 });
		fs.renameSync(tmp, file);
		return true;
	} catch {
		if (tmp) {
			try {
				fs.unlinkSync(tmp);
			} catch {
				// ignore cleanup error
			}
		}
		return false;
	}
}

const LOCK_STALE_MS = 5_000;
const LOCK_WAIT_MS = 500;
const STRICT_LOCK_WAIT_MS = 2_000;
const sleepBuffer = new Int32Array(new SharedArrayBuffer(4));
const sleepSync = (ms) => Atomics.wait(sleepBuffer, 0, 0, ms);

function tryBreakStaleLock(lock) {
	const breaker = `${lock}.break`;
	let fd;
	try {
		fd = fs.openSync(breaker, "wx", 0o600);
	} catch (err) {
		if (err?.code === "EEXIST") {
			try {
				if (Date.now() - fs.lstatSync(breaker).mtimeMs > LOCK_STALE_MS) fs.unlinkSync(breaker);
			} catch {
				// already gone or unremovable
			}
		}
		return false;
	}
	try {
		fs.closeSync(fd);
		try {
			const st = fs.lstatSync(lock);
			if (!st.isDirectory() && Date.now() - st.mtimeMs > LOCK_STALE_MS) {
				fs.unlinkSync(lock);
				return true;
			}
		} catch {
			// already replaced, gone, or unremovable
		}
		return false;
	} finally {
		try {
			fs.unlinkSync(breaker);
		} catch {
			// already removed
		}
	}
}

/**
 * Best-effort cross-process lock (`<file>.lock`, created with O_EXCL). Waits up to waitMs; a lock older than
 * LOCK_STALE_MS (crashed holder) is broken via an atomic `.break` file after re-checking mtime. Each lock stores
 * a unique ownership token so a slow holder can never unlink another process's replacement lock.
 * Returns a release function, or null when the lock could not be taken.
 */
function acquireLock(file, waitMs = LOCK_WAIT_MS) {
	const lock = `${file}.lock`;
	const deadline = Date.now() + waitMs;
	const token = `${process.pid}:${randomBytes(8).toString("hex")}`;
	try {
		fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
	} catch {
		return null;
	}
	for (;;) {
		try {
			const fd = fs.openSync(lock, "wx", 0o600);
			try {
				fs.writeFileSync(fd, token);
			} finally {
				fs.closeSync(fd);
			}
			return () => {
				try {
					if (fs.readFileSync(lock, "utf8") === token) fs.unlinkSync(lock);
				} catch {
					// already gone or replaced
				}
			};
		} catch (err) {
			if (err?.code !== "EEXIST") return null;
			let retryImmediately = false;
			try {
				const st = fs.lstatSync(lock);
				if (st.isDirectory()) return null;
				if (Date.now() - st.mtimeMs > LOCK_STALE_MS) {
					retryImmediately = tryBreakStaleLock(lock);
				}
			} catch (statErr) {
				if (statErr?.code !== "ENOENT") return null;
				retryImmediately = true;
			}
			if (Date.now() >= deadline) return null;
			if (!retryImmediately) sleepSync(2 + Math.floor(Math.random() * 4));
		}
	}
}

function readJsonFileStrict(file) {
	let text;
	try {
		text = fs.readFileSync(file, "utf8");
	} catch (err) {
		if (err?.code === "ENOENT") return {};
		throw new Error(`Cannot read ${file}: ${err?.message || err}`);
	}
	if (!text.trim()) return {};
	let parsed;
	try {
		parsed = JSON.parse(text);
	} catch (err) {
		throw new Error(`Refusing to overwrite invalid JSON in ${file}: ${err?.message || err}`);
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new Error(`Refusing to overwrite ${file}: expected a JSON object`);
	}
	return parsed;
}

/**
 * Read-modify-write a JSON state file from disk atomically, under a short cross-process lock so concurrent
 * CLI / MCP / Pi processes don't drop each other's updates.
 * `mutator(current)` receives a fresh object from disk; returning `null` or `undefined` skips writing.
 * With `strict: true`, throws instead of overwriting corrupt JSON or writing without the lock.
 * @returns {{ ok: boolean, state: object }}
 */
export function updateJsonFile(file, mutator, { strict = false, pretty = false } = {}) {
	const release = acquireLock(file, strict ? STRICT_LOCK_WAIT_MS : LOCK_WAIT_MS);
	if (!release) {
		if (strict) throw new Error(`Could not lock ${file} for update; try again`);
		return { ok: false, state: readJsonFile(file) };
	}
	try {
		const current = strict ? readJsonFileStrict(file) : readJsonFile(file);
		const next = mutator(current);
		if (next === null || next === undefined) return { ok: true, state: current };
		const ok = writeJsonFileAtomic(file, next, { pretty });
		if (strict && !ok) throw new Error(`Could not write ${file}`);
		return { ok, state: next };
	} finally {
		release();
	}
}
