import { fetchText, normalizeTimestamp } from "../http.mjs";

const ARXIV_API_URL = "https://export.arxiv.org/api/query";

function decodeXmlEntities(text) {
	return String(text || "")
		.replace(/&quot;/g, '"')
		.replace(/&apos;/g, "'")
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/&amp;/g, "&")
		.replace(/\s+/g, " ")
		.trim();
}

function tagValue(block, tagName) {
	const re = new RegExp(`<${tagName}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tagName}>`, "i");
	const m = block.match(re);
	return m ? decodeXmlEntities(m[1]) : "";
}

export function parseArxivAtomXml(xml) {
	const entries = String(xml || "").match(/<entry>[\s\S]*?<\/entry>/gi) || [];
	const hits = [];

	for (const entry of entries) {
		const rawId = tagValue(entry, "id");
		const title = tagValue(entry, "title");
		if (!rawId || !title) continue;

		const url = rawId.replace(/^http:\/\//i, "https://");
		const arxivId = url.match(/\/abs\/([^/?#]+)/)?.[1] || "";
		const summary = tagValue(entry, "summary").slice(0, 600);
		const published = normalizeTimestamp(tagValue(entry, "published"));
		const updated = normalizeTimestamp(tagValue(entry, "updated"));

		const authors = [...entry.matchAll(/<author>[\s\S]*?<name>([\s\S]*?)<\/name>[\s\S]*?<\/author>/gi)]
			.map((m) => decodeXmlEntities(m[1]))
			.filter(Boolean);
		const authorLabel =
			authors.length > 3 ? `${authors.slice(0, 3).join(", ")} et al.` : authors.join(", ");

		const meta = [];
		if (arxivId) meta.push(`arXiv:${arxivId}`);
		if (authorLabel) meta.push(authorLabel);
		if (arxivId) meta.push(`PDF: https://arxiv.org/pdf/${arxivId}`);

		hits.push({
			title,
			url,
			snippet: [meta.length ? `[${meta.join(" · ")}]` : "", summary].filter(Boolean).join(" ").slice(0, 800),
			publishedAt: published,
			updatedAt: updated && updated !== published ? updated : undefined,
			sources: ["arxiv"],
		});
	}
	return hits;
}

const ARXIV_FIELD_RE = /\b(?:ti|au|abs|co|jr|cat|rn|id|all):/;
// arXiv indexes stopwords inconsistently: `all:of` as an AND term matches almost nothing (0 results for
// "mixture of experts routing"), so bare stopwords are dropped (they still count inside quoted phrases).
const ARXIV_STOPWORDS = new Set("a an and are as at be by for from in into is it of on or the to via with without".split(" "));
const ARXIV_BOOL_RE = /(?:^|\s)(?:AND|OR|ANDNOT)(?:\s|$)/;

/**
 * arXiv's `all:a b c` is an OR over the words (recall soup, typically 100k+ results). Build an AND query instead:
 * quoted phrases stay phrases, other words become `all:word`, words with Lucene-special characters (gpt-4, c++)
 * are quoted. A query that already uses arXiv syntax (field prefixes or uppercase AND/OR/ANDNOT) passes through.
 */
export function buildArxivQuery(query) {
	const q = String(query || "").trim();
	if (!q) return "";
	if (ARXIV_FIELD_RE.test(q) || ARXIV_BOOL_RE.test(q)) return q;
	const parts = [];
	const re = /"([^"]+)"|(\S+)/g;
	let m;
	while ((m = re.exec(q)) !== null) {
		if (m[1] !== undefined) {
			const phrase = m[1].replace(/\s+/g, " ").trim();
			if (phrase) parts.push(`all:"${phrase}"`);
			continue;
		}
		const word = m[2].replace(/"/g, "");
		if (!word || ARXIV_STOPWORDS.has(word.toLowerCase())) continue;
		parts.push(/^[\p{L}\p{N}_]+$/u.test(word) ? `all:${word}` : `all:"${word}"`);
	}
	// Nothing but stopwords: fall back to arXiv's own (OR) handling rather than an empty query.
	return parts.length ? parts.join(" AND ") : `all:${q}`;
}

export async function searchArxiv(query, opts) {
	const { num = 8, recency, signal } = opts;
	const url = new URL(ARXIV_API_URL);
	url.searchParams.set("search_query", buildArxivQuery(query));
	url.searchParams.set("start", "0");
	url.searchParams.set("max_results", String(Math.max(1, Math.min(20, num))));
	url.searchParams.set("sortBy", recency ? "submittedDate" : "relevance");
	url.searchParams.set("sortOrder", "descending");

	const { response, body } = await fetchText(url.href, {
		method: "GET",
		headers: {
			accept: "application/atom+xml, application/xml, text/xml",
			"user-agent": "oh-my-search/0.4",
		},
		timeoutMs: 12000,
		signal,
	});
	if (!response.ok) {
		throw new Error(`HTTP ${response.status}: ${body.slice(0, 180)}`);
	}
	return { provider: "arxiv", hits: parseArxivAtomXml(body).slice(0, num) };
}
