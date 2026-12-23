import { isBlockedOrThinContent } from "../html.mjs";
import { assertHttpUrl, fetchText, normalizeTimestamp } from "../http.mjs";

const JINA_READER_BASE = "https://r.jina.ai/";

export function parseJinaReaderBody(rawBody, fallbackUrl) {
	const text = String(rawBody || "").trim();
	if (!text) throw new Error("Jina Reader returned empty body");

	// Metadata lines live only in the header before `Markdown Content:`; page text that happens to contain
	// "Final URL:" or "Published Time:" must never override them.
	const marker = text.match(/^Markdown Content:[^\S\n]*\n?/m);
	const header = marker && marker.index !== undefined ? text.slice(0, marker.index) : "";
	const content = marker && marker.index !== undefined ? text.slice(marker.index + marker[0].length).trim() : text;
	const field = (name) => header.match(new RegExp(`^${name}:[^\\S\\n]*(.+)$`, "m"))?.[1]?.trim() || "";

	const title = field("Title");
	const urlSource = field("URL Source") || fallbackUrl;
	// Where the reader actually landed after redirects (e.g. a geo-routed `/` → `/en/`); not always present.
	const finalUrl = field("Final URL").split(/\s+/)[0] || urlSource;
	// Jina's "Published Time" is the page's Last-Modified / article:modified time more often than a publish date.
	const modifiedRaw = field("Published Time");
	const updatedAt = modifiedRaw ? normalizeTimestamp(modifiedRaw) : "";

	if (!content || isBlockedOrThinContent(title, content)) {
		throw new Error("Jina Reader returned blocked or empty content");
	}

	return {
		title: title || urlSource,
		finalUrl,
		content,
		source: "jina",
		...(updatedAt ? { updatedAt } : {}),
	};
}

/** opts.noCache: ask Jina to render the page now instead of serving its own cached copy (`x-no-cache: true`). */
export async function fetchJina(url, opts = {}) {
	const { config, signal, noCache } = opts;
	const href = assertHttpUrl(url);
	const headers = {
		accept: "text/markdown, text/plain;q=0.9",
		"x-return-format": "markdown",
		"user-agent": "oh-my-search/0.4",
	};
	if (noCache) headers["x-no-cache"] = "true";
	if (config?.keys?.jina) {
		headers.authorization = `Bearer ${config.keys.jina}`;
	}

	const { response, body } = await fetchText(`${JINA_READER_BASE}${href}`, {
		method: "GET",
		headers,
		timeoutMs: 18000,
		signal,
	});
	if (response.status === 429) {
		throw new Error("HTTP 429 rate limited (set JINA_API_KEY from https://jina.ai/reader/ for higher limits)");
	}
	if (!response.ok) {
		const err = new Error(`HTTP ${response.status}: ${body.slice(0, 180)}`);
		err.status = response.status;
		// Only mark target not-found when Jina explicitly reports the target URL's 404/410,
		// not a generic upstream gateway 404 from Jina itself.
		if (
			[404, 410, 422].includes(response.status) &&
			/target url returned error (?:404|410)\b/i.test(body)
		) {
			err.notFound = true;
		}
		throw err;
	}
	return parseJinaReaderBody(body, href);
}
