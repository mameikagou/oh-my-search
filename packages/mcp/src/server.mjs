// Zero-dependency MCP server over stdio (newline-delimited JSON-RPC 2.0).
// Depends only on @oh-my-search/core (resolved by ./core.mjs); never imports the CLI.
// stdout carries protocol messages only — all diagnostics go to stderr.
import core from "./core.mjs";

const { AGENT_TOOLS, ToolInputError, isTruthy, readEnv } = core;

export const SUPPORTED_PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];
export const SERVER_NAME = "oh-my-search";

const TOOL_ALIASES = {
	search: "web_search",
	web_search: "web_search",
	fetch: "fetch_content",
	fetch_content: "fetch_content",
};

/**
 * Server instructions = each enabled tool's promptGuidelines (the same text the Pi extension injects), so MCP
 * clients learn about noCache, -site:, offsets and free-key signups too. The CLI-only `oms providers` hint is
 * reworded for MCP hosts, which may have no shell.
 */
export function buildInstructions(tools) {
	const lines = [];
	for (const t of tools) {
		for (const g of t.promptGuidelines || []) {
			lines.push(`- ${g.replace("run `oms providers` once", "run `oms providers` (or `npx -y github:mameikagou/oh-my-search providers`) once")}`);
		}
	}
	return lines.join("\n");
}

/**
 * Resolve a `--tools` list ("search,fetch", "web_search", …) into tool names. Throws on unknown entries.
 * @returns {string[]|null} null = all tools
 */
export function resolveToolFilter(spec) {
	if (spec === undefined || spec === null || String(spec).trim() === "all") return null;
	const names = [];
	for (const part of String(spec).split(",").map((s) => s.trim().toLowerCase()).filter(Boolean)) {
		const name = TOOL_ALIASES[part];
		if (!name) throw new Error(`Unknown tool "${part}" (use search, fetch, or both: --tools search,fetch)`);
		if (!names.includes(name)) names.push(name);
	}
	// `--tools ""` or `--tools ,` would otherwise start a server with no tools (or, before, silently all of them).
	if (!names.length) throw new Error("--tools needs at least one tool: search, fetch, or search,fetch");
	return names;
}

function rpcError(id, code, message, data) {
	return { jsonrpc: "2.0", id: id ?? null, error: { code, message, ...(data !== undefined ? { data } : {}) } };
}

/**
 * Create a transport-independent MCP server.
 *
 * options: { version, tools (default: core AGENT_TOOLS), enabledTools (names|null), send(message), log(text) }
 * Returns { handleLine(line): Promise<void>, idle(): Promise<void>, abortAll() }.
 */
/** JSON-RPC: an id we cannot echo faithfully (object, array, boolean, null) is answered with id null. */
function validId(id) {
	return typeof id === "string" || (typeof id === "number" && Number.isFinite(id)) ? id : null;
}

/** MCP clients run with whatever the agent asks for, so private-network fetches are opt-in (OMS_ALLOW_PRIVATE_NETWORK=1). */
export function allowPrivateNetworkFromEnv(env = process.env) {
	return isTruthy(readEnv("ALLOW_PRIVATE_NETWORK", env));
}

export function createMcpServer(options = {}) {
	const version = options.version || "0.0.0";
	const allowPrivateNetwork = options.allowPrivateNetwork ?? allowPrivateNetworkFromEnv();
	const send = options.send || (() => {});
	const log = options.log || (() => {});
	const allTools = options.tools || AGENT_TOOLS;
	const enabled = options.enabledTools ? allTools.filter((t) => options.enabledTools.includes(t.name)) : allTools;
	const toolsByName = new Map(enabled.map((t) => [t.name, t]));
	const instructions = buildInstructions(enabled);
	const inflight = new Map(); // request id key -> AbortController
	const pending = new Set();
	let initialized = false;

	const idKey = (id) => `${typeof id}:${id}`;

	const listTools = () =>
		enabled.map((t) => ({
			name: t.name,
			title: t.title,
			description: t.description,
			inputSchema: t.inputSchema,
			annotations: { title: t.title, readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
		}));

	async function callTool(id, params) {
		const name = params?.name;
		const tool = toolsByName.get(name);
		if (!tool) return rpcError(id, -32602, `Unknown tool: ${name}`);
		const rawArgs = params?.arguments;
		if (rawArgs !== undefined && rawArgs !== null && (typeof rawArgs !== "object" || Array.isArray(rawArgs))) {
			return rpcError(id, -32602, "Invalid params: `arguments` must be an object");
		}
		const args = rawArgs || {};
		const key = idKey(id);
		// The spec forbids reusing an id while it is in flight: refuse instead of losing the first request's abort handle.
		if (inflight.has(key)) return rpcError(id, -32600, `Request id ${JSON.stringify(id)} is already in flight`);
		const controller = new AbortController();
		inflight.set(key, controller);
		const progressToken = params?._meta?.progressToken;
		const hasProgressToken = typeof progressToken === "string" || typeof progressToken === "number";
		let progress = 0;
		const onProgress = hasProgressToken
			? (message) => {
					if (controller.signal.aborted) return; // no progress after notifications/cancelled
					progress += 1;
					send({ jsonrpc: "2.0", method: "notifications/progress", params: { progressToken, progress, message } });
				}
			: undefined;
		try {
			const { text } = await tool.run(args, { signal: controller.signal, onProgress, allowPrivateNetwork });
			if (controller.signal.aborted) return null;
			return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text }], isError: false } };
		} catch (err) {
			if (controller.signal.aborted) return null; // cancelled: the client no longer wants a response
			const message = err?.message || String(err);
			if (!(err instanceof ToolInputError)) log(`[${SERVER_NAME}-mcp] ${name} failed: ${message}`);
			return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: `Error: ${message}` }], isError: true } };
		} finally {
			inflight.delete(key);
		}
	}

	/** Handle one decoded message; returns the response object, or null when none is due. */
	async function handleMessage(msg) {
		if (!msg || typeof msg !== "object" || Array.isArray(msg) || msg.jsonrpc !== "2.0") {
			return rpcError(validId(msg?.id), -32600, "Invalid Request");
		}
		const { method, params } = msg;
		// MCP: request ids must be a string or integer, never null. `"id": null` with a method is an invalid request
		// (answered with id null); a missing id makes it a notification.
		if (typeof method === "string" && Object.hasOwn(msg, "id") && (msg.id === null || !["string", "number"].includes(typeof msg.id))) {
			return rpcError(null, -32600, "Invalid Request: id must be a string or number");
		}
		const isRequest = Object.hasOwn(msg, "id") && msg.id !== null && msg.id !== undefined;
		if (typeof method !== "string") {
			// A response to something we sent (we send no requests) — ignore.
			return isRequest && !("result" in msg || "error" in msg) ? rpcError(validId(msg.id), -32600, "Invalid Request") : null;
		}
		if (!isRequest) {
			if (method === "notifications/cancelled") {
				const key = idKey(params?.requestId);
				inflight.get(key)?.abort(new Error(params?.reason || "cancelled by client"));
			} else if (method === "notifications/initialized") {
				initialized = true;
			}
			return null; // notifications never get a response
		}
		const id = msg.id;
		switch (method) {
			case "initialize": {
				const requested = params?.protocolVersion;
				const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(requested) ? requested : SUPPORTED_PROTOCOL_VERSIONS[0];
				return {
					jsonrpc: "2.0",
					id,
					result: {
						protocolVersion,
						capabilities: { tools: { listChanged: false } },
						serverInfo: { name: SERVER_NAME, title: "oh-my-search", version },
						instructions,
					},
				};
			}
			case "ping":
				return { jsonrpc: "2.0", id, result: {} };
			case "tools/list":
				return { jsonrpc: "2.0", id, result: { tools: listTools() } };
			case "tools/call":
				return callTool(id, params);
			case "resources/list":
				return { jsonrpc: "2.0", id, result: { resources: [] } };
			case "resources/templates/list":
				return { jsonrpc: "2.0", id, result: { resourceTemplates: [] } };
			case "prompts/list":
				return { jsonrpc: "2.0", id, result: { prompts: [] } };
			case "logging/setLevel":
				return { jsonrpc: "2.0", id, result: {} };
			default:
				return rpcError(id, -32601, `Method not found: ${method}`);
		}
	}

	async function handleLine(line) {
		const text = String(line || "").trim();
		if (!text) return;
		let msg;
		try {
			msg = JSON.parse(text);
		} catch {
			send(rpcError(null, -32700, "Parse error"));
			return;
		}
		const task = (async () => {
			if (Array.isArray(msg)) {
				// JSON-RPC batch (2025-03-26 clients); answered as one array.
				if (!msg.length) return send(rpcError(null, -32600, "Invalid Request"));
				const responses = (await Promise.all(msg.map((m) => handleMessage(m).catch((e) => rpcError(m?.id, -32603, e?.message || "Internal error"))))).filter(Boolean);
				if (responses.length) send(responses);
				return;
			}
			let response;
			try {
				response = await handleMessage(msg);
			} catch (err) {
				response = rpcError(msg?.id, -32603, err?.message || "Internal error");
			}
			if (response) send(response);
		})();
		pending.add(task);
		task.finally(() => pending.delete(task));
		return task;
	}

	return {
		handleLine,
		/** Resolves when every in-flight request has been answered. */
		idle: async () => {
			while (pending.size) await Promise.allSettled([...pending]);
		},
		abortAll: () => {
			for (const c of inflight.values()) c.abort(new Error("server shutting down"));
		},
		get initialized() {
			return initialized;
		},
		tools: listTools,
	};
}

/**
 * Serve MCP on stdin/stdout until stdin closes (in-flight requests are answered first).
 * options: { version, enabledTools, input, output, errorOutput }
 */
export function serveStdio(options = {}) {
	const input = options.input || process.stdin;
	const output = options.output || process.stdout;
	const errorOutput = options.errorOutput || process.stderr;
	const log = (text) => {
		try {
			errorOutput.write(`${text}\n`);
		} catch {}
	};
	let closed = false;
	const send = (message) => {
		if (closed) return;
		try {
			output.write(`${JSON.stringify(message)}\n`);
		} catch (err) {
			closed = true;
			log(`[${SERVER_NAME}-mcp] stdout closed: ${err?.message || err}`);
		}
	};
	const server = createMcpServer({
		version: options.version,
		enabledTools: options.enabledTools,
		allowPrivateNetwork: options.allowPrivateNetwork,
		send,
		log,
	});
	// The client went away: nobody can read further answers, so stop the work in flight too.
	output.on?.("error", () => {
		closed = true;
		server.abortAll();
	});

	const maxLineBytes = Number.isFinite(options.maxLineBytes) && options.maxLineBytes > 0 ? options.maxLineBytes : 4 * 1024 * 1024;
	let buffer = "";
	let bufferBytes = 0;
	let overflowing = false;
	input.setEncoding?.("utf8");
	const emitLineTooLarge = () => {
		log(`[${SERVER_NAME}-mcp] rejected oversized input line (> ${maxLineBytes} bytes)`);
		send({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Request line exceeds maximum size" } });
	};
	input.on("data", (chunk) => {
		let text = String(chunk);
		while (text.length) {
			const nl = text.indexOf("\n");
			if (overflowing) {
				if (nl === -1) return;
				overflowing = false;
				text = text.slice(nl + 1);
				continue;
			}
			if (nl !== -1) {
				const part = text.slice(0, nl);
				text = text.slice(nl + 1);
				if (bufferBytes + Buffer.byteLength(part) > maxLineBytes) {
					buffer = "";
					bufferBytes = 0;
					emitLineTooLarge();
					continue;
				}
				const line = buffer + part;
				buffer = "";
				bufferBytes = 0;
				server.handleLine(line);
			} else {
				const textBytes = Buffer.byteLength(text);
				if (bufferBytes + textBytes > maxLineBytes) {
					buffer = "";
					bufferBytes = 0;
					overflowing = true;
					emitLineTooLarge();
					return;
				}
				buffer += text;
				bufferBytes += textBytes;
				return;
			}
		}
	});
	const done = new Promise((resolve) => {
		let settled = false;
		const finish = async (processTail) => {
			if (settled) return;
			settled = true;
			if (processTail && !overflowing && buffer.trim()) server.handleLine(buffer);
			buffer = "";
			bufferBytes = 0;
			await server.idle();
			resolve();
		};
		input.on("end", () => finish(true));
		input.on?.("error", (err) => {
			closed = true;
			log(`[${SERVER_NAME}-mcp] stdin error: ${err?.message || err}`);
			server.abortAll();
			finish(false);
		});
	});
	return { server, done };
}
