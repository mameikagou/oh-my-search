import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadConfig } from "../packages/core/src/config.mjs";
import {
	extractAnysearchDate,
	fetchAnysearch,
	filterAnysearchByDomains,
	isAnysearchCoolingDown,
	parseAnysearchSearchResponse,
	searchAnysearch,
} from "../packages/core/src/providers/anysearch.mjs";

function withTempCache(fn) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oms-anysearch-test-"));
	const prev = process.env.OMS_CACHE_DIR;
	process.env.OMS_CACHE_DIR = dir;
	return Promise.resolve()
		.then(() => fn(dir))
		.finally(() => {
			if (prev === undefined) delete process.env.OMS_CACHE_DIR;
			else process.env.OMS_CACHE_DIR = prev;
			fs.rmSync(dir, { recursive: true, force: true });
		});
}

test("anysearch: extractAnysearchDate parses ISO and trailing English dates", () => {
	assert.equal(extractAnysearchDate({ published_at: "2026-11-30T02:03:00Z" }), "2026-11-30T02:03:00.000Z");
	assert.equal(extractAnysearchDate({ content: "Some summary text date: May 19, 2026" }), "2026-05-19");
	assert.equal(extractAnysearchDate({ content: "Another blurb date: Nov 3, 2026" }), "2026-11-03");
	assert.equal(extractAnysearchDate({ content: "No date present" }), "");
});

test("anysearch: parseAnysearchSearchResponse maps results, strips trailing date tag, and rejects non-zero code", () => {
	const hits = parseAnysearchSearchResponse({
		code: 0,
		message: "success",
		request_id: "req-1",
		data: {
			results: [
				{
					title: "Antigravity Highlights",
					url: "https://blog.google/post",
					snippet: "Summary line date: May 19, 2026",
					content: "Full content date: May 19, 2026",
				},
				{
					title: "Bad URL",
					url: "javascript:alert(1)",
					snippet: "ignored",
				},
			],
		},
	});
	assert.equal(hits.length, 1);
	assert.equal(hits[0].title, "Antigravity Highlights");
	assert.equal(hits[0].url, "https://blog.google/post");
	assert.equal(hits[0].snippet, "Summary line");
	assert.equal(hits[0].publishedAt, "2026-05-19");
	assert.deepEqual(hits[0].sources, ["anysearch"]);

	assert.throws(
		() => parseAnysearchSearchResponse({ code: -1, message: "secret=should-never-appear", request_id: "req-bad" }),
		(err) => err.message.includes("req-bad") && !err.message.includes("should-never-appear"),
	);
});

test("anysearch: filterAnysearchByDomains enforces strict domain match and allows X mirrors", () => {
	const hits = [
		{ url: "https://github.com/a/b" },
		{ url: "https://docs.github.com/en" },
		{ url: "https://evilgithub.com/a/b" },
		{ url: "https://x.latent.space/user/status/1" },
	];
	assert.deepEqual(
		filterAnysearchByDomains(hits, ["github.com"]).map((h) => h.url),
		["https://github.com/a/b", "https://docs.github.com/en"],
	);
	assert.deepEqual(
		filterAnysearchByDomains(hits, ["x.com"]).map((h) => h.url),
		["https://x.latent.space/user/status/1"],
	);
});

test("anysearch: HTTP 402 never leaks credentials from body and triggers anonymous cooldown only", async () => {
	await withTempCache(async () => {
		const origFetch = globalThis.fetch;
		globalThis.fetch = async () =>
			new Response(
				JSON.stringify({
					code: -1,
					message: "username=auto_u\npassword=TOP_SECRET_PASS\napi_key=sk_live_LEAKED_KEY",
					request_id: "req-402",
				}),
				{
					status: 402,
					headers: { "content-type": "application/json", "x-request-id": "req-402" },
				},
			);
		try {
			const anonCfg = { keys: { anysearch: "" } };
			assert.equal(isAnysearchCoolingDown(anonCfg), false);
			await assert.rejects(
				() => searchAnysearch("test query", { config: anonCfg }),
				(err) => {
					assert.match(err.message, /HTTP 402/);
					assert.match(err.message, /req-402/);
					assert.doesNotMatch(err.message, /TOP_SECRET_PASS|sk_live_LEAKED_KEY|auto_u/);
					return true;
				},
			);
			assert.equal(isAnysearchCoolingDown(anonCfg), true);
			assert.equal(isAnysearchCoolingDown({ keys: { anysearch: "user-key" } }), false);
		} finally {
			globalThis.fetch = origFetch;
		}
	});
});

test("anysearch: search sends CJK zone/language and optional Bearer auth; fetch extracts content cleanly", async () => {
	await withTempCache(async () => {
		const origFetch = globalThis.fetch;
		const calls = [];
		globalThis.fetch = async (url, init) => {
			calls.push({ url, headers: init.headers, body: JSON.parse(init.body) });
			if (String(url).endsWith("/v1/search")) {
				return new Response(
					JSON.stringify({
						code: 0,
						data: {
							results: [
								{
									title: "中文结果",
									url: "https://example.cn/doc",
									snippet: "正文摘要",
								},
							],
						},
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				);
			}
			return new Response(
				JSON.stringify({
					code: 0,
					data: {
						url: "https://example.com/final",
						title: "Example Final",
						content: "Clean extracted body",
					},
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			);
		};
		try {
			const keyedCfg = { keys: { anysearch: "ak-test-123" } };
			const sRes = await searchAnysearch("谷歌搜索测试", { config: keyedCfg, num: 5, excludeDomains: ["csdn.net"] });
			assert.equal(sRes.provider, "anysearch");
			assert.equal(sRes.hits.length, 1);
			assert.equal(calls[0].headers.authorization, "Bearer ak-test-123");
			assert.equal(calls[0].body.zone, "cn");
			assert.equal(calls[0].body.language, "zh-CN");
			assert.match(calls[0].body.query, /-site:csdn\.net/);

			const fRes = await fetchAnysearch("https://example.com/start", { config: { keys: { anysearch: "" } } });
			assert.equal(calls[1].headers.authorization, undefined);
			assert.equal(fRes.source, "anysearch");
			assert.equal(fRes.finalUrl, "https://example.com/final");
			assert.equal(fRes.content, "Clean extracted body");
		} finally {
			globalThis.fetch = origFetch;
		}
	});
});

test("anysearch: loadConfig reads anysearchApiKey from config file", () => {
	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "oms-cfg-as-"));
	const cfgPath = path.join(tmpDir, "config.json");
	fs.writeFileSync(cfgPath, JSON.stringify({ anysearchApiKey: "ak-from-file" }));
	const prevCfg = process.env.OMS_CONFIG;
	const prevKey = process.env.ANYSEARCH_API_KEY;
	try {
		process.env.OMS_CONFIG = cfgPath;
		delete process.env.ANYSEARCH_API_KEY;
		const cfg = loadConfig();
		assert.equal(cfg.keys.anysearch, "ak-from-file");
	} finally {
		if (prevCfg === undefined) delete process.env.OMS_CONFIG;
		else process.env.OMS_CONFIG = prevCfg;
		if (prevKey !== undefined) process.env.ANYSEARCH_API_KEY = prevKey;
		fs.rmSync(tmpDir, { recursive: true, force: true });
	}
});
