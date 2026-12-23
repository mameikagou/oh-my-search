/**
 * Pi extension for oh-my-search: registers `web_search` and `fetch_content`.
 *
 * Thin adapter: tool schemas, prompt text and behavior live in @oh-my-search/core (src/agent-tools.mjs),
 * shared with the MCP server. This file only maps them onto Pi's tool API.
 *
 * Install by symlinking this file into your Pi extensions directory, e.g.
 *   ln -s /path/to/oh-my-search/integrations/pi/oh-my-search.ts ~/.pi/agent/extensions/oh-my-search.ts
 * The core is resolved from the symlink target (../../packages/core/src/index.mjs).
 * Set OMS_HOME=/path/to/oh-my-search (legacy: FREE_WEB_HOME) to override, e.g. when copying instead of linking.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { existsSync, realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

type ToolRun = (
	params: Record<string, unknown>,
	ctx: { signal?: AbortSignal; onProgress?: (message: string) => void },
) => Promise<{ text: string; details: Record<string, unknown> }>;
type AgentTool = {
	name: string;
	title: string;
	description: string;
	promptSnippet: string;
	promptGuidelines: string[];
	inputSchema: Record<string, unknown>;
};
type CoreModule = {
	WEB_SEARCH_TOOL: AgentTool;
	FETCH_CONTENT_TOOL: AgentTool;
	runWebSearch: ToolRun;
	runFetchContent: ToolRun;
};

const CORE_ENTRY = "packages/core/src/index.mjs";

function resolveRepoRoot(): string {
	const fromEnv = (process.env.OMS_HOME || process.env.FREE_WEB_HOME || "").trim();
	if (fromEnv) return resolve(fromEnv);
	let here = "";
	try {
		here = fileURLToPath(import.meta.url);
	} catch {
		// CJS-transpiled fallback
		here = typeof __filename === "string" ? __filename : "";
	}
	if (!here) throw new Error("oh-my-search: cannot locate extension file; set OMS_HOME=/path/to/oh-my-search");
	return resolve(dirname(realpathSync(here)), "..", "..");
}

let corePromise: Promise<CoreModule> | null = null;
function loadCore(): Promise<CoreModule> {
	if (!corePromise) {
		const entry = resolve(resolveRepoRoot(), CORE_ENTRY);
		corePromise = (
			existsSync(entry)
				? import(pathToFileURL(entry).href)
				: Promise.reject(new Error(`oh-my-search: core not found at ${entry}; set OMS_HOME=/path/to/oh-my-search`))
		) as Promise<CoreModule>;
		corePromise.catch(() => {
			corePromise = null;
		});
	}
	return corePromise;
}

// Tool metadata is static; load it once at registration so the schema and prompt text come from core too.
function registerFromCore(pi: ExtensionAPI, core: CoreModule) {
	const pairs: Array<[AgentTool, ToolRun]> = [
		[core.WEB_SEARCH_TOOL, core.runWebSearch],
		[core.FETCH_CONTENT_TOOL, core.runFetchContent],
	];
	for (const [tool, run] of pairs) {
		pi.registerTool({
			name: tool.name,
			label: tool.title,
			description: tool.description,
			promptSnippet: tool.promptSnippet,
			promptGuidelines: tool.promptGuidelines,
			parameters: tool.inputSchema as any,
			async execute(_id, params: any, signal, onUpdate) {
				// Pi runs in the local user CLI trust boundary (inherits fetchPage's default allowPrivateNetwork: true).
				const { text, details } = await run(params || {}, {
					signal,
					onProgress: (message) => onUpdate?.({ content: [{ type: "text", text: message }] } as any),
				});
				signal?.throwIfAborted();
				return { content: [{ type: "text", text }], details };
			},
		});
	}
}

export default async function ohMySearchExtension(pi: ExtensionAPI) {
	registerFromCore(pi, await loadCore());
}
