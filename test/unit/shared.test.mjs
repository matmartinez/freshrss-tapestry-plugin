// @ts-check
// Unit tests for the pure helpers in me.matias.freshrss/resources/freshrss-shared.js, evaluated in
// the mock Tapestry context exactly as plugin.js loads them (require()).

import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { sharedRuntime, plain } from "../helpers.mjs";

const rt = sharedRuntime();
/** @param {string} name @param {...unknown} args @returns {any} */
const call = (name, ...args) => rt.call(name, ...args);
const LONG = "tag:google.com,2005:reader/item/";

describe("normalizeBase (PLAN §6.1)", () => {
	const cases = [
		["https://rss.example.com", "https://rss.example.com"],
		["https://rss.example.com/", "https://rss.example.com"],
		["  https://rss.example.com//  ", "https://rss.example.com"],
		["https://example.com/freshrss", "https://example.com/freshrss"],
		["https://example.com/freshrss/", "https://example.com/freshrss"],
		["https://example.com/freshrss/p/i/?a=normal", "https://example.com/freshrss/p"],
		["https://example.com/i/?a=normal&get=c_1", "https://example.com"],
		["https://example.com/i/", "https://example.com"],
		["https://example.com/freshrss/api/greader.php", "https://example.com/freshrss"],
		["https://example.com/freshrss/api/greader.php/", "https://example.com/freshrss"],
		["https://example.com/freshrss/api/", "https://example.com/freshrss"],
		["https://example.com/freshrss/api", "https://example.com/freshrss"],
		["https://example.com/#section", "https://example.com"],
		["http://192.168.1.10:8080/", "http://192.168.1.10:8080"],
	];
	for (const [input, want] of cases) {
		test(JSON.stringify(input), () => assert.equal(call("normalizeBase", input), want));
	}
});

describe("hexIdToDecimal (PLAN §8.1)", () => {
	test("matches BigInt over 10,000 random 64-bit long ids", () => {
		// Long form, as stored in metadata.id. (A bare all-digit string without a leading zero is
		// read as decimal, FreshRSS's own rule; real 16-char hex ids always start with 0.)
		const buf = randomBytes(8 * 10000);
		for (let i = 0; i < 10000; i++) {
			const hex = buf.subarray(i * 8, i * 8 + 8).toString("hex");
			const want = BigInt("0x" + hex).toString();
			assert.equal(call("hexIdToDecimal", LONG + hex), want, hex);
		}
	});
	test("matches BigInt for 10,000 zero-padded hex ids of µs timestamps", () => {
		const now = BigInt(Date.now()) * 1000n;
		for (let i = 0; i < 10000; i++) {
			const dec = now - BigInt(Math.floor(Math.random() * 1e12));
			const hex = dec.toString(16).padStart(16, "0");
			assert.equal(call("hexIdToDecimal", hex), dec.toString(), hex);
		}
	});
	test("realistic µs crawl ids, long form and bare hex", () => {
		const dec = "1733312345123456";
		const hex = BigInt(dec).toString(16).padStart(16, "0");
		assert.equal(call("hexIdToDecimal", LONG + hex), dec);
		assert.equal(call("hexIdToDecimal", hex), dec);
	});
	test("decimal input is returned unchanged; leading-zero digits are hex", () => {
		assert.equal(call("hexIdToDecimal", "1733312345123456"), "1733312345123456");
		assert.equal(call("hexIdToDecimal", "0000000000000010"), "16");
	});
	test("max 64-bit value", () => {
		assert.equal(call("hexIdToDecimal", "ffffffffffffffff"), "18446744073709551615");
	});
});

describe("decimal id math", () => {
	test("cmpDec orders numerically, not lexically", () => {
		assert.equal(call("cmpDec", "9", "10"), -1);
		assert.equal(call("cmpDec", "10", "9"), 1);
		assert.equal(call("cmpDec", "1733312345123456", "1733312345123456"), 0);
		assert.equal(call("cmpDec", "0001", "1"), 0);
		assert.equal(call("cmpDec", "18446744073709551615", "18446744073709551614"), 1);
	});
	test("sortDesc sorts newest first", () => {
		assert.deepEqual(plain(call("sortDesc", ["9", "100", "10", "1733312345123456"])), ["1733312345123456", "100", "10", "9"]);
	});
	test("decShift divides by 10^n", () => {
		assert.equal(call("decShift", "1733312345123456", 6), "1733312345");
		assert.equal(call("decShift", "123", 6), "0");
	});
});

describe("fnv1a8", () => {
	test("standard 32-bit FNV-1a vectors", () => {
		assert.equal(call("fnv1a8", ""), "811c9dc5");
		assert.equal(call("fnv1a8", "a"), "e40c292c");
		assert.equal(call("fnv1a8", "foobar"), "bf9cf968");
	});
	test("8 lower-case hex chars, deterministic", () => {
		const a = call("fnv1a8", "https://example.com/post?id=1");
		assert.match(a, /^[0-9a-f]{8}$/);
		assert.equal(call("fnv1a8", "https://example.com/post?id=1"), a);
		assert.notEqual(call("fnv1a8", "https://example.com/post?id=2"), a);
	});
});

describe("splitIds", () => {
	test("long ids contain commas and are split by pattern", () => {
		const a = LONG + "000661c559b8d191", b = LONG + "000661c559b8d192";
		assert.deepEqual(plain(call("splitIds", `${a},${b}`)), [a, b]);
		assert.deepEqual(plain(call("splitIds", a)), [a]);
	});
	test("decimal lists split on commas", () => {
		assert.deepEqual(plain(call("splitIds", "1,2, 3")), ["1", "2", "3"]);
		assert.deepEqual(plain(call("splitIds", "")), []);
	});
});

describe("stripTracking (PLAN §8.2)", () => {
	test("removes utm_*, fbclid, gclid, mc_eid and keeps the rest in order", () => {
		assert.equal(call("stripTracking", "https://x.test/p?utm_source=a&id=5&fbclid=b&keep=1&gclid=c&mc_eid=d&UTM_Medium=e"), "https://x.test/p?id=5&keep=1");
	});
	test("drops the ? when nothing is left, keeps the fragment", () => {
		assert.equal(call("stripTracking", "https://x.test/p?utm_source=a#top"), "https://x.test/p#top");
	});
	test("leaves URLs without tracking and non-http URLs alone", () => {
		assert.equal(call("stripTracking", "https://x.test/p?a=1&b=2"), "https://x.test/p?a=1&b=2");
		assert.equal(call("stripTracking", "tag:google.com,2005:reader/item/1?utm_x=1"), "tag:google.com,2005:reader/item/1?utm_x=1");
	});
});

describe("text unescaping (PLAN §8.4, §8.6)", () => {
	test("unescapeCompat reverses fullwidth ＆＜＞ only", () => {
		assert.equal(call("unescapeCompat", "Tom ＆ Jerry ＜3 ＞ ’x’ ？"), "Tom & Jerry <3 > ’x’ ？");
	});
	test("unescapeExtended also reverses ＂＾？＼／，； but not ’", () => {
		assert.equal(call("unescapeExtended", "A／B，C；D？E＂F＾G＼H ’"), "A/B,C;D?E\"F^G\\H ’");
	});
	test("decodeEntities: named and numeric", () => {
		assert.equal(call("decodeEntities", "&amp; &lt; &gt; &quot; &#39; &#x27; &#8217; &bogus;"), "& < > \" ' ' ’ &bogus;");
	});
	test("cleanText collapses whitespace and decodes", () => {
		assert.equal(call("cleanText", "  Tom ＆amp; \n Jerry  "), "Tom & Jerry");
		assert.equal(call("cleanText", null), "");
	});
});

describe("URL resolution and absolutize (PLAN §8.5)", () => {
	const base = "https://blog.test/posts/2024/entry.html";
	test("resolveUrl", () => {
		assert.equal(call("resolveUrl", "/img/a.png", base), "https://blog.test/img/a.png");
		assert.equal(call("resolveUrl", "a.png", base), "https://blog.test/posts/2024/a.png");
		assert.equal(call("resolveUrl", "../a.png", base), "https://blog.test/posts/a.png");
		assert.equal(call("resolveUrl", "//cdn.test/x.png", base), "https://cdn.test/x.png");
		assert.equal(call("resolveUrl", "https://other.test/", base), "https://other.test/");
	});
	test("absolutize rewrites only relative src/href", () => {
		const html = `<img src="/a.png"><a href='b.html'>b</a><a href="#f">f</a><a href="mailto:x@y.test">m</a><img src="data:image/png;base64,AA"><img src="//cdn.test/c.png"><a href="https://abs.test/">abs</a>`;
		const out = call("absolutize", html, base);
		assert.match(out, /src="https:\/\/blog\.test\/a\.png"/);
		assert.match(out, /href="https:\/\/blog\.test\/posts\/2024\/b\.html"/);
		assert.match(out, /href="#f"/);
		assert.match(out, /href="mailto:x@y\.test"/);
		assert.match(out, /src="data:image\/png;base64,AA"/);
		assert.match(out, /src="\/\/cdn\.test\/c\.png"/);
		assert.match(out, /href="https:\/\/abs\.test\/"/);
	});
	test("absolutize without a usable base is a no-op", () => {
		assert.equal(call("absolutize", `<img src="/a.png">`, ""), `<img src="/a.png">`);
	});
});

describe("HTML sanitising (PLAN §8.5, R22)", () => {
	test("https iframes are kept and get a sandbox", () => {
		const out = call("sanitizeIframes", `<iframe src="https://v.test/embed/1" allowfullscreen></iframe>`);
		assert.match(out, /<iframe[^>]*src="https:\/\/v\.test\/embed\/1"/);
		assert.match(out, /sandbox="/);
	});
	test("an existing sandbox is not duplicated", () => {
		const out = call("sanitizeIframes", `<iframe sandbox="allow-scripts" src="https://v.test/e"></iframe>`);
		assert.equal((out.match(/sandbox/g) ?? []).length, 1);
	});
	test("javascript:/missing src iframes are removed; other schemes become links", () => {
		assert.equal(call("sanitizeIframes", `<iframe src="javascript:alert(1)"></iframe>`), "");
		assert.equal(call("sanitizeIframes", `<iframe></iframe>`), "");
		assert.match(call("sanitizeIframes", `<iframe src="ftp://f.test/x"></iframe>`), /<a href="ftp:\/\/f\.test\/x">/);
	});
	test("sanitizeHtml strips script, style and on* handlers", () => {
		const out = call("sanitizeHtml", `<p onclick="x()">T</p><script>alert(1)</script><style>p{}</style><img src="a.png" onerror='y()'><a href="javascript:z()">z</a>`);
		assert.doesNotMatch(out, /<script|<style|onclick|onerror|javascript:/i);
		assert.match(out, /<p>T<\/p>/);
	});
});

describe("allowlist sanitiser (PLAN §8.5 step 4)", () => {
	const base = "https://ex.test/a/";
	/** @param {string} html @param {string} [b] */
	const clean = (html, b = base) => /** @type {string} */ (call("sanitizeHtml", html, b));
	/** Nothing that can run script survives, with or without a base. @param {string} out */
	const assertInert = (out) => {
		assert.doesNotMatch(out, /\son[a-z]+\s*=|javascript:|vbscript:|<svg|<math|<object|<embed|<meta|<base|<script|<style|<form|xlink|srcdoc|data=/i);
		assert.doesNotMatch(out, /&#0*106;|&#0*1;/, "no entity-encoded scheme left in an attribute");
	};
	const payloads = [
		`<img alt="a>b" onerror="alert(1)" src=x>`,
		`<svg/onload=alert(1)>`,
		`<a href=javascript:alert(1)>x</a>`,
		`<svg><a xlink:href="javascript:alert(1)">x</a></svg>`,
		`<object data="javascript:alert(1)"></object>`,
		`<embed src="javascript:alert(1)">`,
		`<meta http-equiv=refresh content="0;url=javascript:alert(1)">`,
		`<base href="javascript:alert(1)//">`,
		`<a href="&#106;avascript:alert(1)">j</a>`,
		`<a href="&#1;javascript:alert(2)">k</a>`,
		`<a href="java&#x09;script:alert(3)">t</a>`,
		`<a href=" \tJaVaScRiPt:alert(4)">u</a>`,
		`<math><mi xlink:href="javascript:alert(5)">m</mi></math>`,
		`<form action="javascript:alert(6)"><button formaction="javascript:alert(7)">b</button></form>`,
		`<p style="background:url(javascript:alert(8))" onmouseover=alert(9)>p</p>`,
		`<!--><img src=x onerror=alert(10)>-->`,
		`<script>alert(11)</script><scr<script>ipt>alert(12)</script>`,
		`<img src="x" onerror=alert(13)`,
		`<video poster="javascript:alert(14)" src="vbscript:x"></video>`,
		`<iframe src="https://e.test" srcdoc="&lt;script&gt;alert(15)&lt;/script&gt;"></iframe>`,
		`<iframe src="data:text/html,<script>alert(16)</script>"></iframe>`,
	];
	for (const p of payloads) {
		test(`inert: ${p}`, () => {
			assertInert(clean(p));
			assertInert(clean(p, ""));
		});
	}
	test("a quoted '>' does not end the tag", () => {
		assert.equal(clean(`<img alt="a>b" onerror="alert(1)" src=x>`), `<img alt="a&gt;b" src="https://ex.test/a/x">`);
	});
	test("iframes are rebuilt with a forced sandbox; the feed's sandbox and srcdoc are dropped", () => {
		const out = clean(`<iframe src="https://e.test/v" sandbox="allow-scripts allow-same-origin allow-top-navigation allow-popups" name="n" onload="x()" width="560" allowfullscreen></iframe>`);
		assert.equal(out, `<iframe src="https://e.test/v" width="560" allowfullscreen sandbox="allow-scripts allow-same-origin"></iframe>`);
		assert.equal(clean(`<iframe src="https://e.test" srcdoc="&lt;b&gt;x"></iframe>`), `<iframe src="https://e.test" sandbox="allow-scripts allow-same-origin"></iframe>`);
	});
	test("ordinary markup survives; text keeps its entities; a stray < is escaped", () => {
		assert.equal(clean(`<p class="enclosure" data-type="audio/mpeg">Tom &amp; Jerry a < b</p><br/><!-- c -->`), `<p class="enclosure" data-type="audio/mpeg">Tom &amp; Jerry a &lt; b</p><br>`);
		assert.equal(clean(`<a href="b.html#f">l</a><a href="#top">t</a><a href="mailto:x@y.test">m</a>`), `<a href="https://ex.test/a/b.html#f">l</a><a href="#top">t</a><a href="mailto:x@y.test">m</a>`);
		assert.equal(clean(`<img src="data:image/png;base64,AA">`), `<img src="data:image/png;base64,AA">`);
	});
	test("plain-text content is entity-decoded before it is escaped (no double escaping)", () => {
		const body = call("itemBody", { id: LONG + "0001", summary: { content: "Tom &amp; Jerry&#039;s &quot;live&quot; a &lt; b" } }, base);
		assert.equal(body, "<p>Tom &amp; Jerry's &quot;live&quot; a &lt; b</p>");
	});
});

describe("media (PLAN §8.8, R21, R23)", () => {
	test("mediaKind: a non-empty type decides", () => {
		assert.equal(call("mediaKind", "image/jpeg", "https://x.test/a"), "image");
		assert.equal(call("mediaKind", "video/mp4", "https://x.test/a.mp3"), "video");
		assert.equal(call("mediaKind", "audio/mpeg", "https://x.test/a"), "audio");
		assert.equal(call("mediaKind", "application/x-shockwave-flash", "https://x.test/a.jpg"), null);
	});
	test("mediaKind: an empty type is inferred from the URL", () => {
		assert.equal(call("mediaKind", "", "https://x.test/a.webp?x=1"), "image");
		assert.equal(call("mediaKind", "", "https://x.test/a.m4a"), "audio");
		assert.equal(call("mediaKind", "", "https://x.test/a.webm#t"), "video");
		assert.equal(call("mediaKind", "", "https://x.test/live.m3u8"), "video");
		assert.equal(call("mediaKind", null, "https://x.test/page"), null);
	});
	test("mediaFor sets mediaType except for images Tapestry recognises by extension", () => {
		assert.deepEqual(plain(call("mediaFor", "https://x.test/a.jpg", "image")), { kind: "media", url: "https://x.test/a.jpg" });
		assert.deepEqual(plain(call("mediaFor", "https://x.test/a.webp", "image")), { kind: "media", url: "https://x.test/a.webp", mediaType: "image" });
		assert.deepEqual(plain(call("mediaFor", "https://x.test/a.mp4", "video")), { kind: "media", url: "https://x.test/a.mp4", mediaType: "video" });
		assert.deepEqual(plain(call("mediaFor", "https://x.test/a.mp3", "audio")), { kind: "media", url: "https://x.test/a.mp3", mediaType: "audio" });
	});
	test("thumbnailsFrom finds enclosure-thumbnail images only, decoded and absolute", () => {
		const html = `<img src="https://x.test/inline.png"><figure class="enclosure"><p><img class="enclosure-thumbnail" src="https://i.test/t.jpg?a=1&amp;b=2" alt="" /></p><p class="enclosure-content"><img class="foo enclosure-thumbnail" src="/rel.png"></p></figure>`;
		assert.deepEqual(plain(call("thumbnailsFrom", html, "https://site.test/post")), ["https://i.test/t.jpg?a=1&b=2", "https://site.test/rel.png"]);
	});
});

describe("fixIcon (PLAN §7.5)", () => {
	test("relative icons resolve against the web root", () => {
		assert.equal(call("fixIcon", "f.php?h=abc", "https://rss.test/sub"), "https://rss.test/sub/f.php?h=abc");
	});
	test("a wrong-host icon is rebuilt on webBase with h and t", () => {
		assert.equal(call("fixIcon", "http://localhost/f.php?h=abc&t=123", "https://rss.test"), "https://rss.test/f.php?h=abc&t=123");
	});
	test("a same-host icon is unchanged; empty stays empty", () => {
		assert.equal(call("fixIcon", "https://rss.test/f.php?h=abc", "https://rss.test"), "https://rss.test/f.php?h=abc");
		assert.equal(call("fixIcon", "", "https://rss.test"), "");
	});
});

describe("readConfig (PLAN §5.2)", () => {
	test("defaults for missing or unknown choices", () => {
		const r = sharedRuntime({ site: "https://rss.test/i/", show: "bogus", maxAge: "", showStatus: "" });
		const cfg = plain(r.call("readConfig"));
		assert.equal(cfg.webBase, "https://rss.test");
		assert.equal(cfg.apiBase, "https://rss.test/api/greader.php");
		assert.equal(cfg.show, "Unread and Read");
		assert.equal(cfg.maxAgeDays, 7);
		assert.equal(cfg.showStatus, "on");
	});
	test("parses N Days and the switch", () => {
		const r = sharedRuntime({ show: "Starred Only", maxAge: "30 Days", showStatus: "off", label: " Tech " });
		const cfg = plain(r.call("readConfig"));
		assert.equal(cfg.show, "Starred Only");
		assert.equal(cfg.maxAgeDays, 30);
		assert.equal(cfg.showStatus, "off");
		assert.equal(cfg.label, "Tech");
	});
	test("label 'All' (the ui-config default), '*' or blank means no filter", () => {
		for (const label of ["All", " all ", "*", ""]) {
			assert.equal(plain(sharedRuntime({ label }).call("readConfig")).label, "", JSON.stringify(label));
		}
	});
});

describe("annotationsFor (PLAN §8.7)", () => {
	const base = { show: "Unread and Read", label: "", showStatus: "on" };
	test("folder · Unread · ★ Starred with uri and no icon", () => {
		const a = plain(call("annotationsFor", { folder: "Tech", read: "0", starred: "1", feedUrl: "https://f.test/" }, base));
		assert.deepEqual(a, [{ kind: "annotation", text: "Tech · Unread · ★ Starred", uri: "https://f.test/" }]);
	});
	test("no Unread part outside Unread and Read; no folder with a label filter", () => {
		const a = plain(call("annotationsFor", { folder: "Tech", read: "0", starred: "0" }, { ...base, show: "Unread Only" }));
		assert.equal(a[0].text, "Tech");
		assert.deepEqual(plain(call("annotationsFor", { folder: "Tech", read: "1", starred: "0" }, { ...base, label: "Tech" })), []);
	});
	test("showStatus off → []", () => {
		assert.deepEqual(plain(call("annotationsFor", { folder: "Tech", read: "0", starred: "1" }, { ...base, showStatus: "off" })), []);
	});
});

describe("mapGroup flag merging (PLAN §8.2, R18)", () => {
	/** @param {string} hex @param {string[]} cats */
	const raw = (hex, cats) => ({
		id: LONG + hex, crawlTimeMsec: "1733312345123", timestampUsec: "1733312345123456", published: 1733312000,
		title: "Same", canonical: [{ href: "https://shared.test/story" }], alternate: [{ href: "https://shared.test/story" }],
		categories: ["user/-/state/com.google/reading-list", ...cats], origin: { streamId: "feed/1", title: "F", htmlUrl: "https://f.test/" },
		summary: { content: `<p>${hex}</p>` },
	});
	test("starred if any, read only if all, representative = smallest id", () => {
		const cfg = sharedRuntime().call("readConfig");
		const item = plain(call("mapGroup", [raw("0000000000000002", ["user/-/state/com.google/read"]), raw("0000000000000001", ["user/-/state/com.google/starred"])], {}, cfg));
		assert.equal(item.metadata.starred, "1");
		assert.equal(item.metadata.read, "0");
		assert.equal(item.metadata.id, LONG + "0000000000000001");
		assert.deepEqual(plain(call("splitIds", item.metadata.ids)), [LONG + "0000000000000001", LONG + "0000000000000002"]);
		assert.deepEqual(item.actions, ["markRead", "refresh", "unstar"]);
	});
	test("read when all members are read", () => {
		const cfg = sharedRuntime().call("readConfig");
		const item = plain(call("mapGroup", [raw("0000000000000001", ["user/-/state/com.google/read"]), raw("0000000000000002", ["user/-/state/com.google/read"])], {}, cfg));
		assert.equal(item.metadata.read, "1");
		assert.equal(item.metadata.starred, "0");
		assert.deepEqual(item.actions, ["markUnread", "refresh", "star"]);
	});
});

describe("sync state (PLAN §7.3, §7.7)", () => {
	test("prune drops ids below the window floor and caps live and x entries", () => {
		/** @type {Record<string, string>} */
		const state = {};
		for (let i = 0; i < 700; i++) state[String(2000000000000000 + i)] = "0:abcdef01";
		for (let i = 0; i < 300; i++) state[String(2000000000100000 + i)] = "x";
		state["1000000000000000"] = "1:abcdef01";
		const out = plain(call("prune", state, "1500000000000000", 500));
		const keys = Object.keys(out);
		assert.ok(!keys.includes("1000000000000000"));
		assert.equal(keys.filter((k) => out[k] !== "x").length, 500);
		assert.ok(keys.filter((k) => out[k] === "x").length <= 200);
		assert.ok(keys.includes("2000000000000699"), "keeps the newest live ids");
		assert.ok(!keys.includes("2000000000000000"), "drops the oldest live ids");
	});
	test("prune keeps the JSON under 90,000 chars", () => {
		/** @type {Record<string, string>} */
		const state = {};
		for (let i = 0; i < 500; i++) state[String(2000000000000000 + i)] = "3:" + "f".repeat(200);
		const out = call("prune", state, "1", 500);
		assert.ok(JSON.stringify(plain(out)).length <= 90000);
	});
	test("prune never evicts ids of the current window W (live or x)", () => {
		/** @type {Record<string, string>} */
		const state = {};
		/** @type {string[]} */
		const W = [];
		for (let i = 0; i < 500; i++) { const id = String(2000000000000000 + i); state[id] = "0:abcdef01"; W.push(id); }
		for (let i = 0; i < 20; i++) state[String(2000000000000600 + i)] = "1:abcdef01";	// left the filter, newer than W
		for (let i = 0; i < 300; i++) { const id = String(2000000000001000 + i); state[id] = "x"; W.push(id); }
		const out = plain(call("prune", state, "1500000000000000", 500, W));
		for (const id of W) assert.ok(id in out, `W id ${id} kept`);
		assert.equal(Object.keys(out).filter((k) => !W.includes(k)).length, 0, "ids outside W give way first");
	});
	test("prune: ids outside W fill what the W ids leave of the cap", () => {
		/** @type {Record<string, string>} */
		const state = {};
		/** @type {string[]} */
		const W = [];
		for (let i = 0; i < 400; i++) { const id = String(2000000000000000 + i); state[id] = "0:abcdef01"; W.push(id); }
		for (let i = 0; i < 300; i++) state[String(2000000000000500 + i)] = "1:abcdef01";
		const out = plain(call("prune", state, "1500000000000000", 500, W));
		assert.equal(Object.keys(out).length, 500);
		assert.ok("2000000000000799" in out && !("2000000000000500" in out), "largest outside ids kept");
	});
	test("parseState rejects junk", () => {
		assert.deepEqual(plain(call("parseState", "not json")), {});
		assert.deepEqual(plain(call("parseState", '{"12":"1:aa","bad":"x","13":5}')), { 12: "1:aa" });
	});
	test("flagsFrom: unknown bits keep the previous value", () => {
		const r = sharedRuntime();
		const U = r.evaluate(`({ ids: new Set(["300"]), floor: "200" })`);
		const S = r.evaluate(`({ ids: new Set(["300", "150"]), floor: "250" })`);
		const flagsFrom = r.global("flagsFrom");
		assert.equal(flagsFrom("300", U, S, 3), 2);   // unread (in U), starred
		assert.equal(flagsFrom("220", U, S, 2), 3);   // read known (not in U → read); star unknown → keeps prev's starred bit
		assert.equal(flagsFrom("100", U, S, null), null);
		// both bits unknown below both floors: prev is kept whole, for each bit
		assert.equal(flagsFrom("100", U, S, 1), 1);   // read stays read (not flipped to unread)
		assert.equal(flagsFrom("100", U, S, 0), 0);
		assert.equal(flagsFrom("100", U, S, 3), 3);
		// read unknown, star known
		const U2 = r.evaluate(`({ ids: new Set(), floor: "250" })`);
		const S2 = r.evaluate(`({ ids: new Set(["220"]), floor: "200" })`);
		assert.equal(flagsFrom("220", U2, S2, 1), 3);
		assert.equal(flagsFrom("220", U2, S2, 0), 2);
	});
	test("computeNeed: `left` is bounded by the floor passed in (windowFloor when W is complete)", () => {
		const r = sharedRuntime();
		const fn = r.global("computeNeed");
		const U = r.evaluate(`({ ids: new Set(["40", "30"]), floor: "30" })`);
		const S = r.evaluate(`({ ids: new Set(), floor: "30" })`);
		// 10 was unread and has been read elsewhere; it is below minW (30).
		const state = r.clone({ 40: "0:aaaaaaaa", 30: "0:bbbbbbbb", 10: "0:cccccccc" });
		assert.deepEqual([...fn(["40", "30"], U, S, state, "30", "Unread Only").left], []);
		const { need, left } = fn(["40", "30"], U, S, state, "5", "Unread Only");
		assert.deepEqual([...need], ["10"]);
		assert.deepEqual([...left], ["10"]);
	});
	test("computeNeed: new ids and changed flags", () => {
		const r = sharedRuntime();
		const fn = r.global("computeNeed");
		const U = r.evaluate(`({ ids: new Set(["30"]), floor: "10" })`);
		const S = r.evaluate(`({ ids: new Set(["20"]), floor: "10" })`);
		const state = r.clone({ 20: "1:aaaaaaaa", 10: "1:bbbbbbbb", 30: "0:cccccccc" });
		const { need } = fn(["40", "30", "20", "10"], U, S, state, "10", "Unread and Read");
		// 40 new; 30 unchanged (unread, unstarred); 20 became starred; 10 unchanged
		assert.deepEqual(plain(need), ["40", "20"]);
	});
});
