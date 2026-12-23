import { fetchText, isHourly, normalizeTimestamp } from "../http.mjs";

const BAIDU_SEARCH_URL = "https://qianfan.baidubce.com/v2/ai_search/web_search";

function requireBaiduKey(config) {
	const key = config?.keys?.baidu;
	if (!key) {
		throw new Error(
			"baidu is off by default (get a free Qianfan API key at https://console.bce.baidu.com/iam/#/iam/apikey/list and set BAIDU_API_KEY or baiduApiKey in the oh-my-search config file (see `oh-my-search help config`))",
		);
	}
	return key;
}

function chinaDateString(offsetDays = 0, now = Date.now()) {
	const cst = new Date(now + 8 * 3600 * 1000 + offsetDays * 86400 * 1000);
	return cst.toISOString().slice(0, 10);
}

export function parseBaiduSearchResponse(parsed) {
	return (parsed?.references || [])
		.filter((r) => !r?.type || r.type === "web")
		.map((r) => ({
			title: String(r.title || r.web_anchor || r.url || "").trim(),
			url: String(r.url || "").trim(),
			snippet: String(r.content || r.snippet || "").trim(),
			publishedAt: normalizeTimestamp(r.date),
			sources: ["baidu"],
		}))
		.filter((h) => h.url);
}

export async function searchBaidu(query, opts) {
	const { config, num = 8, domains, recency, signal } = opts;
	const apiKey = requireBaiduKey(config);

	const body = {
		messages: [{ role: "user", content: query }],
		search_source: "baidu_search_v2",
		resource_type_filter: [{ type: "web", top_k: Math.max(1, Math.min(20, num)) }],
	};

	const searchFilter = {};
	if (domains?.length) {
		searchFilter.match = { site: domains.slice(0, 20) };
	}
	if (recency === "day" || isHourly(recency)) {
		searchFilter.range = {
			page_time: { gte: chinaDateString(-1, opts.now), lte: chinaDateString(0, opts.now) },
		};
	} else if (recency === "week" || recency === "month" || recency === "year") {
		body.search_recency_filter = recency;
	}
	if (Object.keys(searchFilter).length > 0) {
		body.search_filter = searchFilter;
	}

	const { response, body: raw } = await fetchText(BAIDU_SEARCH_URL, {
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
	const parsed = JSON.parse(raw);
	if (parsed.code && !Array.isArray(parsed.references)) {
		throw new Error(`${parsed.code}: ${parsed.message || "Baidu API error"}`);
	}
	return { provider: "baidu", hits: parseBaiduSearchResponse(parsed).slice(0, num) };
}
