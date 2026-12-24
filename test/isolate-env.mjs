import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Isolate each test worker from the host's ~/.cache/oh-my-search and ~/.config/oh-my-search.
// Clearing OMS_* / FREE_WEB_* and pointing XDG_* at a per-process temp dir keeps tests off
// real user state while allowing individual tests to override OMS_* or legacy FREE_WEB_*.
const root = fs.mkdtempSync(path.join(os.tmpdir(), "oms-test-env-"));
const xdgCache = path.join(root, "cache");
const xdgConfig = path.join(root, "config");
fs.mkdirSync(path.join(xdgCache, "oh-my-search"), { recursive: true });
fs.mkdirSync(xdgConfig, { recursive: true });

for (const key of ["OMS_CACHE_DIR", "FREE_WEB_CACHE_DIR", "OMS_CONFIG", "FREE_WEB_CONFIG"]) {
	delete process.env[key];
}
process.env.XDG_CACHE_HOME = xdgCache;
process.env.XDG_CONFIG_HOME = xdgConfig;
process.env.OMS_NO_UPDATE_CHECK = "1";

process.once("exit", () => {
	try {
		fs.rmSync(root, { recursive: true, force: true });
	} catch {}
});
