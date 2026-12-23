import { fetchText, isHourly, normalizeTimestamp } from "../http.mjs";

const TAVILY_ORIGIN = "https://api.tavily.com";

function requireTavilyKey(config) {
	const key = config?.keys?.tavily;
	if (!key) {
		throw new Error(
			"tavily is off by default (get a free key at https://app.tavily.com/home and set TAVILY_API_KEY or tavilyApiKey in the oh-my-search config file (see `oh-my-search help config`))",
		);
	}
	return key;
}

export function parseTavilySearchResponse(parsed) {
	return (parsed?.results || [])
		.map((r) => ({
			title: String(r.title || r.url || "").trim(),
			url: String(r.url || "").trim(),
			snippet: String(r.content || "").trim(),
			publishedAt: normalizeTimestamp(r.published_date),
			sources: ["tavily"],
		}))
		.filter((h) => h.url);
}

export async function searchTavily(query, opts) {
	const { config, num = 8, domains, excludeDomains, recency, signal } = opts;
	const apiKey = requireTavilyKey(config);

	const body = {
		query,
		max_results: Math.max(1, Math.min(20, num)),
		search_depth: "basic",
	};
	if (domains?.length) body.include_domains = domains;
	if (excludeDomains?.length) body.exclude_domains = excludeDomains;
	if (recency) body.time_range = isHourly(recency) ? "day" : recency;
	if (opts.news) {
		body.topic = "news";
		body.filter_by_published_date = true;
	}

	const { response, body: raw } = await fetchText(`${TAVILY_ORIGIN}/search`, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			accept: "application/json",
			authorization: `Bearer ${apiKey}`,
		},
		body: JSON.stringify(body),
		redirect: "error",
		timeoutMs: 15000,
		signal,
	});
	if (!response.ok) {
		throw new Error(`HTTP ${response.status}: ${raw.slice(0, 180)}`);
	}
	return { provider: "tavily", hits: parseTavilySearchResponse(JSON.parse(raw)) };
}

export async function fetchTavily(url, opts) {
	const { config, signal } = opts;
	const apiKey = requireTavilyKey(config);

	const { response, body: raw } = await fetchText(`${TAVILY_ORIGIN}/extract`, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			accept: "application/json",
			authorization: `Bearer ${apiKey}`,
		},
		body: JSON.stringify({ urls: [url] }),
		redirect: "error",
		timeoutMs: 25000,
		signal,
	});
	if (!response.ok) {
		throw new Error(`HTTP ${response.status}: ${raw.slice(0, 200)}`);
	}
	const parsed = JSON.parse(raw);
	const item = (parsed.results || [])[0];
	const text = String(item?.raw_content || item?.content || "").trim();
	if (!item || !text) {
		const failed = (parsed.failed_results || [])[0];
		const detail = failed?.error || "tavily extract returned empty content";
		const err = new Error(detail);
		err.targetError = true;
		if (/\b(?:http\s*)?(?:404|410)\b|does not exist|not found/i.test(String(detail))) err.notFound = true;
		throw err;
	}
	return {
		title: String(item.title || item.url || url).trim(),
		finalUrl: String(item.url || url).trim(),
		content: text,
		source: "tavily",
	};
}
