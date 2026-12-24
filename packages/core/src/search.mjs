import { createHash } from "node:crypto";
import {
	getDefaultSearchProviders,
	isFallbackProvider,
	isProviderDisabled,
	loadConfig,
	PROVIDER_CATALOG,
} from "./config.mjs";
import { getSearchStore, isCacheDisabledByEnv } from "./cache.mjs";
import { cleanSnippet, cleanTitle } from "./html.mjs";
import { isHourly, isHttpUrl, normalizeRecency, redactUrlCredentials, SORT_VALUES } from "./http.mjs";
import {
	classifyProviderFailureDetail,
	describeCooldown,
	formatQuotaDisableHint,
	providerCooldown,
	providerKeyId,
	recordProviderCut,
	recordProviderFailure,
	recordProviderSuccess,
	stripQuotaCooledKeys,
} from "./health.mjs";
import { isShellText, mergeMultiHits, runProvidersWithSoftQuorum, SEARCH_BUDGET } from "./merge.mjs";
import { projectRunOut, recordUsage, summarizeUsage } from "./usage.mjs";
import { isAnysearchCoolingDown, searchAnysearch } from "./providers/anysearch.mjs";
import { searchArxiv } from "./providers/arxiv.mjs";
import { searchBaidu } from "./providers/baidu.mjs";
import { searchDdg } from "./providers/ddg.mjs";
import { searchDeepseek } from "./providers/deepseek.mjs";
import { isExaCoolingDown, searchExa } from "./providers/exa.mjs";
import { canonicalizeXStatusUrl, isXNoiseUrl, xStatusDateFromUrl } from "./providers/fxtwitter.mjs";
import { extractGithubScope, searchGithub } from "./providers/github.mjs";
import { resolveGithubToken, tokenRateKey } from "./providers/github-fetch.mjs";
import { searchGoogleNews } from "./providers/google-news.mjs";
import { searchHn } from "./providers/hn.mjs";
import { searchKeenable } from "./providers/keenable.mjs";
import { isParallelCoolingDown, searchParallel } from "./providers/parallel.mjs";
import { searchSearxng } from "./providers/searxng.mjs";
import { searchSov2ex } from "./providers/sov2ex.mjs";
import { searchTavily } from "./providers/tavily.mjs";
import { searchWikipedia } from "./providers/wikipedia.mjs";
import {
	buildKeywordQuery,
	HAN_RE,
	parseSearchQuery,
	resolveVerticalRoute,
	urlMatchesAnyDomain,
	urlMatchesPathFilter,
	urlMatchesSitePathFilters,
	urlMatchesTargetDomains,
} from "./query.mjs";

const SEARCH_ALIAS_MAP = new Map();
for (const p of PROVIDER_CATALOG) {
	if (!p.supportsSearch) continue;
	SEARCH_ALIAS_MAP.set(p.id, p.id);
	for (const alias of p.aliases) SEARCH_ALIAS_MAP.set(alias, p.id);
}

const SEARCH_RUNNERS = {
	"google-news": searchGoogleNews,
	keenable: searchKeenable,
	parallel: searchParallel,
	exa: searchExa,
	anysearch: searchAnysearch,
	ddg: searchDdg,
	v2ex: searchSov2ex,
	hn: searchHn,
	github: searchGithub,
	arxiv: searchArxiv,
	wikipedia: searchWikipedia,
	tavily: searchTavily,
	baidu: searchBaidu,
	searxng: searchSearxng,
	deepseek: searchDeepseek,
};

const VERTICAL_PROVIDERS = new Set(["v2ex", "hn", "github", "arxiv", "wikipedia"]);
/** Providers whose flat base pricing applies up to 10 results and charges extra per result beyond 10. */
const TEN_RESULT_TIER_PROVIDERS = new Set(["exa", "parallel"]);

export function resolveProviderList(rawProvider, config = loadConfig()) {
	const key = String(rawProvider || "auto").trim().toLowerCase();
	if (key === "auto" || key === "all") {
		return getDefaultSearchProviders(config);
	}
	if (key === "free" || key === "keyless" || key === "fast") {
		return ["keenable", "parallel", "exa", "anysearch"];
	}
	if (key === "dual") {
		return ["keenable", "parallel"];
	}

	const parts = key.split(",").map((s) => s.trim()).filter(Boolean);
	if (!parts.length) return null;

	const resolved = [];
	for (const part of parts) {
		const mapped = SEARCH_ALIAS_MAP.get(part);
		if (!mapped) return null;
		if (!resolved.includes(mapped)) resolved.push(mapped);
	}
	return resolved;
}

/**
 * Per-source hit cleanup applied before merging (and on single-source paths):
 * exclusion hard-filter (hosts and `-site:host/path` sections), snippet/title sanitizing,
 * X/Twitter URL canonicalization, and exact X post dates decoded from the status ID.
 */
export function postprocessHits(hits, { domains, excludeDomains, excludePathFilters, siteTargets } = {}) {
	const targetsX = (domains || []).some((d) => d === "x.com" || d === "twitter.com");
	const out = [];
	for (const h of hits || []) {
		// Result URLs come from third parties: anything but http(s) (javascript:, data:, file:) never reaches output.
		if (!h?.url || !isHttpUrl(h.url)) continue;
		const siteUrl = h.publisherHost ? `https://${h.publisherHost}` : h.url;
		if (excludeDomains?.length && urlMatchesAnyDomain(siteUrl, excludeDomains)) continue;
		if (excludePathFilters?.length && excludePathFilters.some((f) => urlMatchesPathFilter(h.url, f))) continue;
		if (targetsX && isXNoiseUrl(h.url, domains)) continue;
		let url = h.url;
		if (targetsX) url = canonicalizeXStatusUrl(url);
		// Positive site:/--domain targets are hints upstream; enforce them here (X mirrors and m.wikipedia allowed).
		if (domains?.length && !urlMatchesTargetDomains(h.publisherHost ? siteUrl : url, domains)) continue;
		if (siteTargets?.length && !urlMatchesSitePathFilters(url, siteTargets)) continue;
		const next = {
			...h,
			url,
			title: cleanTitle(h.title) || url,
			snippet: cleanSnippet(h.snippet),
		};
		// The status ID is the authoritative post time; provider dates for tweets are often crawl/index times.
		const xDate = xStatusDateFromUrl(url);
		if (xDate) next.publishedAt = xDate;
		out.push(next);
	}
	return out;
}

/** A slow exclusive vertical starts the general pool in parallel after this long. */
const VERTICAL_HEDGE_MS = 2500;
/** Any fallback pool (second tier, general pool after a vertical, ddg) still gets at least this much time even when
 * the shared deadline is near; covers the slowest second-tier source (Tavily max ~3.4s). */
const MIN_FALLBACK_BUDGET_MS = 4500;

/** Everything that changes which sources run or how hits are cut; cooldowns are left out (they heal within minutes). */
function searchCacheKey({ rawProvider, rawQuery, domains, excludeDomains, recency, sort, num, maxSnippet, config, ghCliKeyId = "" }) {
	const keyIds = PROVIDER_CATALOG.filter((p) => p.supportsSearch).map((p) => `${p.id}:${providerKeyId(p.id, config)}`);
	const searx = config.searxng || {};
	const searxEndpoint = redactUrlCredentials(searx.endpoint || "");
	const searxAuth =
		searx.endpoint || searx.token || searx.basicUsername || searx.basicPassword
			? createHash("sha256")
					.update(JSON.stringify([searx.endpoint || "", searx.token || "", searx.basicUsername || "", searx.basicPassword || ""]))
					.digest("hex")
					.slice(0, 12)
			: "";
	return JSON.stringify([
		rawProvider,
		String(rawQuery).replace(/\s+/g, " ").trim(),
		[...(domains || [])].sort(),
		[...(excludeDomains || [])].sort(),
		recency || "",
		sort,
		num,
		maxSnippet,
		[...(config.disabledProviders || [])].sort(),
		config.fallbackProviders ? [...config.fallbackProviders].sort() : null,
		keyIds,
		searxEndpoint,
		searxAuth,
		[...(config.rank?.demoteHosts || [])].sort(),
		[...(config.rank?.preferHosts || [])].sort(),
		Boolean(config.github?.useGhCli),
		ghCliKeyId,
		config.deepseek?.keySource || "",
	]);
}

function checkExaMonthlyBurn(config, nowMs) {
	const row = summarizeUsage(config, nowMs).find((r) => r.provider === "exa");
	if (!row || !(row.limit > 0)) return null;
	const runOut = projectRunOut(row, nowMs);
	if (row.used >= row.limit * 0.85) return { used: row.used, limit: row.limit, runOut };
	if (row.used >= row.limit * 0.4 && runOut && runOut !== "collecting" && runOut !== "after reset") {
		return { used: row.used, limit: row.limit, runOut };
	}
	return null;
}

export async function search(query, options = {}) {
	const nowMs = Number.isFinite(options.now) ? options.now : Date.now();
	const config = stripQuotaCooledKeys(options.config || loadConfig(), nowMs);
	const rawProvider = String(options.provider || "auto").trim().toLowerCase();
	const news = options.news === true;
	const recency = normalizeRecency(options.recency) || (news ? "day" : undefined);
	const sort = options.sort ?? (news ? "time" : "relevance");
	if (!SORT_VALUES.includes(sort)) throw new Error(`Invalid sort "${sort}": use ${SORT_VALUES.join(", ")}`);
	let providerList = resolveProviderList(rawProvider, config);
	if (!providerList) {
		throw new Error(
			`Unsupported provider "${options.provider}". Use auto, free, dual, google-news, keenable, parallel, exa, anysearch, v2ex, hn, github, arxiv, wiki, ddg, tavily, baidu, deepseek, searxng, or a comma list.`,
		);
	}

	const parsedQuery = parseSearchQuery(query, options.domains, options.excludeDomains);
	const keywordQuery = buildKeywordQuery(parsedQuery);
	const domains = parsedQuery.domains;
	const excludeDomains = parsedQuery.excludeDomains;
	const isDefaultMode =
		rawProvider === "auto" || rawProvider === "all" || rawProvider === "free" || rawProvider === "keyless";
	const isPresetMode = isDefaultMode || rawProvider === "fast" || rawProvider === "dual";
	const newsPool = news && (isDefaultMode || rawProvider === "fast");
	if (newsPool) {
		const sources = isHourly(recency) ? ["exa", "tavily"] : ["exa", "parallel", "tavily"];
		providerList = ["google-news", ...sources.filter((id) => providerList.includes(id))];
	}

	const defaultNum = providerList.length >= 3 ? 10 : providerList.length === 2 ? 8 : 5;
	const num = Math.max(1, Math.min(20, Number(options.num) || defaultNum));
	const maxSnippet = Math.max(100, Math.min(2000, Number(options.maxSnippet) || 600));
	if (!keywordQuery && !domains?.length) {
		const err = new Error(
			"Search query has no search words (only -site: exclusions or operators); add the words to search for, e.g. `rust async -site:csdn.net`",
		);
		err.code = "OMS_EMPTY_QUERY"; // input error: CLI exits 2, agent tools report it as bad input
		throw err;
	}

	const searchStore = news || isCacheDisabledByEnv() ? null : options.searchStore || getSearchStore();
	const verticalPreview = isDefaultMode && !news ? resolveVerticalRoute(domains) : { exclusive: null, extra: [] };
	let ghCliKeyId = "";
	if (
		searchStore &&
		config.github?.useGhCli &&
		!config.keys?.github &&
		(providerList.includes("github") || verticalPreview.exclusive === "github" || verticalPreview.extra.includes("github"))
	) {
		ghCliKeyId = tokenRateKey((await resolveGithubToken(config)).token);
	}
	const cacheKey = searchStore && searchCacheKey({
		rawProvider,
		rawQuery: parsedQuery.rawQuery,
		domains,
		excludeDomains,
		recency,
		sort,
		num,
		maxSnippet,
		config,
		ghCliKeyId,
	});
	const cachedEntry = searchStore && !options.noCache ? searchStore.get(cacheKey) : null;
	if (cachedEntry) {
		return { ...cachedEntry.value, query, cached: true, cacheAgeMs: Date.now() - cachedEntry.storedAt };
	}

	const skipped = [];
	const notes = [];
	let activeProviders = [...providerList];
	if (isPresetMode) {
		activeProviders = activeProviders.filter((p) => !isProviderDisabled(p, config));
		if (!activeProviders.length) {
			throw new Error("All default search providers are disabled in config; re-enable one with: oms providers enable <provider>");
		}
	} else {
		for (const p of activeProviders) {
			if (isProviderDisabled(p, config)) {
				notes.push(`${p} is disabled in config; trying anyway because it was requested explicitly`);
			}
		}
	}
	if (activeProviders.length > 1 && activeProviders.includes("parallel") && isParallelCoolingDown(config)) {
		activeProviders = activeProviders.filter((p) => p !== "parallel");
	}
	if (activeProviders.length > 1 && activeProviders.includes("exa") && isExaCoolingDown(config)) {
		activeProviders = activeProviders.filter((p) => p !== "exa");
	}
	if (activeProviders.length > 1 && activeProviders.includes("anysearch") && isAnysearchCoolingDown(config)) {
		activeProviders = activeProviders.filter((p) => p !== "anysearch");
	}

	// Circuit breaker for providers that are out of credits (402/401) or keep failing server-side (5xx / network).
	const cooldownFor = (p) => providerCooldown(p, nowMs, providerKeyId(p, config));
	if (activeProviders.length > 1) {
		const healthy = activeProviders.filter((p) => {
			const cd = cooldownFor(p);
			if (cd) skipped.push(describeCooldown(p, cd, nowMs));
			return !cd;
		});
		if (healthy.length) activeProviders = healthy;
		else skipped.length = 0; // everyone is cooling down: try them all rather than return nothing
	} else if (activeProviders.length === 1) {
		const cd = cooldownFor(activeProviders[0]);
		if (cd) notes.push(`${describeCooldown(activeProviders[0], cd, nowMs)}; trying anyway because it was requested explicitly`);
	}

	let verticalRoute = isDefaultMode && !news ? resolveVerticalRoute(domains) : { exclusive: null, extra: [] };
	if (verticalRoute.exclusive) {
		const vName = verticalRoute.exclusive;
		if (isProviderDisabled(vName, config)) {
			verticalRoute = { ...verticalRoute, exclusive: null };
		} else if (
			vName === "github" &&
			!buildKeywordQuery(parsedQuery, { skipHosts: ["github.com"], hostFallback: false }) &&
			!extractGithubScope(parsedQuery.rawQuery)
		) {
			// Bare `site:github.com` has neither keywords nor owner/repo scope: skip GitHub API (would 422) and use general pool.
			verticalRoute = { ...verticalRoute, exclusive: null };
		} else {
			const cd = cooldownFor(vName);
			if (cd) {
				skipped.push(describeCooldown(vName, cd, nowMs));
				verticalRoute = { ...verticalRoute, exclusive: null };
			}
		}
	}
	if (verticalRoute.extra.length) {
		for (const vp of [...verticalRoute.extra].reverse()) {
			if (!activeProviders.includes(vp) && !isProviderDisabled(vp, config) && !cooldownFor(vp)) {
				activeProviders.unshift(vp);
			}
		}
	}

	// 新闻只看窗内去重后的条数，即使主来源只剩一个也按需补查 Tavily。
	// Regular searches promote scarce or paid sources when fewer than two general sources are usable.
	let secondTier = [];
	let exaBurnNote = "";
	if (newsPool && activeProviders.length > 1) {
		secondTier = activeProviders.filter((p) => p === "tavily");
		activeProviders = activeProviders.filter((p) => p !== "tavily");
	} else if (!news && isDefaultMode) {
		const isSecond = (p) => !VERTICAL_PROVIDERS.has(p) && isFallbackProvider(p, config);
		const firstGeneral = activeProviders.filter((p) => !VERTICAL_PROVIDERS.has(p) && !isSecond(p));
		if (firstGeneral.length >= 2) {
			secondTier = activeProviders.filter(isSecond);
			activeProviders = activeProviders.filter((p) => !isSecond(p));
			// Keyed Exa ($10/mo free credits): move to second tier on non-time-sensitive Chinese queries or
			// high monthly burn rate whenever at least two other general sources stay in the first tier.
			if (
				!Array.isArray(config.fallbackProviders) &&
				Boolean(config.keys?.exa) &&
				firstGeneral.includes("exa") &&
				firstGeneral.length >= 3
			) {
				let demoteExa = !recency && HAN_RE.test(parsedQuery.cleanQuery);
				if (!demoteExa) {
					const burn = checkExaMonthlyBurn(config, nowMs);
					if (burn) {
						demoteExa = true;
						const tail =
							burn.runOut === "exhausted"
								? "exhausted"
								: burn.runOut && burn.runOut !== "collecting" && burn.runOut !== "after reset"
									? `projected run-out ${burn.runOut}`
									: `${Math.round((burn.used / burn.limit) * 100)}% used`;
						exaBurnNote = `exa moved to second tier (monthly budget $${burn.used.toFixed(2)}/$${burn.limit}, ${tail})`;
					}
				}
				if (demoteExa) {
					activeProviders = activeProviders.filter((p) => p !== "exa");
					secondTier.unshift("exa");
				}
			}
		}
	}

	const budget = { ...SEARCH_BUDGET, ...(options.budget || {}) };
	const verticalHedgeMs = options.budget?.verticalHedgeMs ?? VERTICAL_HEDGE_MS;
	const tStart = Date.now();
	const deadline = tStart + budget.hardTimeoutMs;
	const remainingBudget = () => Math.max(MIN_FALLBACK_BUDGET_MS, deadline - Date.now());
	const timings = [];
	const usage = [];

	const runForPool = (pool, { signal: extraSignal, hardTimeoutMs } = {}) => {
		let perSource = pool.length === 1
			? num
			: Math.max(4, Math.min(10, Math.ceil(num * 0.6) + 1));
		// Ask for a little extra when we will hard-filter excluded domains afterwards.
		if (excludeDomains?.length) perSource = Math.min(20, perSource + 2);
		const multiSource = pool.length > 1 || providerList.length > 1;
		const poolSignal = extraSignal && options.signal
			? AbortSignal.any([extraSignal, options.signal])
			: extraSignal || options.signal;

		const runner = async (name, signal) => {
			// Verticals keep their own scoping (github turns site:github.com/owner/repo into repo:owner/repo, so
			// its path words are not re-injected); general engines get path words from site:host/path appended.
			const providerQuery = VERTICAL_PROVIDERS.has(name)
				? buildKeywordQuery(parsedQuery, { skipHosts: name === "github" ? ["github.com"] : [], hostFallback: false })
				: keywordQuery;
			const sourceNum = TEN_RESULT_TIER_PROVIDERS.has(name) && (multiSource || num <= 10) ? Math.min(perSource, 10) : perSource;
			const startedAt = Date.now();
			try {
				const res = await SEARCH_RUNNERS[name](providerQuery, {
					config,
					num: sourceNum,
					domains,
					excludeDomains,
					recency,
					news,
					now: nowMs,
					maxSnippet,
					rawQuery: parsedQuery.rawQuery,
					signal: poolSignal ? AbortSignal.any([signal, poolSignal]) : signal,
				});
				recordProviderSuccess(name, Date.now(), providerKeyId(name, config));
				usage.push({ provider: name, keyId: providerKeyId(name, config), usd: res?.costUsd });
				return res;
			} catch (err) {
				if (options.signal?.aborted) {
					// Caller cancelled the whole search: never penalize providers.
				} else if (!signal.aborted && !extraSignal?.aborted) {
					const tripped = recordProviderFailure(name, err, Date.now(), providerKeyId(name, config));
					if (tripped) {
						const detail = classifyProviderFailureDetail(err);
						if (detail?.kind === "quota") notes.push(formatQuotaDisableHint(name, detail));
					}
				} else {
					const localKind = signal.aborted ? signal.reason?.abortKind : null;
					const extraKind = extraSignal?.aborted ? extraSignal.reason?.abortKind : null;
					const keyId = providerKeyId(name, config);
					if (localKind === "hard-timeout" || localKind === "timeout") {
						recordProviderFailure(name, new Error(localKind), Date.now(), keyId);
					} else if (localKind === "soft-timeout") {
						recordProviderCut(name, Date.now(), keyId);
					} else if (extraKind === "hedge-cut" && Date.now() - startedAt >= budget.softTotalMs) {
						recordProviderCut(name, Date.now(), keyId);
					}
				}
				throw err;
			}
		};
		const limit = hardTimeoutMs ?? remainingBudget();
		const singleLimit = !verticalRoute.exclusive && !hardTimeoutMs && pool.length === 1
			? budget.singleTimeoutMs
			: Math.min(budget.singleTimeoutMs, limit);
		return runProvidersWithSoftQuorum(pool, runner, {
			signal: poolSignal,
			hardTimeoutMs: limit,
			singleTimeoutMs: singleLimit,
			softTotalMs: budget.softTotalMs,
			softGraceMs: budget.graceMs,
			soloTotalMs: budget.soloTotalMs,
		}).then((res) => {
			timings.push(...(res.timings || []));
			return res;
		});
	};
	// A pool we cancelled ourselves (hedge loser) resolves as empty instead of rejecting.
	const runCancellablePool = (pool, ctrl) =>
		runForPool(pool, { signal: ctrl.signal }).catch((err) => {
			if (options.signal?.aborted) throw err;
			for (const name of pool) timings.push({ name, ms: Date.now() - tStart, status: "cut", hits: 0 });
			return { fulfilled: [], errors: [], timings: [], cancelled: true };
		});
	// Count hits as they will look after local cleanup: a vertical whose hits are all excluded/off-site
	// (e.g. `-site:github.com/o/r` against the github vertical) must still fall back to the general pool.
	const postprocessOpts = {
		domains,
		excludeDomains,
		excludePathFilters: parsedQuery.excludePathFilters,
		// Keep GitHub owner/repo path scopes hard-enforced even on general-pool fallback, while preserving
		// v0.4.2's soft tier-1 path boost for X/docs (e.g. replies mentioning a handle on x.com).
		siteTargets: parsedQuery.siteTargets?.filter((t) => t.host === "github.com"),
	};
	const hasHits = (res) =>
		res.fulfilled.some((r) => postprocessHits(r?.hits, postprocessOpts).length > 0);

	let fulfilled = [];
	let errors = [];
	let verticalServed = false;

	// Fast-path exclusive vertical (e.g. site:news.ycombinator.com -> hn, site:github.com -> github), hedged:
	// a fast vertical failure falls back at once; a slow vertical starts the general pool in parallel after
	// verticalHedgeMs. Everything shares one deadline so a dead vertical cannot add a second full budget.
	if (verticalRoute.exclusive) {
		const vName = verticalRoute.exclusive;
		const vCtrl = new AbortController();
		const gCtrl = new AbortController();
		const vertical = runCancellablePool([vName], vCtrl);
		let general = null;
		const startGeneral = () => (general ??= runCancellablePool(activeProviders, gCtrl));
		let hedgeTimer = null;
		let early;
		try {
			early = await Promise.race([
				vertical.then((res) => ({ kind: "vertical", res })),
				new Promise((resolve) => {
					hedgeTimer = setTimeout(() => resolve({ kind: "hedge" }), verticalHedgeMs);
				}),
			]);
		} finally {
			clearTimeout(hedgeTimer);
		}
		const fellBack = (vRes) => (vRes.errors.length ? [...vRes.errors] : [`${vName}: 0 hits, fell back to general pool`]);
		if (early.kind === "vertical") {
			if (hasHits(early.res)) {
				fulfilled = early.res.fulfilled;
				errors = early.res.errors;
				verticalServed = true;
			} else {
				const gRes = await startGeneral();
				fulfilled = gRes.fulfilled;
				errors = [...fellBack(early.res), ...gRes.errors];
			}
		} else {
			startGeneral();
			const first = await Promise.race([
				vertical.then((res) => ({ kind: "vertical", res })),
				general.then((res) => ({ kind: "general", res })),
			]);
			if (first.kind === "vertical" && hasHits(first.res)) {
				gCtrl.abort(Object.assign(new Error("hedge settled"), { abortKind: "hedge-cut" }));
				await general;
				fulfilled = first.res.fulfilled;
				errors = first.res.errors;
				verticalServed = true;
			} else if (first.kind === "vertical") {
				const gRes = await general;
				fulfilled = gRes.fulfilled;
				errors = [...fellBack(first.res), ...gRes.errors];
			} else if (hasHits(first.res)) {
				vCtrl.abort(Object.assign(new Error("hedge settled"), { abortKind: "hedge-cut" }));
				await vertical;
				fulfilled = first.res.fulfilled;
				errors = [`${vName}: slower than the general pool, not used`, ...first.res.errors];
			} else {
				const vRes = await vertical;
				verticalServed = hasHits(vRes);
				fulfilled = verticalServed ? vRes.fulfilled : first.res.fulfilled;
				errors = [...(verticalServed ? [] : fellBack(vRes)), ...first.res.errors];
			}
		}
	} else {
		const res = await runForPool(activeProviders);
		fulfilled = res.fulfilled;
		errors = res.errors;
	}

	const singleDomainScoped = Boolean(domains && domains.length === 1) || Boolean(verticalRoute.exclusive);
	const maxPerHost = singleDomainScoped ? 0 : 2;
	const rank = {
		news,
		sort,
		now: nowMs,
		recency,
		domains,
		demoteHosts: config.rank?.demoteHosts,
		preferHosts: config.rank?.preferHosts,
		pathFilters: parsedQuery.pathFilters,
		query: parsedQuery.cleanQuery,
	};
	// Every exit path (single-source fast path included) goes through the same cleanup, and always through
	// mergeMultiHits so mirror folding (Discourse ?tl= / floor links), title-fingerprint dedup, http->https upgrades,
	// and post-rank host capping apply identically even when only 1 source survives.
	const rankFulfilled = (list) =>
		mergeMultiHits(
			list.map((sr) => ({ ...sr, hits: postprocessHits(sr.hits, postprocessOpts) })),
			num,
			{ maxPerHost, rank, preferChinese: HAN_RE.test(parsedQuery.rawQuery) },
		);

	// First tier came up short (fewer than min(num, 5) distinct hits, or fewer than 2 sources with hits): ask the
	// second tier with whatever budget is left. Replayed on a week of real searches this fires on ~1/4 of queries and
	// keeps ~95% of the top-5 that querying every source would give.
	if (secondTier.length && !verticalServed) {
		const distinctHits = rankFulfilled(fulfilled).filter((h) => !h.recencyBackfilled).length;
		const tooFewSources = !news && fulfilled.filter((r) => postprocessHits(r?.hits, postprocessOpts).length > 0).length < 2;
		if (distinctHits < Math.min(num, 5) || tooFewSources) {
			const res = await runForPool(secondTier, { hardTimeoutMs: remainingBudget() });
			fulfilled = [...fulfilled, ...res.fulfilled];
			errors = [...errors, ...res.errors];
		}
	}

	// Last-resort keyless fallback when default search gets 0 fulfilled sources.
	if (fulfilled.length === 0 && !news && isDefaultMode && !activeProviders.includes("ddg") && !isProviderDisabled("ddg", config)) {
		const fallback = await runForPool(["ddg"]);
		fulfilled = fallback.fulfilled;
		errors = [...errors, ...fallback.errors];
	}

	if (exaBurnNote && !verticalServed) notes.push(exaBurnNote);
	recordUsage(usage, nowMs);
	if (fulfilled.length === 0) {
		const extra = skipped.length ? ` | skipped: ${skipped.join("; ")}` : "";
		throw new Error(`All search providers failed: ${errors.join(" | ")}${extra}`);
	}

	const hits = rankFulfilled(fulfilled)
		// A loading / bot-check placeholder carries no information; the ranker already pushed such hits down.
		.map((h) => (isShellText(h.snippet) ? { ...h, snippet: "" } : h));
	const backfilled = hits.filter((h) => h.recencyBackfilled).length;
	if (backfilled) notes.push(`${backfilled} older result${backfilled > 1 ? "s" : ""} backfilled (not enough within --recency ${recency})`);

	const result = {
		query,
		providers: fulfilled.map((r) => r.provider),
		errors,
		hits,
		timings,
		...(skipped.length ? { skipped } : {}),
		...(notes.length ? { notes } : {}),
		...(excludeDomains?.length ? { excludeDomains } : {}),
	};
	// Only complete answers are reused: a source that errored (429, 5xx) might answer on the next try.
	const hasPrivateGithub = fulfilled.some((r) => r?.private);
	if (searchStore && hits.length && !timings.some((t) => t.status === "error")) {
		searchStore.set(cacheKey, result, { disk: !hasPrivateGithub });
	}
	return { ...result, cached: false };
}
