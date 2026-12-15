import { assertHttpUrl, fetchText, safeIsoFromTimestamp } from "../http.mjs";

const X_HOSTS = new Set([
	"x.com",
	"www.x.com",
	"mobile.x.com",
	"m.x.com",
	"twitter.com",
	"www.twitter.com",
	"mobile.twitter.com",
	"m.twitter.com",
	"fxtwitter.com",
	"vxtwitter.com",
	"fixupx.com",
	"fixvx.com",
	"xcancel.com",
	"x.latent.space",
]);

const X_NOISE_SUBDOMAINS = new Set([
	"platform.x.com",
	"platform.twitter.com",
	"docs.x.com",
	"devcommunity.x.com",
	"developer.x.com",
	"developer.twitter.com",
	"help.x.com",
	"help.twitter.com",
	"ads.x.com",
	"business.x.com",
	"about.x.com",
]);

function isXStatusHost(host) {
	return X_HOSTS.has(host) || /^nitter\.[a-z0-9.-]+$/i.test(host);
}

export function parseXStatusUrl(rawUrl) {
	try {
		const u = new URL(String(rawUrl || "").trim());
		if (u.protocol !== "http:" && u.protocol !== "https:") return null;
		const host = u.hostname.toLowerCase();
		if (!isXStatusHost(host)) return null;

		// Match /<handle>/status/<id> or /i/web/status/<id>
		const parts = u.pathname.split("/").filter(Boolean);
		if (parts.length >= 3 && parts[1] === "status" && /^\d{1,25}$/.test(parts[2])) {
			return { user: parts[0], id: parts[2] };
		}
		if (parts.length >= 4 && parts[0] === "i" && parts[1] === "web" && parts[2] === "status" && /^\d{1,25}$/.test(parts[3])) {
			return { user: "i", id: parts[3] };
		}
		return null;
	} catch {
		return null;
	}
}

const TWITTER_EPOCH_MS = 1288834974657n;

/**
 * Exact creation time encoded in an X/Twitter Snowflake status ID (IDs issued since late 2010 are > 10^15):
 * milliseconds = (id >> 22) + Twitter epoch. Returns an ISO timestamp, or "" for pre-Snowflake / invalid IDs.
 */
export function xSnowflakeTime(id) {
	const s = String(id || "").trim();
	if (!/^\d{16,25}$/.test(s)) return "";
	try {
		const ms = Number((BigInt(s) >> 22n) + TWITTER_EPOCH_MS);
		const date = new Date(ms);
		return Number.isFinite(date.getTime()) ? date.toISOString() : "";
	} catch {
		return "";
	}
}

/** UTC publication time decoded from the Snowflake ID, or "" for non-status URLs. */
export function xStatusDateFromUrl(rawUrl) {
	const parsed = parseXStatusUrl(rawUrl);
	return parsed ? xSnowflakeTime(parsed.id) : "";
}

export function canonicalizeXStatusUrl(rawUrl) {
	const parsed = parseXStatusUrl(rawUrl);
	if (!parsed) return rawUrl;
	return parsed.user === "i"
		? `https://x.com/i/web/status/${parsed.id}`
		: `https://x.com/${parsed.user}/status/${parsed.id}`;
}

export function isXDomainUrl(rawUrl) {
	try {
		const u = new URL(String(rawUrl || "").trim());
		if (u.protocol !== "http:" && u.protocol !== "https:") return false;
		const host = u.hostname.toLowerCase();
		return host === "x.com" || host.endsWith(".x.com") || host === "twitter.com" || host.endsWith(".twitter.com");
	} catch {
		return false;
	}
}

export function isXNoiseUrl(rawUrl, requestedDomains = []) {
	try {
		const host = new URL(String(rawUrl || "").trim()).hostname.toLowerCase();
		if (!X_NOISE_SUBDOMAINS.has(host)) return false;
		const requested = new Set((requestedDomains || []).map((d) => String(d || "").toLowerCase()));
		return !requested.has(host);
	} catch {
		return false;
	}
}

function formatTweetBody(tweet) {
	const lines = [];
	const authorName = tweet?.author?.name || "";
	const handle = tweet?.author?.screen_name ? `@${tweet.author.screen_name}` : "";
	const header = [authorName, handle].filter(Boolean).join(" ");
	if (header) lines.push(`**${header}**${tweet.created_at ? ` · ${tweet.created_at}` : ""}`);

	const stats = [];
	if (typeof tweet.likes === "number") stats.push(`${tweet.likes} likes`);
	if (typeof tweet.retweets === "number") stats.push(`${tweet.retweets} retweets`);
	if (typeof tweet.replies === "number") stats.push(`${tweet.replies} replies`);
	if (typeof tweet.views === "number") stats.push(`${tweet.views} views`);
	if (stats.length) lines.push(stats.join(" · "));

	if (tweet?.replying_to || tweet?.replying_to_status) {
		const targetUser = tweet.replying_to ? `@${tweet.replying_to}` : "parent post";
		const parentUrl = tweet.replying_to_status
			? `https://x.com/${tweet.replying_to || "i/web"}/status/${tweet.replying_to_status}`
			: "";
		lines.push(`Replying to ${targetUser}${parentUrl ? ` (${parentUrl})` : ""}`);
	}

	const text = tweet?.raw_text?.text || tweet?.text || "";
	if (text.trim()) {
		lines.push("", text.trim());
	}

	if (tweet?.article?.title || tweet?.article?.preview_text) {
		lines.push("", `## ${tweet.article.title || "X Article"}`);
		const articleBlocks = tweet.article?.content?.blocks;
		if (Array.isArray(articleBlocks) && articleBlocks.length) {
			lines.push(articleBlocks.map((b) => b?.text || "").filter(Boolean).join("\n\n"));
		} else if (tweet.article.preview_text) {
			lines.push(tweet.article.preview_text);
		}
	}

	const photos = tweet?.media?.photos || [];
	const videos = tweet?.media?.videos || [];
	if (photos.length || videos.length) {
		lines.push("", "### Media");
		for (const p of photos) {
			if (p?.url) lines.push(`- Image: ${p.url}${p.altText ? ` (${p.altText})` : ""}`);
		}
		for (const v of videos) {
			if (v?.url) lines.push(`- Video: ${v.url}`);
		}
	}

	if (tweet?.quote) {
		const qAuthor = tweet.quote?.author?.screen_name ? `@${tweet.quote.author.screen_name}` : "Quoted post";
		const qText = (tweet.quote?.raw_text?.text || tweet.quote?.text || "").trim();
		const qUrl = tweet.quote?.url || "";
		lines.push("", `> **Quoted ${qAuthor}**${qUrl ? ` (${qUrl})` : ""}`);
		if (qText) {
			for (const l of qText.split("\n")) lines.push(`> ${l}`);
		}
	}

	return lines.join("\n").trim();
}

export function parseFxTwitterResponse(parsed, fallbackUrl) {
	const tweet = parsed?.tweet;
	if (!tweet) {
		throw new Error(parsed?.message || "Tweet not found");
	}
	const handle = tweet.author?.screen_name ? `@${tweet.author.screen_name}` : "X post";
	const preview = String(tweet.raw_text?.text || tweet.text || "").replace(/\s+/g, " ").trim().slice(0, 72);
	const title = preview ? `${handle}: ${preview}` : `${handle} status ${tweet.id || ""}`.trim();
	const content = formatTweetBody(tweet);
	if (!content) throw new Error("empty tweet content");
	// safeIsoFromTimestamp: a malformed timestamp yields "" instead of a RangeError from toISOString().
	const created = tweet.created_timestamp ? safeIsoFromTimestamp(tweet.created_timestamp) : "";
	const publishedAt = created || xSnowflakeTime(tweet.id || parseXStatusUrl(fallbackUrl)?.id);
	return {
		title,
		finalUrl: String(tweet.url || fallbackUrl).trim(),
		content,
		source: "fxtwitter",
		...(publishedAt ? { publishedAt } : {}),
	};
}

export const FXTWITTER_TIMEOUT_MS = 5500;

export async function fetchFxTwitter(url, opts = {}) {
	const href = assertHttpUrl(url);
	const parsedUrl = parseXStatusUrl(href);
	if (!parsedUrl) {
		throw new Error("not an x.com/twitter.com status URL");
	}
	const apiUrl = `https://api.fxtwitter.com/${encodeURIComponent(parsedUrl.user)}/status/${parsedUrl.id}`;
	const { response, body } = await fetchText(apiUrl, {
		method: "GET",
		headers: {
			accept: "application/json",
			"user-agent": "oh-my-search/0.4",
		},
		// Kept short: fetchPage hedges to the next provider after ~2.8 s anyway, and a stuck fxtwitter
		// request should not hold the chain for long.
		timeoutMs: opts.timeoutMs ?? FXTWITTER_TIMEOUT_MS,
		signal: opts.signal,
	});
	if (!response.ok) {
		throw new Error(`HTTP ${response.status}: ${body.slice(0, 160)}`);
	}
	return parseFxTwitterResponse(JSON.parse(body), href);
}
