/**
 * Per-subcommand CLI argument parsing.
 *
 * `search` is lenient: unknown `-x` / `--xxx` tokens are kept as query text so
 * agents can search for CLI flags (`--dangerously-skip-permissions`), error codes,
 * or `-site:` exclusions without quoting. `fetch` / `providers` stay strict.
 */

import core from "./core.mjs";

export const SEARCH_SPEC = {
	lenient: true,
	valueFlags: ["--num", "--provider", "--domain", "--exclude-domain", "--recency", "--sort", "--max-snippet"],
	boolFlags: ["--json", "--no-cache", "--news"],
	integerFlags: ["--num", "--max-snippet"],
	listFlags: ["--domain", "--exclude-domain"],
	// Keep command examples like `mkdir -p foo`, `grep -r foo` and `grep -n 含义` as query text; let search validate window-like values.
	shortAliases: { "-n": "--num", "-p": "--provider", "-r": "--recency" },
};

export const WIRE_SPEC = {
	lenient: false,
	valueFlags: ["--minutes", "--lang", "--ticker", "--filter", "--source", "--num"],
	boolFlags: ["--json", "--no-cache"],
	integerFlags: ["--minutes", "--num"],
	listFlags: ["--ticker", "--source"],
	shortAliases: { "-n": "--num" },
};

export const FETCH_SPEC = {
	lenient: false,
	valueFlags: ["--max-chars", "--provider", "--objective", "--offset"],
	boolFlags: ["--json", "--raw", "--no-cache"],
	integerFlags: ["--max-chars", "--offset"],
	shortAliases: { "-p": "--provider" },
};

const DEFAULT_ACCEPT = {
	"--num": (v) => /^\d+$/.test(v),
	"--recency": (v) => core.RECENCY_VALUES.includes(v.toLowerCase()) || /^\d+[hdwmy]$/i.test(v),
};

// High-confidence misnamed search/CLI flags: rejected only when paired with a matching value shape so
// technical queries like `mysql --limit` or `git --days ago` stay literal query text.
const RECENCY_USAGE = `-r / --recency <${core.RECENCY_VALUES.join("|")}>`;
const WINDOW_VALUE_RE = /^(?:\d+[hdwmy]?|hour|day|week|month|year|pd|pw|pm|py)$/i;
const COMMON_FLAG_MISTAKES = Object.freeze({
	"--limit": { target: "--num", usage: "-n / --num", accept: (v) => /^\d+$/.test(v) },
	"--max-results": { target: "--num", usage: "-n / --num", accept: (v) => /^\d+$/.test(v) },
	"--count": { target: "--num", usage: "-n / --num", accept: (v) => /^\d+$/.test(v) },
	"--max-chars": { target: "--max-snippet", usage: "--max-snippet", accept: (v) => /^\d+$/.test(v) },
	"--days": { target: "--recency", usage: RECENCY_USAGE, accept: (v) => /^\d+d?$/i.test(v) },
	"--freshness": { target: "--recency", usage: RECENCY_USAGE, accept: (v) => WINDOW_VALUE_RE.test(v) },
	"--time-range": { target: "--recency", usage: RECENCY_USAGE, accept: (v) => WINDOW_VALUE_RE.test(v) },
	"--format": { target: "--json", usage: "--json", accept: (v) => /^(?:json|text|plain|md|markdown)$/i.test(v) },
	"--providers": {
		target: "--provider",
		usage: "-p / --provider",
		accept: (v) => Boolean(core.resolveProviderList(v, { keys: {}, disabledProviders: [] })),
	},
});

function specHasFlag(spec, flag) {
	return spec.valueFlags.includes(flag) || spec.boolFlags.includes(flag);
}

function commonFlagMistake(flagName, value, spec) {
	const key = String(flagName || "").toLowerCase();
	if (!Object.hasOwn(COMMON_FLAG_MISTAKES, key)) return null;
	const rule = COMMON_FLAG_MISTAKES[key];
	if (!specHasFlag(spec, rule.target)) return null;
	if (value !== undefined && rule.accept(String(value))) {
		return `Unknown option: ${flagName} (use ${rule.usage} instead; put -- before query text to search literally)`;
	}
	return null;
}

function shortFlagList(spec) {
	const shorts = new Set();
	for (const f of spec.valueFlags) if (/^-[a-z]$/i.test(f)) shorts.add(f);
	for (const f of Object.keys(spec.shortAliases || {})) shorts.add(f);
	return [...shorts].sort().join(" ");
}

export const PROVIDERS_SPEC = {
	lenient: false,
	valueFlags: [],
	boolFlags: ["--json"],
	integerFlags: [],
};

export const UPDATE_SPEC = {
	lenient: false,
	valueFlags: [],
	boolFlags: ["--check", "--force"],
	integerFlags: [],
};

export const QUOTA_SPEC = {
	lenient: false,
	valueFlags: [],
	boolFlags: ["--json", "--offline"],
	integerFlags: [],
};

const HELP_FLAGS = new Set(["-h", "--help"]);
const VERSION_FLAGS = new Set(["-v", "--version"]);

export function editDistance(a, b) {
	const s = String(a);
	const t = String(b);
	if (s === t) return 0;
	const prev = new Array(t.length + 1).fill(0).map((_, i) => i);
	for (let i = 1; i <= s.length; i++) {
		let diag = prev[0];
		prev[0] = i;
		for (let j = 1; j <= t.length; j++) {
			const tmp = prev[j];
			prev[j] = Math.min(prev[j] + 1, prev[j - 1] + 1, diag + (s[i - 1] === t[j - 1] ? 0 : 1));
			diag = tmp;
		}
	}
	return prev[t.length];
}

function suggestFlag(token, spec) {
	const name = token.split("=")[0];
	if (!/^--[a-z][a-z0-9-]*$/i.test(name)) return null;
	const lower = name.toLowerCase();
	if (!spec.lenient && Object.hasOwn(COMMON_FLAG_MISTAKES, lower) && specHasFlag(spec, COMMON_FLAG_MISTAKES[lower].target)) {
		return COMMON_FLAG_MISTAKES[lower].target;
	}
	let best = null;
	let bestDist = Infinity;
	for (const known of [...spec.valueFlags, ...spec.boolFlags, "--help"]) {
		if (!known.startsWith("--")) continue;
		const d = editDistance(lower, known);
		if (d > 0 && d < bestDist) {
			best = known;
			bestDist = d;
		}
	}
	return bestDist <= 2 ? best : null;
}

/**
 * @returns {{ flags: Record<string, string|boolean>, pos: string[], notices: string[], error: string|null, help: boolean, version: boolean }}
 */
export function parseArgs(argv, spec, options = {}) {
	const flags = {};
	const pos = [];
	const notices = [];
	const valueFlags = new Set(spec.valueFlags);
	const boolFlags = new Set(spec.boolFlags);
	const integerFlags = new Set(spec.integerFlags || []);
	const result = { flags, pos, notices, error: null, help: false, version: false };

	// -h / -v only count as flags when they are the sole argument in lenient mode
	// (so `oh-my-search search ls -h` searches for "ls -h" instead of printing help).
	if (argv.length === 1 && HELP_FLAGS.has(argv[0])) {
		result.help = true;
		return result;
	}
	// Subcommands have no version flag of their own (`oms update -v` must not run an update);
	// only specs that opt in (allowVersion) report it.
	if (spec.allowVersion && argv.length === 1 && VERSION_FLAGS.has(argv[0])) {
		result.version = true;
		return result;
	}

	const fail = (msg) => {
		result.error = msg;
		return result;
	};
	// Repeatable list flags (--domain a --domain b) accumulate as a comma list instead of overwriting.
	const listFlags = new Set(spec.listFlags || []);
	const setValue = (k, v) => {
		flags[k] = listFlags.has(k) && flags[k] ? `${flags[k]},${v}` : v;
	};
	const BOOL_VALUES = { true: true, "1": true, yes: true, false: false, "0": false, no: false };
	const aliases = spec.shortAliases || {};
	const accept = { ...DEFAULT_ACCEPT, ...(options.accept || {}) };
	const keptShort = (token, why) =>
		notices.push(
			`"${token}" kept as search text${why ? ` (${why})` : ""}; search flags: ${shortFlagList(spec)} --domain --recency …; put -- before query text to silence this`,
		);

	for (let i = 0; i < argv.length; i++) {
		const arg = String(argv[i]);
		if (arg === "--") {
			pos.push(...argv.slice(i + 1));
			break;
		}

		if (!spec.lenient && (HELP_FLAGS.has(arg))) {
			result.help = true;
			continue;
		}

		if (arg.startsWith("--") && arg.includes("=")) {
			const eq = arg.indexOf("=");
			const k = arg.slice(0, eq);
			const v = arg.slice(eq + 1);
			if (valueFlags.has(k) && !(integerFlags.has(k) && spec.lenient && !/^\d+$/.test(v))) {
				// `--provider=` with nothing after it is a typo, not a request for the default.
				if (!v.trim()) return fail(`Missing value for ${k}`);
				setValue(k, v);
				continue;
			}
			// --json=true / --raw=false style booleans.
			if (boolFlags.has(k) && Object.hasOwn(BOOL_VALUES, v.toLowerCase())) {
				if (BOOL_VALUES[v.toLowerCase()]) flags[k] = true;
				else delete flags[k];
				continue;
			}
			if (boolFlags.has(k) && !spec.lenient) return fail(`Invalid value for ${k}: ${v} (use true or false)`);
			if (!spec.lenient) {
				const hint = suggestFlag(arg, spec);
				return fail(`Unknown option: ${k}${hint ? ` (did you mean ${hint}?)` : ""}`);
			}
			const mistake = commonFlagMistake(k, v, spec);
			if (mistake) return fail(mistake);
			const hint = suggestFlag(arg, spec);
			if (hint) notices.push(`treated "${arg}" as query text; did you mean ${hint}?`);
			pos.push(arg);
			continue;
		}

		const isKnownOptionToken = (tok) => {
			if (tok === "--" || tok === "-h" || tok === "--help") return true;
			if (boolFlags.has(tok) || valueFlags.has(tok) || Object.hasOwn(aliases, tok)) return true;
			if (tok.startsWith("--") && tok.includes("=")) {
				const k = tok.slice(0, tok.indexOf("="));
				return boolFlags.has(k) || valueFlags.has(k);
			}
			return false;
		};

		if (Object.hasOwn(aliases, arg)) {
			const long = aliases[arg];
			const next = argv[i + 1];
			if (!spec.lenient) {
				if (next === undefined || !String(next).trim() || isKnownOptionToken(String(next))) return fail(`Missing value for ${arg}`);
				flags[long] = String(next);
				i++;
				continue;
			}
			const ok = accept[long];
			if (next !== undefined && ok && ok(String(next))) {
				flags[long] = String(next);
				i++;
				continue;
			}
			keptShort(
				next === undefined ? arg : `${arg} ${next}`,
				next === undefined ? "" : `"${next}" is not a valid ${long.slice(2)} value`,
			);
			pos.push(arg);
			continue;
		}

		if (valueFlags.has(arg)) {
			const next = argv[i + 1];
			if (integerFlags.has(arg) && spec.lenient) {
				// `-n` / `--num` only count as flags when followed by an integer;
				// otherwise keep them as query text (e.g. `grep -n 含义`).
				if (next !== undefined && /^\d+$/.test(String(next))) {
					flags[arg] = String(next);
					i++;
				} else {
					if (/^-[a-z]$/i.test(arg)) keptShort(arg, "not followed by a number");
					pos.push(arg);
				}
				continue;
			}
			if (next === undefined) {
				if (spec.lenient) {
					notices.push(`"${arg}" has no value; treated as query text`);
					pos.push(arg);
					continue;
				}
				return fail(`Missing value for ${arg}`);
			}
			if (!String(next).trim() || isKnownOptionToken(String(next))) return fail(`Missing value for ${arg}`);
			setValue(arg, String(next));
			i++;
			continue;
		}

		if (boolFlags.has(arg)) {
			flags[arg] = true;
			continue;
		}

		if (arg.startsWith("-") && arg.length > 1) {
			if (!spec.lenient) {
				const hint = suggestFlag(arg, spec);
				return fail(`Unknown option: ${arg}${hint ? ` (did you mean ${hint}?)` : ""}`);
			}
			const mistake = commonFlagMistake(arg, argv[i + 1], spec);
			if (mistake) return fail(mistake);
			const hint = suggestFlag(arg, spec);
			if (hint) notices.push(`treated "${arg}" as query text; did you mean ${hint}?`);
			else if (/^-[a-z]$/i.test(arg)) keptShort(arg, "");
			pos.push(arg);
			continue;
		}

		pos.push(arg);
	}

	if (!spec.lenient) {
		for (const k of integerFlags) {
			if (flags[k] !== undefined && !/^\d+$/.test(String(flags[k]))) {
				return fail(`Invalid value for ${k}: "${flags[k]}" (expected a non-negative integer)`);
			}
		}
	}
	return result;
}
