import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import core from "./core.mjs";

const { getCacheDir, isTruthy, readEnv, readJsonFile, updateJsonFile, writeJsonFileAtomic } = core;

// Read-only "new version available" hint. The command itself never waits on the network:
// it only reads a local state file; a detached child refreshes that file at most once per 24h.
export const UPDATE_SOURCE_URL = "https://raw.githubusercontent.com/mameikagou/oh-my-search/main/package.json";
export const UPDATE_INTERVAL_MS = 24 * 60 * 60 * 1000;
export const UPDATE_RETRY_MS = 6 * 60 * 60 * 1000; // after a failed check
const SPAWN_GUARD_MS = 2 * 60 * 1000; // concurrent CLI calls spawn at most one checker

export const NPM_INSTALL_SPEC = "github:mameikagou/oh-my-search";
// The @oh-my-search/* npm scope is not published: a standalone CLI copy also updates from GitHub
// (never `npm i -g @oh-my-search/cli`, which would install whatever someone else publishes under that name).
export const STANDALONE_NPM_SPEC = NPM_INSTALL_SPEC;

/** OMS_NO_UPDATE_CHECK=1 (legacy FREE_WEB_NO_UPDATE_CHECK=1 still honored). */
export function isUpdateCheckDisabled(env = process.env) {
	return isTruthy(readEnv("NO_UPDATE_CHECK", env));
}

/** Package name in `<dir>/package.json`, or "" when it can't be read. */
function packageNameAt(dir) {
	try {
		return String(JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"))?.name || "");
	} catch {
		return "";
	}
}

function realpathOr(p) {
	try {
		return fs.realpathSync(p);
	} catch {
		return path.resolve(p);
	}
}

/**
 * How this copy was installed.
 *   - git: only an oh-my-search checkout. The first `.git` found walking up from `fromDir` (packages/cli) must sit in
 *     a dir whose package.json is named "oh-my-search" and whose packages/cli is this very CLI. Anything else
 *     (a host project vendoring us, a monorepo, a dotfiles repo) is never `git pull`ed. Never under node_modules.
 *   - npm: everything else; `spec` is what `npm i -g` should install (the root package from GitHub, or the
 *     standalone @oh-my-search/cli package when this CLI was installed on its own).
 * @returns {{ kind: "git", dir: string } | { kind: "npm", spec: string }}
 */
export function detectInstall(fromDir) {
	const start = fromDir ? path.resolve(fromDir) : "";
	const standalone =
		Boolean(start) &&
		packageNameAt(start) === "@oh-my-search/cli" &&
		packageNameAt(path.resolve(start, "..", "..")) !== "oh-my-search";
	const npm = { kind: "npm", spec: standalone ? STANDALONE_NPM_SPEC : NPM_INSTALL_SPEC };
	if (!start || start.split(path.sep).includes("node_modules")) return npm;
	let dir = start;
	for (let i = 0; i < 6; i++) {
		if (fs.existsSync(path.join(dir, ".git"))) {
			const ours =
				packageNameAt(dir) === "oh-my-search" && realpathOr(path.join(dir, "packages", "cli")) === realpathOr(start);
			return ours ? { kind: "git", dir } : npm;
		}
		const parent = path.dirname(dir);
		if (parent === dir) break;
		dir = parent;
	}
	return npm;
}

/** npm on Windows is a .cmd shim: it needs a shell (Node refuses to spawn .cmd/.bat directly since 20.12). */
export function updateCommandFor(install, platform = process.platform) {
	if (install?.kind === "git") {
		return { display: `git -C ${install.dir} pull --ff-only`, file: "git", args: ["-C", install.dir, "pull", "--ff-only"], shell: false };
	}
	const spec = install?.spec || NPM_INSTALL_SPEC;
	const display = `npm i -g ${spec}`;
	// Windows: npm is a .cmd shim and needs a shell. Pass one fixed command string (spec is a constant, no user
	// input) instead of shell:true + an args array, which Node escapes poorly and deprecates (DEP0190).
	if (platform === "win32") return { display, file: display, args: [], shell: true };
	return { display, file: "npm", args: ["i", "-g", spec], shell: false };
}

function stateFile() {
	return path.join(getCacheDir(), "update-check.json");
}

export function readUpdateState() {
	const s = readJsonFile(stateFile());
	return Object.keys(s).length ? s : null;
}

/** @returns {boolean} false when the cache dir is not writable */
function writeUpdateState(state) {
	return writeJsonFileAtomic(stateFile(), state);
}

/** Numeric semver compare; a prerelease sorts before its release. Returns -1, 0 or 1. */
export function compareVersions(a, b) {
	const parse = (v) => {
		const [core, pre = ""] = String(v || "").trim().replace(/^v/, "").split("-", 2);
		return { nums: core.split(".").map((n) => Number.parseInt(n, 10) || 0), pre };
	};
	const x = parse(a);
	const y = parse(b);
	for (let i = 0; i < 3; i++) {
		const d = (x.nums[i] || 0) - (y.nums[i] || 0);
		if (d) return d > 0 ? 1 : -1;
	}
	if (x.pre === y.pre) return 0;
	if (!x.pre) return 1;
	if (!y.pre) return -1;
	return x.pre > y.pre ? 1 : -1;
}

/** One stderr line when the cached latest version is newer than ours, else null. */
export function updateNotice({ currentVersion, installDir, state = readUpdateState(), cliName = "oh-my-search" }) {
	const latest = state?.latestVersion;
	if (!latest || compareVersions(latest, currentVersion) <= 0) return null;
	return `[oh-my-search] v${latest} is available (you have v${currentVersion}). Update: ${cliName} update  (or ${updateCommandFor(detectInstall(installDir)).display}; silence: OMS_NO_UPDATE_CHECK=1)`;
}

/** Whether a background refresh is due (24h after success, 6h after failure, not while one is running). */
export function isUpdateCheckDue(state, now = Date.now()) {
	if (!state) return true;
	if (state.checkingAt && now - state.checkingAt < SPAWN_GUARD_MS) return false;
	const last = Number(state.checkedAt) || 0;
	return now - last > (state.ok === false ? UPDATE_RETRY_MS : UPDATE_INTERVAL_MS);
}

/** Fire-and-forget: spawn a detached `--internal-update-check` child if due. Never throws, never waits. */
export function maybeScheduleUpdateCheck(scriptPath, { env = process.env } = {}) {
	if (isUpdateCheckDisabled(env)) return false;
	try {
		// Check-and-claim under the state-file lock: concurrent CLI calls spawn at most one checker.
		let claimed = false;
		const { ok } = updateJsonFile(stateFile(), (cur) => {
			const state = cur && Object.keys(cur).length ? cur : null;
			if (!isUpdateCheckDue(state)) return null;
			claimed = true;
			return { ...(state || {}), checkingAt: Date.now() };
		});
		// Unwritable cache dir: the guard can't be recorded, so every call would spawn a checker. Skip instead.
		if (!claimed || !ok) return false;
		const child = spawn(process.execPath, [scriptPath, "--internal-update-check"], {
			detached: true,
			stdio: "ignore",
			windowsHide: true,
		});
		child.on("error", () => {});
		child.unref();
		return true;
	} catch {
		return false;
	}
}

/** Body of the detached child: one 5s GET of package.json on raw.githubusercontent.com (no GitHub API quota). */
export async function runUpdateCheck({ fetchImpl = globalThis.fetch, now = Date.now, throwOnError = false } = {}) {
	const prev = readUpdateState() || {};
	try {
		const res = await fetchImpl(UPDATE_SOURCE_URL, {
			headers: { accept: "application/json", "user-agent": "oh-my-search-update-check" },
			signal: AbortSignal.timeout(5000),
		});
		if (!res.ok) throw new Error(`HTTP ${res.status}`);
		const version = String((await res.json())?.version || "").trim();
		if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version)) throw new Error("no version");
		writeUpdateState({ checkedAt: now(), ok: true, latestVersion: version });
		return version;
	} catch (err) {
		// keep the last known version; retry later
		writeUpdateState({ checkedAt: now(), ok: false, ...(prev.latestVersion ? { latestVersion: prev.latestVersion } : {}) });
		if (throwOnError) throw err;
		return null;
	}
}
