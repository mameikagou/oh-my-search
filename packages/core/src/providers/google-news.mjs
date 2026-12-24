import { parseAttrs, parseRssItems, startTagRe } from "../html.mjs";
import { appendExcludeSites, assertPublicUrl, buildDomainQuery, fetchText, fetchTextGuarded, isHttpUrl, normalizeTimestamp, USER_AGENT } from "../http.mjs";
import { HAN_RE, normalizeHost } from "../query.mjs";

const WHEN = { day: "1d", week: "7d", month: "30d", year: "365d" };

export const GOOGLE_NEWS_ARTICLE = /^https:\/\/news\.google\.com\/(?:rss\/)?(?:articles|read)\/[\w-]+\/?(?:[?#]|$)/;

// Google 的跳转页把同一篇文章的 ID、时间和签名放在同一个标签上。
async function decodeArticle(href, signal, lookupOpt) {
	const headers = { "user-agent": USER_AGENT };
	const page = await fetchTextGuarded(href, { headers, signal }, false, lookupOpt);
	if (!page.response.ok) return;
	for (const [, , raw] of page.body.matchAll(startTagRe("div|c-wiz"))) {
		if (!raw.includes("data-n-a-sg")) continue;
		const attrs = parseAttrs(raw);
		const id = attrs.get("data-n-a-id");
		const timestamp = Number(attrs.get("data-n-a-ts"));
		const signature = attrs.get("data-n-a-sg");
		if (!id || !timestamp || !signature) continue;
		const context = [["X", "X", ["X", "X"], null, null, 1, 1, "US:en", null, 1, null, null, null, null, null, 0, 1], "X", "X", 1, [1, 1, 1], 1, 1, null, 0, 0, null, 0];
		const args = JSON.stringify(["garturlreq", context, id, timestamp, signature]);
		const { response, body } = await fetchText("https://news.google.com/_/DotsSplashUi/data/batchexecute", {
			method: "POST", headers, redirect: "error", signal,
			body: new URLSearchParams({ "f.req": JSON.stringify([[["Fbv4je", args, null, "generic"]]]) }),
		});
		if (!response.ok) return;
		// batchexecute 在 JSON 数组前附带防劫持前缀，有时还有长度行。
		const frame = body.split("\n").find((line) => line.startsWith("[["));
		const record = JSON.parse(frame).find((row) => row[1] === "Fbv4je");
		const [type, target] = JSON.parse(record[2]);
		if (type === "garturlres") return target;
		return;
	}
}

export async function resolveGoogleNews(href, { store, bypassRead, signal, lookup }) {
	const lookupOpt = lookup ? { lookup } : undefined;
	const key = `gnews:${href}`;
	const cached = bypassRead ? null : store.get(key);
	try {
		signal?.throwIfAborted();
		const timeout = AbortSignal.timeout(4000);
		const target = cached ? cached.value : await decodeArticle(href, signal ? AbortSignal.any([signal, timeout]) : timeout, lookupOpt);
		if (!target) return href;
		const url = await assertPublicUrl(target, lookupOpt);
		if (new URL(url).hostname === "news.google.com") return href;
		if (!cached) store.set(key, url);
		return url;
	} catch {
		signal?.throwIfAborted();
		return href;
	}
}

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

export async function searchGoogleNews(query, { domains, excludeDomains, recency, num = 5, signal }) {
	const url = new URL("https://news.google.com/rss/search");
	const scoped = appendExcludeSites(buildDomainQuery(query, domains), excludeDomains);
	const q = recency ? `${scoped} when:${WHEN[recency] ?? recency}` : scoped;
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
	return { provider: "google-news", hits: parseGoogleNewsRss(body).slice(0, Math.max(num * 3, 15)) };
}
