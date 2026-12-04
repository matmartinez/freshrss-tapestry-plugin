// @ts-check
// Contract tests: mapping golden checks for every hand-made fixture case (PLAN §8; §11.2 test 12).

import { test, describe, before } from "node:test";
import assert from "node:assert/strict";
import { setup, itemFor, actionsOf, plain, longId } from "../helpers.mjs";

/** @type {ReturnType<typeof setup>} */
let ctx;
/** @type {unknown[]} */
let items;
/** @param {string} key @returns {any} */
const item = (key) => {
	const it = itemFor(items, ctx.keys[key]);
	assert.ok(it, `no item for fixture "${key}"`);
	return it;
};
/** @param {string} key */
const crawlMs = (key) => Number(ctx.keys[key].id.slice(0, -3));

before(async () => {
	ctx = setup();
	items = (await ctx.rt.load()).delivered;
});

describe("mapping (PLAN §8)", () => {
	test("plain article: uri, date, title, body, author, metadata, actions, annotation", () => {
		const it = plain(item("plain"));
		const e = ctx.keys.plain;
		const feed = /** @type {any} */ (ctx.fake.feeds.get(1));
		const icon = `${ctx.fake.baseUrl}/f.php?h=${feed.iconHash}`;
		assert.equal(it.kind, "item");
		assert.equal(it.uri, e.link);
		assert.equal(it.date, new Date(e.published * 1000).toISOString());
		assert.equal(it.title, "A plain unread article");
		assert.match(it.body, /Hello <b>world<\/b>/);
		assert.deepEqual(it.author, { kind: "identity", name: "Tech & Code", username: "Jane Doe", avatar: icon, uri: "https://tech.example.test/" });
		assert.equal(it.attachments, undefined, "no media → attachments unset (Tapestry extracts inline media)");
		assert.deepEqual(it.metadata, { id: longId(e.id), ids: longId(e.id), read: "0", starred: "0", folder: "Tech", feedUrl: "https://tech.example.test/" });
		assert.deepEqual(it.actions, ["markRead", "refresh", "star"]);
		assert.deepEqual(it.annotations, [{ kind: "annotation", text: "Tech · Unread", uri: "https://tech.example.test/" }]);
	});

	test("read+starred: actions and annotation", () => {
		const it = plain(item("readStarred"));
		assert.deepEqual(it.actions, ["markUnread", "refresh", "unstar"]);
		assert.equal(it.annotations[0].text, "Tech · ★ Starred");
	});

	test("no link → uri is the long id", () => {
		assert.equal(item("nolink").uri, longId(ctx.keys.nolink.id));
	});

	test("future-dated post is clamped to the crawl time", () => {
		assert.equal(item("future").date.getTime(), crawlMs("future"));
	});

	test("published = 0 → crawl time", () => {
		assert.equal(item("zeroPublished").date.getTime(), crawlMs("zeroPublished"));
	});

	test("fullwidth/entity title and byline are unescaped", () => {
		const it = item("fullwidth");
		assert.equal(it.title, 'Tom & Jerry <3 > "all" & more');
		assert.equal(it.author.username, "A & B; C");
	});

	test("tracking parameters are stripped from the uri, other params kept in order", () => {
		assert.equal(item("tracking").uri, "https://links.example.test/post?id=5&keep=1");
	});

	test("relative src/href become absolute against the article link", () => {
		const body = item("relative").body;
		assert.match(body, /src="https:\/\/tech\.example\.test\/img\/a\.png"/);
		assert.match(body, /href="https:\/\/tech\.example\.test\/posts\/rel\/about\.html"/);
		assert.match(body, /href="#frag"/);
		assert.match(body, /href="mailto:x@example\.test"/);
		assert.match(body, /src="https:\/\/cdn\.example\.test\/p\.png"/, "protocol-relative takes the article's scheme");
		assert.match(body, /src="data:image\/png;base64,AAAA"/);
	});

	test("plain-text summary is wrapped in paragraphs with <br>", () => {
		assert.equal(item("plaintext").body, "<p>First paragraph &amp; intro.</p><p>Second paragraph line one<br>line two</p>");
	});

	test("enclosures → media attachments with mediaType per §8.8", () => {
		/** @param {string} k */
		const media = (k) => plain(item(k).attachments);
		assert.deepEqual(media("image"), [{ kind: "media", url: "https://cdn.example.test/photo.jpg" }]);
		assert.deepEqual(media("audio"), [{ kind: "media", url: "https://cdn.example.test/ep1.mp3?token=abc", mediaType: "audio" }]);
		assert.deepEqual(media("m3u8"), [{ kind: "media", url: "https://cdn.example.test/live/stream.m3u8", mediaType: "video" }]);
		assert.deepEqual(media("m4a"), [{ kind: "media", url: "https://cdn.example.test/ep2.m4a", mediaType: "audio" }]);
		assert.deepEqual(media("webm"), [{ kind: "media", url: "https://cdn.example.test/clip.webm?dl=1", mediaType: "video" }]);
		assert.deepEqual(media("typelessImage"), [{ kind: "media", url: "https://cdn.example.test/pic.webp", mediaType: "image" }]);
	});

	test("YouTube-style entry: flash enclosure skipped, thumbnail becomes media, https iframe kept sandboxed", () => {
		const it = item("youtube");
		assert.deepEqual(plain(it.attachments), [{ kind: "media", url: "https://i.ytimg.example.test/vi/abc123/hqdefault.jpg" }]);
		assert.match(it.body, /<iframe[^>]*src="https:\/\/www\.youtube-nocookie\.example\.test\/embed\/abc123"[^>]*sandbox=/);
		assert.match(it.body, /class="enclosure"/, "the enclosure figure stays (hidden in the preview via hidden_tag_classes)");
	});

	test("thumbnail-only entry → image media", () => {
		assert.deepEqual(plain(item("thumbOnly").attachments), [{ kind: "media", url: "https://cdn.example.test/thumb.png" }]);
	});

	test("unsafe HTML is cleaned", () => {
		const body = item("unsafe").body;
		assert.doesNotMatch(body, /<script|<style|onclick|onerror|javascript:/i);
		assert.match(body, /https:\/\/cdn\.example\.test\/x\.png/);
		assert.doesNotMatch(body, /<iframe/);
	});

	test("hidden_tag_classes hides FreshRSS's enclosure figure in the preview", () => {
		const cls = /** @type {string[]} */ (ctx.rt.pluginConfig.hidden_tag_classes);
		assert.ok(cls.includes("enclosure"));
	});

	test("labels and categories from FreshRSS's categories don't leak into metadata", () => {
		const it = plain(item("labeled"));
		for (const v of Object.values(it.metadata)) assert.equal(typeof v, "string");
		assert.deepEqual(Object.keys(it.metadata).sort(), ["feedUrl", "folder", "id", "ids", "read", "starred"]);
	});

	test("every delivered item passed runtime validation", () => {
		assert.deepEqual(ctx.rt.validationErrors, []);
		for (const it of items) {
			const acts = actionsOf(it);
			assert.ok(acts.includes("refresh"));
			assert.equal(acts.filter((a) => a === "star" || a === "unstar").length, 1);
			assert.equal(acts.filter((a) => a === "markRead" || a === "markUnread").length, 1);
		}
	});
});

describe("enclosure URLs arrive HTML-escaped (§8.8)", () => {
	test("an enclosure href with several query parameters is entity-decoded", async () => {
		const { fake, rt } = setup({ seed: null });
		fake.addFeed({ name: "Podcast" });
		const e = fake.addEntry({ ageSec: 60, title: "Episode", enclosures: [{ url: "https://cdn.example.test/ep.mp3?token=abc&expires=123", type: "audio/mpeg" }] });
		const r = await rt.load();
		const it = itemFor(r.delivered, e);
		assert.ok(it);
		assert.deepEqual(plain(it.attachments), [{ kind: "media", url: "https://cdn.example.test/ep.mp3?token=abc&expires=123", mediaType: "audio" }]);
	});

	test("an escaped image enclosure and its decoded thumbnail are not duplicated", async () => {
		const { fake, rt } = setup({ seed: null });
		fake.addFeed({ name: "Photos" });
		const url = "https://cdn.example.test/pic.jpg?w=1&h=2";
		const e = fake.addEntry({ ageSec: 60, title: "Pic", enclosures: [{ url, type: "image/jpeg", thumbnails: [url] }] });
		const r = await rt.load();
		assert.deepEqual(plain(itemFor(r.delivered, e).attachments), [{ kind: "media", url }]);
	});
});
