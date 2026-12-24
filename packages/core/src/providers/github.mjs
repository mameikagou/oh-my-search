import { fetchText, normalizeTimestamp, recencyToIsoDate } from "../http.mjs";
import { RESERVED_OWNERS, resolveGithubToken } from "./github-fetch.mjs";

const GH_REPOS_URL = "https://api.github.com/search/repositories";
const GH_ISSUES_URL = "https://api.github.com/search/issues";

/**
 * Extract a positive `site:github.com/<owner>` or `site:github.com/<owner>/<repo>` qualifier.
 * Returns `"repo:owner/repo"`, `"user:owner"`, or `null`. Exclusions (`-site:...`) are ignored.
 */
export function extractGithubScope(rawQuery) {
	const m = String(rawQuery || "").match(
		/(?:^|[\s(（，,;；、。！？])site:(?:https?:\/\/)?(?:www\.)?github\.com\/([A-Za-z0-9_.-]+)(?:\/([A-Za-z0-9_.-]+))?(?:[/?#\s)）"'，,;；、。！？]|$)/i,
	);
	if (!m) return null;
	const owner = m[1];
	if (!owner || owner === "." || owner === ".." || RESERVED_OWNERS.has(owner.toLowerCase())) return null;
	if (m[2]) {
		const repo = m[2].replace(/\.git$/i, "");
		if (repo && repo !== "." && repo !== "..") return `repo:${owner}/${repo}`;
	}
	return `user:${owner}`;
}

function cleanSnippet(text, maxLen = 500) {
	return String(text || "")
		.replace(/\r\n?/g, "\n")
		.replace(/\s+/g, " ")
		.trim()
		.slice(0, maxLen);
}

export function parseGithubReposResponse(parsed) {
	return (parsed?.items || [])
		.map((r) => {
			if (!r?.html_url) return null;
			const meta = [];
			if (typeof r.stargazers_count === "number") meta.push(`★${r.stargazers_count}`);
			if (r.language) meta.push(r.language);
			if (r.archived) meta.push("archived");
			const desc = cleanSnippet(r.description, 450);
			return {
				title: r.full_name || r.name || r.html_url,
				url: r.html_url,
				snippet: [meta.length ? `[repo · ${meta.join(" · ")}]` : "[repo]", desc].filter(Boolean).join(" "),
				// Repos have no publication date; pushed_at is "last activity".
				publishedAt: "",
				updatedAt: normalizeTimestamp(r.pushed_at || r.updated_at) || undefined,
				sources: ["github"],
			};
		})
		.filter(Boolean);
}

export function parseGithubIssuesResponse(parsed) {
	return (parsed?.items || [])
		.map((item) => {
			if (!item?.html_url) return null;
			const kind = item.pull_request ? "PR" : "issue";
			const repoMatch = String(item.repository_url || "").match(/\/repos\/([^/]+\/[^/]+)$/);
			const repo = repoMatch ? repoMatch[1] : "";
			const meta = [kind, item.state, repo, typeof item.comments === "number" ? `${item.comments} comments` : ""].filter(Boolean);
			const body = cleanSnippet(item.body, 420);
			return {
				title: `${repo ? `${repo}#${item.number}: ` : ""}${String(item.title || "").trim()}`.trim(),
				url: item.html_url,
				snippet: [`[${meta.join(" · ")}]`, body].filter(Boolean).join(" "),
				publishedAt: normalizeTimestamp(item.created_at),
				updatedAt: normalizeTimestamp(item.updated_at) || undefined,
				sources: ["github"],
			};
		})
		.filter(Boolean);
}

async function fetchGithubSearch(endpoint, q, perPage, config, signal, token, sort) {
	const url = new URL(endpoint);
	url.searchParams.set("q", q);
	url.searchParams.set("per_page", String(Math.max(1, Math.min(20, perPage))));
	if (sort) url.searchParams.set("sort", sort);

	const headers = {
		accept: "application/vnd.github+json",
		"user-agent": config?.clientName || "oh-my-search/0.4",
		"x-github-api-version": "2022-11-28",
	};
	if (token) {
		headers.authorization = `Bearer ${token}`;
	}

	const { response, body } = await fetchText(url.href, {
		method: "GET",
		headers,
		timeoutMs: 10000,
		redirect: "error",
		signal,
	});
	const rateLimited =
		response.status === 429 ||
		(response.status === 403 &&
			(response.headers.get("x-ratelimit-remaining") === "0" || /rate limit/i.test(body)));
	if (rateLimited) {
		throw new Error("GitHub search rate limit reached (set GITHUB_TOKEN, or OMS_GITHUB_USE_GH_CLI=1 to reuse a gh login, for 30 req/min)");
	}
	if (!response.ok) {
		throw new Error(`HTTP ${response.status}: ${body.slice(0, 180)}`);
	}
	return JSON.parse(body);
}

export async function searchGithub(query, opts) {
	const { config, num = 8, recency, rawQuery, signal } = opts;
	const scope = extractGithubScope(rawQuery);
	const trimmedQuery = String(query || "").trim();
	if (!trimmedQuery && !scope) {
		return { provider: "github", hits: [] };
	}

	const afterDate = recencyToIsoDate(recency, opts.now);
	const { token } = await resolveGithubToken(config);
	signal?.throwIfAborted();
	const isPrivate = Boolean(token);

	// Scoped to a specific repo (site:github.com/owner/repo): search issues/PRs directly.
	if (scope?.startsWith("repo:")) {
		const parts = [trimmedQuery, scope];
		if (afterDate) parts.push(`updated:>=${afterDate}`);
		const issueData = await fetchGithubSearch(GH_ISSUES_URL, parts.filter(Boolean).join(" "), num, config, signal, token);
		return { provider: "github", hits: parseGithubIssuesResponse(issueData).slice(0, num), private: isPrivate };
	}

	// Scoped to a user/org with no extra keywords (site:github.com/owner): list recently updated repos only.
	if (scope?.startsWith("user:") && !trimmedQuery) {
		const repoQ = [scope, afterDate ? `pushed:>=${afterDate}` : ""].filter(Boolean).join(" ");
		const repoData = await fetchGithubSearch(GH_REPOS_URL, repoQ, num, config, signal, token, "updated");
		return { provider: "github", hits: parseGithubReposResponse(repoData).slice(0, num), private: isPrivate };
	}

	const repoQ = [trimmedQuery, scope || "", afterDate ? `pushed:>=${afterDate}` : ""].filter(Boolean).join(" ");
	const issueQ = [trimmedQuery, scope || "", afterDate ? `updated:>=${afterDate}` : ""].filter(Boolean).join(" ");
	const half = Math.max(3, Math.ceil(num * 0.6));

	const [reposRes, issuesRes] = await Promise.allSettled([
		fetchGithubSearch(GH_REPOS_URL, repoQ, half, config, signal, token),
		fetchGithubSearch(GH_ISSUES_URL, issueQ, half, config, signal, token),
	]);
	signal?.throwIfAborted();

	const repoHits = reposRes.status === "fulfilled" ? parseGithubReposResponse(reposRes.value) : [];
	const issueHits = issuesRes.status === "fulfilled" ? parseGithubIssuesResponse(issuesRes.value) : [];

	if (reposRes.status === "rejected" && issuesRes.status === "rejected") {
		throw new Error(reposRes.reason?.message || issuesRes.reason?.message || "GitHub search failed");
	}

	// Interleave repositories and issues/PRs for balanced recall.
	const merged = [];
	const maxLen = Math.max(repoHits.length, issueHits.length);
	for (let i = 0; i < maxLen && merged.length < num; i++) {
		if (i < repoHits.length && merged.length < num) merged.push(repoHits[i]);
		if (i < issueHits.length && merged.length < num) merged.push(issueHits[i]);
	}
	return { provider: "github", hits: merged.slice(0, num), private: isPrivate };
}
