import { buildDomainQuery, fetchText, normalizeTimestamp, recencyToIsoDate } from "../http.mjs";

const KEENABLE_ORIGIN = "https://api.keenable.ai";

function buildHeaders(config) {
	const apiKey = config?.keys?.keenable;
	const headers = {
		"content-type": "application/json",
		accept: "application/json",
		"x-keenable-title": config?.clientName || "oh-my-search",
	};
	if (apiKey) headers["x-api-key"] = apiKey;
	return { headers, hasKey: Boolean(apiKey) };
}

export async function searchKeenable(query, opts) {
	const { config, num = 8, domains, recency, maxSnippet = 800, signal } = opts;
	const { headers, hasKey } = buildHeaders(config);
	const endpoint = hasKey
		? `${KEENABLE_ORIGIN}/v1/search`
		: `${KEENABLE_ORIGIN}/v1/search/public`;

	const body = {
		query: domains?.length > 1 ? buildDomainQuery(query, domains) : query,
		max_results: num,
		snippet_max_length: Math.max(400, Math.min(1600, maxSnippet)),
	};
	if (domains?.length === 1) body.site = domains[0];

	const after = recencyToIsoDate(recency, opts.now);
	if (after) body.published_after = after;

	const { response, body: raw } = await fetchText(endpoint, {
		method: "POST",
		headers,
		body: JSON.stringify(body),
		redirect: "error",
		timeoutMs: 15000,
		signal,
	});
	if (!response.ok) {
		throw new Error(`HTTP ${response.status}: ${raw.slice(0, 180)}`);
	}
	const parsed = JSON.parse(raw);
	const hits = (parsed.results || [])
		.map((r) => ({
			title: String(r.title || r.url || "").trim(),
			url: String(r.url || "").trim(),
			snippet: String(r.snippet || r.description || "").trim(),
			// acquired_at is the crawl time, not the publication time — never present it as publishedAt.
			publishedAt: normalizeTimestamp(r.published_at),
			crawledAt: normalizeTimestamp(r.acquired_at) || undefined,
			sources: ["keenable"],
		}))
		.filter((h) => h.url);

	return { provider: "keenable", hits };
}

export async function fetchKeenable(url, opts) {
	const { config, maxChars = 12000, objective, signal } = opts;
	const { headers, hasKey } = buildHeaders(config);
	const endpoint = hasKey
		? `${KEENABLE_ORIGIN}/v1/fetch`
		: `${KEENABLE_ORIGIN}/v1/fetch/public`;

	const content = { max_chars: maxChars };
	if (objective) content.prompt = objective;

	const { response, body: raw } = await fetchText(endpoint, {
		method: "POST",
		headers,
		body: JSON.stringify({ urls: [url], content }),
		redirect: "error",
		timeoutMs: 20000,
		signal,
	});
	if (!response.ok) {
		throw new Error(`HTTP ${response.status}: ${raw.slice(0, 200)}`);
	}
	const parsed = JSON.parse(raw);
	const item = (parsed.results || [])[0];
	if (!item || !item.content || !String(item.content).trim()) {
		const errDetail = typeof item?.error === "string"
			? item.error
			: (item?.error?.message || (item?.error ? JSON.stringify(item.error) : "empty content"));
		const err = new Error(errDetail);
		err.targetError = true;
		if (/\b(?:http\s*)?(?:404|410)\b|does not exist|page not found|url not found/i.test(errDetail)) {
			err.notFound = true;
		}
		throw err;
	}
	const totalReported = Number(item.total_chars);
	return {
		title: String(item.title || item.url || url).trim(),
		finalUrl: String(item.url || url).trim(),
		content: String(item.content),
		source: "keenable",
		upstreamTruncated: item.truncated === true,
		upstreamTotalChars: Number.isFinite(totalReported) && totalReported > 0 ? totalReported : undefined,
		publishedAt: normalizeTimestamp(item.published_at) || undefined,
	};
}
