// @ts-check
// me.matias.freshrss — shared helpers, loaded by plugin.js with require('freshrss-shared.js').
//
// Everything declared at the top level here becomes a global [API.md § require]. The file runs
// in JavaScriptCore with Tapestry's globals only: no DOM, no Node, no URL class, no BigInt.
//
// Sections:
//   1. Constants
//   2. Errors
//   3. URL helpers (normalizeBase, resolveUrl, stripTracking, fixIcon)
//   4. Id math (hexIdToDecimal, cmpDec, fnv1a8, decimal window helpers)
//   5. Text and HTML helpers (unescapeCompat, unescapeExtended, decodeEntities, absolutize,
//      parseTag, safeUrl, sanitizeHtml, sanitizeIframes, thumbnailsFrom, mediaKind)
//   6. Config and storage (readConfig, parseState, prune, flags)
//   7. API client (login, ensureAuth, apiFetch, actionToken, editTag, idList, idProbe,
//      contentsByIds, loadSubscriptions)
//   8. Mapping (itemUri, mapItem, mapGroup, annotationsFor, setStarred, setRead)
//   9. Sync helpers (computeNeed, groupByUri, updateStoredFlags, refreshItem)

// =============================================================================================
// 1. Constants (declared with `var` so a test harness can read them off the global object)
// =============================================================================================

var STATE_READ = "user/-/state/com.google/read";
var STATE_STARRED = "user/-/state/com.google/starred";
var READING_LIST = "user/-/state/com.google/reading-list";
var LABEL_PREFIX = "user/-/label/";
var ITEM_ID_PREFIX = "tag:google.com,2005:reader/item/";

/** Ids per `stream/items/contents` POST. */
var PAGE = 50;
/** Ids per contents POST when a full page timed out. */
var RETRY_PAGE = 10;
/** Newest window ids tracked per load; also the cap on non-"x" state entries. */
var MAX_ITEMS = 500;
/** `n` for `stream/items/ids`. */
var IDS_PAGE = 1000;
/** Hard stop when paging an id probe. */
var IDS_MAX = 5000;
/** Most "x" (gone) ids kept in state. */
var MAX_GONE = 200;
/** Keep the serialised state under this length (the store's cap is 100,000 chars). */
var STATE_MAX_CHARS = 90000;
/** Future-dated posts are clamped to the crawl time when they are this far ahead of it. */
var FUTURE_SLACK_MS = 10 * 60 * 1000;
/** Most media attachments per item. */
var MAX_MEDIA = 4;

var SHOW_ALL = "Unread and Read";
var SHOW_UNREAD = "Unread Only";
var SHOW_STARRED = "Starred Only";

var FORM_CONTENT_TYPE = "application/x-www-form-urlencoded";

/** When true, auth failures do not call raiseCondition (set while verify() runs). */
var quietConditions = false;

// =============================================================================================
// 2. Errors
// =============================================================================================

/**
 * An Error carrying a machine-readable `code` (branch on the code, never on the message).
 * Codes: "credentials-missing", "credentials", "api-disabled", "not-found", "login",
 * "auth-refused", "proxy", "network", "http", "parse", "redirect", "label", "action".
 * @param {string} message
 * @param {string} code
 * @param {number} [status]
 * @returns {Error & { code: string, status?: number }}
 */
function freshError(message, code, status) {
	const error = /** @type {Error & { code: string, status?: number }} */ (new Error(message));
	error.code = code;
	if (status !== undefined) {
		error.status = status;
	}
	return error;
}

/**
 * @param {unknown} error
 * @returns {string}
 */
function errorCode(error) {
	const code = error && typeof error === "object" ? /** @type {{ code?: unknown }} */ (error).code : undefined;
	return typeof code === "string" ? code : "";
}

/** @param {string} apiBase */
function notFoundError(apiBase) {
	return freshError(`No FreshRSS API found at ${apiBase}. Check the server address.`, "not-found");
}

function apiDisabledError() {
	return freshError("FreshRSS API access is disabled. An administrator must enable it under Administration › Authentication.", "api-disabled", 503);
}

/**
 * Sends one request and resolves on any HTTP status. Transport failures become
 * "Couldn't reach FreshRSS: …" (code "network"); option mistakes (TypeError) pass through.
 * @param {string} url
 * @param {TapestryFetchOptions} options
 * @returns {Promise<TapestryResponse>}
 */
async function send(url, options) {
	try {
		return await fetch(url, options).response();
	}
	catch (error) {
		// Branch on `name`, not instanceof: errors may come from another realm (the host bridge).
		const e = /** @type {{ name?: unknown, message?: unknown }} */ (error && typeof error === "object" ? error : {});
		if (e.name === "TypeError") {
			throw error;
		}
		const message = typeof e.message === "string" ? e.message : String(error);
		throw freshError(`Couldn't reach FreshRSS: ${message}`, "network");
	}
}

// =============================================================================================
// 3. URL helpers
// =============================================================================================

/**
 * Splits an absolute URL into parts, or returns null.
 * @param {string} url
 * @returns {{ scheme: string, host: string, path: string, query: string, fragment: string } | null}
 */
function parseUrl(url) {
	const m = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\/([^/?#]*)([^?#]*)(\?[^#]*)?(#[\s\S]*)?$/.exec(String(url).trim());
	if (!m) {
		return null;
	}
	return { scheme: m[1].toLowerCase(), host: m[2].toLowerCase(), path: m[3], query: m[4] || "", fragment: m[5] || "" };
}

/**
 * Lower-case host (with port) of an absolute URL, or "".
 * @param {string} url
 */
function hostOf(url) {
	const p = parseUrl(url);
	return p ? p.host : "";
}

/**
 * PLAN §6.1: turns whatever the user entered into the FreshRSS web root (`webBase`), with no
 * trailing slash. `apiBase` is then `webBase + "/api/greader.php"`.
 * @param {string} input
 * @returns {string}
 */
function normalizeBase(input) {
	let s = String(input == null ? "" : input).trim();
	s = s.replace(/#[\s\S]*$/, "").replace(/\?[\s\S]*$/, "").trim();
	s = s.replace(/\/+$/, "");
	if (/\/api\/greader\.php$/i.test(s)) {
		s = s.replace(/\/api\/greader\.php$/i, "");
	}
	else if (/\/api$/i.test(s)) {
		s = s.replace(/\/api$/i, "");
	}
	s = s.replace(/\/+$/, "");
	if (/\/i$/.test(s)) {
		s = s.replace(/\/i$/, "");
	}
	return s.replace(/\/+$/, "");
}

/**
 * Removes "." and ".." segments from a URL path (RFC 3986 §5.2.4, simplified).
 * @param {string} path
 */
function removeDotSegments(path) {
	const input = path.split("/");
	/** @type {string[]} */
	const out = [];
	for (let i = 0; i < input.length; i++) {
		const seg = input[i];
		if (seg === ".") {
			if (i === input.length - 1) out.push("");
			continue;
		}
		if (seg === "..") {
			if (out.length > 1) out.pop();
			if (i === input.length - 1) out.push("");
			continue;
		}
		out.push(seg);
	}
	let result = out.join("/");
	if (path.startsWith("/") && !result.startsWith("/")) {
		result = "/" + result;
	}
	return result;
}

/**
 * Resolves `ref` against an absolute `base` URL. Returns `ref` unchanged when it is already
 * absolute or when `base` is not an absolute URL.
 * @param {string} ref
 * @param {string} base
 */
function resolveUrl(ref, base) {
	const r = String(ref).trim();
	if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(r)) {
		return r;
	}
	const b = parseUrl(base);
	if (!b) {
		return r;
	}
	const origin = `${b.scheme}://${b.host}`;
	if (r.startsWith("//")) {
		return `${b.scheme}:${r}`;
	}
	if (r === "") {
		return origin + (b.path || "/") + b.query;
	}
	if (r.startsWith("#")) {
		return origin + (b.path || "/") + b.query + r;
	}
	if (r.startsWith("?")) {
		return origin + (b.path || "/") + r;
	}
	const m = /^([^?#]*)([\s\S]*)$/.exec(r);
	const refPath = m ? m[1] : r;
	const rest = m ? m[2] : "";
	let path;
	if (refPath.startsWith("/")) {
		path = refPath;
	}
	else {
		const basePath = b.path || "/";
		path = basePath.slice(0, basePath.lastIndexOf("/") + 1) + refPath;
	}
	return origin + removeDotSegments(path) + rest;
}

/**
 * PLAN §8.2: strips `utm_*`, `fbclid`, `gclid` and `mc_eid` query parameters from an http(s)
 * URL, keeping every other parameter in order and keeping the fragment.
 * @param {string} url
 */
function stripTracking(url) {
	const s = String(url);
	if (!/^https?:\/\//i.test(s)) {
		return s;
	}
	const m = /^([^?#]*)(?:\?([^#]*))?(#[\s\S]*)?$/.exec(s);
	if (!m || m[2] === undefined) {
		return s;
	}
	const kept = m[2].split("&").filter((pair) => {
		if (pair === "") return false;
		const key = pair.split("=")[0].toLowerCase();
		return !(key.startsWith("utm_") || key === "fbclid" || key === "gclid" || key === "mc_eid");
	});
	return m[1] + (kept.length ? "?" + kept.join("&") : "") + (m[3] || "");
}

/**
 * Reads one query parameter (raw, not decoded) from a URL.
 * @param {string} url
 * @param {string} name
 * @returns {string | null}
 */
function queryParam(url, name) {
	const m = /\?([^#]*)/.exec(url);
	if (!m) return null;
	for (const pair of m[1].split("&")) {
		const eq = pair.indexOf("=");
		const key = eq < 0 ? pair : pair.slice(0, eq);
		if (key === name) return eq < 0 ? "" : pair.slice(eq + 1);
	}
	return null;
}

/**
 * PLAN §7.5: makes a subscription's `iconUrl` usable. Relative URLs are resolved against the
 * web root; a URL on a different host (FreshRSS `base_url` misconfigured) is rebuilt as
 * `webBase/f.php?h=…[&t=…]`.
 * @param {string | null | undefined} url
 * @param {string} webBase
 */
function fixIcon(url, webBase) {
	if (!url) return "";
	const abs = resolveUrl(url, webBase + "/");
	const webHost = hostOf(webBase);
	if (webHost && hostOf(abs) && hostOf(abs) !== webHost) {
		const h = queryParam(abs, "h");
		if (h) {
			const t = queryParam(abs, "t");
			return `${webBase}/f.php?h=${h}` + (t ? `&t=${t}` : "");
		}
	}
	return abs;
}

// =============================================================================================
// 4. Id math (no BigInt: entry ids are 64-bit µs timestamps, larger than 2^53)
// =============================================================================================

/**
 * Converts a GReader item id — the long form `tag:google.com,2005:reader/item/<hex>` or the bare
 * hex — to its decimal string. A string that is already all digits without a leading zero is
 * returned unchanged (FreshRSS's own rule for telling decimal from hex ids).
 * @param {string} id
 * @returns {string}
 */
function hexIdToDecimal(id) {
	const s = String(id).trim();
	if (/^[1-9][0-9]*$/.test(s)) {
		return s;	// already decimal (FreshRSS: all digits, no leading zero)
	}
	const hex = s.slice(s.lastIndexOf("/") + 1);
	if (!/^[0-9a-fA-F]+$/.test(hex)) {
		return "0";
	}
	// Little-endian base-1e7 limbs; x * 16 + 15 stays far below 2^53.
	/** @type {number[]} */
	const limbs = [0];
	for (let i = 0; i < hex.length; i++) {
		let carry = parseInt(hex[i], 16);
		for (let j = 0; j < limbs.length; j++) {
			const x = limbs[j] * 16 + carry;
			limbs[j] = x % 10000000;
			carry = Math.floor(x / 10000000);
		}
		while (carry > 0) {
			limbs.push(carry % 10000000);
			carry = Math.floor(carry / 10000000);
		}
	}
	let out = String(limbs[limbs.length - 1]);
	for (let j = limbs.length - 2; j >= 0; j--) {
		out += String(limbs[j]).padStart(7, "0");
	}
	return out;
}

/**
 * Compares two non-negative decimal strings numerically: -1, 0 or 1.
 * @param {string} a
 * @param {string} b
 * @returns {-1 | 0 | 1}
 */
function cmpDec(a, b) {
	const x = String(a).replace(/^0+(?=\d)/, "");
	const y = String(b).replace(/^0+(?=\d)/, "");
	if (x.length !== y.length) return x.length < y.length ? -1 : 1;
	if (x === y) return 0;
	return x < y ? -1 : 1;
}

/**
 * Sorts decimal id strings, newest (largest) first. Returns a new array.
 * @param {Iterable<string>} ids
 */
function sortDesc(ids) {
	return Array.from(ids).sort((a, b) => cmpDec(b, a));
}

/**
 * Integer division of a decimal string by 10^digits (e.g. µs id → seconds with digits = 6).
 * @param {string} dec
 * @param {number} digits
 */
function decShift(dec, digits) {
	const s = String(dec).replace(/^0+(?=\d)/, "");
	return s.length > digits ? s.slice(0, s.length - digits) : "0";
}

/**
 * 32-bit FNV-1a over the string's UTF-16 code units, as 8 lower-case hex chars.
 * @param {string} text
 */
function fnv1a8(text) {
	let h = 0x811c9dc5;
	const s = String(text);
	for (let i = 0; i < s.length; i++) {
		h ^= s.charCodeAt(i);
		h = Math.imul(h, 0x01000193) >>> 0;
	}
	return (h >>> 0).toString(16).padStart(8, "0");
}

/**
 * Splits `metadata.ids` back into item ids. The long ids themselves contain a comma
 * (`tag:google.com,2005:reader/item/<hex>`), so the list is parsed by pattern, not by ",".
 * Decimal or bare-hex ids (no "tag:" prefix) are split on commas.
 * @param {string | null | undefined} list
 * @returns {string[]}
 */
function splitIds(list) {
	const s = String(list == null ? "" : list);
	const longIds = s.match(/tag:google\.com,2005:reader\/item\/[0-9a-fA-F]+/g);
	const rest = s.replace(/tag:google\.com,2005:reader\/item\/[0-9a-fA-F]+/g, ",");
	/** @type {string[]} */
	const out = longIds ? longIds.slice() : [];
	for (const part of rest.split(",")) {
		const t = part.trim();
		if (t !== "") out.push(t);
	}
	return out;
}

// =============================================================================================
// 5. Text and HTML helpers
// =============================================================================================

/** @type {Record<string, string>} */
var NAMED_ENTITIES = {
	amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'", nbsp: " ",
	hellip: "…", mdash: "—", ndash: "–",
	lsquo: "‘", rsquo: "’", ldquo: "“", rdquo: "”",
};

/**
 * Decodes the basic named entities and numeric (`&#NNN;`, `&#xHH;`) references.
 * @param {string} text
 */
function decodeEntities(text) {
	return String(text).replace(/&(#[xX][0-9a-fA-F]{1,6}|#[0-9]{1,7}|[a-zA-Z]{2,8});/g, (whole, ref) => {
		if (ref[0] === "#") {
			const code = ref[1] === "x" || ref[1] === "X" ? parseInt(ref.slice(2), 16) : parseInt(ref.slice(1), 10);
			if (!isFinite(code) || code <= 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) {
				return whole;
			}
			return String.fromCodePoint(code);
		}
		const named = NAMED_ENTITIES[ref];
		return named === undefined ? whole : named;
	});
}

/**
 * Escapes text for HTML content or a double-quoted attribute.
 * @param {string} text
 */
function escapeHtml(text) {
	return String(text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/**
 * Reverses FreshRSS's basic `escapeToUnicodeAlternative` (lib_rss.php): fullwidth ＆＜＞ → &<>.
 * Used for item titles and bylines.
 * @param {string} text
 */
function unescapeCompat(text) {
	return String(text).replace(/＆/g, "&").replace(/＜/g, "<").replace(/＞/g, ">");
}

/**
 * Reverses the extended set too (feed names): ＂＾？＼／，； as well as ＆＜＞. The ’ mapping is
 * not reversed, because ’ is also a real apostrophe.
 * @param {string} text
 */
function unescapeExtended(text) {
	return unescapeCompat(text)
		.replace(/＂/g, "\"").replace(/＾/g, "^").replace(/？/g, "?")
		.replace(/＼/g, "\\").replace(/／/g, "/").replace(/，/g, ",").replace(/；/g, ";");
}

/**
 * Cleans a title or name for display: compat unescape, entity decode, whitespace collapse.
 * @param {string | null | undefined} text
 * @param {boolean} [extended]
 */
function cleanText(text, extended) {
	if (text == null) return "";
	const s = extended ? unescapeExtended(String(text)) : unescapeCompat(String(text));
	return decodeEntities(s).replace(/\s+/g, " ").trim();
}

/**
 * PLAN §8.5 step 2: makes relative `src`/`href` attribute values absolute against `base`.
 * Values starting with a scheme (incl. data:/mailto:), `//` or `#` are left alone.
 * @param {string} html
 * @param {string} base
 */
function absolutize(html, base) {
	if (!base || !/^https?:\/\//i.test(base)) {
		return html;
	}
	return String(html).replace(/(\s(?:src|href)\s*=\s*)(?:"([^"]*)"|'([^']*)')/gi, (whole, prefix, dq, sq) => {
		const raw = dq !== undefined ? dq : sq;
		const value = raw.trim();
		if (value === "" || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(value) || value.startsWith("//") || value.startsWith("#")) {
			return whole;
		}
		const resolved = resolveUrl(decodeEntities(value), base);
		return `${prefix}"${escapeHtml(resolved)}"`;
	});
}

/**
 * Reads one attribute from the inside of a tag.
 * @param {string} attrs
 * @param {string} name
 * @returns {string | null}
 */
function attrValue(attrs, name) {
	const re = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, "i");
	const m = re.exec(attrs);
	if (!m) return null;
	return m[1] !== undefined ? m[1] : m[2] !== undefined ? m[2] : m[3];
}

/**
 * Attributes allowed on every element (besides `data-*` and `aria-*`). `class` is kept for
 * FreshRSS's own enclosure figures, which `hidden_tag_classes` hides in the preview.
 */
var HTML_GLOBAL_ATTRS = ["class", "dir", "hidden", "lang", "role", "title"];

/**
 * PLAN §8.5 step 4: the element allowlist, mirroring FreshRSS's SimplePieCustom list minus SVG,
 * MathML, forms and anything that can load a document or script. Unlisted elements are dropped
 * and their content kept, except HTML_DROP_WITH_CONTENT.
 * @type {Record<string, string[]>}
 */
var HTML_ALLOWED = {
	a: ["href", "hreflang", "type", "download"], abbr: [], acronym: [], address: [], article: [], aside: [],
	audio: ["src", "controls", "controlslist", "loop", "muted", "preload"],
	b: [], bdi: [], bdo: [], big: [], blockquote: ["cite"], br: ["clear"], caption: ["align"], center: [],
	cite: [], code: [], col: ["span", "align", "valign", "width"], colgroup: ["span", "align", "valign", "width"],
	data: ["value"], dd: [], del: ["cite", "datetime"], details: ["open"], dfn: [], dir: [], div: ["align"],
	dl: [], dt: [], em: [], figcaption: [], figure: [], footer: [],
	h1: [], h2: [], h3: [], h4: [], h5: [], h6: [], header: [], hgroup: [],
	hr: ["align", "noshade", "size", "width"], i: [],
	img: ["src", "alt", "width", "height", "align", "border", "hspace", "vspace", "longdesc", "loading"],
	ins: ["cite", "datetime"], kbd: [], li: ["value", "type"], main: [], mark: [], menu: [],
	meter: ["value", "min", "max", "low", "high", "optimum"], nav: [], nobr: [],
	ol: ["reversed", "start", "type"], p: ["align"], picture: [], pre: ["width", "wrap"],
	progress: ["max", "value"], q: ["cite"], rb: [], rp: [], rt: [], rtc: [], ruby: [], s: [], samp: [],
	section: [], small: [], source: ["type", "src", "media", "height", "width"], span: [], strike: [],
	strong: [], sub: [], summary: [], sup: [],
	table: ["align", "border", "cellpadding", "cellspacing", "rules", "summary", "width"],
	tbody: ["align", "valign"], td: ["colspan", "headers", "rowspan", "abbr", "align", "height", "scope", "valign", "width"],
	tfoot: ["align", "valign"], th: ["abbr", "colspan", "rowspan", "scope", "align", "height", "valign", "width"],
	thead: ["align", "valign"], time: ["datetime"], tr: ["align", "valign"],
	track: ["default", "kind", "srclang", "label", "src"], tt: [], u: [], ul: ["type"], var: [],
	video: ["src", "poster", "controls", "controlslist", "height", "loop", "muted", "playsinline", "preload", "width"],
	wbr: [],
};

/** Elements removed together with everything inside them. */
var HTML_DROP_WITH_CONTENT = ["script", "style", "template", "svg", "math", "object", "embed", "applet", "frame", "frameset", "head", "title", "noembed", "xmp", "plaintext"];

/** Elements whose content the browser reads as raw text, so their end tag is searched literally. */
var HTML_RAW_TEXT = ["script", "style", "template", "title", "noembed", "xmp", "plaintext", "iframe"];

var HTML_VOID = ["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "source", "track", "wbr"];

/** Attributes that carry a URL, and which schemes each accepts. */
var URL_ATTRS = { href: "link", src: "media", poster: "media", cite: "web", longdesc: "web" };

var IFRAME_SANDBOX = "allow-scripts allow-same-origin";

/**
 * One tag starting at `s[i] === "<"`, tokenised like a browser does: quoted attribute values
 * may contain `>`, and `/` separates attributes. Returns null when the tag is not closed
 * before the end of the input (a browser drops such a tag).
 * @param {string} s
 * @param {number} i
 * @returns {{ name: string, attrs: Array<[string, string | null]>, end: number, closing: boolean } | null}
 */
function parseTag(s, i) {
	const len = s.length;
	let j = i + 1;
	const closing = s[j] === "/";
	if (closing) j++;
	const nameStart = j;
	while (j < len && !/[\t\n\f\r />]/.test(s[j])) j++;
	const name = s.slice(nameStart, j).toLowerCase();
	/** @type {Array<[string, string | null]>} */
	const attrs = [];
	while (j < len) {
		const c = s[j];
		if (c === ">") return { name, attrs, end: j + 1, closing };
		if (/[\t\n\f\r /]/.test(c)) { j++; continue; }
		const attrStart = j++;
		while (j < len && !/[\t\n\f\r />=]/.test(s[j])) j++;
		const attrName = s.slice(attrStart, j).toLowerCase();
		while (j < len && /[\t\n\f\r ]/.test(s[j])) j++;
		/** @type {string | null} */
		let value = null;
		if (s[j] === "=") {
			j++;
			while (j < len && /[\t\n\f\r ]/.test(s[j])) j++;
			const q = s[j];
			if (q === "\"" || q === "'") {
				const close = s.indexOf(q, j + 1);
				if (close < 0) return null;
				value = s.slice(j + 1, close);
				j = close + 1;
			}
			else {
				const valueStart = j;
				while (j < len && !/[\t\n\f\r >]/.test(s[j])) j++;
				value = s.slice(valueStart, j);
			}
		}
		attrs.push([attrName, value]);
	}
	return null;
}

/**
 * Index just past the end tag `</name …>` at or after `from`, or -1 when there is none.
 * @param {string} s
 * @param {string} lower `s.toLowerCase()`
 * @param {number} from
 * @param {string} name
 */
function skipPastEndTag(s, lower, from, name) {
	let k = from;
	for (;;) {
		k = lower.indexOf("</" + name, k);
		if (k < 0) return -1;
		const after = lower[k + 2 + name.length];
		if (after === undefined || /[\t\n\f\r />]/.test(after)) {
			const tag = parseTag(s, k);
			return tag ? tag.end : -1;
		}
		k += 2 + name.length;
	}
}

/**
 * A URL attribute value as the browser will see it, or null when its scheme is not allowed.
 * Entities are decoded and control characters removed before the scheme is judged, whether
 * or not there is a base. Relative URLs are resolved against `base` when it is http(s).
 * @param {string} raw
 * @param {"link" | "media" | "web" | "frame"} kind
 * @param {string} base
 * @param {string} [tagName]
 * @returns {string | null}
 */
function safeUrl(raw, kind, base, tagName) {
	// Browsers trim leading/trailing C0 controls and spaces and drop tab/CR/LF anywhere.
	const value = decodeEntities(raw).replace(/^[\u0000- ]+|[\u0000- ]+$/g, "").replace(/[\t\n\r]/g, "");
	const probe = value.replace(/[\u0000- \u007f-\u009f]/g, "");
	const m = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(probe);
	if (m) {
		const scheme = m[1].toLowerCase();
		if (scheme === "http" || scheme === "https") return value;
		if (kind === "link" && (scheme === "mailto" || scheme === "ftp")) return value;
		if (kind === "media" && scheme === "data" && (tagName === "img" || tagName === "source" || tagName === "video") && /^data:image\//i.test(probe)) return value;
		return null;
	}
	if (/^[^/?#]*:/.test(probe)) return null;	// something scheme-like the regex above did not accept
	if (base && /^https?:\/\//i.test(base) && !value.startsWith("#")) {
		return resolveUrl(value, base);
	}
	return value;
}

/**
 * Rebuilds an http(s) iframe from a fixed attribute set with a forced sandbox (R22). A relative
 * src is resolved first; another scheme becomes a plain link; no src or a script/data src
 * removes it.
 * @param {Array<[string, string | null]>} attrs
 * @param {string} base
 */
function rebuildIframe(attrs, base) {
	/** @type {Record<string, string | null>} */
	const a = {};
	for (const [n, v] of attrs) if (!(n in a)) a[n] = v;
	const srcRaw = a.src == null ? "" : decodeEntities(a.src).trim();
	if (srcRaw === "") return "";
	const src = safeUrl(srcRaw, "link", base);
	if (src === null) return "";
	if (!/^https?:\/\//i.test(src)) {
		if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(src)) return "";
		const href = escapeHtml(src);
		return `<p><a href="${href}">${href}</a></p>`;
	}
	let out = `<iframe src="${escapeHtml(src)}"`;
	for (const n of ["width", "height", "title", "allow", "loading", "frameborder"]) {
		const v = a[n];
		if (typeof v === "string") out += ` ${n}="${escapeHtml(decodeEntities(v))}"`;
	}
	if ("allowfullscreen" in a) out += " allowfullscreen";
	return out + ` sandbox="${IFRAME_SANDBOX}"></iframe>`;
}

/**
 * PLAN §8.5 step 4 (R22): allowlist sanitiser for the detail view, which is a full WebKit view.
 * The input is tokenised like a browser reads it and every kept tag is re-serialised from
 * allowed attributes only; text keeps its entities and a stray `<` is escaped. Drops comments,
 * scripts, styles, SVG/MathML, objects, forms, `on*`/`style` attributes and any URL attribute
 * whose scheme is not http(s) (also mailto/ftp for links, data:image for images). Iframes are
 * rebuilt by `rebuildIframe`. Relative URLs are made absolute against `base` (step 2).
 * @param {string} html
 * @param {string} [base] article link or site URL
 */
function sanitizeHtml(html, base) {
	const s = String(html);
	const b = base || "";
	const len = s.length;
	/** @type {string | null} */
	let lower = null;
	let out = "";
	let i = 0;
	while (i < len) {
		const lt = s.indexOf("<", i);
		if (lt < 0) {
			out += s.slice(i);
			break;
		}
		out += s.slice(i, lt);
		i = lt;
		const next = s[i + 1] || "";
		if (s.startsWith("<!--", i)) {
			// A comment; `<!-->` and `<!--->` close at once. Comments are never emitted.
			if (s.startsWith("<!-->", i)) { i += 5; continue; }
			if (s.startsWith("<!--->", i)) { i += 6; continue; }
			const e1 = s.indexOf("-->", i + 4);
			const e2 = s.indexOf("--!>", i + 4);
			const end = e1 < 0 ? e2 : e2 < 0 ? e1 : Math.min(e1, e2);
			i = end < 0 ? len : end + (end === e2 ? 4 : 3);
			continue;
		}
		if (next === "!" || next === "?" || (next === "/" && !/[a-zA-Z]/.test(s[i + 2] || ""))) {
			// Doctype, CDATA, processing instruction or `</…` bogus comment: dropped up to `>`.
			const gt = s.indexOf(">", i + 1);
			i = gt < 0 ? len : gt + 1;
			continue;
		}
		if (!/[a-zA-Z]/.test(next) && next !== "/") {
			out += "&lt;";
			i++;
			continue;
		}
		const tag = parseTag(s, i);
		if (!tag) break;	// unterminated tag at the end: dropped, as a browser does
		i = tag.end;
		const name = tag.name;
		if (tag.closing) {
			if (Object.prototype.hasOwnProperty.call(HTML_ALLOWED, name) && HTML_VOID.indexOf(name) < 0) out += `</${name}>`;
			continue;
		}
		if (name === "iframe") {
			if (lower === null) lower = s.toLowerCase();
			const after = skipPastEndTag(s, lower, i, "iframe");
			if (after >= 0) i = after;
			out += rebuildIframe(tag.attrs, b);
			continue;
		}
		if (HTML_DROP_WITH_CONTENT.indexOf(name) >= 0) {
			if (HTML_VOID.indexOf(name) >= 0 || name === "frame") continue;
			if (lower === null) lower = s.toLowerCase();
			const after = skipPastEndTag(s, lower, i, name);
			if (after < 0) {
				// No end tag: raw-text elements swallow the rest; others end here.
				if (HTML_RAW_TEXT.indexOf(name) >= 0) break;
				continue;
			}
			i = after;
			continue;
		}
		if (!Object.prototype.hasOwnProperty.call(HTML_ALLOWED, name)) continue;
		const allowed = HTML_ALLOWED[name];
		/** @type {string[]} */
		const seen = [];
		let attrText = "";
		for (const [n, v] of tag.attrs) {
			if (seen.indexOf(n) >= 0) continue;	// a browser keeps the first of duplicate attributes
			seen.push(n);
			const ok = allowed.indexOf(n) >= 0 || HTML_GLOBAL_ATTRS.indexOf(n) >= 0 || /^(?:data|aria)-[a-z0-9-]+$/.test(n);
			if (!ok) continue;
			if (v === null) {
				attrText += " " + n;
				continue;
			}
			const kind = Object.prototype.hasOwnProperty.call(URL_ATTRS, n) ? /** @type {"link" | "media" | "web"} */ (/** @type {Record<string, string>} */ (URL_ATTRS)[n]) : null;
			if (kind) {
				const url = safeUrl(v, kind, b, name);
				if (url === null) continue;
				attrText += ` ${n}="${escapeHtml(url)}"`;
			}
			else {
				attrText += ` ${n}="${escapeHtml(decodeEntities(v))}"`;
			}
		}
		out += `<${name}${attrText}>`;
	}
	return out;
}

/**
 * The iframe rules of `sanitizeHtml` (it sanitises the whole fragment).
 * @param {string} html
 */
function sanitizeIframes(html) {
	return sanitizeHtml(html, "");
}

/**
 * PLAN §8.8 (R21): the `src` of every `<img class="enclosure-thumbnail">` in FreshRSS's
 * appended enclosure figures, entity-decoded, made absolute against `base`, de-duplicated.
 * @param {string} html
 * @param {string} [base]
 * @returns {string[]}
 */
function thumbnailsFrom(html, base) {
	/** @type {string[]} */
	const out = [];
	const re = /<img\b([^>]*)>/gi;
	let m;
	while ((m = re.exec(String(html))) !== null) {
		const attrs = m[1];
		const cls = attrValue(attrs, "class");
		if (!cls || !/(?:^|\s)enclosure-thumbnail(?:\s|$)/.test(cls)) continue;
		const src = attrValue(attrs, "src");
		if (!src) continue;
		const url = base ? resolveUrl(decodeEntities(src).trim(), base) : decodeEntities(src).trim();
		if (url && /^https?:\/\//i.test(url) && out.indexOf(url) < 0) out.push(url);
	}
	return out;
}

/**
 * PLAN §8.8 (R23): the media kind of an enclosure. A non-empty `type` decides on its own
 * (image…/video…/audio…, anything else → null); an empty type is inferred from the URL.
 * @param {string | null | undefined} type
 * @param {string | null | undefined} href
 * @returns {"image" | "video" | "audio" | null}
 */
function mediaKind(type, href) {
	const t = String(type == null ? "" : type).trim().toLowerCase();
	if (t !== "") {
		if (t.startsWith("image")) return "image";
		if (t.startsWith("video")) return "video";
		if (t.startsWith("audio")) return "audio";
		return null;
	}
	const u = String(href == null ? "" : href);
	if (/[.](avif|gif|jpe?g|png|svg|webp)([?#]|$)/i.test(u)) return "image";
	if (/[.](mp3|m4a|aac|ogg|opus|wav)([?#]|$)/i.test(u)) return "audio";
	if (/[.](mp4|m4v|mov|webm|m3u8)([?#]|$)/i.test(u)) return "video";
	return null;
}

/**
 * True when Tapestry classifies the URL as an image by its extension [API.md § MediaAttachment].
 * @param {string} url
 */
function hasTapestryImageExtension(url) {
	const path = String(url).replace(/[?#][\s\S]*$/, "");
	return /[.](png|tiff?|jpe?g|gif|bmp|ico|cur|xbm)$/i.test(path);
}

/**
 * Builds a media attachment for `url` of `kind` (PLAN §8.8 table).
 * @param {string} url
 * @param {"image" | "video" | "audio"} kind
 * @returns {TapestryMediaAttachment}
 */
function mediaFor(url, kind) {
	const media = MediaAttachment.createWithUrl(url);
	if (kind !== "image" || !hasTapestryImageExtension(url)) {
		media.mediaType = kind;
	}
	return media;
}

// =============================================================================================
// 6. Config and storage
// =============================================================================================

/**
 * A connector variable as a string ("" when unset). Each global is read by name with a typeof
 * guard, which works whether the host defines it as a global property or a lexical binding.
 * @param {"site" | "username" | "apiPassword" | "show" | "label" | "maxAge" | "showStatus"} name
 * @returns {string}
 */
function variable(name) {
	/** @type {unknown} */
	let v;
	switch (name) {
		case "site": v = typeof site === "undefined" ? undefined : site; break;
		case "username": v = typeof username === "undefined" ? undefined : username; break;
		case "apiPassword": v = typeof apiPassword === "undefined" ? undefined : apiPassword; break;
		case "show": v = typeof show === "undefined" ? undefined : show; break;
		case "label": v = typeof label === "undefined" ? undefined : label; break;
		case "maxAge": v = typeof maxAge === "undefined" ? undefined : maxAge; break;
		case "showStatus": v = typeof showStatus === "undefined" ? undefined : showStatus; break;
	}
	return typeof v === "string" ? v : v == null ? "" : String(v);
}

/**
 * Reads and normalises the connector variables (PLAN §5.2). Unknown or missing choices fall
 * back to their defaults.
 * @returns {FreshRSSConfig}
 */
function readConfig() {
	const webBase = normalizeBase(variable("site"));
	const showRaw = variable("show").trim();
	/** @type {FreshRSSShow} */
	const showValue = showRaw === SHOW_UNREAD ? "Unread Only" : showRaw === SHOW_STARRED ? "Starred Only" : "Unread and Read";
	// Tapestry requires every text input to be non-empty, so "All" (the default) means no filter.
	const labelRaw = variable("label").trim();
	const labelValue = /^(all|\*)?$/i.test(labelRaw) ? "" : labelRaw;
	let days = parseInt(variable("maxAge"), 10);
	if (!isFinite(days) || days < 1) days = 7;
	if (days > 30) days = 30;
	const status = variable("showStatus").trim().toLowerCase() === "off" ? "off" : "on";
	return {
		webBase,
		apiBase: webBase + "/api/greader.php",
		username: variable("username").trim(),
		apiPassword: variable("apiPassword"),
		show: showValue,
		label: labelValue,
		maxAgeDays: days,
		showStatus: status,
		configKey: `${showValue}|${labelValue}|${days}`,
	};
}

/**
 * Parses the stored sync state; anything unusable becomes {}.
 * @param {string | null | undefined} text
 * @returns {FreshRSSState}
 */
function parseState(text) {
	if (!text) return {};
	try {
		const value = JSON.parse(text);
		if (value && typeof value === "object" && !Array.isArray(value)) {
			/** @type {FreshRSSState} */
			const state = {};
			for (const key of Object.keys(value)) {
				if (/^[0-9]+$/.test(key) && typeof value[key] === "string") state[key] = value[key];
			}
			return state;
		}
	}
	catch (error) {
		// fall through
	}
	return {};
}

/** @returns {FreshRSSState} */
function loadState() {
	return parseState(getItem("state"));
}

/**
 * Writes the state after pruning it to fit.
 * @param {FreshRSSState} state
 * @param {string} windowFloor
 * @param {string[]} [windowIds] the current window set W (kept by the count caps)
 */
function saveState(state, windowFloor, windowIds) {
	prune(state, windowFloor, MAX_ITEMS, windowIds);
	setItem("state", JSON.stringify(state));
}

/**
 * State value for an entry.
 * @param {number} flags
 * @param {string} uriHash
 */
function stateValue(flags, uriHash) {
	return `${flags}:${uriHash}`;
}

/**
 * Flags (read=1 | starred=2) of a state value, or null for "x" / unparsable.
 * @param {string | null | undefined} value
 * @returns {number | null}
 */
function flagsOf(value) {
	if (!value || value === "x") return null;
	const n = parseInt(value, 10);
	return isFinite(n) && n >= 0 && n <= 3 ? n : null;
}

/**
 * uriHash of a state value, or "".
 * @param {string | null | undefined} value
 */
function hashOf(value) {
	if (!value) return "";
	const i = value.indexOf(":");
	return i < 0 ? "" : value.slice(i + 1);
}

/**
 * Flags (read=1 | starred=2) from an item's categories.
 * @param {GReaderItem} raw
 */
function rawFlags(raw) {
	const cats = Array.isArray(raw.categories) ? raw.categories : [];
	return (cats.indexOf(STATE_READ) >= 0 ? 1 : 0) | (cats.indexOf(STATE_STARRED) >= 0 ? 2 : 0);
}

/**
 * PLAN §7.4 step 3: the current flags of `id` from the unread probe `U` (ids that are UNREAD)
 * and the starred probe `S` (ids that are STARRED). A bit is unknown when `id` is below that
 * probe's floor; unknown bits come from `prev`. Returns null when a bit is unknown and there is
 * no `prev`.
 * @param {string} id
 * @param {FreshRSSProbe} U
 * @param {FreshRSSProbe} S
 * @param {number | null} [prev]
 * @returns {number | null}
 */
function flagsFrom(id, U, S, prev) {
	const readKnown = cmpDec(id, U.floor) >= 0;
	const starKnown = cmpDec(id, S.floor) >= 0;
	const havePrev = prev !== null && prev !== undefined;
	if ((!readKnown || !starKnown) && !havePrev) return null;
	const p = havePrev ? /** @type {number} */ (prev) : 0;
	const read = readKnown ? !U.ids.has(id) : (p & 1) !== 0;
	const starred = starKnown ? S.ids.has(id) : (p & 2) !== 0;
	return (read ? 1 : 0) | (starred ? 2 : 0);
}

/**
 * PLAN §7.7: drops ids below `windowFloor`; then the count caps, which never evict an id of the
 * current window `windowIds` (a W id missing from state is new to the next load, so evicting it
 * would refetch it on every load): live ids outside W fill what is left of `maxItems` after the
 * live W ids, largest first, and at most MAX_GONE "x" ids outside W are kept. Last, the smallest
 * ids (outside W first) are dropped until the JSON fits STATE_MAX_CHARS. Mutates and returns
 * `state`.
 * @param {FreshRSSState} state
 * @param {string} windowFloor
 * @param {number} [maxItems]
 * @param {Iterable<string>} [windowIds]
 * @returns {FreshRSSState}
 */
function prune(state, windowFloor, maxItems, windowIds) {
	const cap = maxItems === undefined ? MAX_ITEMS : maxItems;
	const inW = new Set(windowIds || []);
	/** @type {string[]} */
	const live = [];
	/** @type {string[]} */
	const gone = [];
	let liveInW = 0;
	for (const id of Object.keys(state)) {
		if (cmpDec(id, windowFloor) < 0) {
			delete state[id];
		}
		else if (inW.has(id)) {
			if (state[id] !== "x") liveInW++;
		}
		else if (state[id] === "x") {
			gone.push(id);
		}
		else {
			live.push(id);
		}
	}
	for (const id of sortDesc(live).slice(Math.max(0, cap - liveInW))) delete state[id];
	for (const id of sortDesc(gone).slice(MAX_GONE)) delete state[id];
	let length = JSON.stringify(state).length;
	if (length > STATE_MAX_CHARS) {
		const ascending = sortDesc(Object.keys(state)).reverse();
		const order = ascending.filter((id) => !inW.has(id)).concat(ascending.filter((id) => inW.has(id)));
		for (const id of order) {
			if (length <= STATE_MAX_CHARS) break;
			length -= JSON.stringify(id).length + JSON.stringify(state[id]).length + 2;
			delete state[id];
		}
	}
	return state;
}

// =============================================================================================
// 7. API client
// =============================================================================================

/** @param {FreshRSSConfig} cfg */
function authKeyFor(cfg) {
	return cfg.webBase + "\n" + cfg.username;
}

/**
 * The request headers for an authenticated call.
 * @param {string} token the `Auth=` value
 * @returns {Record<string, string>}
 */
function authHeaders(token) {
	return { "Authorization": "GoogleLogin auth=" + token };
}

/** Forgets the cached auth and action tokens. */
function clearAuth() {
	setItem("auth", null);
	setItem("authKey", null);
	setItem("actionToken", null);
}

/**
 * PLAN §6.3: ClientLogin with the API password (POST, so the password never lands in a log).
 * Stores and returns the `Auth` token.
 * @param {FreshRSSConfig} [cfg]
 * @returns {Promise<string>}
 */
async function login(cfg) {
	const c = cfg || readConfig();
	if (!c.username || !c.apiPassword) {
		throw freshError("Enter your FreshRSS username and API password.", "credentials-missing");
	}
	console.log(`FreshRSS: ClientLogin as ${c.username}`);
	const res = await send(`${c.apiBase}/accounts/ClientLogin`, {
		method: "POST",
		form: { Email: c.username, Passwd: c.apiPassword },
	});
	if (res.status == 503) throw apiDisabledError();
	if (res.status == 401) throw freshError("FreshRSS rejected the username or API password. Check that an API password is set in your FreshRSS profile.", "credentials", 401);
	if (res.status == 400) throw freshError("FreshRSS rejected the login request: the username is invalid, or a proxy or redirect dropped the form data.", "login", 400);
	if (res.status == 404) throw notFoundError(c.apiBase);
	if (!res.ok) throw freshError(`FreshRSS login failed (HTTP ${res.status}).`, "login", res.status);
	const text = await res.text();
	const m = /^Auth=(.+)$/m.exec(text);
	if (!m || !m[1].trim()) {
		throw freshError("Unexpected login response — is this a FreshRSS server?", "not-found");
	}
	const token = m[1].trim();
	setItem("auth", token);
	setItem("authKey", authKeyFor(c));
	setItem("actionToken", null);
	return token;
}

/**
 * The cached `Auth` token when it belongs to the current server and user, else a fresh login.
 * @param {FreshRSSConfig} [cfg]
 * @returns {Promise<string>}
 */
async function ensureAuth(cfg) {
	const c = cfg || readConfig();
	const token = getItem("auth");
	if (token && getItem("authKey") === authKeyFor(c)) {
		return token;
	}
	return await login(c);
}

/**
 * Called when an authenticated call is still 401 right after a fresh login: tells a proxy that
 * strips the Authorization header apart from a refused token (disabled account). Always throws.
 * @param {FreshRSSConfig} cfg
 * @param {string} token
 * @returns {Promise<never>}
 */
async function diagnoseAuthFailure(cfg, token) {
	let body = "";
	try {
		const res = await send(`${cfg.apiBase}/check/compatibility`, { headers: authHeaders(token) });
		body = await res.text();
	}
	catch (error) {
		body = "";
	}
	if (body.indexOf("FAIL get HTTP Authorization header") >= 0) {
		throw freshError("Your web server is removing the Authorization header; see the FreshRSS docs (Apache: `CGIPassAuth On`).", "proxy", 401);
	}
	const message = "FreshRSS accepted the login but refused the API token. Check your API password, and check that your FreshRSS account is enabled.";
	if (!quietConditions && typeof raiseCondition === "function") {
		raiseCondition("disable", "FreshRSS sign-in failed", message);
	}
	throw freshError(message, "auth-refused", 401);
}

/**
 * PLAN §6.3: one wrapper for every authenticated call. `path` is relative to `apiBase`
 * (e.g. "/reader/api/0/user-info"). A 401, or a 400, triggers one re-login and retry.
 * Resolves to the parsed JSON when `reader` is "json", else to the body text.
 * @param {"GET" | "POST"} method
 * @param {string} path
 * @param {{ params?: Record<string, string>, body?: string, reader?: "json" | "text" }} [options]
 * @param {FreshRSSConfig} [cfg]
 * @returns {Promise<any>}
 */
async function apiFetch(method, path, options, cfg) {
	const c = cfg || readConfig();
	const opts = options || {};
	let token = await ensureAuth(c);
	for (let attempt = 0; ; attempt++) {
		const headers = authHeaders(token);
		/** @type {TapestryFetchOptions} */
		const request = { method, headers };
		if (opts.params) request.params = opts.params;
		if (opts.body != null) {
			headers["Content-Type"] = FORM_CONTENT_TYPE;
			request.body = opts.body;
		}
		const res = await send(c.apiBase + path, request);
		if (res.status == 401 || res.status == 400) {
			if (attempt == 0) {
				console.log(`FreshRSS: HTTP ${res.status} on ${path}, signing in again`);
				clearAuth();
				token = await login(c);
				continue;
			}
			if (res.status == 401) {
				await diagnoseAuthFailure(c, token);
			}
			throw freshError(`FreshRSS error ${res.status} on ${path}`, "http", res.status);
		}
		if (res.status == 503) throw apiDisabledError();
		if (!res.ok) throw freshError(`FreshRSS error ${res.status} on ${path}`, "http", res.status);
		const text = await res.text();
		if (opts.reader == "json") {
			try {
				return JSON.parse(text);
			}
			catch (error) {
				throw freshError(`Unexpected response from FreshRSS (${path})`, "parse");
			}
		}
		return text;
	}
}

/**
 * The 57-char action token `T` (deterministic, never expires), cached in storage.
 * @param {FreshRSSConfig} [cfg]
 * @returns {Promise<string>}
 */
async function actionToken(cfg) {
	const cached = getItem("actionToken");
	if (cached) return cached;
	const text = /** @type {string} */ (await apiFetch("GET", "/reader/api/0/token", { reader: "text" }, cfg));
	const token = String(text).trim();
	if (!token) throw freshError("Unexpected response from FreshRSS (/reader/api/0/token)", "parse");
	setItem("actionToken", token);
	return token;
}

/**
 * The user-facing verb for an edit-tag call.
 * @param {"a" | "r"} op
 * @param {string} tag
 */
function editVerb(op, tag) {
	if (tag === STATE_STARRED) return op === "a" ? "star" : "unstar";
	if (tag === STATE_READ) return op === "a" ? "mark as read" : "mark as unread";
	return op === "a" ? "add a tag" : "remove a tag";
}

/**
 * PLAN §9: adds (`op` "a") or removes (`op` "r") `tag` on every id with one edit-tag POST.
 * The body repeats `i=`, so it is built literally with the form content-type.
 * @param {string[]} ids long (or decimal) item ids
 * @param {"a" | "r"} op
 * @param {string} tag
 * @param {FreshRSSConfig} [cfg]
 * @returns {Promise<void>}
 */
async function editTag(ids, op, tag, cfg) {
	const c = cfg || readConfig();
	const verb = editVerb(op, tag);
	for (let attempt = 0; ; attempt++) {
		const token = await ensureAuth(c);
		const T = await actionToken(c);
		const body = ids.map((id) => "i=" + encodeURIComponent(id))
			.concat([op + "=" + encodeURIComponent(tag), "T=" + encodeURIComponent(T)])
			.join("&");
		const headers = authHeaders(token);
		headers["Content-Type"] = FORM_CONTENT_TYPE;
		const res = await send(`${c.apiBase}/reader/api/0/edit-tag`, { method: "POST", headers, body });
		if ((res.status == 401 || res.status == 400) && attempt == 0) {
			console.log(`FreshRSS: HTTP ${res.status} on edit-tag, signing in again`);
			clearAuth();
			await login(c);
			continue;
		}
		if (res.status == 503) throw apiDisabledError();
		const text = await res.text();
		if (res.status == 200 && text.trim() === "OK") return;
		throw freshError(`Couldn't ${verb} in FreshRSS (HTTP ${res.status}).`, "action", res.status);
	}
}

/**
 * PLAN §7.6: pages `stream/items/ids` (newest first) and returns up to `limit` decimal ids.
 * `more` is true when the server still offered a continuation where paging stopped, i.e. the
 * list may have been cut at `limit` (FreshRSS emits a continuation only for a full page).
 * @param {Record<string, string>} params `s` plus filters (`xt`, `it`, `ot`); `n`/`c` are managed here
 * @param {number} limit
 * @param {FreshRSSConfig} [cfg]
 * @returns {Promise<{ ids: string[], more: boolean }>}
 */
async function idList(params, limit, cfg) {
	/** @type {string[]} */
	const ids = [];
	let continuation = "";
	while (ids.length < limit) {
		/** @type {Record<string, string>} */
		const p = Object.assign({}, params, { n: String(Math.min(IDS_PAGE, limit - ids.length)) });
		if (continuation) p.c = continuation;
		/** @type {GReaderItemIds} */
		const json = await apiFetch("GET", "/reader/api/0/stream/items/ids", { params: p, reader: "json" }, cfg);
		const refs = json && Array.isArray(json.itemRefs) ? json.itemRefs : [];
		for (const ref of refs) ids.push(String(ref.id));
		continuation = json && json.continuation ? String(json.continuation) : "";
		if (refs.length === 0) continuation = "";
		if (!continuation) break;
	}
	return { ids: ids.slice(0, limit), more: continuation !== "" };
}

/**
 * PLAN §7.6 (R15, R25): pages an id probe until it passes below `minW`, runs out, or reads
 * IDS_MAX ids. `floor` is the lowest id the result is proven complete down to.
 * @param {Record<string, string>} params
 * @param {string} minW
 * @param {FreshRSSConfig} [cfg]
 * @returns {Promise<FreshRSSProbe>}
 */
async function idProbe(params, minW, cfg) {
	/** @type {Set<string>} */
	const ids = new Set();
	let continuation = "";
	let count = 0;
	for (;;) {
		/** @type {Record<string, string>} */
		const p = Object.assign({}, params, { n: String(IDS_PAGE) });
		if (continuation) p.c = continuation;
		/** @type {GReaderItemIds} */
		const json = await apiFetch("GET", "/reader/api/0/stream/items/ids", { params: p, reader: "json" }, cfg);
		const refs = json && Array.isArray(json.itemRefs) ? json.itemRefs : [];
		for (const ref of refs) ids.add(String(ref.id));
		count += refs.length;
		continuation = json && json.continuation ? String(json.continuation) : "";
		const last = refs.length ? String(refs[refs.length - 1].id) : "";
		if (!continuation || refs.length === 0 || cmpDec(last, minW) < 0) {
			return { ids, floor: minW };
		}
		if (count >= IDS_MAX) {
			return { ids, floor: last };
		}
	}
}

/**
 * One `stream/items/contents` POST.
 * @param {string[]} ids
 * @param {FreshRSSConfig} [cfg]
 * @returns {Promise<GReaderItem[]>}
 */
async function contentsRequest(ids, cfg) {
	const body = ids.map((id) => "i=" + encodeURIComponent(id)).join("&");
	/** @type {GReaderContents} */
	const json = await apiFetch("POST", "/reader/api/0/stream/items/contents", { body, reader: "json" }, cfg);
	return json && Array.isArray(json.items) ? json.items : [];
}

/**
 * Fetches items by id (decimal or long form). A transport failure on a large request is retried
 * once as requests of RETRY_PAGE ids. Ids the server does not return are simply missing.
 * @param {string[]} ids
 * @param {FreshRSSConfig} [cfg]
 * @returns {Promise<GReaderItem[]>}
 */
async function contentsByIds(ids, cfg) {
	if (!ids.length) return [];
	try {
		return await contentsRequest(ids, cfg);
	}
	catch (error) {
		if (errorCode(error) !== "network" || ids.length <= RETRY_PAGE) throw error;
		console.log(`FreshRSS: contents request for ${ids.length} ids failed, retrying in smaller requests`);
		/** @type {GReaderItem[]} */
		let items = [];
		for (let i = 0; i < ids.length; i += RETRY_PAGE) {
			items = items.concat(await contentsRequest(ids.slice(i, i + RETRY_PAGE), cfg));
		}
		return items;
	}
}

/**
 * PLAN §7.5: feed metadata keyed by `feed/<id>`.
 * @param {FreshRSSConfig} [cfg]
 * @returns {Promise<FreshRSSSubs>}
 */
async function loadSubscriptions(cfg) {
	const c = cfg || readConfig();
	/** @type {GReaderSubscriptionList} */
	const json = await apiFetch("GET", "/reader/api/0/subscription/list", { params: { output: "json" }, reader: "json" }, c);
	/** @type {FreshRSSSubs} */
	const subs = {};
	const list = json && Array.isArray(json.subscriptions) ? json.subscriptions : [];
	for (const s of list) {
		if (!s || typeof s.id !== "string") continue;
		const cats = Array.isArray(s.categories) ? s.categories : [];
		subs[s.id] = {
			title: s.title || "",
			htmlUrl: s.htmlUrl || "",
			iconUrl: fixIcon(s.iconUrl, c.webBase),
			folder: cats.length && cats[0] && cats[0].label ? cats[0].label : "",
		};
	}
	return subs;
}

// =============================================================================================
// 8. Mapping (PLAN §8)
// =============================================================================================

/**
 * The article link of an item, or "".
 * @param {GReaderItem} raw
 */
function itemLink(raw) {
	const canonical = raw.canonical && raw.canonical[0] ? raw.canonical[0].href : "";
	const alternate = raw.alternate && raw.alternate[0] ? raw.alternate[0].href : "";
	return String(canonical || alternate || "").trim();
}

/**
 * PLAN §8.2: the item's Tapestry uri — the tracking-stripped http(s) link, else the long id.
 * @param {GReaderItem} raw
 */
function itemUri(raw) {
	const link = itemLink(raw);
	if (/^https?:\/\//i.test(link)) {
		return stripTracking(link);
	}
	return raw.id;
}

/**
 * PLAN §8.3: a stable date — `published`, clamped to the crawl time when it is more than ten
 * minutes in the future of it; the crawl time when there is no publish date.
 * @param {GReaderItem} raw
 */
function itemDate(raw) {
	let crawl = parseInt(String(raw.crawlTimeMsec), 10);
	if (!isFinite(crawl) || crawl <= 0) {
		const usec = String(raw.timestampUsec || "");
		crawl = /^[0-9]+$/.test(usec) ? parseInt(decShift(usec, 3), 10) : NaN;
	}
	if (!isFinite(crawl) || crawl <= 0) {
		crawl = parseInt(decShift(hexIdToDecimal(raw.id), 3), 10);
	}
	const published = Number(raw.published);
	let ms = isFinite(published) && published > 0 ? published * 1000 : crawl;
	if (isFinite(crawl) && crawl > 0 && ms > crawl + FUTURE_SLACK_MS) {
		ms = crawl;
	}
	return new Date(ms);
}

/**
 * PLAN §8.5: body HTML.
 * @param {GReaderItem} raw
 * @param {string} base article link or site URL for relative URLs
 */
function itemBody(raw, base) {
	let html = raw.summary && typeof raw.summary.content === "string" ? raw.summary.content
		: raw.content && typeof raw.content.content === "string" ? raw.content.content : "";
	if (html.trim() === "") return "";
	if (html.indexOf("<") < 0) {
		// Plain text arrives entity-encoded (SimplePie htmlspecialchars), so decode before escaping.
		html = "<p>" + escapeHtml(decodeEntities(html.trim())).replace(/\r\n?/g, "\n").replace(/\n{2,}/g, "</p><p>").replace(/\n/g, "<br>") + "</p>";
	}
	return sanitizeHtml(html, base);
}

/**
 * PLAN §8.8: media attachments from enclosures, then `enclosure-thumbnail` images when no
 * enclosure gave an image. At most MAX_MEDIA.
 * @param {GReaderItem} raw
 * @param {string} base
 * @returns {TapestryMediaAttachment[]}
 */
function itemMedia(raw, base) {
	/** @type {TapestryMediaAttachment[]} */
	const media = [];
	/** @type {string[]} */
	const seen = [];
	let haveImage = false;
	for (const e of Array.isArray(raw.enclosure) ? raw.enclosure : []) {
		if (media.length >= MAX_MEDIA) break;
		if (!e || !e.href) continue;
		// greader.php outputs the stored enclosure URL as is, and SimplePie stored it
		// htmlspecialchars-escaped (`&` → `&amp;`), so decode it like the thumbnails.
		const href = decodeEntities(String(e.href)).trim();
		const kind = mediaKind(e.type, href);
		if (!kind) continue;
		const url = base ? resolveUrl(href, base) : href;
		if (!url || !/^https?:\/\//i.test(url) || seen.indexOf(url) >= 0) continue;
		seen.push(url);
		if (kind === "image") haveImage = true;
		media.push(mediaFor(url, kind));
	}
	if (!haveImage) {
		const html = raw.summary && raw.summary.content ? raw.summary.content : raw.content && raw.content.content ? raw.content.content : "";
		for (const url of thumbnailsFrom(html, base)) {
			if (media.length >= MAX_MEDIA) break;
			if (seen.indexOf(url) >= 0) continue;
			seen.push(url);
			media.push(mediaFor(url, "image"));
		}
	}
	return media;
}

/**
 * PLAN §8.7: the status annotation (folder · Unread · ★ Starred), or [] when there is nothing
 * to show or `showStatus` is off.
 * @param {Partial<FreshRSSMeta> | Record<string, string> | null | undefined} meta
 * @param {Pick<FreshRSSConfig, "show" | "label" | "showStatus">} cfg
 * No icon: FreshRSS categories have no image, and the feed favicon is already the avatar.
 * @returns {TapestryAnnotation[]}
 */
function annotationsFor(meta, cfg) {
	if (!meta || String(cfg.showStatus) === "off") return [];
	/** @type {string[]} */
	const parts = [];
	const labelFiltered = !!cfg.label && cfg.show !== SHOW_STARRED;
	if (meta.folder && !labelFiltered) parts.push(meta.folder);
	if (meta.read !== "1" && cfg.show === SHOW_ALL) parts.push("Unread");
	if (meta.starred === "1") parts.push("★ Starred");
	if (!parts.length) return [];
	const annotation = Annotation.createWithText(parts.join(" · "));
	if (meta.feedUrl) annotation.uri = meta.feedUrl;
	return [annotation];
}

/**
 * Returns the item's actions Set, converting a legacy array in place if needed.
 * @param {TapestryItem} item
 * @returns {Set<string>}
 */
function actionSet(item) {
	const actions = /** @type {any} */ (item.actions);
	// Duck-typed: a Set made in another realm fails `instanceof Set`.
	if (actions && typeof actions.add === "function" && typeof actions.delete === "function" && typeof actions.has === "function") {
		return /** @type {Set<string>} */ (actions);
	}
	const set = new Set(Array.isArray(actions) ? actions.map(String) : []);
	item.actions = set;
	return set;
}

/**
 * Sets the starred state in metadata and swaps the star/unstar action.
 * @param {TapestryItem} item
 * @param {boolean} starred
 */
function setStarred(item, starred) {
	if (!item.metadata) item.metadata = {};
	item.metadata.starred = starred ? "1" : "0";
	const actions = actionSet(item);
	actions.delete(starred ? "star" : "unstar");
	actions.add(starred ? "unstar" : "star");
}

/**
 * Sets the read state in metadata and swaps the markRead/markUnread action.
 * @param {TapestryItem} item
 * @param {boolean} read
 */
function setRead(item, read) {
	if (!item.metadata) item.metadata = {};
	item.metadata.read = read ? "1" : "0";
	const actions = actionSet(item);
	actions.delete(read ? "markRead" : "markUnread");
	actions.add(read ? "markUnread" : "markRead");
}

/**
 * Builds the item for a representative entry with merged flags and member ids.
 * @param {GReaderItem} raw representative
 * @param {number} flags merged read=1 | starred=2
 * @param {string[]} longIds every member's long id (representative first)
 * @param {FreshRSSSubs | null | undefined} subs
 * @param {FreshRSSConfig} cfg
 * @returns {TapestryItem}
 */
function buildItem(raw, flags, longIds, subs, cfg) {
	const origin = raw.origin || { streamId: "" };
	const sub = subs && origin.streamId ? subs[origin.streamId] : undefined;
	const link = itemLink(raw);
	const siteUrl = (sub && sub.htmlUrl) || origin.htmlUrl || "";
	const base = /^https?:\/\//i.test(link) ? link : /^https?:\/\//i.test(siteUrl) ? siteUrl : "";

	const item = Item.createWithUriDate(itemUri(raw), itemDate(raw));

	const title = cleanText(raw.title, false);
	if (title) item.title = title;

	const body = itemBody(raw, base);
	if (body) item.body = body;
	else if (!title) item.body = "<p>(no content)</p>";

	const feedName = cleanText((sub && sub.title) || origin.title || "", true) || "FreshRSS";
	const author = Identity.createWithName(feedName);
	const byline = cleanText(raw.author, false);
	if (byline) author.username = byline;
	if (sub && sub.iconUrl) author.avatar = sub.iconUrl;
	if (siteUrl) author.uri = siteUrl;
	item.author = author;

	const media = itemMedia(raw, base);
	if (media.length) item.attachments = media;

	const read = (flags & 1) !== 0;
	const starred = (flags & 2) !== 0;
	/** @type {FreshRSSMeta} */
	const meta = {
		id: raw.id,
		ids: longIds.join(","),
		read: read ? "1" : "0",
		starred: starred ? "1" : "0",
		folder: sub && sub.folder ? sub.folder : "",
		feedUrl: sub && sub.htmlUrl ? sub.htmlUrl : "",
	};
	item.metadata = /** @type {Record<string, string>} */ (/** @type {unknown} */ (meta));

	const actions = actionSet(item);
	actions.add(starred ? "unstar" : "star");
	actions.add(read ? "markUnread" : "markRead");
	actions.add("refresh");

	const annotations = annotationsFor(meta, cfg);
	if (annotations.length) item.annotations = annotations;
	return item;
}

/**
 * PLAN §8: maps one GReader item to a Tapestry item.
 * @param {GReaderItem} raw
 * @param {FreshRSSSubs | null | undefined} subs
 * @param {FreshRSSConfig} cfg
 * @returns {TapestryItem}
 */
function mapItem(raw, subs, cfg) {
	return buildItem(raw, rawFlags(raw), [raw.id], subs, cfg);
}

/**
 * PLAN §8.2 (R18): maps the entries that share one link to a single item. The representative is
 * the member with the smallest id; starred if any member is starred, read only if all are read;
 * `metadata.ids` lists every member (representative first, then ascending ids).
 * @param {GReaderItem[]} group non-empty
 * @param {FreshRSSSubs | null | undefined} subs
 * @param {FreshRSSConfig} cfg
 * @returns {TapestryItem}
 */
function mapGroup(group, subs, cfg) {
	const members = group.slice().sort((a, b) => cmpDec(hexIdToDecimal(a.id), hexIdToDecimal(b.id)));
	/** @type {string[]} */
	const longIds = [];
	let allRead = true;
	let anyStarred = false;
	for (const raw of members) {
		if (longIds.indexOf(raw.id) < 0) longIds.push(raw.id);
		const f = rawFlags(raw);
		if ((f & 1) === 0) allRead = false;
		if ((f & 2) !== 0) anyStarred = true;
	}
	return buildItem(members[0], (allRead ? 1 : 0) | (anyStarred ? 2 : 0), longIds, subs, cfg);
}

// =============================================================================================
// 9. Sync helpers
// =============================================================================================

/**
 * Groups raw items by their Tapestry uri, keeping first-seen order.
 * @param {GReaderItem[]} raws
 * @returns {GReaderItem[][]}
 */
function groupByUri(raws) {
	/** @type {Map<string, GReaderItem[]>} */
	const groups = new Map();
	for (const raw of raws) {
		const uri = itemUri(raw);
		const g = groups.get(uri);
		if (g) g.push(raw);
		else groups.set(uri, [raw]);
	}
	return Array.from(groups.values());
}

/**
 * True when an item still matches the Show filter (unread for Unread Only, starred for Starred
 * Only; always for Unread and Read).
 * @param {number} flags
 * @param {FreshRSSShow} showValue
 */
function matchesShow(flags, showValue) {
	if (showValue === SHOW_UNREAD) return (flags & 1) === 0;
	if (showValue === SHOW_STARRED) return (flags & 2) !== 0;
	return true;
}

/**
 * PLAN §7.4 step 3: decides which ids need their contents fetched.
 *  - every window id not yet in `state` (new, or committed late);
 *  - every window id whose flags (from the probes) differ from the stored flags;
 *  - in Unread Only / Starred Only, every stored id ≥ `leftFloor` that left the window and
 *    whose stored flags still claim it matches the filter (read / unstarred elsewhere) → `left`.
 * `leftFloor` is windowFloor when W is complete (every matching id in the window is in W), and
 * minW when W was cut at MAX_ITEMS (ids below minW may simply be beyond the cap).
 * Only the filter's own bit is judged for `left` ids; the other bit keeps its stored value.
 * @param {string[]} W window ids, newest first
 * @param {FreshRSSProbe} U unread probe
 * @param {FreshRSSProbe} S starred probe
 * @param {FreshRSSState} state
 * @param {string} leftFloor
 * @param {FreshRSSShow} showValue
 * @returns {{ need: string[], left: Set<string> }}
 */
function computeNeed(W, U, S, state, leftFloor, showValue) {
	/** @type {Set<string>} */
	const need = new Set();
	/** @type {Set<string>} */
	const left = new Set();
	const inW = new Set(W);
	for (const id of W) {
		const value = state[id];
		if (value === undefined) {
			need.add(id);
			continue;
		}
		if (value === "x") continue;
		const prev = flagsOf(value);
		const f = flagsFrom(id, U, S, prev);
		if (f !== null && f !== prev) need.add(id);
	}
	if (showValue === SHOW_UNREAD || showValue === SHOW_STARRED) {
		for (const id of Object.keys(state)) {
			if (inW.has(id) || state[id] === "x" || cmpDec(id, leftFloor) < 0) continue;
			const prev = flagsOf(state[id]);
			if (prev === null || !matchesShow(prev, showValue)) continue;
			need.add(id);
			left.add(id);
		}
	}
	return { need: sortDesc(need), left };
}

/**
 * Updates the stored flags of `decIds` after an action (only the bits named in `changes`), so
 * the next load does not refetch them. Ids not in state are ignored.
 * @param {string[]} decIds
 * @param {{ read?: boolean, starred?: boolean }} changes
 */
function updateStoredFlags(decIds, changes) {
	const text = getItem("state");
	if (!text) return;
	const state = parseState(text);
	let changed = false;
	for (const id of decIds) {
		const value = state[id];
		const prev = flagsOf(value);
		if (prev === null) continue;
		let f = prev;
		if (changes.read !== undefined) f = changes.read ? f | 1 : f & ~1;
		if (changes.starred !== undefined) f = changes.starred ? f | 2 : f & ~2;
		if (f !== prev) {
			state[id] = stateValue(f, hashOf(value));
			changed = true;
		}
	}
	if (changed) {
		const serialized = JSON.stringify(state);
		if (serialized.length <= STATE_MAX_CHARS) setItem("state", serialized);
	}
}

/**
 * Records fetched items in the stored state (flags + uriHash), if a state exists.
 * @param {GReaderItem[]} raws
 */
function recordInState(raws) {
	const text = getItem("state");
	if (!text) return;
	const state = parseState(text);
	for (const raw of raws) {
		state[hexIdToDecimal(raw.id)] = stateValue(rawFlags(raw), fnv1a8(itemUri(raw)));
	}
	const serialized = JSON.stringify(state);
	if (serialized.length <= STATE_MAX_CHARS) setItem("state", serialized);
}

/**
 * PLAN §9: the `refresh` action. Refetches every member; returns `[Item.delete(item.uri)]`
 * when none exist any more, else the re-mapped item with the original uri and date.
 * @param {TapestryItem} item
 * @param {FreshRSSConfig} [cfg]
 * @returns {Promise<Array<TapestryItem | TapestryItemRemoval>>}
 */
async function refreshItem(item, cfg) {
	const c = cfg || readConfig();
	const meta = item.metadata || {};
	const id = meta.id;
	if (!id) {
		throw freshError("This item is missing its FreshRSS id; pull to refresh and try again.", "action");
	}
	const ids = splitIds(meta.ids || id);
	const raws = await contentsByIds(ids, c);
	if (!raws.length) {
		return [Item.delete(item.uri)];
	}
	/** @type {FreshRSSSubs | null} */
	let subs = null;
	try {
		subs = await loadSubscriptions(c);
	}
	catch (error) {
		subs = null;
	}
	const mapped = mapGroup(raws, subs, c);
	mapped.uri = item.uri;
	mapped.date = item.date;
	if (!subs && item.author) {
		mapped.author = item.author;
	}
	recordInState(raws);
	return [mapped];
}
