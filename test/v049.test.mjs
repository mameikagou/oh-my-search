import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { fetchPage, getProviderStatuses, search } from "../packages/core/src/index.mjs";
import { clearProviderHealth, providerCooldown, providerKeyId, recordProviderCut, recordProviderFailure, recordProviderSuccess } from "../packages/core/src/health.mjs";
import { searchExa } from "../packages/core/src/providers/exa.mjs";

const config = { keys: { keenable: "key-A", tavily: "tavily-key", jina: "jina-key" } };
const keyA = providerKeyId("keenable", config);
const quota = new Error("HTTP 402");

test.beforeEach((t) => {
	const prev = process.env.OMS_CACHE_DIR;
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oms-v049-"));
	process.env.OMS_CACHE_DIR = dir;
	t.after(() => {
		if (prev === undefined) delete process.env.OMS_CACHE_DIR;
		else process.env.OMS_CACHE_DIR = prev;
		fs.rmSync(dir, { recursive: true, force: true });
	});
});

test("Exa REST requests lite search", async (t) => {
	t.mock.method(globalThis, "fetch", async (url, init) => {
		assert.equal(url, "https://api.exa.ai/search");
		assert.equal(JSON.parse(init.body).type, "lite");
		return Response.json({ results: [] });
	});
	await searchExa("lookup", { config: { keys: { exa: "exa-key" } } });
});

test("active key quota survives success, transient failure and cut until explicitly cleared", () => {
	const now = Date.now();
	recordProviderFailure("keenable", quota, now, keyA);
	const cooldown = () => providerCooldown("keenable", now + 1, keyA);
	const expected = cooldown();
	assert.equal(expected.kind, "quota");
	recordProviderSuccess("keenable", now + 1);
	assert.deepEqual(cooldown(), expected);
	recordProviderFailure("keenable", new Error("HTTP 503"), now + 1, "anon");
	assert.deepEqual(cooldown(), expected);
	recordProviderCut("keenable", now + 1, "anon");
	assert.deepEqual(cooldown(), expected);
	assert.equal(providerCooldown("keenable", now + 1, providerKeyId("keenable", { keys: { keenable: "key-B" } })), null);
	clearProviderHealth("keenable");
	assert.equal(cooldown(), null);
});

test("search uses Keenable public on the next call and records anonymous usage", async (t) => {
	const calls = [];
	const hit = { url: "https://example.com/article", title: "Article" };
	t.mock.method(globalThis, "fetch", async (url, init) => {
		if (new URL(url).host === "api.tavily.com") return Response.json({ results: [hit] });
		const endpoint = new URL(url).pathname;
		calls.push([endpoint, new Headers(init.headers).get("x-api-key")]);
		if (endpoint === "/v1/search") return new Response("out of credits", { status: 402 });
		return Response.json({ results: [hit] });
	});
	const first = await search("first query", { config, provider: "keenable,tavily" });
	assert.match(first.notes.join(" "), /keenable: HTTP 402 out of credits; falling back to keyless for 6h/);
	assert.doesNotMatch(first.notes.join(" "), /oms providers disable/);
	assert.deepEqual(calls, [["/v1/search", "key-A"]]);
	const cooldown = providerCooldown("keenable", Date.now(), keyA);
	assert.equal(cooldown.kind, "quota");
	const second = await search("next query", { config, provider: "keenable" });
	assert.equal(second.hits[0].url, hit.url);
	assert.deepEqual(calls[1], ["/v1/search/public", null]);
	assert.deepEqual(providerCooldown("keenable", Date.now(), keyA), cooldown);
	assert.equal(config.keys.keenable, "key-A");
	const ledger = JSON.parse(fs.readFileSync(path.join(process.env.OMS_CACHE_DIR, "usage-ledger.json"), "utf8"));
	assert.ok(Object.values(ledger.days).some((day) => day["keenable:anon"]?.req === 1));
});

test("fetchPage uses the public Keenable endpoint during key cooldown", async (t) => {
	recordProviderFailure("keenable", quota, Date.now(), keyA);
	t.mock.method(globalThis, "fetch", async (url, init) => {
		assert.equal(new URL(url).pathname, "/v1/fetch/public");
		assert.equal(new Headers(init.headers).has("x-api-key"), false);
		return Response.json({ results: [{ content: "Article content." }] });
	});
	const page = await fetchPage("https://example.com/article", { config, provider: "keenable", noCache: true });
	assert.equal(page.source, "keenable");
	assert.equal(page.content, "Article content.");
});

test("provider statuses distinguish keyless fallback from provider cooldown", () => {
	const now = Date.now();
	for (const id of ["keenable", "jina", "tavily"]) recordProviderFailure(id, quota, now, providerKeyId(id, config));
	const statuses = () => Object.fromEntries(getProviderStatuses(config, { now }).map(({ id, status }) => [id, status]));
	const rows = statuses();
	assert.equal(rows.keenable, "on (keyless · key cooldown 6h: HTTP 402)");
	assert.equal(rows.jina, "fetch (keyless · key cooldown 6h: HTTP 402)");
	assert.equal(rows.tavily, "cooldown 6h: HTTP 402");
	clearProviderHealth("keenable");
	for (let strike = 0; strike < 2; strike++) recordProviderFailure("keenable", new Error("HTTP 503"), now, keyA);
	assert.equal(statuses().keenable, "cooldown 5m: HTTP 503");
});
