import { isProviderDisabled, loadConfig } from "./config.mjs";
import { canonicalCacheUrl, getPageStore, isCacheDisabledByEnv } from "./cache.mjs";
import { parseLineAnchor, sliceContent, sliceLines } from "./content.mjs";
import { htmlToMarkdown, isBlockedOrThinContent, looksLikeChallengePage } from "./html.mjs";
import { assertHttpUrl, assertPublicUrl, fetchTextGuarded, isPrivateHostname, redactUrlCredentials, userAgentFor } from "./http.mjs";
import {
	classifyProviderFailureDetail,
	describeCooldown,
	formatQuotaDisableHint,
	providerCooldown,
	providerKeyId,
	recordProviderFailure,
	recordProviderSuccess,
	stripQuotaCooledKeys,
} from "./health.mjs";
import { acceptLanguageFor, detectLocaleRedirect } from "./locale.mjs";
import { extractByObjective } from "./objective.mjs";
import { recordUsage } from "./usage.mjs";
import { fetchAnysearch, isAnysearchCoolingDown } from "./providers/anysearch.mjs";
import { fetchDeepseek } from "./providers/deepseek.mjs";
import { fetchFxTwitter, isXDomainUrl, parseXStatusUrl } from "./providers/fxtwitter.mjs";
import { fetchGithub, parseGithubUrl, resolveGithubToken, tokenRateKey } from "./providers/github-fetch.mjs";
import { GOOGLE_NEWS_ARTICLE, resolveGoogleNews } from "./providers/google-news.mjs";
import { fetchJina } from "./providers/jina.mjs";
import { fetchKeenable } from "./providers/keenable.mjs";
import { fetchParallel, isParallelCoolingDown } from "./providers/parallel.mjs";
import { fetchTavily } from "./providers/tavily.mjs";

const BINARY_CONTENT_TYPE_RE =
	/^(?:application\/(?:pdf|octet-stream|zip|gzip|x-(?:tar|7z-compressed|rar-compressed|bzip2)|vnd\.|msword|x-msdownload|wasm)|image\/|audio\/|video\/|font\/)/;

/** A body that is clearly not text (PDF/ZIP magic, any NUL byte, or mostly undecodable bytes). */
function looksBinaryBody(body) {
	const head = String(body || "").slice(0, 4096);
	if (/^\s*%PDF-/.test(head) || head.startsWith("PK\u0003\u0004")) return true;
	if (!head) return false;
	if (head.includes("\u0000")) return true;
	let bad = 0;
	for (const ch of head) if (ch === "\uFFFD") bad += 1;
	return bad / head.length > 0.02;
}

async function fetchLocalPage(url, { raw = false, timeoutMs = 10000, signal, allowPrivateNetwork = true, lookup } = {}) {
	const href = assertHttpUrl(url);
	const { response, body, truncated, finalUrl: guardedUrl } = await fetchTextGuarded(
		href,
		{
			method: "GET",
			headers: {
				accept: "text/html,application/xhtml+xml,text/plain,application/json;q=0.9,*/*;q=0.8",
				"accept-language": acceptLanguageFor(href),
				"user-agent": userAgentFor(href),
			},
			timeoutMs,
			signal,
		},
		allowPrivateNetwork,
		lookup ? { lookup } : undefined,
	);
	if (!response.ok) {
		const htmlTitle = body.match(/<title[^>]*>([^<]*)<\/title>/i)?.[1] || "";
		const challenged = response.headers.get("cf-mitigated") === "challenge" ||
			([403, 404, 410, 429, 503].includes(response.status) && looksLikeChallengePage(htmlTitle, body));
		const err = new Error(challenged ? `HTTP ${response.status} (bot-check challenge)` : `HTTP ${response.status}`);
		err.status = response.status;
		if (challenged) err.challenged = true;
		throw err;
	}

	const finalUrl = guardedUrl || response.url || href;
	const contentType = (response.headers.get("content-type") || "").toLowerCase();
	// PDFs, images, archives …: hand over to readers that convert them instead of caching binary garbage as "text".
	// Vendor structured text types (`application/vnd.github+json`, `application/vnd.api+json`, `+xml`) stay text.
	const mime = contentType.split(";")[0].trim();
	if ((!/\+(?:json|xml|text)$/.test(mime) && BINARY_CONTENT_TYPE_RE.test(mime)) || looksBinaryBody(body)) {
		throw new Error(`binary content (${mime || "unknown type"}) is not readable locally`);
	}

	if (raw || contentType.includes("text/plain") || contentType.includes("text/markdown") || /\bjson\b|\+json\b/.test(mime)) {
		const clean = body.trim();
		if (!clean) throw new Error("empty response body");
		return { title: finalUrl, finalUrl, content: clean, source: "local", upstreamTruncated: Boolean(truncated) };
	}

	const { title, content } = htmlToMarkdown(body, finalUrl);
	if (isBlockedOrThinContent(title, content)) {
		throw new Error("local HTML looks JS-gated, blocked, or too short");
	}
	return { title, finalUrl, content, source: "local", upstreamTruncated: Boolean(truncated) };
}

const FETCH_MODE_ALIASES = {
	auto: "auto",
	local: "local",
	fxtwitter: "fxtwitter",
	x: "fxtwitter",
	twitter: "fxtwitter",
	github: "github",
	gh: "github",
	keenable: "keenable",
	kn: "keenable",
	parallel: "parallel",
	pl: "parallel",
	anysearch: "anysearch",
	as: "anysearch",
	jina: "jina",
	tavily: "tavily",
	tvly: "tavily",
	deepseek: "deepseek",
	ds: "deepseek",
};

/** First fetch pulls up to this many chars from length-aware upstreams (keenable). */
export const FETCH_CAP = 60000;
/** Hard ceiling of a cached document (lazy expansion stops here). */
export const FETCH_CAP_MAX = 200000;
const OBJECTIVE_STEPS = new Set(["keenable", "parallel"]);
/** Lifetime of a degraded fallback (specialized route failed) — memory only. */
const DEGRADED_TTL_MS = 60_000;

/**
 * Readers that really fetch the page now when asked (--no-cache): our own HTTP fetch, live APIs, Jina with
 * `x-no-cache`, and Parallel's keyed Extract API with a fetch_policy. Others (keenable, anonymous Parallel MCP,
 * AnySearch, Tavily, DeepSeek) may answer from their own index snapshot no matter what we send.
 */
function honorsNoCache(source, config) {
	if (source === "parallel") return Boolean(config.keys?.parallel);
	return ["local", "jina", "fxtwitter", "github"].includes(source);
}

function resolveFetchChain(mode, href, { config, githubRoute, noCache, nowMs = Date.now() }) {
	if (mode !== "auto") return [mode];
	const isXStatus = Boolean(parseXStatusUrl(href));
	const isXDomain = isXDomainUrl(href);
	let chain;
	if (isXStatus) {
		chain = ["fxtwitter", "keenable", "parallel", "anysearch", "jina"];
	} else if (isXDomain) {
		// X/Twitter non-status pages (profiles, search, etc.) always fail or login-gate on local fetch.
		chain = ["keenable", "parallel", "anysearch", "jina"];
	} else if (githubRoute) {
		chain = ["github", "local", "keenable", "parallel", "anysearch", "jina"];
	} else {
		chain = ["local", "keenable", "parallel", "anysearch", "jina"];
	}
	if (noCache && !isXStatus && !isXDomain) {
		// --no-cache: the caller wants the page as it is now. Remote readers answer from their own index unless we
		// can tell them not to; Jina (`x-no-cache`) and keyed Parallel (`fetch_policy`) both honor it, so they go
		// right after the cheap direct fetch. Remote objective readers would only summarize a snapshot — the live
		// full text gets the local BM25 extractor instead, so the order is the same with or without objective.
		const head = chain.filter((step) => step === "github" || step === "local");
		if (!head.includes("local")) head.push("local");
		const fresh = config.keys?.parallel ? ["jina", "parallel"] : ["jina"];
		chain = [...head, ...fresh, ...chain.filter((step) => !head.includes(step) && !fresh.includes(step))];
	}
	if (config.keys?.tavily) chain.push("tavily");
	// Paid: last resort, and only when the user gave oh-my-search its own DeepSeek key.
	if (config.deepseek?.keySource === "explicit") chain.push("deepseek");
	chain = chain.filter((step) => {
		if (step === "local") return true;
		if (isProviderDisabled(step, config)) return false;
		if (providerCooldown(step, nowMs, providerKeyId(step, config))) return false;
		return true;
	});
	if (isParallelCoolingDown(config)) {
		chain = chain.filter((step) => step !== "parallel");
	}
	if (isAnysearchCoolingDown(config)) {
		chain = chain.filter((step) => step !== "anysearch");
	}
	return chain;
}

const FXTWITTER_HEDGE_DELAY_MS = 2800;

/**
 * Hedged request pair. `first` starts at once; if it has neither succeeded nor failed after `delayMs`, `second`
 * starts too and the first success wins (the other attempt is aborted). All timers and listeners are cleared and
 * every attempt's promise is observed, so a late loser never surfaces as an unhandled rejection.
 * Resolves { index, value }. Rejects with `err.hedgeErrors`: [firstErr] when `first` failed before the hedge
 * started, [firstErr, secondErr] when both started attempts failed. Rejects with the outer reason on abort.
 */
export function runHedged(first, second, delayMs, outerSignal) {
	return new Promise((resolve, reject) => {
		if (outerSignal?.aborted) {
			reject(outerSignal.reason);
			return;
		}
		const controllers = [new AbortController(), new AbortController()];
		const errors = [];
		let started = 0;
		let failed = 0;
		let done = false;
		let timer = null;
		const onOuterAbort = () => settle(() => reject(outerSignal.reason));
		function settle(fn) {
			if (done) return;
			done = true;
			clearTimeout(timer);
			outerSignal?.removeEventListener("abort", onOuterAbort);
			for (const c of controllers) c.abort(new Error("hedge settled"));
			fn();
		}
		const launch = (i) => {
			started++;
			const sig = outerSignal ? AbortSignal.any([controllers[i].signal, outerSignal]) : controllers[i].signal;
			let p;
			try {
				p = Promise.resolve((i === 0 ? first : second)(sig));
			} catch (err) {
				p = Promise.reject(err);
			}
			p.then(
				(value) => settle(() => resolve({ index: i, value })),
				(err) => {
					if (done) return;
					errors[i] = err;
					failed++;
					if (failed < started) return; // the other attempt is still running
					const out = new Error("hedged attempts failed");
					out.hedgeErrors = errors.slice(0, started);
					settle(() => reject(out));
				},
			);
		};
		outerSignal?.addEventListener("abort", onOuterAbort, { once: true });
		launch(0);
		timer = setTimeout(() => {
			if (!done) launch(1);
		}, delayMs);
	});
}

/** Readers that render someone else's copy of the page: they can hand back a bot-check page as if it were content. */
const REMOTE_READER_STEPS = new Set(["keenable", "parallel", "anysearch", "jina", "tavily", "deepseek"]);

/** Errors where a remote reader failed to reach the target (provider outage or anti-bot block), not a clean miss. */
function isBlockedOrProviderFailure(err) {
	if (classifyProviderFailureDetail(err)) return true;
	if (err?.challenged || err?.status === 401 || err?.status === 402 || err?.status === 403 || err?.status === 429 || err?.status >= 500) return true;
	return /\b(?:401|402|403|429|5\d{2})\b|bot-check|challenge|blocked|captcha|cloudflare|rate limit|timeout|timed out/i.test(String(err?.message || ""));
}

async function runFetchStep(step, href, args) {
	const res = await dispatchFetchStep(step, href, args);
	// A remote reader that got a Cloudflare / slider challenge: treat as a failure (next reader, nothing cached).
	// Judged by challenge markers only, never by length, so short legitimate pages (posts, notes) pass.
	if (REMOTE_READER_STEPS.has(step) && looksLikeChallengePage(res?.title, res?.content)) {
		const err = new Error("returned a bot-check / challenge page instead of the content");
		err.challenged = true;
		throw err;
	}
	if (REMOTE_READER_STEPS.has(step)) recordUsage([{ provider: step, keyId: providerKeyId(step, args.config) }]);
	return res;
}

async function dispatchFetchStep(step, href, { config, raw, mode, objective, fetchCap, signal, noCache, allowPrivateNetwork = true, lookup }) {
	if (step === "local") {
		return fetchLocalPage(href, { raw, timeoutMs: mode === "auto" ? 8000 : 15000, signal, allowPrivateNetwork, lookup });
	}
	if (step === "fxtwitter") return fetchFxTwitter(href, { signal });
	if (step === "github") return fetchGithub(href, { config, signal });
	if (step === "keenable") {
		const res = await fetchKeenable(href, { config, maxChars: fetchCap, objective, signal });
		return objective ? { ...res, extraction: "excerpt" } : res;
	}
	if (step === "parallel") {
		const res = await fetchParallel(href, { config, objective, signal, noCache });
		return objective && res.extraction !== "full" ? { ...res, extraction: "excerpt" } : res;
	}
	if (step === "anysearch") return fetchAnysearch(href, { config, signal });
	if (step === "jina") return fetchJina(href, { config, signal, noCache });
	if (step === "tavily") return fetchTavily(href, { config, signal });
	if (step === "deepseek") return fetchDeepseek(href, { config, signal });
	throw new Error(`unknown step ${step}`);
}

/** Normalize a provider result into a cacheable full document (content capped at FETCH_CAP_MAX). */
function toDocument(res) {
	let content = String(res.content ?? "").replace(/\s+$/, "");
	let upstreamTruncated = Boolean(res.upstreamTruncated);
	let upstreamTotalChars = res.upstreamTotalChars;
	let cappedByUs = false;
	if (content.length > FETCH_CAP_MAX) {
		cappedByUs = true;
		upstreamTotalChars = Math.max(upstreamTotalChars || 0, content.length);
		content = content.slice(0, FETCH_CAP_MAX);
		upstreamTruncated = true;
	}
	if (upstreamTruncated && upstreamTotalChars && upstreamTotalChars <= content.length) {
		upstreamTotalChars = undefined;
	}
	const doc = {
		title: res.title,
		finalUrl: redactUrlCredentials(res.finalUrl || ""),
		content,
		source: res.source,
		extraction: res.extraction || "full",
		upstreamTruncated,
	};
	if (cappedByUs) doc.truncatedBy = "oh-my-search";
	for (const k of ["upstreamTotalChars", "publishedAt", "updatedAt", "githubKind", "meta", "private", "apiCalls", "etagHits", "apiRemaining", "authSource"]) {
		const v = k === "upstreamTotalChars" ? upstreamTotalChars : res[k];
		if (v !== undefined && v !== null && v !== "") doc[k] = v;
	}
	return doc;
}

/**
 * Fetch a page as clean Markdown with honest pagination metadata.
 *
 * options: { provider, maxChars (window, 500–40000, default 12000), offset, objective, raw, noCache, config }
 * Returns { title, finalUrl, content (window only), source, totalChars, offset, shownChars, nextOffset, hasMore,
 *           cached, cacheAgeMs?, upstreamTruncated, upstreamTotalChars?, extraction, objectiveApplied?, fallbacks, ... }
 */
export async function fetchPage(url, options = {}) {
	const nowMs = Date.now();
	const config = stripQuotaCooledKeys(options.config || loadConfig(), nowMs);
	const rawMaxChars =
		options.maxChars === undefined || options.maxChars === null || options.maxChars === "" ? NaN : Number(options.maxChars);
	const maxChars = Math.max(500, Math.min(40000, Number.isFinite(rawMaxChars) ? Math.floor(rawMaxChars) : 12000));
	const offset = Math.max(0, Math.floor(Number(options.offset) || 0));
	const objective = options.objective ? String(options.objective).trim() || undefined : undefined;
	const raw = Boolean(options.raw);
	const lookupOpt = options.lookup ? { lookup: options.lookup } : undefined;
	// noCache (--no-cache) = "I need the page as it is now":
	//   - local cache: bypass *reads* only; a fresh successful fetch still refreshes it (so a bad entry self-heals);
	//   - upstream: forwarded to readers that support it (Jina x-no-cache, Parallel API fetch_policy) and those
	//     readers move to the front of the auto chain; an answer from a reader that can't honor it is flagged.
	// OMS_NO_CACHE=1 (or legacy FREE_WEB_NO_CACHE=1) only disables the local cache (reads and writes, enforced
	// inside the store); it does not change upstream behavior or the reader order.
	const upstreamNoCache = Boolean(options.noCache);
	const bypassRead = upstreamNoCache || isCacheDisabledByEnv();
	const signal = options.signal;
	const rawMode = raw ? "local" : String(options.provider || "auto").trim().toLowerCase();

	const mode = FETCH_MODE_ALIASES[rawMode];
	if (!mode) {
		throw new Error(
			`Unsupported fetch provider "${options.provider}". Use auto (recommended), local, keenable, parallel, anysearch, jina, tavily, or deepseek.`,
		);
	}

	const original = assertHttpUrl(url);
	const store = options.store || getPageStore();
	const googleNews = !raw && GOOGLE_NEWS_ARTICLE.test(original);
	// 先校验再读共享缓存，以免 MCP 读到 CLI 缓存的内网页面。新闻链接的目标和各次重定向也必须是公网地址。
	const allowPrivateNetwork = !googleNews && options.allowPrivateNetwork !== false;
	if (!allowPrivateNetwork) await assertPublicUrl(original, lookupOpt);
	const href = googleNews ? await resolveGoogleNews(original, { store, bypassRead, signal, lookup: options.lookup }) : original;
	if (googleNews && mode === "auto" && href === original) {
		throw new Error("Could not resolve the publisher URL for this Google News article");
	}
	const githubRoute = parseGithubUrl(href);
	let ghAuthTag = "";
	if (githubRoute) {
		const explicitGh = String(config.keys?.github || "").trim();
		if (explicitGh) ghAuthTag = tokenRateKey(explicitGh);
		else if (config.github?.useGhCli) ghAuthTag = tokenRateKey((await resolveGithubToken(config)).token);
		else ghAuthTag = "anon";
	}
	const chain = resolveFetchChain(mode, href, {
		config,
		githubRoute,
		noCache: upstreamNoCache,
		nowMs,
	});
	if (!chain.length) {
		throw new Error("All fetch providers are disabled or cooling down; run `oms providers` to inspect or `oms providers enable <provider>` to re-enable");
	}
	const explicitWarnings = [];
	if (mode !== "auto" && mode !== "local") {
		if (isProviderDisabled(mode, config)) {
			explicitWarnings.push(`${mode} is disabled in config; trying anyway because it was requested explicitly`);
		} else {
			const cd = providerCooldown(mode, nowMs, providerKeyId(mode, config));
			if (cd) explicitWarnings.push(`${describeCooldown(mode, cd, nowMs)}; trying anyway because it was requested explicitly`);
		}
	}
	const cacheKey = `${canonicalCacheUrl(href)}|${mode}|${raw ? "raw" : "md"}${ghAuthTag ? `|gh:${ghAuthTag}` : ""}`;

	// Objective: any full document (cached or freshly fetched by local/github/jina) is answered by the local BM25
	// extractor in buildView(). When local cannot read a page (403/JS-shell), remote objective-aware readers
	// (keenable/parallel) receive the objective as fallback and return uncached excerpts.
	const localObjective = Boolean(objective) && offset === 0;

	// Specialized routes (GitHub API / FxTwitter): when they fail and a generic reader answers instead, that answer
	// is a degraded page shell — keep it briefly in memory only, never on disk, so one network blip can't stick.
	const isPrivateUrl = async (rawUrl) => {
		if (!rawUrl) return false;
		try {
			if (isPrivateHostname(new URL(String(rawUrl)).hostname)) return true;
		} catch {
			return false;
		}
		try {
			await assertPublicUrl(rawUrl, lookupOpt);
			return false;
		} catch (err) {
			return err?.code === "OMS_PRIVATE_NETWORK";
		}
	};
	const isPrivateDoc = async (doc) =>
		Boolean(doc?.private) ||
		(await isPrivateUrl(href)) ||
		(Boolean(doc?.finalUrl) && doc.finalUrl !== href && (await isPrivateUrl(doc.finalUrl)));
	const primaryStep = mode === "auto" && (chain[0] === "github" || chain[0] === "fxtwitter") ? chain[0] : null;
	const remember = async (doc) => {
		if (doc.extraction !== "full") return;
		if (primaryStep && doc.source !== primaryStep) {
			store.set(cacheKey, doc, { disk: false, ttlMs: DEGRADED_TTL_MS });
		} else {
			store.set(cacheKey, doc, { disk: !(await isPrivateDoc(doc)) });
		}
	};

	let cachedEntry = bypassRead ? null : store.get(cacheKey);
	if (cachedEntry && !allowPrivateNetwork) {
		const cachedFinal = cachedEntry.value?.finalUrl;
		if (cachedFinal && cachedFinal !== href) await assertPublicUrl(cachedFinal, lookupOpt);
	}
	const fetchCapFor = (need) => Math.min(FETCH_CAP_MAX, Math.max(FETCH_CAP, need));

	// Lazy expansion: the reader paged past what we hold, but upstream (keenable) has more.
	if (
		cachedEntry &&
		cachedEntry.value.source === "keenable" &&
		!isProviderDisabled("keenable", config) &&
		!providerCooldown("keenable", nowMs, providerKeyId("keenable", config)) &&
		cachedEntry.value.upstreamTruncated &&
		!cachedEntry.value.expansionExhausted &&
		// paging past what we hold, or extracting an objective (which should see the whole document)
		(offset + maxChars > cachedEntry.value.content.length || localObjective) &&
		cachedEntry.value.content.length < FETCH_CAP_MAX
	) {
		const held = cachedEntry.value.content.length;
		const want = fetchCapFor(Math.max((cachedEntry.value.upstreamTotalChars || 0) + 100, offset + maxChars + 1000, held * 2));
		let expandedRaw = null;
		try {
			expandedRaw = await runFetchStep("keenable", href, { config, fetchCap: want, signal });
		} catch (err) {
			if (signal?.aborted) throw err;
			// transient failure: keep the cached prefix
		}
		if (expandedRaw) {
			const expanded = toDocument(expandedRaw);
			if (!allowPrivateNetwork && expanded.finalUrl && expanded.finalUrl !== href) {
				await assertPublicUrl(expanded.finalUrl, lookupOpt);
			}
			recordProviderSuccess("keenable", Date.now(), providerKeyId("keenable", config));
			if (expanded.content.length > held) {
				await remember(expanded);
				cachedEntry = null;
				return buildView(expanded, { offset, maxChars, cached: false, objective, href, fallbacks: [], warnings: explicitWarnings });
			}
			// Upstream gave nothing more: remember that so later pages don't re-request (keeps the original expiry).
			const exhausted = { ...cachedEntry.value, expansionExhausted: true };
			// Same storage policy as the entry it replaces: a degraded memory-only fallback must not get promoted to disk.
			const left = (cachedEntry.ttlMs ?? store.ttlMs) - (Date.now() - cachedEntry.storedAt);
			if (left > 1000) {
				store.set(cacheKey, exhausted, { disk: !cachedEntry.memoryOnly && !(await isPrivateDoc(exhausted)), ttlMs: left });
			}
			cachedEntry = { ...cachedEntry, value: exhausted };
		}
	}

	if (cachedEntry) {
		return buildView(cachedEntry.value, {
			offset,
			maxChars,
			cached: true,
			cacheAgeMs: Date.now() - cachedEntry.storedAt,
			objective,
			href,
			fallbacks: [],
			warnings: explicitWarnings,
		});
	}

	// The fetch cap is part of the key: a request paging deep into a long document must not join (and be answered by)
	// an in-flight first-page fetch that only asks the reader for the default 60k chars.
	const flightCap = fetchCapFor(offset + maxChars + 1000);
	const flightKey = `${cacheKey}|${localObjective ? `obj:${objective}` : "full"}|${bypassRead ? "nc" : "c"}|cap:${flightCap}|${allowPrivateNetwork ? "priv" : "pub"}`;
	const run = async () => {
		const errors = [];
		const stepWarnings = [];
		const noteStepFailure = (step, err) => {
			if (step === "local") return;
			const detail = classifyProviderFailureDetail(err);
			if (detail?.kind !== "quota") return;
			const keyId = providerKeyId(step, config);
			if (recordProviderFailure(step, err, Date.now(), keyId)) {
				stepWarnings.push(formatQuotaDisableHint(step, detail));
			}
		};
		const stepArgs = (step, stepSignal) => ({
			config,
			raw,
			mode,
			objective: OBJECTIVE_STEPS.has(step) && localObjective ? objective : undefined,
			fetchCap: flightCap,
			signal: stepSignal,
			noCache: upstreamNoCache,
			allowPrivateNetwork,
			lookup: options.lookup,
		});
		let start = 0;
		let stoppedNotFound = false;
		let localNotFound = false;
		// X posts: fxtwitter is richest but occasionally hangs. Hedge: if it has not answered after HEDGE_DELAY_MS,
		// start the next reader in parallel and take whichever succeeds first.
		if (mode === "auto" && chain[0] === "fxtwitter" && chain.length > 1) {
			const hedgeDelayMs = options.hedgeDelayMs ?? FXTWITTER_HEDGE_DELAY_MS;
			try {
				const { index, value } = await runHedged(
					(s) => runFetchStep(chain[0], href, stepArgs(chain[0], s)),
					(s) => runFetchStep(chain[1], href, stepArgs(chain[1], s)),
					hedgeDelayMs,
					signal,
				);
				if (chain[index] !== "local") recordProviderSuccess(chain[index], Date.now(), providerKeyId(chain[index], config));
				const doc = toDocument(value);
				await remember(doc);
				if (index === 1) errors.push(`${chain[0]}: no answer within ${hedgeDelayMs}ms, ${chain[1]} answered first`);
				return { doc, cached: false, errors, stepWarnings };
			} catch (err) {
				if (signal?.aborted) throw signal.reason ?? err;
				const failures = err?.hedgeErrors || [err];
				failures.forEach((e, i) => {
					if (!e) return;
					noteStepFailure(chain[i], e);
					errors.push(`${chain[i]}: ${e?.message || e}`);
				});
				if (failures[1]?.notFound) {
					stoppedNotFound = true;
					start = chain.length;
				} else {
					start = failures.length; // 1: fxtwitter failed fast → continue with chain[1]; 2: both failed
				}
			}
		}
		for (const step of chain.slice(start)) {
			signal?.throwIfAborted();
			try {
				const res = await runFetchStep(step, href, stepArgs(step, signal));
				if (step !== "local") recordProviderSuccess(step, Date.now(), providerKeyId(step, config));
				const doc = toDocument(res);
				await remember(doc);
				return { doc, cached: false, errors, stepWarnings };
			} catch (err) {
				if (signal?.aborted) throw signal.reason ?? err;
				if (err?.code === "OMS_PRIVATE_NETWORK") throw err;
				noteStepFailure(step, err);
				errors.push(`${step}: ${err?.message || err}`);
				// Stop cascading once a missing page is confirmed (authoritative GitHub 404/410, local 410,
				// any remote reader's explicit not-found, or a clean local 404 confirmed by one reachable remote reader).
				if (step === "github" && (err?.status === 404 || err?.status === 410)) {
					stoppedNotFound = true;
					break;
				}
				if (step === "local" && !err?.challenged) {
					if (err?.status === 410) {
						stoppedNotFound = true;
						break;
					}
					if (err?.status === 404) localNotFound = true;
				}
				if (REMOTE_READER_STEPS.has(step) && (err?.notFound || (localNotFound && !isBlockedOrProviderFailure(err)))) {
					stoppedNotFound = true;
					break;
				}
			}
		}
		const prefix = stoppedNotFound ? "Fetch stopped (not found)" : "All fetch providers failed";
		throw new Error(redactUrlCredentials(`${prefix}: ${errors.join(" | ")}`));
	};
	// Callers with their own abort signal don't share in-flight work (one caller's cancel must not fail another).
	const { doc, cached, cacheAgeMs, errors, stepWarnings } = signal ? await run() : await store.coalesce(flightKey, run);
	if (!allowPrivateNetwork && doc.finalUrl && doc.finalUrl !== href) {
		await assertPublicUrl(doc.finalUrl, lookupOpt);
	}
	const warnings = [...explicitWarnings, ...(stepWarnings || [])];
	if (upstreamNoCache && !cached && !honorsNoCache(doc.source, config)) {
		warnings.push(
			`no-cache could not be forwarded to ${doc.source}; it may have served its own cached snapshot (re-check time-critical values such as prices or stock)`,
		);
	}
	return buildView(doc, { offset, maxChars, cached, cacheAgeMs, objective, href, fallbacks: errors, warnings });
}

/** Warning when a remote reader was geo-routed to a language/region copy (`/` → `/en/`). */
function localeRedirectWarning(doc, href) {
	if (!doc.finalUrl || ["local", "github", "fxtwitter"].includes(doc.source)) return "";
	const hop = detectLocaleRedirect(href, doc.finalUrl);
	if (!hop) return "";
	return `redirected to locale path (${hop.from} -> ${hop.to}) by remote reader ${doc.source} (geo-routed; try a subpage URL or provider=local)`;
}

function buildView(doc, { offset, maxChars, cached, cacheAgeMs, objective, href, fallbacks, warnings: extraWarnings = [] }) {
	let text = doc.content;
	let lineRange;
	if (doc.githubKind === "blob") {
		let fragment = "";
		try {
			fragment = new URL(href).hash;
		} catch {}
		const anchor = parseLineAnchor(fragment);
		if (anchor) {
			const sel = sliceLines(doc.content, anchor.from, anchor.to);
			lineRange = { from: sel.from, to: sel.to, totalLines: sel.totalLines };
			text = sel.text;
		}
	}
	const win = sliceContent(text, offset, maxChars);
	const out = {
		title: doc.title,
		finalUrl: doc.finalUrl,
		content: win.text,
		source: doc.source,
		totalChars: win.totalChars,
		offset: win.offset,
		shownChars: win.shownChars,
		nextOffset: win.nextOffset,
		hasMore: win.hasMore,
		cached: Boolean(cached),
		upstreamTruncated: Boolean(doc.upstreamTruncated),
		extraction: doc.extraction || "full",
		fallbacks: fallbacks || [],
	};
	if (cached && typeof cacheAgeMs === "number") out.cacheAgeMs = cacheAgeMs;
	if (doc.upstreamTotalChars) out.upstreamTotalChars = doc.upstreamTotalChars;
	if (doc.truncatedBy) out.truncatedBy = doc.truncatedBy;
	if (objective) {
		out.objective = objective;
		if (doc.extraction === "excerpt") {
			out.objectiveApplied = true;
			out.objectiveSource = doc.source;
		} else if (offset > 0) {
			out.objectiveApplied = false;
			out.objectiveNote = "objective ignored because offset was given (offsets address the full document)";
		} else if (lineRange) {
			out.objectiveApplied = false;
			out.objectiveNote = "objective ignored: the URL's #L line anchor selects the text";
		} else {
			// Local BM25 over the full document; never written back to the cache (the cache keeps the full page).
			const ex = extractByObjective(doc.content, objective, { maxChars });
			if (ex.applied) {
				Object.assign(out, {
					content: ex.content,
					extraction: "excerpt",
					shownChars: ex.content.length,
					offset: 0,
					nextOffset: null,
					hasMore: false,
					objectiveApplied: true,
					objectiveSource: "local-bm25",
					excerptOf: { totalChars: win.totalChars, matchedBlocks: ex.matchedBlocks, totalBlocks: ex.totalBlocks },
				});
			} else {
				out.objectiveApplied = false;
				out.objectiveNote = `objective not applied (${ex.note}); returned the document from the start — page with offset`;
			}
		}
	}
	if (lineRange) out.lineRange = lineRange;
	const warnings = [localeRedirectWarning(doc, href), ...extraWarnings].filter(Boolean);
	if (warnings.length) out.warnings = warnings;
	for (const k of ["publishedAt", "updatedAt", "githubKind", "meta", "private", "apiCalls", "etagHits", "apiRemaining", "authSource"]) {
		if (doc[k] !== undefined) out[k] = doc[k];
	}
	return out;
}
