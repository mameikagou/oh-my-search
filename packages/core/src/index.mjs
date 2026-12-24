import {
	ALL_PROVIDER_IDS,
	getProviderStatuses as configGetProviderStatuses,
	isProviderDisabled,
	loadConfig,
	resolveCanonicalProviderId,
	updateDisabledProviders as configUpdateDisabledProviders,
} from "./config.mjs";
import { clearProviderHealth, providerCooldown, providerKeyId } from "./health.mjs";

export function getProviderStatuses(config = loadConfig(), opts = {}) {
	return configGetProviderStatuses(config, {
		now: opts.now,
		getCooldown: (id, cfg, now) => providerCooldown(id, now, providerKeyId(id, cfg)),
	});
}

export function updateDisabledProviders(action, rawIds, opts = {}) {
	const res = configUpdateDisabledProviders(action, rawIds, opts);
	if (action === "enable") {
		for (const id of res.ids) clearProviderHealth(id);
	}
	return res;
}

// Public API surface used by the frontends (CLI, MCP server, Pi extension). Keep it the only entry they need.
export { postprocessHits, resolveProviderList, search } from "./search.mjs";
export { FETCH_CAP, FETCH_CAP_MAX, fetchPage, runHedged } from "./fetch.mjs";
export { ALL_PROVIDER_IDS, isProviderDisabled, loadConfig, resolveCanonicalProviderId };
export {
	APP_NAME,
	getCacheDir,
	getConfigPath,
	getDefaultSearchProviders,
	isTruthy,
	PROVIDER_CATALOG,
	readEnv,
} from "./config.mjs";
export { formatPageFooter, sliceContent } from "./content.mjs";
export { clampText, normalizeRecency, RECENCY_ALIASES, RECENCY_VALUES, SORT_VALUES } from "./http.mjs";
export { extractByObjective } from "./objective.mjs";
export { readJsonFile, updateJsonFile, writeJsonFileAtomic } from "./state-file.mjs";
export { getQuotaReport } from "./usage.mjs";
export { wire } from "./wire.mjs";
export {
	AGENT_TOOLS,
	FETCH_CONTENT_TOOL,
	formatDateTag,
	formatFetchedPageForTool,
	formatSearchResultForTool,
	runFetchContent,
	runWebSearch,
	ToolInputError,
	WEB_SEARCH_TOOL,
} from "./agent-tools.mjs";

/** Version of the core package (read once from packages/core/package.json). */
export { CORE_VERSION } from "./version.mjs";
