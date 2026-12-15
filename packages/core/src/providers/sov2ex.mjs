import { cleanSnippet } from "../html.mjs";
import { fetchText, normalizeTimestamp, recencyToIsoTimestamp } from "../http.mjs";

const SOV2EX_API = "https://www.sov2ex.com/api/search";

function cleanHighlight(text) {
	return cleanSnippet(text);
}

export function parseSov2exResponse(parsed) {
	return (parsed?.hits || [])
		.map((item) => {
			const src = item?._source || {};
			const id = src.id ?? item?._id;
			if (!id) return null;

			const hl = item?.highlight || {};
			const parts = [];
			if (Array.isArray(hl.content) && hl.content.length) {
				parts.push(cleanHighlight(hl.content.join(" ... ")));
			} else if (src.content) {
				parts.push(cleanHighlight(String(src.content).slice(0, 400)));
			}
			if (Array.isArray(hl["reply_list.content"]) && hl["reply_list.content"].length) {
				parts.push(`[reply] ${cleanHighlight(hl["reply_list.content"].slice(0, 2).join(" | "))}`);
			}

			return {
				title: String(src.title || `V2EX #${id}`).trim(),
				url: `https://www.v2ex.com/t/${id}`,
				snippet: parts.join(" — ").slice(0, 800),
				publishedAt: normalizeTimestamp(src.created),
				sources: ["v2ex"],
			};
		})
		.filter(Boolean);
}

export async function searchSov2ex(query, opts) {
	const { num = 8, recency, signal } = opts;
	const url = new URL(SOV2EX_API);
	url.searchParams.set("q", query);
	url.searchParams.set("size", String(Math.max(1, Math.min(20, num))));
	url.searchParams.set("sort", "sumup");

	const afterIso = recencyToIsoTimestamp(recency, opts.now);
	if (afterIso) url.searchParams.set("gte", String(Math.floor(Date.parse(afterIso) / 1000)));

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
	return { provider: "v2ex", hits: parseSov2exResponse(parsed).slice(0, num) };
}
