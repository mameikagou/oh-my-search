import { fetchText, normalizeTimestamp, recencyToIsoTimestamp } from "../http.mjs";

const HN_SEARCH_URL = "https://hn.algolia.com/api/v1/search";
const HN_ITEM_URL = "https://news.ycombinator.com/item?id=";

/** String.fromCodePoint throws RangeError above U+10FFFF (e.g. `&#99999999;` in a comment): use U+FFFD instead. */
function safeCodePoint(cp) {
	return Number.isInteger(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : "\uFFFD";
}

function stripHtmlTags(raw) {
	return String(raw || "")
		.replace(/<p>/gi, " ")
		.replace(/<[^>]+>/g, " ")
		.replace(/&#x([0-9a-f]+);/gi, (_m, hex) => safeCodePoint(parseInt(hex, 16)))
		.replace(/&#(\d+);/g, (_m, dec) => safeCodePoint(parseInt(dec, 10)))
		.replace(/&quot;/g, '"')
		.replace(/&amp;/g, "&")
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/\s+/g, " ")
		.trim();
}

export function parseHnResponse(parsed) {
	return (parsed?.hits || [])
		.map((item) => {
			const id = item?.objectID;
			if (!id) return null;

			const isComment = !item.title && Boolean(item.comment_text);
			const title = String(item.title || item.story_title || `HN #${id}`).trim();
			const hnUrl = `${HN_ITEM_URL}${id}`;
			const targetUrl = typeof item.url === "string" && /^https?:\/\//i.test(item.url) ? item.url : hnUrl;

			const meta = [];
			if (typeof item.points === "number") meta.push(`${item.points} pts`);
			if (typeof item.num_comments === "number") meta.push(`${item.num_comments} comments`);
			if (item.author) meta.push(`by ${item.author}`);
			if (targetUrl !== hnUrl) meta.push(`Link: ${targetUrl}`);

			const body = stripHtmlTags(isComment ? item.comment_text : item.story_text);
			const snippet = [meta.length ? `[${meta.join(" · ")}]` : "", body]
				.filter(Boolean)
				.join(" ")
				.slice(0, 800);

			return {
				title,
				url: hnUrl,
				snippet,
				publishedAt: normalizeTimestamp(item.created_at || item.created_at_i),
				sources: ["hn"],
			};
		})
		.filter(Boolean);
}

export async function searchHn(query, opts) {
	const { num = 8, recency, signal } = opts;
	const url = new URL(HN_SEARCH_URL);
	url.searchParams.set("query", query);
	url.searchParams.set("tags", "(story,comment)");
	url.searchParams.set("hitsPerPage", String(Math.max(1, Math.min(20, num))));

	const afterIso = recencyToIsoTimestamp(recency, opts.now);
	if (afterIso) url.searchParams.set("numericFilters", `created_at_i>=${Math.floor(Date.parse(afterIso) / 1000)}`);

	const { response, body } = await fetchText(url.href, {
		method: "GET",
		headers: {
			accept: "application/json",
			"user-agent": "oh-my-search/0.4",
		},
		timeoutMs: 10000,
		signal,
	});
	if (!response.ok) {
		throw new Error(`HTTP ${response.status}: ${body.slice(0, 180)}`);
	}
	const parsed = JSON.parse(body);
	return { provider: "hn", hits: parseHnResponse(parsed).slice(0, num) };
}
