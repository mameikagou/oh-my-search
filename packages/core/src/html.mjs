// ---------------------------------------------------------------------------
// Entities
// ---------------------------------------------------------------------------

// U+00A0..U+00FF in order (Latin-1 supplement); `nbsp` decodes to a plain space and `shy` to nothing (both are
// invisible formatting that only gets in the way of reading and matching extracted text).
const LATIN1_NAMES =
	"nbsp iexcl cent pound curren yen brvbar sect uml copy ordf laquo not shy reg macr deg plusmn sup2 sup3 acute micro para middot cedil sup1 ordm raquo frac14 frac12 frac34 iquest " +
	"Agrave Aacute Acirc Atilde Auml Aring AElig Ccedil Egrave Eacute Ecirc Euml Igrave Iacute Icirc Iuml ETH Ntilde Ograve Oacute Ocirc Otilde Ouml times Oslash Ugrave Uacute Ucirc Uuml Yacute THORN szlig " +
	"agrave aacute acirc atilde auml aring aelig ccedil egrave eacute ecirc euml igrave iacute icirc iuml eth ntilde ograve oacute ocirc otilde ouml divide oslash ugrave uacute ucirc uuml yacute thorn yuml";
// Greek U+0391.. / U+03B1.. (U+03A2 is unassigned: final sigma only exists in lower case).
const GREEK_NAMES = "alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi rho sigmaf sigma tau upsilon phi chi psi omega";

const NAMED_ENTITIES = (() => {
	const table = {
		amp: "&", lt: "<", gt: ">", quot: '"', apos: "'",
		OElig: "Œ", oelig: "œ", Scaron: "Š", scaron: "š", Yuml: "Ÿ", fnof: "ƒ", circ: "ˆ", tilde: "˜",
		ensp: "\u2002", emsp: "\u2003", thinsp: "\u2009", zwnj: "\u200c", zwj: "\u200d", lrm: "\u200e", rlm: "\u200f",
		ndash: "–", mdash: "—", lsquo: "‘", rsquo: "’", sbquo: "‚", ldquo: "“", rdquo: "”", bdquo: "„",
		dagger: "†", Dagger: "‡", bull: "•", hellip: "…", permil: "‰", prime: "′", Prime: "″", lsaquo: "‹", rsaquo: "›",
		oline: "‾", euro: "€", trade: "™", larr: "←", uarr: "↑", rarr: "→", darr: "↓", harr: "↔", rArr: "⇒", hArr: "⇔",
		minus: "−", lowast: "∗", radic: "√", infin: "∞", asymp: "≈", ne: "≠", equiv: "≡", le: "≤", ge: "≥",
		sum: "∑", prod: "∏", part: "∂", nabla: "∇", isin: "∈", forall: "∀", exist: "∃", empty: "∅", and: "∧", or: "∨",
		cap: "∩", cup: "∪", int: "∫", there4: "∴", sim: "∼", sub: "⊂", sup: "⊃", sdot: "⋅", loz: "◊",
		spades: "♠", clubs: "♣", hearts: "♥", diams: "♦", check: "✓", hyphen: "‐",
	};
	LATIN1_NAMES.split(" ").forEach((name, i) => {
		table[name] = String.fromCharCode(0xa0 + i);
	});
	table.nbsp = " ";
	table.shy = "";
	GREEK_NAMES.split(" ").forEach((name, i) => {
		table[name] = String.fromCharCode(0x3b1 + i);
		if (name !== "sigmaf") table[name[0].toUpperCase() + name.slice(1)] = String.fromCharCode(0x391 + i);
	});
	return table;
})();

// Names that were decoded case-insensitively before v0.4.6 (`&AMP;`, `&NBSP;`); every other name is case-sensitive,
// as in HTML (`&Eacute;` vs `&eacute;`).
const CASE_INSENSITIVE_ENTITIES = new Set(["amp", "lt", "gt", "quot", "apos", "nbsp", "ndash", "mdash", "hellip", "copy", "reg", "trade", "middot", "laquo", "raquo"]);

/** Decode numeric and named character references once. Unknown names and invalid code points stay literal. */
export function decodeHtmlEntities(input) {
	return String(input || "").replace(/&(#[xX][0-9a-fA-F]+|#[0-9]+|[a-zA-Z][a-zA-Z0-9]*);/g, (match, body) => {
		if (body[0] === "#") {
			const hex = body[1] === "x" || body[1] === "X";
			const code = Number.parseInt(body.slice(hex ? 2 : 1), hex ? 16 : 10);
			return Number.isFinite(code) && code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff)
				? String.fromCodePoint(code)
				: match;
		}
		if (Object.hasOwn(NAMED_ENTITIES, body)) return NAMED_ENTITIES[body];
		const lower = body.toLowerCase();
		return CASE_INSENSITIVE_ENTITIES.has(lower) ? NAMED_ENTITIES[lower] : match;
	});
}

// ---------------------------------------------------------------------------
// Tag patterns. Every tag regex in this file is quote-aware and cannot backtrack: the attribute part is a
// sequence of quoted values or single characters that are neither quotes nor `<`/`>`, so `x-on:click="a => b"`
// and `alt="x>y"` stay inside their tag, a bare `x < y` in text is not a tag, and an unterminated `<a ` costs
// one step. Tag names are followed by (?=[\s/>]) so `<svg-icon>` is not an `<svg>`.
// ---------------------------------------------------------------------------

const ATTRS = String.raw`(?:"[^"]*"|'[^']*'|[^'"<>])*`;
/** Any start/end tag, plus <!doctype …>, <![CDATA[…]>, <?xml …?>. Only `<` + letter, `</` + letter, `<!`, `<?` start a tag. */
const ANY_TAG_RE = new RegExp(String.raw`<\/?[A-Za-z]${ATTRS}>|<[!?][^<>]*>`, "g");
/** Start/end tag with captures: 1 = "/" for end tags, 2 = name, 3 = attributes. */
const NAMED_TAG_SRC = String.raw`<(\/?)([A-Za-z][^\s/>"'<=]*)(?=[\s/>])(${ATTRS})>`;

const closeReCache = new Map();
function closeTagRe(name) {
	let re = closeReCache.get(name);
	if (!re) {
		re = new RegExp(String.raw`<\/${name}(?=[\s>])[^<>]*>`, "gi");
		closeReCache.set(name, re);
	}
	return re;
}

export function startTagRe(names) {
	return new RegExp(`<(${names})(?=[\\s/>])(${ATTRS})>`, "gi");
}

/**
 * Visit `<name …>inner</name>` elements of the given names (regex alternation), pairing each start tag with the
 * first matching end tag after it (the semantics of a lazy `<x>([\s\S]*?)</x>` regex) in one linear pass: a name
 * whose end tag is missing is remembered, so N unclosed `<a>` cost one scan, not N.
 * `cb(inner, attrs, name)` returns the replacement, or null to leave the start tag alone and continue right after it
 * (so an `<a name>` anchor doesn't pair with the `</a>` of a link inside it); `unclosed: "drop-rest"` cuts the document at an unclosed start
 * tag (raw-text elements such as <script>), the default leaves an unclosed start tag in place.
 */
function replaceElements(html, names, cb, { unclosed = "keep" } = {}) {
	const src = String(html);
	const openRe = startTagRe(names);
	const missing = new Set();
	const nextClose = new Map(); // name -> last end tag found: reused while it still lies ahead (keeps it linear)
	let out = "";
	let last = 0;
	let m;
	while ((m = openRe.exec(src)) !== null) {
		const name = m[1].toLowerCase();
		const innerStart = m.index + m[0].length;
		let close = null;
		if (!missing.has(name)) {
			close = nextClose.get(name);
			if (!close || close.index < innerStart) {
				const re = closeTagRe(name);
				re.lastIndex = innerStart;
				close = re.exec(src);
				if (close) nextClose.set(name, close);
				else missing.add(name);
			}
		}
		if (!close) {
			if (unclosed === "drop-rest") {
				out += src.slice(last, m.index);
				last = src.length;
				break;
			}
			continue;
		}
		const replacement = cb(src.slice(innerStart, close.index), m[2], name);
		if (replacement == null) {
			openRe.lastIndex = innerStart;
			continue;
		}
		out += src.slice(last, m.index) + replacement;
		last = close.index + close[0].length;
		openRe.lastIndex = last;
	}
	return out + src.slice(last);
}

/**
 * Balanced element ranges for the given names, matched per name with a stack (nesting-aware, linear).
 * Returns [{ name, start, innerStart, innerEnd, end, depth }] in end-tag order; depth 0 = outermost of its name.
 * Self-closing `<x/>` start tags do not open an element; unclosed start tags produce no range.
 */
function matchPairs(html, names) {
	const re = new RegExp(`<(\\/?)(${names})(?=[\\s/>])(${ATTRS})>`, "gi");
	const stacks = new Map();
	const pairs = [];
	for (const m of String(html).matchAll(re)) {
		const name = m[2].toLowerCase();
		let stack = stacks.get(name);
		if (!stack) stacks.set(name, (stack = []));
		if (m[1] !== "/") {
			if (!m[0].endsWith("/>")) stack.push(m);
		} else if (stack.length) {
			const open = stack.pop();
			pairs.push({
				name,
				start: open.index,
				innerStart: open.index + open[0].length,
				innerEnd: m.index,
				end: m.index + m[0].length,
				depth: stack.length,
			});
		}
	}
	return pairs;
}

/** Outermost balanced elements of the given names, in document order, never overlapping. */
function outerElements(html, names) {
	const outer = matchPairs(html, names)
		.filter((p) => p.depth === 0)
		.sort((a, b) => a.start - b.start);
	const kept = [];
	let lastEnd = -1;
	for (const p of outer) {
		if (p.start < lastEnd) continue;
		kept.push(p);
		lastEnd = p.end;
	}
	return kept;
}

/** Remove whole elements (nesting-aware); unclosed start tags are left for the final tag strip. */
function removeNestedElements(html, names) {
	const src = String(html);
	const ranges = outerElements(src, names);
	if (!ranges.length) return src;
	let out = "";
	let last = 0;
	for (const r of ranges) {
		out += `${src.slice(last, r.start)} `;
		last = r.end;
	}
	return out + src.slice(last);
}

/**
 * Drop comments and raw-text elements (script, style, textarea, iframe, noembed, noframes) in one linear scan,
 * so a `"<!--"` inside a script string is not a comment, a `</div>` inside a comment is not markup, and a
 * `<script>` / `<!--` inside a quoted attribute value (`<div title="<script>">`) is skipped with its tag.
 * An unclosed comment or raw-text element swallows the rest of the document, as in a browser.
 */
function stripCommentsAndRawText(html) {
	const src = String(html);
	const re = new RegExp(`<!--|<(script|style|textarea|iframe|noembed|noframes)(?=[\\s/>])${ATTRS}>|<\\/?[A-Za-z]${ATTRS}>`, "gi");
	let out = "";
	let last = 0;
	let m;
	while ((m = re.exec(src)) !== null) {
		if (m[0] !== "<!--" && !m[1]) continue;
		out += src.slice(last, m.index);
		let end;
		if (m[0] === "<!--") {
			const from = m.index + 4;
			if (src.startsWith(">", from)) end = from + 1;
			else if (src.startsWith("->", from)) end = from + 2;
			else {
				const i = src.indexOf("-->", from);
				end = i === -1 ? src.length : i + 3;
			}
		} else {
			const close = closeTagRe(m[1].toLowerCase());
			close.lastIndex = m.index + m[0].length;
			const c = close.exec(src);
			end = c ? c.index + c[0].length : src.length;
			out += " ";
		}
		last = end;
		if (last >= src.length) break;
		re.lastIndex = last;
	}
	return last === 0 ? src : out + src.slice(last);
}

/** Parse an attribute string into a Map (lower-case names, first occurrence wins). Values can't be mistaken for names. */
export function parseAttrs(attrs) {
	const map = new Map();
	const re = /([^\s"'>\/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'<>`]+)))?/g;
	for (const m of String(attrs || "").matchAll(re)) {
		const name = m[1].toLowerCase();
		if (!map.has(name)) map.set(name, m[2] ?? m[3] ?? m[4] ?? "");
	}
	return map;
}

function attrValue(attrs, name) {
	return parseAttrs(attrs).get(name) ?? null;
}

export function parseRssItems(xml) {
	// CDATA 内的标签是正文。先保护尖括号，再按字段解码相邻片段和普通文本。
	xml = xml.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, (_, text) => text.replaceAll("<", "&lt;"));
	return outerElements(xml, "item").map((item) => {
		const block = xml.slice(item.innerStart, item.innerEnd);
		const fields = {};
		for (const field of outerElements(block, "title|link|pubDate|source")) {
			const text = block.slice(field.innerStart, field.innerEnd).trim();
			fields[field.name] = decodeHtmlEntities(text);
			if (field.name === "source") fields.sourceUrl = decodeHtmlEntities(attrValue(block.slice(field.start, field.innerStart), "url"));
		}
		return fields;
	});
}

// ---------------------------------------------------------------------------
// Snippets and titles
// ---------------------------------------------------------------------------

// Whitelisted presentational tags that leak into search snippets (highlight spans, <em>, <br>...).
// Anything else (e.g. `Vec<T>`, a literal `<script>` discussion) is left untouched.
const SNIPPET_BLOCK_TAG_RE = /<\/?(?:p|br|div|li|ul|ol|hr)\b[^<>]*\/?>/gi;
const SNIPPET_INLINE_TAG_RE = /<\/?(?:span|em|strong|b|i|u|a|font|mark|code|small|sup|sub|hl|highlight)\b[^<>]*\/?>/gi;

/**
 * Clean a search snippet: decode (possibly double-escaped) HTML entities and
 * strip a whitelist of presentational tags. At most two decode+strip rounds.
 */
export function cleanSnippet(input) {
	let out = String(input ?? "");
	for (let round = 0; round < 2; round++) {
		if (!/[&<]/.test(out)) break;
		out = decodeHtmlEntities(out)
			.replace(SNIPPET_BLOCK_TAG_RE, " ")
			.replace(SNIPPET_INLINE_TAG_RE, "");
	}
	return out.replace(/\s+/g, " ").trim();
}

const TITLE_MARKUP_RE = new RegExp(`</?(?:span|em|b|strong|mark|font|i|u|hl|highlight)(?=[\\s/>])${ATTRS}>`, "gi");

/**
 * Clean a search-result title. Only real highlight/inline markup (`<em>`, `<b>`, `<span …>`, `<mark>`…) is removed;
 * everything that was entity-escaped shows as its literal characters, so titles about HTML keep their subject:
 * `<br>: The Line Break element` and `The &lt;div&gt; tag` → `The <div> tag`. Double-escaped input
 * (`&amp;lt;b&amp;gt;`, `&amp;amp;`) is decoded one more round into literal text, never into markup.
 */
export function cleanTitle(input) {
	const raw = String(input ?? "");
	let out = decodeHtmlEntities(raw.replace(TITLE_MARKUP_RE, ""));
	if (/&amp;(?:#[0-9]+|#[xX][0-9a-fA-F]+|[a-zA-Z][a-zA-Z0-9]*);/.test(raw)) out = decodeHtmlEntities(out);
	return out.replace(/\s+/g, " ").trim();
}

function stripTags(html) {
	return decodeHtmlEntities(String(html || "").replace(ANY_TAG_RE, " "))
		.replace(/\s+/g, " ")
		.trim();
}

/** Drop tags and collapse whitespace but keep entities escaped (htmlToMarkdown decodes once at the very end). */
function stripTagsKeepEntities(html) {
	return String(html || "").replace(ANY_TAG_RE, " ").replace(/\s+/g, " ").trim();
}

/** Re-escape text that is already decoded so the final single decode pass leaves it unchanged. */
function escapeForFinalDecode(text) {
	return String(text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

// Links keep only web schemes: `java&#x09;script:`, `vbscript:`, `data:`, `mailto:`, `tel:` … become plain text.
const LINK_PROTOCOLS = new Set(["http:", "https:", "ftp:"]);

function resolveHref(rawHref, baseUrl) {
	const href = decodeHtmlEntities(rawHref || "").trim();
	if (!href || href.startsWith("#")) return null;
	try {
		const abs = new URL(href, baseUrl);
		return LINK_PROTOCOLS.has(abs.protocol) ? abs.href : null;
	} catch {
		return null;
	}
}

/** The document's first `<base href>`, resolved against the page URL; the page URL itself otherwise. */
function documentBaseUrl(html, pageUrl) {
	const re = new RegExp(`<base(?=[\\s/>])(${ATTRS})>`, "gi");
	let m;
	while ((m = re.exec(html)) !== null) {
		const href = attrValue(m[1], "href");
		if (href == null) continue;
		try {
			const base = new URL(decodeHtmlEntities(href).trim(), pageUrl);
			return base.protocol === "http:" || base.protocol === "https:" ? base.href : pageUrl;
		} catch {
			return pageUrl;
		}
	}
	return pageUrl;
}

function extractTitle(html, fallbackUrl) {
	const metaRe = new RegExp(`<meta(?=[\\s/>])(${ATTRS})>`, "gi");
	let m;
	while ((m = metaRe.exec(html)) !== null) {
		const attrs = parseAttrs(m[1]);
		if (String(attrs.get("property") || "").toLowerCase() !== "og:title") continue;
		const t = decodeHtmlEntities(attrs.get("content") || "").replace(/\s+/g, " ").trim();
		if (t) return t;
	}
	const open = startTagRe("title").exec(html);
	if (open) {
		const close = closeTagRe("title");
		close.lastIndex = open.index + open[0].length;
		const c = close.exec(html);
		if (c) {
			const t = stripTags(html.slice(open.index + open[0].length, c.index));
			if (t) return t;
		}
	}
	return fallbackUrl;
}

// ---------------------------------------------------------------------------
// Noise removal (conservative): page chrome that often sits *inside* <article>/<main>.
// Every rule is capped by NOISE_MAX_TEXT so a mislabeled wrapper can never take the article with it.
// ---------------------------------------------------------------------------

const NOISE_MAX_TEXT = 3000;
const VOID_TAGS = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "source", "track", "wbr"]);
const NOISE_ROLES = new Set(["navigation", "banner", "contentinfo", "complementary", "dialog", "alertdialog", "search"]);
// Whole class/id tokens (optionally followed by -suffix / _suffix). A bare Tailwind `hidden` class is deliberately
// not a noise token: `class="hidden md:block"` is visible content on desktop.
const NOISE_TOKEN_RE =
	/^(?:cookie|cookies|cookie-banner|consent|gdpr|share|sharing|social-share|share-buttons|sharedaddy|breadcrumb|breadcrumbs|toc|table-of-contents|newsletter|subscribe|subscription|signup-form|related-posts|related-articles|recommended|sidebar|advert|advertisement|ad-slot|adsbygoogle|popup|modal|paywall-prompt|skip-link)(?:[-_][\w-]*)?$/i;
const ASIDE_KEEP_RE = /\b(note|tip|warning|caution|danger|admonition|callout|info|important|aside-(?:note|tip))/i;

// Navigation-ish class/id tokens. Unlike NOISE_TOKEN_RE these are only removed when the element is clearly a link
// list (see isLinkDense), at any size: "footer", "menu" or "portlet" alone is not proof of chrome.
const NAV_TOKEN_RE =
	/^(?:nav|navbar|navigation|menu|menubar|mega-menu|site-nav|site-header|site-footer|global-nav|global-header|global-footer|top-nav|topbar|top-bar|footer|header-nav|catlinks|navbox|portlet|mw-portlet|interlanguage|langlinks|lang-list|language-list|languages|language-selector|locale-switcher)(?:[-_][\w-]*)?$/i;
const STRONG_NAV_ROLES = new Set(["navigation", "banner", "contentinfo"]);
const LINK_DENSE_MIN_LINKS = 8;
const LINK_DENSE_RATIO = 0.6;

/**
 * "chrome": page furniture, removed when it holds <= NOISE_MAX_TEXT chars of text;
 * "nav": <nav> / navigation landmarks, removed when small OR link-dense at any size;
 * "navToken": nav-like class/id, removed only when link-dense.
 */
function noiseKind(tag, attrs) {
	if (tag === "dialog") return "chrome";
	if (tag === "nav") return "nav";
	const map = parseAttrs(attrs);
	// The boolean `hidden` attribute only (values like `title="The hidden cost"` never match; `hidden="until-found"` stays visible to search).
	if (map.has("hidden") && String(map.get("hidden")).toLowerCase() !== "until-found") return "chrome";
	if (String(map.get("aria-hidden")).toLowerCase() === "true") return "chrome";
	const role = String(map.get("role") || "").toLowerCase();
	if (STRONG_NAV_ROLES.has(role)) return "nav";
	if (NOISE_ROLES.has(role)) return "chrome";
	const cls = `${map.get("class") || ""} ${map.get("id") || ""}`;
	if (tag === "aside") return ASIDE_KEEP_RE.test(cls) ? "" : "chrome";
	const tokens = cls.split(/\s+/).filter(Boolean);
	if (tokens.some((t) => NOISE_TOKEN_RE.test(t))) return "chrome";
	if (tokens.some((t) => NAV_TOKEN_RE.test(t))) return "navToken";
	return "";
}

/** Text length, link-text length and link count of an HTML fragment. */
function linkStats(fragment) {
	const text = stripTags(fragment).length;
	let linkText = 0;
	let links = 0;
	replaceElements(fragment, "a", (inner) => {
		links += 1;
		linkText += stripTags(inner).length;
		return "";
	});
	return { text, linkText, links };
}

function isLinkDense(stats) {
	return stats.links >= LINK_DENSE_MIN_LINKS && stats.text > 0 && stats.linkText / stats.text >= LINK_DENSE_RATIO;
}

/**
 * Remove page chrome: dialogs, hidden/aria-hidden blocks, cookie/share/breadcrumb/TOC/newsletter shells and
 * non-admonition asides (each only up to NOISE_MAX_TEXT chars of text), plus navigation: <nav> and navigation
 * landmarks when small or link-dense, nav-like class/id blocks only when link-dense (>= 8 links, >= 60% link text).
 * Pass { linkDenseNav: false } for the conservative v0.4.0 behavior (no size-unbounded removals).
 * Element ends come from one nesting-aware pass; candidates nested in a kept candidate are measured again, so the
 * total measuring work is capped (adversarial nesting degrades to "keep", it never hangs).
 */
export function stripNoiseElements(html, { linkDenseNav = true } = {}) {
	const src = String(html || "");
	const tagRe = new RegExp(NAMED_TAG_SRC, "g");
	const stacks = new Map();
	const candidates = [];
	for (const m of src.matchAll(tagRe)) {
		const tag = m[2].toLowerCase();
		if (VOID_TAGS.has(tag)) continue;
		let stack = stacks.get(tag);
		if (m[1] === "/") {
			const open = stack?.pop();
			if (open?.kind) open.end = m.index + m[0].length;
			continue;
		}
		if (m[0].endsWith("/>")) continue;
		const kind = noiseKind(tag, m[3]);
		const entry = { kind, start: m.index, end: -1 };
		if (!stack) stacks.set(tag, (stack = []));
		stack.push(entry);
		if (kind && (kind !== "navToken" || linkDenseNav)) candidates.push(entry);
	}
	let out = "";
	let last = 0;
	let budget = 3 * src.length + 1_000_000;
	for (const c of candidates) {
		if (c.end === -1 || c.start < last) continue;
		budget -= c.end - c.start;
		if (budget < 0) break;
		const fragment = src.slice(c.start, c.end);
		let remove;
		if (c.kind === "navToken") remove = isLinkDense(linkStats(fragment));
		else {
			const textLen = stripTags(fragment).length;
			remove = textLen <= NOISE_MAX_TEXT || (c.kind === "nav" && linkDenseNav && isLinkDense(linkStats(fragment)));
		}
		if (!remove) continue;
		out += `${src.slice(last, c.start)} `;
		last = c.end;
	}
	return last === 0 ? src : out + src.slice(last);
}

// ---------------------------------------------------------------------------
// Primary container selection
// ---------------------------------------------------------------------------

const SCORE_CONTAINERS = new Set(["div", "section", "article", "main", "td", "body"]);
/** Non-link text runs at least this long count as prose; shorter ones are labels, buttons, menu items. */
const PROSE_RUN_MIN = 20;

/**
 * Text-density container pick for pages without a usable <article>/<main> (portal news pages, forums, CMS
 * templates). One pass over the tags: every container accumulates prose (non-link text runs >= 20 chars) and total
 * text; score = 2 * prose - total, so link lists and menus cost score and the tightest prose-holding block wins.
 * Returns null when no block holds at least 40% of the page's prose (content spread out: keep the whole page).
 */
function pickByTextDensity(html) {
	const tagRe = new RegExp(`${NAMED_TAG_SRC}|<[!?][^<>]*>`, "g");
	const root = { tag: "#root", innerStart: 0, innerEnd: html.length, prose: 0, text: 0, linkDepth: 0 };
	const stack = [root];
	const openCount = new Map();
	const nodes = [];
	let inLink = 0;
	let last = 0;
	const addText = (from, to) => {
		if (to <= from) return;
		const len = decodeHtmlEntities(html.slice(from, to)).replace(/\s+/g, " ").trim().length;
		if (!len) return;
		const node = stack[stack.length - 1];
		node.text += len;
		if (!inLink && len >= PROSE_RUN_MIN) node.prose += len;
	};
	const popNode = (end) => {
		const node = stack.pop();
		node.innerEnd = end;
		openCount.set(node.tag, openCount.get(node.tag) - 1);
		const parent = stack[stack.length - 1];
		parent.prose += node.prose;
		parent.text += node.text;
		nodes.push(node);
		return node;
	};
	let m;
	while ((m = tagRe.exec(html)) !== null) {
		addText(last, m.index);
		last = m.index + m[0].length;
		if (m[2] === undefined) continue; // <!…> / <?…?>
		const close = m[1] === "/";
		const tag = m[2].toLowerCase();
		if (tag === "a") {
			inLink = close ? Math.max(0, inLink - 1) : inLink + 1;
			continue;
		}
		if (!SCORE_CONTAINERS.has(tag) || (!close && m[0].endsWith("/>"))) continue;
		if (!close) {
			// A block container opened inside a link is a card (`<a><div>headline + summary</div></a>`): its text is
			// the page's content on hub/listing pages, so it counts as prose. The link depth is restored on close.
			stack.push({ tag, innerStart: last, innerEnd: -1, prose: 0, text: 0, linkDepth: inLink });
			openCount.set(tag, (openCount.get(tag) || 0) + 1);
			inLink = 0;
			continue;
		}
		if (!openCount.get(tag)) continue; // stray close tag
		let node;
		do {
			node = popNode(m.index);
			// Back to the link depth the container was opened at: closing a card's inner block does not end the
			// enclosing link, and a link left unclosed inside the container does not leak past it.
			inLink = node.linkDepth;
		} while (node.tag !== tag);
	}
	addText(last, html.length);
	while (stack.length > 1) popNode(html.length);
	if (root.prose < 200) return null;
	let best = null;
	for (const node of nodes) {
		if (node.prose < 0.4 * root.prose || node.text < 200) continue;
		const score = 2 * node.prose - node.text;
		if (!best || score > best.score) best = { node, score };
	}
	if (!best || best.node.tag === "body") return null;
	return html.slice(best.node.innerStart, best.node.innerEnd);
}

/** Remove whole <link>/<meta> tags, quote-aware: `media="(width >= 40rem)"` must not end the tag early. */
function dropHeadOnlyTags(html) {
	return html.replace(new RegExp(`<(?:link|meta)(?=[\\s/>])${ATTRS}>`, "gi"), " ");
}

/**
 * Pages rendered by a JS app often ship their crawler view inside <noscript> (Discourse forums do).
 * When everything outside <noscript> is nearly empty and <noscript> holds real text, unwrap it.
 */
function unwrapNoscriptIfOnlyContent(body) {
	if (!/<noscript(?=[\s/>])/i.test(body)) return body;
	const outside = stripTags(removeNestedElements(replaceElements(body, "noscript", () => " "), "svg|template")).length;
	if (outside >= 400) return body;
	let inside = 0;
	replaceElements(body, "noscript", (inner) => {
		inside += stripTags(inner).length;
		return "";
	});
	return inside >= 400 && inside > outside * 2
		? body.replace(new RegExp(`</?noscript(?=[\\s/>])${ATTRS}>`, "gi"), " ")
		: body;
}

/** The <body> element's inner HTML (up to the first </body>, or the end of a truncated document). */
function bodyOf(html) {
	const open = startTagRe("body").exec(html);
	if (!open) return html;
	const innerStart = open.index + open[0].length;
	const close = closeTagRe("body");
	close.lastIndex = innerStart;
	const c = close.exec(html);
	return html.slice(innerStart, c ? c.index : html.length);
}

const FORM_CONTROL_RE = new RegExp(`<(button|select|input)(?=[\\s/>])(${ATTRS})>`, "gi");
/** A button, a select or a non-hidden input. */
function hasVisibleControl(html) {
	for (const m of String(html).matchAll(FORM_CONTROL_RE)) {
		if (m[1].toLowerCase() !== "input" || String(attrValue(m[2], "type")).toLowerCase() !== "hidden") return true;
	}
	return false;
}
/** A form with at most this much text and a visible control is an interactive widget (search, comment, signup). */
const FORM_WIDGET_MAX_TEXT = 300;

/**
 * <form> often only wraps content (ASP.NET WebForms wrap the whole page, forums wrap posts): unwrap it and drop the
 * controls (buttons inside it, <select> with its options, inputs). Small interactive forms (search box, comment or
 * newsletter form: a visible control and <= 300 chars of text) are still removed whole.
 * Raw-text <textarea> is dropped earlier.
 */
function unwrapForms(html) {
	let out = replaceElements(html, "form", (inner) => {
		const kept = removeNestedElements(removeNestedElements(inner, "button"), "select");
		if (stripTags(kept).length <= FORM_WIDGET_MAX_TEXT && hasVisibleControl(inner)) return " ";
		return ` ${kept} `;
	});
	out = removeNestedElements(out, "select");
	return out.replace(new RegExp(`</?(?:form|input|option)(?=[\\s/>])${ATTRS}>`, "gi"), " ");
}

function preparedBody(strippedHtml) {
	const body = unwrapNoscriptIfOnlyContent(dropHeadOnlyTags(bodyOf(strippedHtml)));
	return unwrapForms(removeNestedElements(replaceElements(body, "noscript", () => " "), "svg|template|canvas"));
}

/**
 * Element (container) that directly holds each outermost <article>, by start index; -1 = top level.
 * Implied end tags for <li>/<tr>/<td>/<p> are honoured so `<li><article>…<li><article>` are siblings.
 */
const PARENT_CONTAINERS = new Set([
	"div", "section", "main", "article", "aside", "body", "ul", "ol", "li", "table", "tbody", "thead", "tfoot", "tr",
	"td", "th", "center", "header", "footer", "nav", "details", "blockquote", "dl", "dd",
]);
/** Start tag -> [tags it implicitly closes, tags that bound the search]. */
const IMPLIED_END = {
	li: [["li"], ["ul", "ol"]],
	tr: [["tr"], ["table", "tbody", "thead", "tfoot"]],
	td: [["td", "th"], ["tr", "table"]],
	th: [["td", "th"], ["tr", "table"]],
};

/** Ancestor containers (start indexes, nearest first, at most 32) of every outermost <article>. */
function articleAncestors(html) {
	const tagRe = new RegExp(NAMED_TAG_SRC, "g");
	const stack = [];
	const openCount = new Map();
	const ancestors = new Map();
	const push = (tag, start) => {
		stack.push({ tag, start });
		openCount.set(tag, (openCount.get(tag) || 0) + 1);
	};
	const popTo = (tag) => {
		let node;
		do {
			node = stack.pop();
			openCount.set(node.tag, openCount.get(node.tag) - 1);
		} while (node.tag !== tag);
	};
	for (const m of html.matchAll(tagRe)) {
		const tag = m[2].toLowerCase();
		if (!PARENT_CONTAINERS.has(tag)) continue;
		if (m[1] === "/") {
			if (openCount.get(tag)) popTo(tag);
			continue;
		}
		if (m[0].endsWith("/>")) continue;
		const implied = IMPLIED_END[tag];
		if (implied && implied[0].some((t) => openCount.get(t))) {
			// Bounded look-down keeps this linear on adversarial nesting.
			for (let i = stack.length - 1; i >= 0 && i >= stack.length - 64; i--) {
				if (implied[0].includes(stack[i].tag)) {
					popTo(stack[i].tag);
					break;
				}
				if (implied[1].includes(stack[i].tag)) break;
			}
		}
		if (tag === "article" && !openCount.get("article")) {
			const chain = [];
			for (let i = stack.length - 1; i >= 0 && chain.length < 32; i--) chain.push(stack[i].start);
			ancestors.set(m.index, chain);
		}
		push(tag, m.index);
	}
	return ancestors;
}

/**
 * Several sibling <article> posts (a XenForo-style thread without <main>, posts possibly wrapped in <li>/<div>):
 * articles are grouped under their nearest ancestor that holds two or more of them. A group with >= 2 articles of
 * >= 200 chars that no <main> contains becomes one candidate (all its articles, in document order) - unless an
 * article outside the group is larger than every member, or one member dominates the group (>= 40% of its text)
 * without the group looking like posts (class/id/itemtype post|message|comment|reply|answer…): a story followed by
 * a row of related-story cards stays the story.
 */
const POST_LIKE_RE = /\b(?:post|posts|message|comment|reply|answer|thread|topic|entry-comment)\b|schema\.org\/(?:Comment|DiscussionForumPosting|Answer)/i;

function siblingArticleThread(html, articles, mains) {
	if (articles.filter((a) => a.textLen >= 200).length < 2) return null;
	const chains = articleAncestors(html);
	const holds = new Map();
	for (const a of articles) for (const start of chains.get(a.start) ?? []) holds.set(start, (holds.get(start) || 0) + 1);
	const groups = new Map();
	for (const a of articles) {
		const key = (chains.get(a.start) ?? []).find((start) => holds.get(start) >= 2) ?? -1;
		if (!groups.has(key)) groups.set(key, []);
		groups.get(key).push(a);
	}
	const globalLargest = articles.reduce((max, a) => Math.max(max, a.textLen), 0);
	let best = null;
	for (const group of groups.values()) {
		if (group.filter((a) => a.textLen >= 200).length < 2) continue;
		const first = group[0].start;
		const lastEnd = group[group.length - 1].end;
		if (mains.some((mn) => mn.start <= first && lastEnd <= mn.end)) continue;
		const largest = group.reduce((max, a) => Math.max(max, a.textLen), 0);
		if (globalLargest > largest) continue;
		const textLen = group.reduce((sum, a) => sum + a.textLen, 0);
		if (largest >= 0.4 * textLen && !group.some((a) => POST_LIKE_RE.test(html.slice(a.start, a.innerStart)))) continue;
		if (!best || textLen > best.textLen) best = { html: group.map((a) => a.inner).join("\n"), textLen };
	}
	return best;
}

function largestArticleOrMain(cleaned) {
	const measure = (p) => ({ ...p, inner: cleaned.slice(p.innerStart, p.innerEnd), textLen: stripTags(cleaned.slice(p.innerStart, p.innerEnd)).length });
	const articles = outerElements(cleaned, "article").map(measure);
	const mains = outerElements(cleaned, "main").map(measure);
	const candidates = [...articles, ...mains].filter((c) => c.textLen >= 200).map((c) => ({ html: c.inner, textLen: c.textLen }));
	const thread = siblingArticleThread(cleaned, articles, mains);
	if (thread) candidates.push(thread);
	candidates.sort((a, b) => b.textLen - a.textLen);
	return candidates[0]?.html ?? null;
}

function stripLooseChrome(html) {
	return replaceElements(html, "nav|footer|header|aside", () => "");
}

/** The v0.4.0 selection, kept as the safety-net baseline. */
function pickPrimaryContainerConservative(body) {
	const cleaned = stripNoiseElements(body, { linkDenseNav: false });
	return largestArticleOrMain(cleaned) ?? stripLooseChrome(cleaned);
}

/** Below this share of the conservative result (and under SAFETY_MIN_CHARS) the new denoise is assumed wrong. */
const SAFETY_RATIO = 0.25;
const SAFETY_MIN_CHARS = 600;

function pickPrimaryContainer(html) {
	const body = preparedBody(html);
	const cleaned = stripNoiseElements(body);
	let picked = largestArticleOrMain(cleaned);
	// A link-dense <main>/<article> (a portal page wrapping everything) is no better than no container at all.
	if (picked && linkStats(picked).linkText / Math.max(1, stripTags(picked).length) > 0.5) picked = null;
	if (!picked) picked = pickByTextDensity(cleaned) ?? stripLooseChrome(cleaned);

	const pickedLen = stripTags(picked).length;
	// The safety net can only trigger below SAFETY_MIN_CHARS: skip the second (conservative) pass otherwise.
	if (pickedLen >= SAFETY_MIN_CHARS) return picked;
	const baseline = pickPrimaryContainerConservative(body);
	const baselineLen = stripTags(baseline).length;
	if (pickedLen < SAFETY_RATIO * baselineLen) return baseline;
	return picked;
}

// ---------------------------------------------------------------------------
// Markdown conversion
// ---------------------------------------------------------------------------

const PRE_BR_RE = new RegExp(`<br(?=[\\s/>])${ATTRS}>(?:[ \\t]*\\n)?`, "gi");
const PRE_LINE_END_RE = new RegExp(`</(?:div|p|li|tr)(?=[\\s>])[^<>]*>`, "gi");

/**
 * Text of a <pre> block. Line-per-element renderers (Docusaurus/Prism `<div class="token-line">…<br></div>`, no
 * real newlines) get their line breaks back; blocks that already have newlines don't gain blank lines.
 */
function preText(inner) {
	const text = inner
		.replace(/\r\n?/g, "\n")
		.replace(PRE_BR_RE, "\n")
		.replace(PRE_LINE_END_RE, "\uE003")
		.replace(ANY_TAG_RE, "")
		// A line-end marker right after a newline / at the start, or right before one, adds nothing.
		.replace(/\uE003(?:[ \t]*\uE003)*/g, "\uE003")
		.replace(/(^|\n)\uE003/g, "$1")
		.replace(/\uE003(?=[ \t]*(?:\n|$))/g, "")
		.replace(/\uE003/g, "\n");
	return decodeHtmlEntities(text).trim();
}

const LI_RE = new RegExp(`<li(?=[\\s/>])${ATTRS}>([\\s\\S]*?)(?:</li(?=[\\s>])[^<>]*>|(?=<li(?=[\\s/>])|</[uo]l(?=[\\s>])))`, "gi");
const BR_RE = new RegExp(`<br(?=[\\s/>])${ATTRS}>`, "gi");
const LINE_BLOCK_RE = new RegExp(`<(?:tr|dt|dd)(?=[\\s/>])${ATTRS}>`, "gi");
const PARA_BLOCK_RE = new RegExp(
	`</?(?:p|div|section|article|main|aside|nav|header|footer|figure|figcaption|table|blockquote|h[1-6]|ul|ol|dl|hr|tr|dt|dd|details|summary|address|center)(?=[\\s/>])${ATTRS}>`,
	"gi",
);
/** A table cell runs to the next cell/row/table tag (end tags are optional); its blocks stay on the row's line. */
const CELL_RE = new RegExp(
	`<(?:td|th)(?=[\\s/>])${ATTRS}>([\\s\\S]*?)(?=</?(?:td|th|tr|table|thead|tbody|tfoot)(?=[\\s/>])|$)`,
	"gi",
);

/** Cells up to this much text are data cells (kept on the row's line); longer ones are layout cells: own paragraphs, no `|`. */
const CELL_FLAT_MAX_TEXT = 300;

export function htmlToMarkdown(html, url) {
	const raw = String(html || "");
	// Strip comments and raw-text elements (<script>, <style>, …) once up front so commented-out <title>/<meta>/<base>
	// tags or script string literals cannot hijack title extraction or relative link resolution.
	const stripped = stripCommentsAndRawText(raw);
	const title = extractTitle(stripped, url);
	const baseUrl = documentBaseUrl(stripped, url);
	// Entities are decoded exactly once, at the end. Every step below works on still-escaped text, so `&lt;T&gt;`
	// in a heading, link or inline code can't turn into a `<T>` tag that the final tag strip would delete, and
	// `&amp;lt;` stays the literal text `&lt;`. Code blocks are decoded on their own and parked behind
	// private-use placeholders (stripped from the input first, so page text can't collide with them).
	let chunk = pickPrimaryContainer(stripped)
		.replace(/[\uE000-\uE003]/g, "")
		.replace(/&#(?:[xX]0*[eE]00[0-3]|0*5734[4-7]);/g, "");

	// Preserve fenced code blocks before collapsing inline whitespace.
	const codeBlocks = [];
	chunk = replaceElements(chunk, "pre", (inner) => {
		const code = preText(inner);
		if (!code) {
			codeBlocks.push("");
		} else {
			const runs = code.match(/`+/g);
			const fence = "`".repeat(Math.max(3, ...(runs ? runs.map((r) => r.length + 1) : [3])));
			codeBlocks.push(`\n\n${fence}\n${code}\n${fence}\n\n`);
		}
		return `\uE000${codeBlocks.length - 1}\uE001`;
	});

	// Inline code (still escaped; decoded by the final pass)
	chunk = replaceElements(chunk, "code", (inner) => {
		const code = stripTagsKeepEntities(inner).replace(/`/g, "'");
		return code ? `\`${code}\`` : "";
	});

	// Links: the href is decoded once to resolve it, then re-escaped so the final decode restores it exactly.
	chunk = replaceElements(chunk, "a", (inner, attrs) => {
		const href = attrValue(attrs, "href");
		if (href == null) return null;
		const label = stripTagsKeepEntities(inner);
		if (!label) return "";
		const abs = resolveHref(href, baseUrl);
		if (!abs || decodeHtmlEntities(label) === abs) return label;
		return `[${label}](${escapeForFinalDecode(abs)})`;
	});

	// Headings
	chunk = replaceElements(chunk, "h[1-6]", (inner, _attrs, name) => {
		const text = stripTagsKeepEntities(inner);
		return text ? `\n\n${"#".repeat(Number(name[1]))} ${text}\n\n` : "\n\n";
	});

	// Lists (an item ends at the next <li>, its </li>, or the end of its list), blockquotes, block boundaries,
	// line breaks, table cells; inline tags (span, em, b, small…) are dropped without a break.
	chunk = chunk.replace(LI_RE, (_, inner) => {
		const text = stripTagsKeepEntities(inner);
		return text ? `\n- ${text}` : "";
	});
	chunk = replaceElements(chunk, "blockquote", (inner) => {
		const text = stripTagsKeepEntities(inner);
		return text ? `\n\n> ${text}\n\n` : "";
	});
	chunk = chunk
		.replace(CELL_RE, (_, inner) =>
			stripTagsKeepEntities(inner).length <= CELL_FLAT_MAX_TEXT ? ` | ${inner.replace(BR_RE, " ").replace(PARA_BLOCK_RE, " ")}` : `\n\n${inner}\n\n`,
		)
		.replace(BR_RE, "\n")
		.replace(LINE_BLOCK_RE, "\n")
		.replace(PARA_BLOCK_RE, "\n\n")
		.replace(ANY_TAG_RE, "");

	// Collapse runs first: `[ \t]+\n` on a long run of blanks without a newline would be quadratic.
	// Zero-width spaces/BOMs (Docusaurus heading anchors `​`) are invisible noise outside code blocks.
	let text = decodeHtmlEntities(chunk)
		.replace(/[\u200B\uFEFF]/g, "")
		.replace(/\r\n?/g, "\n")
		.replace(/[ \t]{2,}/g, " ")
		.replace(/[ \t]+\n/g, "\n")
		.replace(/\n[ \t]+/g, "\n")
		.replace(/\n{3,}/g, "\n\n")
		.trim();

	// Function replacement: code may contain `$&`, `$'`, `$$`, which a string replacement would expand.
	text = text.replace(/\uE000(\d+)\uE001/g, (_, i) => codeBlocks[Number(i)] ?? "");

	return {
		title,
		content: text.replace(/\n{3,}/g, "\n\n").trim(),
	};
}

const CHALLENGE_TITLE_RE =
	/^\s*(?:(?:just a moment|attention required|access denied|verify you are human|checking your browser|one more step|ddos-guard)\b|security verification(?:\s*(?:$|[|\-—:·]))|安全验证|访问受限|人机验证|请稍候)/i;
const CHALLENGE_BODY_RE =
	/performing security verification|cloudflare ray id|verifying you are human|checking if the site connection is secure|checking your browser before accessing|enable javascript and cookies to continue|please enable javascript and cookies|cdn-cgi\/challenge-platform|_cf_chl_opt|cf-browser-verification|ddos protection by|ddos-guard|slide\s+to\s+complete\s+the\s+puzzle|slide\s+to\s+verify|slide\s+right\s+to\s+(?:complete|verify)|drag\s+the\s+slider|complete\s+the\s+security\s+(?:check|verification)|captcha\s+verification|请完成安全验证|拖动滑块|向右滑动|环境异常|访问过于频繁|当前访问疑似黑客攻击/i;

/**
 * Bot-check / challenge page (Cloudflare, DDoS-Guard, slider captchas), judged only by challenge markers:
 * a short legitimate page is NOT a challenge. Challenge pages are short, so long documents that merely quote
 * one of these phrases (an article about Cloudflare) are never flagged.
 */
export function looksLikeChallengePage(title, content) {
	const raw = String(content || "").slice(0, 200_000);
	const visible = replaceElements(raw, "script|style|noscript", () => " ")
		.replace(ANY_TAG_RE, " ")
		.replace(/\s+/g, " ")
		.trim();
	if (CHALLENGE_TITLE_RE.test(String(title || "")) && visible.length < 1500) return true;
	return visible.length < 2500 && (CHALLENGE_BODY_RE.test(raw) || CHALLENGE_BODY_RE.test(visible));
}

export function isBlockedOrThinContent(title, content) {
	const t = String(title || "").toLowerCase();
	const c = String(content || "").trim();
	if (c.length < 120) return true;
	if (looksLikeChallengePage(title, content)) return true;
	if (
		/just a moment|attention required|access denied|verify you are human|checking your browser|enable javascript|安全验证|访问受限|人机验证/i.test(t) &&
		c.length < 1500
	) {
		return true;
	}
	if (
		/performing security verification|cloudflare ray id|please enable javascript and cookies|javascript is not available|\b(?:log|sign) in to x(?![\w-])|don't miss what's happening|请完成安全验证|拖动滑块|环境异常|访问过于频繁|请开启\s*javascript/i.test(c) &&
		c.length < 2000
	) {
		return true;
	}
	return false;
}

export function decodeDdgUrl(rawHref) {
	try {
		const link = new URL(decodeHtmlEntities(rawHref), "https://html.duckduckgo.com/html/");
		const target = link.searchParams.get("uddg") || link.href;
		const parsed = new URL(target);
		return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.href : null;
	} catch {
		return null;
	}
}

export function parseDdgHtml(html) {
	const hits = [];
	const src = String(html || "");
	const openRe = /<div[^>]+class="([^"]*\bresult\b[^"]*)"[^>]*>/gi;
	const matches = [...src.matchAll(openRe)];

	for (let i = 0; i < matches.length; i++) {
		const m = matches[i];
		const cls = m[1] || "";
		if (/\bresult--ad\b/i.test(cls)) continue;
		const start = m.index + m[0].length;
		const end = i + 1 < matches.length ? matches[i + 1].index : src.length;
		const block = src.slice(start, end);

		const linkMatch = block.match(/<a[^>]+class="[^"]*\bresult__a\b[^"]*"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i)
			|| block.match(/<a[^>]+href="([^"]+)"[^>]+class="[^"]*\bresult__a\b[^"]*"[^>]*>([\s\S]*?)<\/a>/i);
		if (!linkMatch) continue;
		const url = decodeDdgUrl(linkMatch[1]);
		const title = stripTags(linkMatch[2]);
		if (!url || !title) continue;
		const snipMatch = block.match(/<(?:a|div)[^>]+class="[^"]*\bresult__snippet\b[^"]*"[^>]*>([\s\S]*?)<\/(?:a|div)>/i);
		const snippet = snipMatch ? stripTags(snipMatch[1]) : "";
		hits.push({ title, url, snippet, publishedAt: "", sources: ["ddg"] });
	}
	return hits;
}
