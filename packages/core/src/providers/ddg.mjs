import { parseDdgHtml } from "../html.mjs";
import { appendExcludeSites, buildDomainQuery, fetchText, isHourly, USER_AGENT } from "../http.mjs";

const DDG_SEARCH_URL = "https://html.duckduckgo.com/html/";

export async function searchDdg(query, opts) {
	const { num = 8, domains, excludeDomains, recency, signal } = opts;
	const url = new URL(DDG_SEARCH_URL);
	url.searchParams.set("q", appendExcludeSites(buildDomainQuery(query, domains), excludeDomains));
	if (recency) url.searchParams.set("df", isHourly(recency) ? "d" : recency[0]);

	const { response, body } = await fetchText(url.href, {
		method: "GET",
		headers: {
			accept: "text/html,application/xhtml+xml",
			"user-agent": USER_AGENT,
		},
		timeoutMs: 12000,
		signal,
	});
	if (!response.ok) {
		throw new Error(`HTTP ${response.status}`);
	}
	const hits = parseDdgHtml(body).slice(0, num);
	if (hits.length === 0) {
		throw new Error("DuckDuckGo returned no parseable results (possible anti-bot challenge)");
	}
	return { provider: "ddg", hits };
}
