import { parseRssItems } from "../html.mjs";
import { appendExcludeSites, buildDomainQuery, fetchText, isHttpUrl, normalizeTimestamp } from "../http.mjs";
import { HAN_RE, normalizeHost } from "../query.mjs";

const WHEN = { "1h": "1h", "6h": "6h", day: "1d", week: "7d", month: "30d", year: "365d" };

export function parseGoogleNewsRss(xml) {
	const hits = [];
	for (const { title, link, pubdate, source, sourceUrl } of parseRssItems(xml)) {
		const publisherHost = normalizeHost(sourceUrl);
		if (!title || !isHttpUrl(link) || !publisherHost) continue;
		const suffix = ` - ${source}`;
		hits.push({
			title: source && title.endsWith(suffix) ? title.slice(0, -suffix.length) : title,
			url: link,
			publisherHost,
			snippet: "",
			publishedAt: normalizeTimestamp(pubdate),
			sources: ["google-news"],
		});
	}
	return hits;
}

export async function searchGoogleNews(query, { domains, excludeDomains, recency, signal }) {
	const url = new URL("https://news.google.com/rss/search");
	const scoped = appendExcludeSites(buildDomainQuery(query, domains), excludeDomains);
	const q = recency ? `${scoped} when:${WHEN[recency]}` : scoped;
	const locale = HAN_RE.test(query)
		? { hl: "zh-CN", gl: "CN", ceid: "CN:zh-Hans" }
		: { hl: "en-US", gl: "US", ceid: "US:en" };
	url.search = new URLSearchParams({ q, ...locale });
	const { response, body } = await fetchText(url.href, {
		headers: { accept: "application/rss+xml, application/xml, text/xml" },
		timeoutMs: 10000,
		signal,
	});
	if (!response.ok) throw new Error(`HTTP ${response.status}`);
	return { provider: "google-news", hits: parseGoogleNewsRss(body) };
}
