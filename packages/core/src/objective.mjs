// Local, zero-dependency objective extraction: BM25 over Markdown sections.
//
// The document is split into blocks (paragraphs, list runs, fenced code, tables), each carrying the
// heading breadcrumb it lives under. Blocks are scored against the objective with BM25 using mixed
// tokenization (Latin words + CJK unigrams/bigrams). The best blocks are packed into the budget and
// re-emitted in original order, with their heading path and char offset into the full document.

const BM25_K1 = 1.2;
const BM25_B = 0.75;
/** Blocks scoring below this fraction of the best block are dropped (keeps noise out of the excerpt). */
const RELATIVE_FLOOR = 0.2;
/** Long blocks are split at line boundaries so one huge paragraph can't eat the whole budget. */
const MAX_BLOCK_CHARS = 1600;
/** Breadcrumb terms count, but less than the block's own words. */
const HEADING_WEIGHT = 0.5;

const STOPWORDS = new Set(
	(
		"a an and are as at be but by can do does for from has have how i if in into is it its of on or " +
		"our so that the their them then there these they this to was we were what when where which who " +
		"why will with you your about any all also not no yes more most other some such than too very " +
		"的 了 是 在 和 与 及 或 也 都 就 而 但 吗 呢 吧 啊 把 被 对 从 让 给 有 我 你 他 她 它 们 这 那 个 之 于 以 及 等 如何 怎么 什么"
	).split(/\s+/),
);

const CJK_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u30FC]/u;
// CJK runs (incl. the prolonged sound mark ー) and non-CJK words are separate alternatives: the Latin branch must not
// swallow Han/Kana/Hangul, otherwise "使用Python编写脚本" becomes one "python编写脚本" token.
const CJK_CLASS = "\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\p{Script=Hangul}\\u30FC";
const WORD_CHAR = `(?:(?![${CJK_CLASS}])[\\p{L}\\p{N}_])`;
const TOKEN_RE = new RegExp(`[${CJK_CLASS}]+|${WORD_CHAR}+(?:[.'+#-]${WORD_CHAR}+)*`, "gu");

function stem(word) {
	if (!/^\p{L}+$/u.test(word)) return word;
	if (word.length > 4 && word.endsWith("ies")) return `${word.slice(0, -3)}y`;
	if (word.length > 3 && word.endsWith("s") && !word.endsWith("ss") && !word.endsWith("us")) return word.slice(0, -1);
	return word;
}

/**
 * Mixed-script tokenizer: Latin/number words (lowercased, light plural stemming, dotted/hyphenated words
 * also split into parts) and CJK runs as unigrams + bigrams.
 * @returns {string[]}
 */
export function tokenize(text) {
	const out = [];
	for (const m of String(text || "").toLowerCase().matchAll(TOKEN_RE)) {
		const tok = m[0];
		if (CJK_RE.test(tok[0])) {
			const chars = Array.from(tok);
			for (let i = 0; i < chars.length; i++) {
				if (!STOPWORDS.has(chars[i])) out.push(chars[i]);
				if (i + 1 < chars.length) out.push(chars[i] + chars[i + 1]);
			}
			continue;
		}
		if (STOPWORDS.has(tok)) continue;
		out.push(stem(tok));
		if (/[.'+#-]/.test(tok)) {
			for (const part of tok.split(/[.'+#-]+/)) {
				if (part && part.length > 1 && !STOPWORDS.has(part)) out.push(stem(part));
			}
		}
	}
	return out;
}

// Linear: no nested lazy/greedy quantifiers over whitespace (the old /^(#{1,6})\s+(.+?)\s*#*\s*$/ backtracked
// O(n^2) on a heading full of spaces: 10k spaces took ~145 s). Closing #s are trimmed by headingTitle().
const HEADING_RE = /^(#{1,6})[ \t]+(\S.*)$/;

function headingTitle(raw) {
	let t = raw.trimEnd();
	let end = t.length;
	while (end > 0 && t[end - 1] === "#") end -= 1;
	// Only a run of #s separated by whitespace is a closing sequence ("C#" keeps its #).
	if (end < t.length && (end === 0 || /[ \t]/.test(t[end - 1]))) t = t.slice(0, end).trimEnd();
	return t;
}
const FENCE_RE = /^\s*(`{3,}|~{3,})/;

function isClosingFence(line, fence) {
	const trimmed = line.trim();
	if (trimmed.length < fence.length || !trimmed.startsWith(fence)) return false;
	for (let i = fence.length; i < trimmed.length; i++) {
		if (trimmed[i] !== fence[0]) return false;
	}
	return true;
}

/**
 * Split Markdown into blocks with heading breadcrumbs and char offsets.
 * @returns {Array<{ text: string, start: number, end: number, path: string[] }>}
 */
export function splitMarkdownBlocks(markdown) {
	const text = String(markdown || "");
	const blocks = [];
	const stack = []; // [{ level, title }]
	let cur = null;
	let fence = null;
	let pos = 0;

	const crumbs = () => stack.map((h) => h.title);
	const flush = () => {
		if (cur && cur.text.trim()) blocks.push(cur);
		cur = null;
	};
	const append = (line, lineStart) => {
		if (!cur) cur = { text: line, start: lineStart, end: lineStart + line.length, path: crumbs() };
		else {
			cur.text += `\n${line}`;
			cur.end = lineStart + line.length;
		}
	};

	for (const line of text.split("\n")) {
		const lineStart = pos;
		pos += line.length + 1;

		if (fence) {
			append(line, lineStart);
			if (isClosingFence(line, fence)) {
				fence = null;
				flush();
			}
			continue;
		}
		const fm = line.match(FENCE_RE);
		if (fm && !(fm[1][0] === "`" && line.slice(fm[0].length).includes("`"))) {
			flush();
			fence = fm[1];
			append(line, lineStart);
			continue;
		}
		const hm = line.match(HEADING_RE);
		if (hm) {
			flush();
			const level = hm[1].length;
			while (stack.length && stack[stack.length - 1].level >= level) stack.pop();
			stack.push({ level, title: headingTitle(hm[2]).replace(/[*_`]/g, "").trim() });
			continue;
		}
		if (!line.trim()) {
			flush();
			continue;
		}
		append(line, lineStart);
	}
	flush();

	// Split oversized blocks at line boundaries.
	const out = [];
	for (const b of blocks) {
		if (b.text.length <= MAX_BLOCK_CHARS) {
			out.push(b);
			continue;
		}
		let chunk = null;
		let at = b.start;
		for (const line of b.text.split("\n")) {
			if (chunk && chunk.text.length + line.length + 1 > MAX_BLOCK_CHARS) {
				out.push(chunk);
				chunk = null;
			}
			if (!chunk) chunk = { text: line, start: at, end: at + line.length, path: b.path };
			else {
				chunk.text += `\n${line}`;
				chunk.end = at + line.length;
			}
			at += line.length + 1;
		}
		if (chunk) out.push(chunk);
	}
	return out;
}

function termFreq(tokens) {
	const tf = new Map();
	for (const t of tokens) tf.set(t, (tf.get(t) || 0) + 1);
	return tf;
}

/**
 * Score every block against the query with BM25 (breadcrumb terms weighted by HEADING_WEIGHT).
 * @returns {number[]} one score per block
 */
export function scoreBlocksBm25(blocks, query) {
	const qTerms = [...new Set(tokenize(query))];
	if (!qTerms.length || !blocks.length) return blocks.map(() => 0);
	const docs = blocks.map((b) => {
		const tf = termFreq(tokenize(b.text));
		for (const t of tokenize(b.path.join(" "))) tf.set(t, (tf.get(t) || 0) + HEADING_WEIGHT);
		let len = 0;
		for (const v of tf.values()) len += v;
		return { tf, len };
	});
	const n = docs.length;
	const avgLen = docs.reduce((s, d) => s + d.len, 0) / n || 1;
	const idf = new Map();
	for (const t of qTerms) {
		const df = docs.reduce((c, d) => c + (d.tf.has(t) ? 1 : 0), 0);
		idf.set(t, Math.log(1 + (n - df + 0.5) / (df + 0.5)));
	}
	return docs.map((d) => {
		let score = 0;
		for (const t of qTerms) {
			const f = d.tf.get(t);
			if (!f) continue;
			score += idf.get(t) * ((f * (BM25_K1 + 1)) / (f + BM25_K1 * (1 - BM25_B + (BM25_B * d.len) / avgLen)));
		}
		return score;
	});
}

function clipAtBoundary(text, max) {
	if (text.length <= max) return text;
	const cut = text.slice(0, max);
	const nl = cut.lastIndexOf("\n");
	const at = nl > max * 0.6 ? nl : cut.lastIndexOf(" ") > max * 0.6 ? cut.lastIndexOf(" ") : max;
	return `${cut.slice(0, at).trimEnd()} …`;
}

/**
 * Pick the passages of `markdown` most relevant to `objective` (BM25), restore original order and pack them into
 * `maxChars`. Section headers carry the heading path and the block's char offset into the full document, so a
 * reader can continue with `offset` for more context.
 *
 * @returns {{ applied: boolean, content: string, matchedBlocks: number, totalBlocks: number, note?: string }}
 */
export function extractByObjective(markdown, objective, { maxChars = 12000 } = {}) {
	const blocks = splitMarkdownBlocks(markdown);
	const totalBlocks = blocks.length;
	if (!totalBlocks) return { applied: false, content: "", matchedBlocks: 0, totalBlocks, note: "document is empty" };
	if (!tokenize(objective).length) {
		return { applied: false, content: "", matchedBlocks: 0, totalBlocks, note: "objective has no searchable words" };
	}
	const scores = scoreBlocksBm25(blocks, objective);
	const best = scores.reduce((m, v) => (v > m ? v : m), Number.NEGATIVE_INFINITY); // no spread: 200k+ blocks would overflow the stack
	if (!(best > 0)) {
		return { applied: false, content: "", matchedBlocks: 0, totalBlocks, note: "no passage matched the objective" };
	}

	const ranked = scores
		.map((score, i) => ({ i, score }))
		.filter((r) => r.score >= best * RELATIVE_FLOOR)
		.sort((a, b) => b.score - a.score || a.i - b.i);

	// Greedy packing by score; account for the header line each new section adds.
	const headerFor = (b) => `## ${b.path.length ? b.path.join(" › ") : "(top)"} [offset ${b.start}]`;
	const chosen = [];
	let used = 0;
	for (const r of ranked) {
		const b = blocks[r.i];
		const cost = b.text.length + headerFor(b).length + 6;
		if (used + cost > maxChars) {
			if (!chosen.length) {
				chosen.push({ ...r, text: clipAtBoundary(b.text, Math.max(200, maxChars - headerFor(b).length - 6)) });
				used = maxChars;
			}
			continue;
		}
		chosen.push({ ...r, text: b.text });
		used += cost;
	}
	chosen.sort((a, b) => a.i - b.i);

	const parts = [];
	let prev = -2;
	let prevPath = null;
	for (const c of chosen) {
		const b = blocks[c.i];
		const pathKey = b.path.join("\u0000");
		const contiguous = c.i === prev + 1 && pathKey === prevPath;
		if (!contiguous) {
			if (parts.length) parts.push("…");
			parts.push(headerFor(b));
		}
		parts.push(c.text);
		prev = c.i;
		prevPath = pathKey;
	}
	return { applied: true, content: parts.join("\n\n"), matchedBlocks: chosen.length, totalBlocks };
}
