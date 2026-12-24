/**
 * Structured GitHub fetch route (used automatically by fetchPage for github.com URLs).
 *
 *   blob/raw      -> raw.githubusercontent.com (0 REST quota)
 *   tree          -> contents API + raw README (1 REST call; bounded slash-branch retry)
 *   user/org      -> user profile + pushed repos + raw profile README (1–2 REST calls)
 *   repo root     -> repo metadata + raw README (1 REST call; /readme fallback = 2 max)
 *   issues/N      -> issue + latest comments page          (2 REST calls)
 *   pull/N        -> pull + latest comments + latest commits (3 calls; +reviews when quota allows)
 *   releases      -> releases API (1 call; releases.atom fallback when quota is exhausted)
 *
 * Auth: GITHUB_TOKEN / GH_TOKEN / config githubToken. `gh auth token` is consulted
 * ONLY when OMS_GITHUB_USE_GH_CLI=1 (or config githubUseGhCli: true).
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import path from "node:path";
import { createStore } from "../cache.mjs";
import { getCacheDir } from "../config.mjs";
import { readJsonFile, updateJsonFile } from "../state-file.mjs";
import { decodeHtmlEntities, htmlToMarkdown } from "../html.mjs";
import { fetchText, USER_AGENT } from "../http.mjs";

const API = "https://api.github.com";
const COMMENTS_PER_PAGE = 30;
const MAX_COMMENTS_SHOWN = 15;
const MAX_COMMITS_SHOWN = 10;
const MAX_TREE_ENTRIES = 200;
const MAX_TREE_README_BYTES = 512 * 1024;
const BODY_LIMIT = 4000;
const COMMENT_LIMIT = 3000;
const GH_CLI_CACHE_MS = 10 * 60 * 1000;
export const RESERVED_OWNERS = new Set([
	"settings", "orgs", "marketplace", "explore", "topics", "search", "notifications",
	"sponsors", "login", "join", "features", "pricing", "about", "collections", "trending",
	"apps", "users", "enterprise", "customer-stories", "security", "codespaces", "new",
	"issues", "pulls", "advisories", "copilot", "dashboard", "stars", "watching", "readme",
	"resources", "solutions", "site", "contact", "account", "events",
]);
const MAINTAINER_ROLES = new Set(["OWNER", "MEMBER", "COLLABORATOR", "CONTRIBUTOR"]);

export class GithubQuotaError extends Error {
	constructor(message) {
		super(message);
		this.name = "GithubQuotaError";
	}
}

// ---------------------------------------------------------------------------
// URL routing
// ---------------------------------------------------------------------------

/**
 * @returns {null | { kind: "blob"|"tree"|"issue"|"pull"|"releases"|"user"|"repo", owner: string, repo?: string,
 *   reposOnly?: boolean, number?: number, rawPath?: string, filePath?: string, dirPath?: string, segments?: string[],
 *   ref?: string, tag?: string, latest?: boolean, fragment: string }}
 */
export function parseGithubUrl(rawUrl) {
	let u;
	try {
		u = new URL(String(rawUrl || "").trim());
	} catch {
		return null;
	}
	const host = u.hostname.toLowerCase().replace(/^www\./, "");
	const rawSegs = u.pathname.split("/").filter(Boolean);
	const segs = rawSegs.map((s) => {
		try {
			return decodeURIComponent(s);
		} catch {
			return s;
		}
	});
	const fragment = u.hash || "";

	if (host === "raw.githubusercontent.com") {
		if (segs.length < 4) return null;
		const [owner, repo, ...rest] = segs;
		if (!isSafeRepoName(owner) || !isSafeRepoName(repo) || !rest.every(isSafePathSegment)) return null;
		return { kind: "blob", owner, repo, rawPath: rest.join("/"), ref: rest[0], filePath: rest.slice(1).join("/"), fragment };
	}
	if (host !== "github.com") return null;
	if (segs.length === 0) return null;

	const owner = segs[0];
	if (RESERVED_OWNERS.has(owner.toLowerCase()) || !isSafeRepoName(owner)) return null;

	if (segs.length === 1) {
		const tab = (u.searchParams.get("tab") || "").trim().toLowerCase();
		if (tab && tab !== "repositories") return null;
		return { kind: "user", owner, reposOnly: tab === "repositories", fragment };
	}

	const repo = segs[1].replace(/\.git$/i, "");
	if (!isSafeRepoName(repo)) return null;

	if (segs.length === 2) {
		return { kind: "repo", owner, repo, fragment };
	}

	const [, , section, ...rest] = segs;
	if (section === "blob" && rest.length >= 2) {
		// Segments are re-encoded one by one for raw.githubusercontent.com, so a decoded `..` or an encoded `%2F`
		// would let `/nodejs/node/blob/main/..%2F..%2F..%2Fother%2Frepo%2F…` read another repository. Reject.
		if (!rest.every(isSafePathSegment)) return null;
		return { kind: "blob", owner, repo, rawPath: rest.join("/"), ref: rest[0], filePath: rest.slice(1).join("/"), fragment };
	}
	if (section === "tree" && rest.length >= 1) {
		if (!rest.every(isSafePathSegment)) return null;
		return {
			kind: "tree",
			owner,
			repo,
			ref: rest[0],
			dirPath: rest.slice(1).join("/"),
			segments: rest,
			fragment,
		};
	}
	if ((section === "issues" || section === "pull") && /^\d+$/.test(rest[0] || "")) {
		return { kind: section === "pull" ? "pull" : "issue", owner, repo, number: Number(rest[0]), fragment };
	}
	if (section === "releases") {
		if (rest.length === 0) return { kind: "releases", owner, repo, fragment };
		if (rest[0] === "latest" && rest.length === 1) return { kind: "releases", owner, repo, latest: true, fragment };
		if (rest[0] === "tag" && rest.length >= 2) return { kind: "releases", owner, repo, tag: rest.slice(1).join("/"), fragment };
	}
	return null;
}

const REPO_NAME_RE = /^[A-Za-z0-9_.-]+$/;

function isSafeRepoName(name) {
	return REPO_NAME_RE.test(name) && name !== "." && name !== "..";
}

/** A decoded path segment that can't climb out of, or re-split, the repo path. */
function isSafePathSegment(seg) {
	return Boolean(seg) && seg !== "." && seg !== ".." && !/[\\/]/.test(seg) && !/[\u0000-\u001f]/.test(seg);
}

export function isGithubFetchUrl(rawUrl) {
	return parseGithubUrl(rawUrl) !== null;
}

// ---------------------------------------------------------------------------
// Token resolution (gh CLI is strictly opt-in)
// ---------------------------------------------------------------------------

let ghCliCache = null; // { token, at }
let ghCliRunner = defaultGhCliRunner;

function defaultGhCliRunner() {
	return new Promise((resolve) => {
		try {
			execFile("gh", ["auth", "token"], { timeout: 3000, windowsHide: true }, (err, stdout) => {
				if (err) return resolve("");
				resolve(String(stdout || "").trim());
			});
		} catch {
			resolve("");
		}
	});
}

/** Testing hook. Pass null to restore the default runner. */
export function _setGhCliRunner(fn) {
	ghCliRunner = fn || defaultGhCliRunner;
	ghCliCache = null;
}

/**
 * @returns {Promise<{ token: string, source: "env"|"gh-cli"|"anonymous" }>}
 */
export async function resolveGithubToken(config) {
	const explicit = String(config?.keys?.github || "").trim();
	if (explicit) return { token: explicit, source: "env" };
	if (!config?.github?.useGhCli) return { token: "", source: "anonymous" };
	if (ghCliCache && Date.now() - ghCliCache.at < GH_CLI_CACHE_MS) {
		return ghCliCache.token ? { token: ghCliCache.token, source: "gh-cli" } : { token: "", source: "anonymous" };
	}
	let token = "";
	try {
		token = String((await ghCliRunner()) || "").trim();
	} catch {
		token = "";
	}
	// Cache failures too, so a missing/unauthenticated gh is not re-spawned on every call.
	ghCliCache = { token, at: Date.now() };
	return token ? { token, source: "gh-cli" } : { token: "", source: "anonymous" };
}

// ---------------------------------------------------------------------------
// Rate-limit bookkeeping (shared across CLI invocations)
// ---------------------------------------------------------------------------

function stateFile() {
	return path.join(getCacheDir(), "github-state.json");
}

function loadRateState() {
	return readJsonFile(stateFile());
}

export function tokenRateKey(token) {
	return token ? `auth:${createHash("sha256").update(token).digest("hex").slice(0, 16)}` : "anon";
}

function isAbortError(signal, err) {
	return Boolean(signal?.aborted || err?.name === "AbortError");
}

function ignoreNonAbort(signal, fallback) {
	return (err) => {
		if (isAbortError(signal, err)) throw err;
		return typeof fallback === "function" ? fallback(err) : fallback;
	};
}

function recordRate(rateKey, headers) {
	// A missing header must stay "unknown" — Number(null) would read as 0 and fake an exhausted quota.
	const rawRemaining = headers?.get?.("x-ratelimit-remaining");
	const remaining = rawRemaining == null || rawRemaining === "" ? NaN : Number(rawRemaining);
	const reset = Number(headers?.get?.("x-ratelimit-reset"));
	const limit = Number(headers?.get?.("x-ratelimit-limit"));
	const resource = String(headers?.get?.("x-ratelimit-resource") || "core");
	if (!Number.isFinite(remaining) || resource !== "core") return null;
	const entry = { remaining, reset: Number.isFinite(reset) ? reset : 0, limit: Number.isFinite(limit) ? limit : 0, at: Date.now() };
	updateJsonFile(stateFile(), (state) => ({ ...state, [rateKey]: entry })); // non-fatal on failure
	return entry;
}

// Repo visibility (public/private) — the issue & release payloads don't carry it. Cached in the state file:
// "private" for 24h, "public" only for 1h, so a repo that is switched to private stops being cached on disk soon.
const VISIBILITY_TTL_MS = 24 * 60 * 60 * 1000;
const PUBLIC_VISIBILITY_TTL_MS = 60 * 60 * 1000;

function visibilityKey(owner, repo) {
	return `${owner}/${repo}`.toLowerCase();
}

const visibilityTtl = (entry) => (entry?.public ? PUBLIC_VISIBILITY_TTL_MS : VISIBILITY_TTL_MS);

/** @returns {boolean | undefined} true = public, false = private, undefined = unknown/expired */
export function knownRepoPublic(owner, repo) {
	const entry = loadRateState().visibility?.[visibilityKey(owner, repo)];
	if (!entry || typeof entry.public !== "boolean" || Date.now() - (entry.at || 0) > visibilityTtl(entry)) return undefined;
	return entry.public;
}

function recordRepoPublic(owner, repo, isPublic) {
	updateJsonFile(stateFile(), (state) => {
		const vis = state.visibility && typeof state.visibility === "object" ? { ...state.visibility } : {};
		const now = Date.now();
		for (const [k, v] of Object.entries(vis)) {
			if (now - (v?.at || 0) > visibilityTtl(v)) delete vis[k];
		}
		vis[visibilityKey(owner, repo)] = { public: Boolean(isPublic), at: now };
		return { ...state, visibility: vis };
	});
}

/** Authenticated only: one GET /repos/{o}/{r} per repo per 24h. Any failure → treat as private (memory-only cache). */
async function resolveRepoPublic(route, ctx) {
	const known = knownRepoPublic(route.owner, route.repo);
	if (known !== undefined) return known;
	try {
		const repo = await ghApi(`/repos/${route.owner}/${route.repo}`, ctx);
		const isPublic = repo?.private === false;
		recordRepoPublic(route.owner, route.repo, isPublic);
		return isPublic;
	} catch (err) {
		if (isAbortError(ctx.signal, err)) throw err;
		return false;
	}
}

/** Known remaining REST quota for this rate key ("anon" or "auth:<fingerprint>"), or Infinity when unknown/expired. */
export function knownRemaining(rateKey) {
	const entry = loadRateState()[rateKey];
	if (!entry || !Number.isFinite(entry.remaining)) return Infinity;
	if (entry.reset && entry.reset * 1000 <= Date.now()) return Infinity;
	return entry.remaining;
}

function resetLabel(rateKey) {
	const entry = loadRateState()[rateKey];
	if (!entry?.reset) return "";
	const d = new Date(entry.reset * 1000);
	return ` (resets ${d.toISOString().slice(11, 16)} UTC)`;
}

function quotaError(authKind, rateKey = authKind) {
	const hint = authKind === "anon"
		? "anonymous limit is 60 req/h; set GITHUB_TOKEN (or OMS_GITHUB_USE_GH_CLI=1 to reuse a gh login) for 5,000/h"
		: "authenticated quota exhausted";
	return new GithubQuotaError(`GitHub API quota low${resetLabel(rateKey)}: ${hint}`);
}

// ---------------------------------------------------------------------------
// HTTP helpers
// ---------------------------------------------------------------------------

function apiHeaders(token) {
	const headers = {
		accept: "application/vnd.github+json",
		"user-agent": "oh-my-search",
		"x-github-api-version": "2022-11-28",
	};
	if (token) headers.authorization = `Bearer ${token}`;
	return headers;
}

// ETag revalidation store: { etag, body } per API path. Public data may go to disk
// (<cacheDir>/github-etag/); anything fetched with a token for a repo not confirmed public stays in memory.
const ETAG_TTL_MS = 24 * 60 * 60 * 1000;
let etagStore = null;
function getEtagStore() {
	if (!etagStore) {
		etagStore = createStore({ namespace: "github-etag", ttlMs: ETAG_TTL_MS, maxEntries: 300, maxTotalBytes: 20 * 1024 * 1024 });
	}
	return etagStore;
}
/** Test hook: replace the ETag store (null = recreate lazily). */
export function _setGithubEtagStore(store) {
	etagStore = store;
}

function etagKey(apiPath, ctx) {
	// Responses differ per identity (private repos, permissions): key by a token fingerprint, never the token.
	const who = ctx.rateKey || tokenRateKey(ctx.token);
	return `${who}|${apiPath}`;
}

async function ghApi(apiPath, ctx) {
	const store = getEtagStore();
	const key = etagKey(apiPath, ctx);
	const prior = store.get(key)?.value;
	const headers = apiHeaders(ctx.token);
	if (prior?.etag) headers["if-none-match"] = prior.etag;
	const { response, body } = await fetchText(`${API}${apiPath}`, {
		method: "GET",
		headers,
		timeoutMs: 10000,
		signal: ctx.signal,
	});
	ctx.calls++;
	const rate = recordRate(ctx.rateKey, response.headers);
	if (rate) ctx.remaining = rate.remaining;
	if (response.status === 304 && prior) {
		// Unchanged. GitHub doesn't charge an authorized 304 against the rate limit (anonymous ones still count).
		ctx.etagHits = (ctx.etagHits || 0) + 1;
		return JSON.parse(prior.body);
	}
	if (response.status === 403 || response.status === 429) {
		if (rate && rate.remaining <= 0) throw quotaError(ctx.authKind, ctx.rateKey);
		throw new Error(`GitHub API HTTP ${response.status}: ${body.slice(0, 160)}`);
	}
	if (response.status === 404) {
		const err = new Error(`GitHub API 404 for ${apiPath}${ctx.token ? "" : " (private repo? set GITHUB_TOKEN)"}`);
		err.status = 404;
		throw err;
	}
	if (!response.ok) {
		const err = new Error(`GitHub API HTTP ${response.status}: ${body.slice(0, 160)}`);
		err.status = response.status;
		throw err;
	}
	const data = JSON.parse(body);
	const payloadPrivate =
		typeof data?.private === "boolean"
			? data.private
			: typeof data?.base?.repo?.private === "boolean"
				? data.base.repo.private
				: undefined;
	if (payloadPrivate !== undefined && ctx.owner && ctx.repo && !ctx.alwaysPublic) {
		recordRepoPublic(ctx.owner, ctx.repo, !payloadPrivate);
	}
	const etag = response.headers.get("etag");
	if (etag) {
		// Anonymous answers are public by definition; with a token only public user endpoints or repos confirmed public go to disk.
		const isPublic =
			!ctx.token ||
			ctx.alwaysPublic ||
			(payloadPrivate !== undefined
				? !payloadPrivate
				: Boolean(ctx.owner && ctx.repo && knownRepoPublic(ctx.owner, ctx.repo) === true));
		store.set(key, { etag, body }, { disk: Boolean(isPublic) });
	}
	return data;
}

async function ghApiRaw(apiPath, ctx) {
	const headers = { ...apiHeaders(ctx.token), accept: "application/vnd.github.raw" };
	const { response, body } = await fetchText(`${API}${apiPath}`, {
		method: "GET",
		headers,
		timeoutMs: 10000,
		signal: ctx.signal,
	});
	ctx.calls++;
	const rate = recordRate(ctx.rateKey, response.headers);
	if (rate) ctx.remaining = rate.remaining;
	if (!response.ok) return null;
	return body.replace(/\r\n?/g, "\n");
}

function canAfford(ctx, n) {
	return (Number.isFinite(ctx.remaining) ? ctx.remaining : Infinity) >= n;
}

// ---------------------------------------------------------------------------
// Formatting helpers
// ---------------------------------------------------------------------------

function fmtTime(iso) {
	if (!iso) return "";
	const s = String(iso);
	return s.length >= 16 ? `${s.slice(0, 10)} ${s.slice(11, 16)} UTC` : s;
}

function cleanBody(text) {
	return String(text || "")
		.replace(/\r\n?/g, "\n")
		.replace(/<!--[\s\S]*?-->/g, "") // PR/issue template comments
		.replace(/\n{3,}/g, "\n\n")
		.trim();
}

/** Issue/PR/release bodies written as raw HTML (dependabot, renovate…) → Markdown. */
function bodyToMarkdown(text) {
	const cleaned = cleanBody(text);
	const tagCount = (cleaned.match(/<\/?(?:p|ul|ol|li|details|summary|blockquote|h[1-6]|a|code|br|table|tr|td)\b/gi) || []).length;
	if (tagCount < 6) return cleaned;
	try {
		const md = htmlToMarkdown(`<html><body><article>${cleaned}</article></body></html>`, "https://github.com/").content;
		return md && md.trim().length > 20 ? md.trim() : cleaned;
	} catch {
		return cleaned;
	}
}

function clip(text, limit, moreHint) {
	if (text.length <= limit) return text;
	return `${text.slice(0, limit).trimEnd()}\n\n… (${text.length - limit} more chars${moreHint ? `; ${moreHint}` : ""})`;
}

function formatBytes(bytes) {
	if (!Number.isFinite(bytes) || bytes < 0) return "";
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1).replace(/\.0$/, "")} KB`;
	return `${(bytes / (1024 * 1024)).toFixed(1).replace(/\.0$/, "")} MB`;
}

function roleTag(assoc) {
	const a = String(assoc || "").toUpperCase();
	return MAINTAINER_ROLES.has(a) ? ` [${a}]` : "";
}

function isBot(user) {
	return user?.type === "Bot" || /\[bot\]$/i.test(String(user?.login || ""));
}

function oneLine(text, n) {
	const s = cleanBody(text).replace(/\s+/g, " ").trim();
	return s.length > n ? `${s.slice(0, n)}…` : s;
}

function latestActivityBlock(comments) {
	const humans = comments.filter((c) => !isBot(c.user)).slice(-3).reverse();
	if (!humans.length) return "";
	const lines = humans.map((c) => `- @${c.user?.login || "?"}${roleTag(c.author_association)} · ${fmtTime(c.created_at)}: ${oneLine(c.body, 280)}`);
	return `## Latest activity (newest first)\n${lines.join("\n")}`;
}

function commentsBlock(comments, totalCount, htmlUrl) {
	if (!comments.length) return totalCount ? "" : "## Comments\n(none)";
	const shown = comments.slice(-MAX_COMMENTS_SHOWN);
	const omitted = totalCount - shown.length;
	const parts = [`## Comments (${shown.length} most recent of ${totalCount}, oldest → newest)`];
	if (omitted > 0) parts.push(`(${omitted} earlier comments omitted — see ${htmlUrl})`);
	for (const c of shown) {
		const head = `### @${c.user?.login || "?"}${roleTag(c.author_association)} · ${fmtTime(c.created_at)}${c.updated_at && c.updated_at !== c.created_at ? ` (edited ${fmtTime(c.updated_at)})` : ""}`;
		if (isBot(c.user)) {
			parts.push(`- bot @${c.user?.login} · ${fmtTime(c.created_at)}: ${oneLine(c.body, 160)}`);
			continue;
		}
		parts.push(`${head}\n${clip(bodyToMarkdown(c.body) || "(empty)", COMMENT_LIMIT, c.html_url || "")}`);
	}
	return parts.join("\n\n");
}

const ROLE_FOOTNOTE =
	"_Roles are GitHub `author_association` values (OWNER/MEMBER/COLLABORATOR ≈ maintainers); private org membership may show as CONTRIBUTOR/none. Data via GitHub REST API._";

async function fetchLatestComments(ctx, base, count) {
	if (!count) return { comments: [], note: "" };
	if (!canAfford(ctx, 1)) return { comments: [], note: `(comments skipped: GitHub API quota low${resetLabel(ctx.rateKey)})` };
	const lastPage = Math.max(1, Math.ceil(count / COMMENTS_PER_PAGE));
	const last = await ghApi(`${base}/comments?per_page=${COMMENTS_PER_PAGE}&page=${lastPage}`, ctx);
	let comments = Array.isArray(last) ? last : [];
	if (comments.length < 5 && lastPage > 1 && canAfford(ctx, 1)) {
		const prev = await ghApi(`${base}/comments?per_page=${COMMENTS_PER_PAGE}&page=${lastPage - 1}`, ctx).catch(ignoreNonAbort(ctx.signal, []));
		if (Array.isArray(prev)) comments = [...prev, ...comments];
	}
	return { comments, note: "" };
}

// ---------------------------------------------------------------------------
// Route handlers
// ---------------------------------------------------------------------------

async function fetchRawGithubFile(owner, repo, rawPath, auth, signal) {
	const encodedPath = rawPath.split("/").map(encodeURIComponent).join("/");
	const rawUrl = `https://raw.githubusercontent.com/${owner}/${repo}/${encodedPath}`;
	if (!new URL(rawUrl).pathname.startsWith(`/${owner}/${repo}/`)) {
		throw new Error("unsafe GitHub blob path");
	}
	const attempt = async (token) => {
		const headers = { "user-agent": USER_AGENT, accept: "text/plain,*/*;q=0.8" };
		if (token) headers.authorization = `Bearer ${token}`;
		return fetchText(rawUrl, { method: "GET", headers, timeoutMs: 15000, signal, redirect: "follow" });
	};
	let res = await attempt("");
	let isPrivate = false;
	if (res.response.status === 404 && auth.token) {
		res = await attempt(auth.token);
		isPrivate = res.response.ok;
	}
	if (!res.response.ok) {
		return { ok: false, status: res.response.status, encodedPath };
	}
	const ctype = String(res.response.headers.get("content-type") || "").toLowerCase();
	if (/^(image|video|audio)\//.test(ctype) || ctype.includes("octet-stream") || res.body.includes("\u0000")) {
		throw new Error("binary file; not rendered as text");
	}
	return {
		ok: true,
		status: res.response.status,
		body: res.body.replace(/\r\n?/g, "\n"),
		isPrivate,
		truncated: Boolean(res.truncated),
		encodedPath,
	};
}

async function fetchBlob(route, auth, signal) {
	const res = await fetchRawGithubFile(route.owner, route.repo, route.rawPath, auth, signal);
	if (!res.ok) {
		const hint = res.status === 404 && !auth.token ? " (private repo? set GITHUB_TOKEN)" : "";
		const err = new Error(`raw.githubusercontent HTTP ${res.status}${hint}`);
		err.status = res.status;
		throw err;
	}
	return {
		title: `${route.owner}/${route.repo}: ${route.filePath || route.rawPath} @ ${route.ref || "?"}`,
		finalUrl: `https://github.com/${route.owner}/${route.repo}/blob/${res.encodedPath}`,
		content: res.body,
		source: "github",
		githubKind: "blob",
		private: res.isPrivate,
		upstreamTruncated: res.truncated,
		apiCalls: 0,
	};
}

async function fetchTree(route, ctx, auth) {
	const ownerEnc = encodeURIComponent(route.owner);
	const repoEnc = encodeURIComponent(route.repo);
	const segments = route.segments?.length
		? route.segments
		: [route.ref, ...(route.dirPath ? route.dirPath.split("/") : [])].filter(Boolean);
	const contentsPath = (ref, dirPath) => {
		const encodedDir = dirPath ? `/${dirPath.split("/").map(encodeURIComponent).join("/")}` : "";
		return `/repos/${ownerEnc}/${repoEnc}/contents${encodedDir}?ref=${encodeURIComponent(ref)}`;
	};

	let resolvedRef = route.ref;
	let resolvedDir = route.dirPath || "";
	let data;
	let firstErr = null;
	// REST /contents puts ref in the query string, so slash-containing branches (e.g. feat/foo/src)
	// need a bounded split retry when the naive first-segment ref returns 404.
	const maxSplit = Math.min(segments.length, 4);
	for (let split = 1; split <= maxSplit; split++) {
		const ref = segments.slice(0, split).join("/");
		const dirPath = segments.slice(split).join("/");
		if (split > 1 && !canAfford(ctx, 1)) throw firstErr;
		try {
			data = await ghApi(contentsPath(ref, dirPath), ctx);
			resolvedRef = ref;
			resolvedDir = dirPath;
			break;
		} catch (err) {
			if (err?.status !== 404) throw err;
			firstErr ||= err;
			if (split >= maxSplit) throw firstErr;
		}
	}

	const encodedTreePath = [...resolvedRef.split("/"), ...(resolvedDir ? resolvedDir.split("/") : [])]
		.map(encodeURIComponent)
		.join("/");
	const htmlUrl = `https://github.com/${route.owner}/${route.repo}/tree/${encodedTreePath}`;
	const label = resolvedDir
		? `${route.owner}/${route.repo}/${resolvedDir} @ ${resolvedRef}`
		: `${route.owner}/${route.repo} @ ${resolvedRef}`;

	if (!Array.isArray(data)) {
		if (data?.type === "file") {
			const filePath = data.path || resolvedDir;
			return fetchBlob(
				{ ...route, kind: "blob", rawPath: `${resolvedRef}/${filePath}`, ref: resolvedRef, filePath },
				auth,
				ctx.signal,
			);
		}
		const kind = data?.type || "entry";
		const target = data?.target || data?.submodule_git_url || "";
		const lines = [
			`# ${label}`,
			`**${kind}**${target ? ` → ${target}` : ""}`,
			data?.html_url || htmlUrl,
		];
		return {
			title: label,
			finalUrl: data?.html_url || htmlUrl,
			content: lines.join("\n"),
			source: "github",
			githubKind: "tree",
			meta: { ref: resolvedRef, path: resolvedDir, entryType: kind },
		};
	}

	const byName = (a, b) => String(a?.name || "").localeCompare(String(b?.name || ""));
	const dirs = data.filter((e) => e?.type === "dir").sort(byName);
	const files = data.filter((e) => e?.type !== "dir").sort(byName);
	const ordered = [...dirs, ...files];
	const shown = ordered.slice(0, MAX_TREE_ENTRIES);
	const lines = shown.map((item) => {
		const link = item.html_url ? ` — ${item.html_url}` : "";
		if (item.type === "dir") return `- \`${item.name}/\`${link}`;
		if (item.type === "file") {
			const size = Number.isFinite(item.size) ? ` (${formatBytes(item.size)})` : "";
			return `- \`${item.name}\`${size}${link}`;
		}
		return `- \`${item.name}\` [${item.type || "entry"}]${link}`;
	});
	if (ordered.length > MAX_TREE_ENTRIES) {
		lines.push(`… (${ordered.length - MAX_TREE_ENTRIES} more entries omitted; see ${htmlUrl})`);
	}

	const readmes = files.filter(
		(e) =>
			e?.type === "file" &&
			/^readme(?:\.(?:md|markdown|mdx|txt))?$/i.test(String(e.name || "")) &&
			(!Number.isFinite(e.size) || e.size <= MAX_TREE_README_BYTES),
	);
	const readmeItem = readmes.find((e) => /^readme\.md$/i.test(e.name)) || readmes[0] || null;
	const rawReadme = readmeItem?.path
		? await fetchRawGithubFile(route.owner, route.repo, `${resolvedRef}/${readmeItem.path}`, auth, ctx.signal).catch(ignoreNonAbort(ctx.signal, null))
		: null;

	const header = [
		`# ${label}`,
		`**Directory** · ${dirs.length} dirs · ${files.length} files`,
		htmlUrl,
	].join("\n");
	const sections = [
		header,
		`## Entries\n${lines.length ? lines.join("\n") : "(empty directory)"}`,
	];
	if (rawReadme?.ok && rawReadme.body.trim()) {
		sections.push(`## ${readmeItem.name}\n${bodyToMarkdown(rawReadme.body)}`);
	}
	return {
		title: label,
		finalUrl: htmlUrl,
		content: sections.join("\n\n"),
		source: "github",
		githubKind: "tree",
		meta: {
			ref: resolvedRef,
			path: resolvedDir,
			dirs: dirs.length,
			files: files.length,
			totalEntries: ordered.length,
		},
	};
}

function formatRepoListItem(r, owner = "") {
	const meta = [];
	if (typeof r.stargazers_count === "number") meta.push(`★${r.stargazers_count}`);
	if (typeof r.forks_count === "number" && r.forks_count > 0) meta.push(`${r.forks_count} forks`);
	if (r.language) meta.push(r.language);
	if (r.fork) meta.push("fork");
	if (r.archived) meta.push("archived");
	const dates = [];
	if (r.pushed_at) dates.push(`pushed ${String(r.pushed_at).slice(0, 10)}`);
	if (r.created_at) dates.push(`created ${String(r.created_at).slice(0, 10)}`);
	const desc = r.description ? ` — ${oneLine(r.description, 220)}` : "";
	const tail = [...meta, ...dates].filter(Boolean).join(" · ");
	const repoUrl = r.html_url || (r.full_name ? `https://github.com/${r.full_name}` : owner && r.name ? `https://github.com/${owner}/${r.name}` : "");
	return `- **${r.name || r.full_name}** (${tail || "repo"})${desc}${repoUrl ? `\n  ${repoUrl}` : ""}`;
}

async function fetchUser(route, ctx, auth) {
	const ownerEnc = encodeURIComponent(route.owner);
	if (route.reposOnly) {
		const rawRepos = await ghApi(`/users/${ownerEnc}/repos?sort=pushed&per_page=30`, ctx);
		const repos = Array.isArray(rawRepos) ? rawRepos.filter((r) => r && !r.private) : [];
		const list = repos.length ? repos.map((r) => formatRepoListItem(r, route.owner)).join("\n") : "(no public repositories)";
		return {
			title: `@${route.owner} — repositories`,
			finalUrl: `https://github.com/${route.owner}?tab=repositories`,
			content: `# @${route.owner} — Public repositories (${repos.length} shown, sorted by last push)\n\n${list}`,
			source: "github",
			githubKind: "user",
			knownPublic: true,
			meta: { reposShown: repos.length },
		};
	}

	const user = await ghApi(`/users/${ownerEnc}`, ctx);
	const isOrg = user?.type === "Organization";
	const readmeRepo = isOrg ? ".github" : route.owner;
	const readmePath = isOrg ? "HEAD/profile/README.md" : "HEAD/README.md";
	let reposError = "";
	const [rawRepos, rawReadme] = await Promise.all([
		ghApi(`/users/${ownerEnc}/repos?sort=pushed&per_page=30`, ctx).catch(
			ignoreNonAbort(ctx.signal, (err) => {
				reposError = err?.message || String(err);
				return null;
			}),
		),
		// GitHub only renders profile READMEs from public repos; always fetch anonymously so a private
		// <owner>/<owner> repo can never leak via token retry into a disk-cached knownPublic page.
		fetchRawGithubFile(route.owner, readmeRepo, readmePath, { token: "" }, ctx.signal).catch(ignoreNonAbort(ctx.signal, null)),
	]);
	const repos = Array.isArray(rawRepos) ? rawRepos.filter((r) => r && !r.private) : [];
	const login = user.login || route.owner;
	const heading = user.name ? `${user.name} (@${login})` : `@${login}`;
	const stats = [
		`**${user.type || "User"}**`,
		`${user.public_repos ?? repos.length} public repos`,
		`${user.followers ?? 0} followers`,
		!isOrg ? `${user.following ?? 0} following` : "",
		user.created_at ? `joined ${String(user.created_at).slice(0, 10)}` : "",
	].filter(Boolean).join(" · ");
	const details = [
		user.bio ? oneLine(user.bio, 400) : "",
		[
			user.company ? `Company: ${user.company}` : "",
			user.location ? `Location: ${user.location}` : "",
			user.blog ? `Website: ${user.blog}` : "",
			user.twitter_username ? `X/Twitter: @${user.twitter_username}` : "",
		].filter(Boolean).join(" · "),
		user.html_url || `https://github.com/${login}`,
	].filter(Boolean);

	const sections = [`# ${heading}\n${stats}\n${details.join("\n")}`];
	if (rawReadme?.ok && rawReadme.body.trim()) {
		sections.push(`## Profile README\n${clip(bodyToMarkdown(rawReadme.body), 8000, user.html_url || "")}`);
	}
	const repoSection = reposError
		? `## Public repositories\n_Repository list unavailable: ${reposError}_`
		: `## Public repositories (${repos.length} shown, sorted by last push)\n${repos.length ? repos.map((r) => formatRepoListItem(r, login)).join("\n") : "(no public repositories)"}`;
	sections.push(repoSection);

	return {
		title: heading,
		finalUrl: user.html_url || `https://github.com/${login}`,
		content: sections.join("\n\n"),
		source: "github",
		githubKind: "user",
		knownPublic: true,
		updatedAt: String(user.updated_at || "").slice(0, 10) || undefined,
		meta: {
			type: user.type || "User",
			publicRepos: user.public_repos ?? repos.length,
			followers: user.followers ?? 0,
		},
	};
}

async function fetchRepo(route, ctx, auth) {
	const ownerEnc = encodeURIComponent(route.owner);
	const repoEnc = encodeURIComponent(route.repo);
	const [repo, rawReadme] = await Promise.all([
		ghApi(`/repos/${ownerEnc}/${repoEnc}`, ctx),
		fetchRawGithubFile(route.owner, route.repo, "HEAD/README.md", auth, ctx.signal).catch(ignoreNonAbort(ctx.signal, null)),
	]);
	let readmeBody = rawReadme?.ok ? rawReadme.body : "";
	if (!readmeBody && canAfford(ctx, 1)) {
		readmeBody = (await ghApiRaw(`/repos/${ownerEnc}/${repoEnc}/readme`, ctx).catch(ignoreNonAbort(ctx.signal, ""))) || "";
	}

	const fullName = repo.full_name || `${route.owner}/${route.repo}`;
	const flags = [
		repo.private ? "private" : "",
		repo.archived ? "archived" : "",
		repo.fork ? `fork${repo.parent?.full_name ? ` of ${repo.parent.full_name}` : ""}` : "",
	].filter(Boolean);
	const stats = [
		`★${repo.stargazers_count ?? 0}`,
		`${repo.forks_count ?? 0} forks`,
		`${repo.open_issues_count ?? 0} open issues`,
		repo.language || "",
		repo.license?.spdx_id && repo.license.spdx_id !== "NOASSERTION" ? repo.license.spdx_id : "",
		repo.pushed_at ? `pushed ${fmtTime(repo.pushed_at)}` : "",
		repo.created_at ? `created ${String(repo.created_at).slice(0, 10)}` : "",
	].filter(Boolean).join(" · ");

	const header = [
		`# ${fullName}${flags.length ? ` (${flags.join(", ")})` : ""}`,
		stats,
		repo.description ? oneLine(repo.description, 500) : "",
		repo.homepage ? `Homepage: ${repo.homepage}` : "",
		Array.isArray(repo.topics) && repo.topics.length ? `Topics: ${repo.topics.join(", ")}` : "",
		repo.html_url || `https://github.com/${fullName}`,
	].filter(Boolean).join("\n");

	const sections = [header];
	if (readmeBody.trim()) {
		sections.push(`## README\n${bodyToMarkdown(readmeBody)}`);
	}
	return {
		title: fullName,
		finalUrl: repo.html_url || `https://github.com/${fullName}`,
		content: sections.join("\n\n"),
		source: "github",
		githubKind: "repo",
		knownPublic: repo.private === false,
		updatedAt: String(repo.pushed_at || repo.updated_at || "").slice(0, 10) || undefined,
		meta: {
			stars: repo.stargazers_count ?? 0,
			forks: repo.forks_count ?? 0,
			openIssues: repo.open_issues_count ?? 0,
			language: repo.language || null,
			archived: Boolean(repo.archived),
			fork: Boolean(repo.fork),
		},
	};
}

async function fetchIssue(route, ctx) {
	const base = `/repos/${route.owner}/${route.repo}/issues/${route.number}`;
	const issue = await ghApi(base, ctx);
	if (issue.pull_request) {
		return fetchPull({ ...route, kind: "pull" }, ctx);
	}
	// Comments are secondary: a 502 on the comments page must not lose the issue itself (same as PRs).
	const { comments, note } = await fetchLatestComments(ctx, base, issue.comments || 0).catch(
		ignoreNonAbort(ctx.signal, (e) => ({
			comments: [],
			note: `(comments unavailable: ${e.message})`,
		})),
	);
	const state = issue.state === "closed"
		? `closed${issue.state_reason ? ` (${issue.state_reason.replace(/_/g, " ")})` : ""}`
		: `open${issue.state_reason === "reopened" ? " (reopened)" : ""}`;
	const labels = (issue.labels || []).map((l) => (typeof l === "string" ? l : l?.name)).filter(Boolean);
	const header = [
		`# ${route.owner}/${route.repo}#${issue.number}: ${issue.title}`,
		`**Issue · ${state}** · by @${issue.user?.login || "?"}${roleTag(issue.author_association)} · created ${fmtTime(issue.created_at)} · updated ${fmtTime(issue.updated_at)}${issue.closed_at ? ` · closed ${fmtTime(issue.closed_at)}` : ""} · ${issue.comments || 0} comments`,
		labels.length ? `Labels: ${labels.join(", ")}` : "",
		issue.milestone?.title ? `Milestone: ${issue.milestone.title}` : "",
		issue.html_url,
	].filter(Boolean).join("\n");
	const sections = [
		header,
		latestActivityBlock(comments),
		`## Description\n${clip(bodyToMarkdown(issue.body) || "(empty)", BODY_LIMIT, issue.html_url)}`,
		note || commentsBlock(comments, issue.comments || 0, issue.html_url),
		ROLE_FOOTNOTE,
	].filter(Boolean);
	return {
		title: `${route.owner}/${route.repo}#${issue.number}: ${issue.title}`,
		finalUrl: issue.html_url,
		content: sections.join("\n\n"),
		source: "github",
		githubKind: "issue",
		publishedAt: String(issue.created_at || "").slice(0, 10) || undefined,
		meta: { state: issue.state, stateReason: issue.state_reason || null, comments: issue.comments || 0 },
	};
}

async function fetchPull(route, ctx) {
	const repoBase = `/repos/${route.owner}/${route.repo}`;
	const pr = await ghApi(`${repoBase}/pulls/${route.number}`, ctx);
	const issueBase = `${repoBase}/issues/${route.number}`;
	const commitCount = Math.min(250, pr.commits || 0);

	const tasks = [];
	tasks.push(
		fetchLatestComments(ctx, issueBase, pr.comments || 0).catch(
			ignoreNonAbort(ctx.signal, (e) => ({ comments: [], note: `(comments unavailable: ${e.message})` })),
		),
	);
	const commitsAffordable = Boolean(commitCount && canAfford(ctx, 2));
	if (commitsAffordable) {
		const page = Math.max(1, Math.ceil(commitCount / 100));
		const commitsPage = (n) => ghApi(`${repoBase}/pulls/${route.number}/commits?per_page=100&page=${n}`, ctx);
		tasks.push(
			commitsPage(page)
				.then(async (last) => {
					// A short last page (e.g. commit 101 alone on page 2) would hide the recent history: add the page before.
					if (Array.isArray(last) && last.length < 10 && page > 1 && canAfford(ctx, 2)) {
						const prev = await commitsPage(page - 1).catch(ignoreNonAbort(ctx.signal, null));
						if (Array.isArray(prev)) return [...prev, ...last];
					}
					return last;
				})
				.catch(ignoreNonAbort(ctx.signal, null)),
		);
	} else {
		tasks.push(Promise.resolve(null));
	}
	// Reviews are a 4th call: only when quota is comfortable.
	const reviewsAffordable = ctx.authKind !== "anon" || canAfford(ctx, 20);
	tasks.push(
		reviewsAffordable
			? ghApi(`${repoBase}/pulls/${route.number}/reviews?per_page=100`, ctx).catch(ignoreNonAbort(ctx.signal, null))
			: Promise.resolve(null),
	);
	const [{ comments, note }, commits, reviews] = await Promise.all(tasks);

	const state = pr.merged || pr.merged_at
		? `merged${pr.merged_at ? ` ${fmtTime(pr.merged_at)}` : ""}${pr.merged_by?.login ? ` by @${pr.merged_by.login}` : ""}`
		: pr.state === "closed"
			? "closed (not merged)"
			: pr.draft
				? "open · draft"
				: "open";
	const reviewLine = summarizeReviews(reviews);
	const labels = (pr.labels || []).map((l) => l?.name).filter(Boolean);
	const header = [
		`# ${route.owner}/${route.repo}#${pr.number}: ${pr.title}`,
		`**PR · ${state}** · by @${pr.user?.login || "?"}${roleTag(pr.author_association)} · created ${fmtTime(pr.created_at)} · updated ${fmtTime(pr.updated_at)}`,
		`base \`${pr.base?.ref || "?"}\` ← head \`${pr.head?.label || pr.head?.ref || "?"}\` · ${pr.commits ?? "?"} commits · ${pr.changed_files ?? "?"} files · +${pr.additions ?? "?"}/−${pr.deletions ?? "?"} · ${pr.comments ?? 0} comments · ${pr.review_comments ?? 0} review comments${pr.mergeable_state && pr.state === "open" ? ` · mergeable: ${pr.mergeable_state}` : ""}`,
		reviewLine ? `Reviews: ${reviewLine}` : reviews === null && !reviewsAffordable ? "Reviews: (skipped to save anonymous API quota)" : "",
		labels.length ? `Labels: ${labels.join(", ")}` : "",
		pr.html_url,
	].filter(Boolean).join("\n");

	let commitsBlock = "";
	if (Array.isArray(commits) && commits.length) {
		const shown = commits.slice(-MAX_COMMITS_SHOWN).reverse();
		const line = (c) => `- \`${String(c.sha || "").slice(0, 7)}\` ${fmtTime(c.commit?.committer?.date || c.commit?.author?.date)} @${c.author?.login || c.commit?.author?.name || "?"}: ${oneLine(c.commit?.message, 120)}`;
		// The PR commits endpoint stops at the 250 *oldest* commits: past that, the tail we hold is not the latest.
		commitsBlock = (pr.commits || 0) > 250
			? `## Commits ${Math.max(1, commitCount - commits.length + 1)}–${commitCount} of ${pr.commits} (GitHub's PR API lists only the first 250; newer commits are not shown)\nHead commit: \`${String(pr.head?.sha || "?").slice(0, 7)}\` · full list: ${pr.html_url}/commits\n${shown.map(line).join("\n")}`
			: `## Latest commits (newest first, ${shown.length} of ${pr.commits})\n${shown.map(line).join("\n")}`;
	} else if (commitCount && commits === null) {
		commitsBlock = commitsAffordable
			? "## Latest commits\n(commits unavailable)"
			: `## Latest commits\n(skipped: GitHub API quota low${resetLabel(ctx.rateKey)})`;
	}

	const sections = [
		header,
		latestActivityBlock(comments),
		commitsBlock,
		`## Description\n${clip(bodyToMarkdown(pr.body) || "(empty)", BODY_LIMIT, pr.html_url)}`,
		note || commentsBlock(comments, pr.comments || 0, pr.html_url),
		pr.review_comments ? `_${pr.review_comments} inline review comments not shown; see ${pr.html_url}/files_` : "",
		ROLE_FOOTNOTE,
	].filter(Boolean);
	return {
		title: `${route.owner}/${route.repo}#${pr.number}: ${pr.title}`,
		finalUrl: pr.html_url,
		content: sections.join("\n\n"),
		source: "github",
		githubKind: "pull",
		publishedAt: String(pr.created_at || "").slice(0, 10) || undefined,
		knownPublic: pr.base?.repo?.private === false,
		meta: {
			state: pr.state,
			draft: Boolean(pr.draft),
			merged: Boolean(pr.merged || pr.merged_at),
			mergedAt: pr.merged_at || null,
			commits: pr.commits,
			changedFiles: pr.changed_files,
			additions: pr.additions,
			deletions: pr.deletions,
		},
	};
}

function summarizeReviews(reviews) {
	if (!Array.isArray(reviews) || !reviews.length) return "";
	const latestByUser = new Map();
	for (const r of reviews) {
		if (!r?.user?.login || r.state === "COMMENTED" || r.state === "PENDING") continue;
		latestByUser.set(r.user.login, r);
	}
	return [...latestByUser.values()]
		.map((r) => `@${r.user.login}${roleTag(r.author_association)} ${r.state}${r.submitted_at ? ` (${fmtTime(r.submitted_at).slice(0, 10)})` : ""}`)
		.join(", ");
}

function formatRelease(rel, { bodyLimit }) {
	const flags = [rel.prerelease ? "prerelease" : "", rel.draft ? "draft" : ""].filter(Boolean);
	const head = `## ${rel.name || rel.tag_name}${rel.name && rel.tag_name && rel.name !== rel.tag_name ? ` (\`${rel.tag_name}\`)` : ""}${flags.length ? ` · ${flags.join(" · ")}` : ""}`;
	const meta = `Published ${fmtTime(rel.published_at || rel.created_at)} by @${rel.author?.login || "?"} · ${rel.html_url}`;
	return `${head}\n${meta}\n\n${clip(bodyToMarkdown(rel.body) || "(no release notes)", bodyLimit, rel.html_url)}`;
}

async function fetchReleases(route, ctx) {
	const repoBase = `/repos/${route.owner}/${route.repo}`;
	const repoLabel = `${route.owner}/${route.repo}`;
	if (route.tag || route.latest) {
		const rel = await ghApi(route.tag ? `${repoBase}/releases/tags/${encodeURIComponent(route.tag)}` : `${repoBase}/releases/latest`, ctx);
		return {
			title: `${repoLabel} release ${rel.tag_name}`,
			finalUrl: rel.html_url,
			content: `# ${repoLabel} — release ${rel.tag_name}${route.latest ? " (latest)" : ""}\n\n${formatRelease(rel, { bodyLimit: 60000 })}`,
			source: "github",
			githubKind: "release",
			publishedAt: String(rel.published_at || "").slice(0, 10) || undefined,
			meta: { tag: rel.tag_name, prerelease: Boolean(rel.prerelease), draft: Boolean(rel.draft) },
		};
	}
	const list = await ghApi(`${repoBase}/releases?per_page=5`, ctx);
	const rels = Array.isArray(list) ? list : [];
	return {
		title: `${repoLabel} releases`,
		finalUrl: `https://github.com/${repoLabel}/releases`,
		content: `# ${repoLabel} — latest releases (${rels.length})\n\n${rels.length ? rels.map((r, i) => formatRelease(r, { bodyLimit: i === 0 ? 12000 : 3000 })).join("\n\n---\n\n") : "(no releases)"}`,
		source: "github",
		githubKind: "releases",
		publishedAt: String(rels[0]?.published_at || "").slice(0, 10) || undefined,
	};
}

/** Quota-free fallback for release pages: the public Atom feed. */
export function parseReleasesAtom(xml) {
	const entries = [];
	for (const m of String(xml || "").matchAll(/<entry>([\s\S]*?)<\/entry>/gi)) {
		const block = m[1];
		const tag = (name) => block.match(new RegExp(`<${name}[^>]*>([\\s\\S]*?)</${name}>`, "i"))?.[1]?.trim() || "";
		const link = block.match(/<link[^>]*href="([^"]+)"/i)?.[1] || "";
		entries.push({
			title: decodeHtmlEntities(tag("title")),
			updated: tag("updated"),
			link,
			html: decodeHtmlEntities(tag("content")),
		});
	}
	return entries;
}

async function fetchReleasesAtom(route, signal) {
	const repoLabel = `${route.owner}/${route.repo}`;
	const { response, body } = await fetchText(`https://github.com/${repoLabel}/releases.atom`, {
		method: "GET",
		headers: { "user-agent": USER_AGENT, accept: "application/atom+xml,*/*;q=0.8" },
		timeoutMs: 10000,
		signal,
		redirect: "follow",
	});
	if (!response.ok) {
		const err = new Error(`releases.atom HTTP ${response.status}`);
		err.status = response.status;
		throw err;
	}
	let entries = parseReleasesAtom(body);
	if (route.tag) entries = entries.filter((e) => e.link.endsWith(`/tag/${route.tag}`) || e.link.endsWith(`/tag/${encodeURIComponent(route.tag)}`));
	if (route.latest) entries = entries.slice(0, 1);
	if (!entries.length) throw new Error("releases.atom: no matching entries");
	const blocks = entries.slice(0, 5).map((e, i) => {
		const md = htmlToMarkdown(`<html><body><article>${e.html}</article></body></html>`, e.link).content;
		return `## ${e.title}\nUpdated ${fmtTime(e.updated)} · ${e.link}\n\n${clip(md || "(no release notes)", i === 0 ? 12000 : 3000, e.link)}`;
	});
	return {
		title: `${repoLabel} releases`,
		finalUrl: route.tag ? entries[0].link : `https://github.com/${repoLabel}/releases`,
		content: `# ${repoLabel} — releases (from Atom feed; prerelease flags unavailable)\n\n${blocks.join("\n\n---\n\n")}`,
		source: "github",
		githubKind: "releases",
		apiCalls: 0,
	};
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

/**
 * Fetch a GitHub URL through the structured route.
 * Throws (so fetchPage falls back to local/keenable/...) on unsupported URLs,
 * quota exhaustion, or API errors.
 */
export async function fetchGithub(url, opts = {}) {
	const { config, signal } = opts;
	const route = parseGithubUrl(url);
	if (!route) throw new Error("not a supported GitHub user/repo/tree/issue/PR/release/blob URL");

	const auth = await resolveGithubToken(config);
	if (route.kind === "blob") return fetchBlob(route, auth, signal);

	const authKind = auth.token ? "auth" : "anon";
	const rateKey = tokenRateKey(auth.token);
	const ctx = {
		token: auth.token,
		authKind,
		rateKey,
		signal,
		calls: 0,
		etagHits: 0,
		remaining: knownRemaining(rateKey),
		owner: route.owner,
		repo: route.repo,
		alwaysPublic: route.kind === "user",
	};

	if (route.kind === "user") {
		const need = route.reposOnly ? 1 : 2;
		if (!canAfford(ctx, need)) throw quotaError(authKind, rateKey);
		const res = await fetchUser(route, ctx, auth);
		return finalize(res, ctx, auth, null, route);
	}

	if (route.kind === "repo") {
		if (!canAfford(ctx, 2)) throw quotaError(authKind, rateKey);
		const res = await fetchRepo(route, ctx, auth);
		return finalize(res, ctx, auth, null, route);
	}

	if (route.kind === "tree") {
		if (!canAfford(ctx, 1)) throw quotaError(authKind, rateKey);
		const visibility = auth.token ? resolveRepoPublic(route, ctx) : null;
		try {
			const res = await fetchTree(route, ctx, auth);
			return await finalize(res, ctx, auth, visibility, route);
		} catch (err) {
			await settle(visibility);
			throw err;
		}
	}

	if (route.kind === "releases") {
		if (!canAfford(ctx, 1)) return fetchReleasesAtom(route, signal);
		// With a token, release payloads can't tell public from private: look the repo up (cached 24h) in parallel.
		const visibility = auth.token ? resolveRepoPublic(route, ctx) : null;
		try {
			const res = await fetchReleases(route, ctx);
			return await finalize(res, ctx, auth, visibility, route);
		} catch (err) {
			await settle(visibility);
			if (err instanceof GithubQuotaError) return fetchReleasesAtom(route, signal);
			throw err;
		}
	}

	// Issue needs ≥1 call (2 with comments), PR ≥1 (3 typical). Refuse early when clearly out of quota.
	if (!canAfford(ctx, 1)) throw quotaError(authKind, rateKey);
	// With a token, issue payloads can't tell public from private (PRs carry base.repo.private).
	const visibility = auth.token && route.kind !== "pull" ? resolveRepoPublic(route, ctx) : null;
	let res;
	try {
		res = route.kind === "pull" ? await fetchPull(route, ctx) : await fetchIssue(route, ctx);
	} catch (err) {
		// Don't leave the speculative repo lookup running detached after we've given up (it would still spend
		// quota and write state after the caller already fell back to another reader).
		await settle(visibility);
		throw err;
	}
	return finalize(res, ctx, auth, visibility, route);
}

/** Wait for an optional side request without letting its outcome matter. */
async function settle(promise) {
	if (promise) await Promise.allSettled([promise]);
}

async function finalize(res, ctx, auth, visibility, route) {
	const { knownPublic: fromPayload, ...rest } = res;
	let knownPublic = typeof fromPayload === "boolean" ? fromPayload : undefined;
	if (auth.token && knownPublic !== undefined) {
		// The payload already answered (issue URL rerouted to a PR): the speculative lookup is moot, but let it
		// finish here so it can't outlive this call; its (equal) answer is overwritten by the payload's below.
		await settle(visibility);
		if (route.repo && knownRepoPublic(route.owner, route.repo) !== knownPublic) recordRepoPublic(route.owner, route.repo, knownPublic);
	} else if (auth.token && visibility) {
		knownPublic = await visibility;
	}
	return {
		...rest,
		// Anything fetched with a token may be private unless confirmed public; private content never goes to disk.
		private: Boolean(auth.token) && knownPublic !== true,
		apiCalls: ctx.calls,
		...(ctx.etagHits ? { etagHits: ctx.etagHits } : {}),
		apiRemaining: Number.isFinite(ctx.remaining) ? ctx.remaining : undefined,
		authSource: auth.source,
	};
}
