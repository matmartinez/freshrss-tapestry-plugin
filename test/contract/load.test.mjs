// @ts-check
// Contract tests: load() id-set diff (PLAN §7; §11.2 tests 2–5f, 10, 11).

import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { setup, serverCalls, itemFor, actionsOf, windowEntries, plain, longId } from "../helpers.mjs";
import { addBulk } from "../../harness/seed.mjs";

/** @param {import("../../harness/storage.mjs").TapestryStorage} storage */
function storedState(storage) {
	return /** @type {Record<string, string>} */ (JSON.parse(storage.getItem("state") ?? "{}"));
}

/** Distinct Tapestry items expected for a set of entries (same link ⇒ one item). @param {import("../../harness/fake-freshrss.mjs").Entry[]} entries */
function distinctItems(entries) {
	return new Set(entries.map((e) => e.link || e.id)).size;
}

describe("first load (test 2)", () => {
	test("emits read and unread items in the window, in batches of ≤ 50, and saves state", async () => {
		const { fake, rt, storage } = setup();
		addBulk(fake, 120, { feed: 1, startAgeSec: 20000, stepSec: 60, read: (i) => i % 3 === 0, starred: (i) => i % 10 === 0 });
		const inWindow = windowEntries(fake, 7);
		const r = await rt.load();

		assert.deepEqual(r.returned, []);
		assert.equal(r.delivered.length, distinctItems(inWindow));
		assert.ok(r.batches.length >= 3, `batches: ${r.batches.length}`);
		for (const b of r.batches) assert.ok(b.length <= 50);
		const items = /** @type {any[]} */ (r.delivered);
		assert.ok(items.some((i) => i.metadata.read === "1"));
		assert.ok(items.some((i) => i.metadata.read === "0"));
		assert.ok(items.some((i) => i.metadata.starred === "1"));

		const allowed = new Set(inWindow.map((e) => longId(e.id)));
		for (const it of items) for (const id of String(it.metadata.ids).match(/tag:google\.com,2005:reader\/item\/[0-9a-f]+/g) ?? []) assert.ok(allowed.has(id), `${id} outside the window`);

		const state = storedState(storage);
		assert.equal(Object.keys(state).length, inWindow.length);
		for (const v of Object.values(state)) assert.match(v, /^[0-3]:[0-9a-f]{8}$/);
		assert.equal(storage.getItem("configKey"), "Unread and Read||7");
		assert.deepEqual(rt.validationErrors, []);
		assert.deepEqual(rt.violations, []);
		assert.deepEqual(storage.capWarnings, []);
	});

	test("never emits hidden-feed entries, entries older than the window, or old entries with a fresh lastModified (5e)", async () => {
		const { keys, rt } = setup();
		const r = await rt.load();
		for (const k of ["hidden", "old", "oldEdited", "oldStarred"]) assert.equal(itemFor(r.delivered, keys[k]), undefined, k);
	});

	test("ids are requested as s= query parameters with ot = window start", async () => {
		const { fake, rt } = setup();
		await rt.load();
		const idCalls = fake.requests.filter((q) => q.path.endsWith("/stream/items/ids"));
		assert.equal(idCalls.length, 3, "W, U and S");
		const W = idCalls[0].query;
		assert.equal(W.s, "user/-/state/com.google/reading-list");
		const ot = Number(W.ot);
		assert.ok(Math.abs(ot - (Math.floor(Date.now() / 1000) - 7 * 86400)) < 120);
		assert.equal(idCalls[1].query.xt, "user/-/state/com.google/read");
		assert.equal(idCalls[2].query.s, "user/-/state/com.google/reading-list", "S probes the window's own stream");
		assert.equal(idCalls[2].query.it, "user/-/state/com.google/starred");
		for (const c of fake.requests.filter((q) => q.path.endsWith("/stream/items/contents"))) {
			assert.equal(c.method, "POST");
			assert.match(c.headers["content-type"], /application\/x-www-form-urlencoded/);
			assert.match(c.body ?? "", /^i=\d+(&i=\d+)*$/);
		}
	});
});

describe("steady state (test 3)", () => {
	test("a second load with no changes makes only subscription/list + id requests and emits nothing", async () => {
		const { fake, rt } = setup();
		await rt.load();
		const from = fake.requests.length;
		const r = await rt.load();
		assert.equal(r.delivered.length, 0);
		assert.deepEqual(serverCalls(fake, from), [
			"GET /reader/api/0/subscription/list",
			"GET /reader/api/0/stream/items/ids",
			"GET /reader/api/0/stream/items/ids",
			"GET /reader/api/0/stream/items/ids",
		]);
	});
});

describe("changes between loads", () => {
	test("test 4: starred/read in another client → exactly those items re-emitted with the same uri and date", async () => {
		const { fake, keys, rt } = setup();
		const first = await rt.load();
		const plainBefore = /** @type {any} */ (itemFor(first.delivered, keys.plain));
		const starredBefore = /** @type {any} */ (itemFor(first.delivered, keys.starred));
		fake.setStarred(keys.plain.id, true);
		fake.setRead(keys.starred.id, true);

		const r = await rt.load();
		assert.equal(r.delivered.length, 2);
		const p = /** @type {any} */ (itemFor(r.delivered, keys.plain));
		const s = /** @type {any} */ (itemFor(r.delivered, keys.starred));
		assert.equal(p.uri, plainBefore.uri);
		assert.equal(p.date.getTime(), plainBefore.date.getTime());
		assert.equal(p.metadata.starred, "1");
		assert.deepEqual(actionsOf(p), ["markRead", "refresh", "unstar"]);
		assert.match(p.annotations[0].text, /★ Starred/);
		assert.equal(s.uri, starredBefore.uri);
		assert.equal(s.date.getTime(), starredBefore.date.getTime());
		assert.equal(s.metadata.read, "1");
		assert.deepEqual(actionsOf(s), ["markUnread", "refresh", "unstar"]);
		assert.doesNotMatch(s.annotations[0].text, /Unread/);

		assert.equal((await rt.load()).delivered.length, 0, "settles");
	});

	test("test 5: a new entry → only that entry is emitted", async () => {
		const { fake, rt } = setup();
		await rt.load();
		const e = fake.addEntry({ feed: 1, ageSec: 5, title: "Fresh off the press" });
		const r = await rt.load();
		assert.equal(r.delivered.length, 1);
		assert.equal(/** @type {any} */ (r.delivered[0]).title, "Fresh off the press");
		assert.equal(/** @type {any} */ (r.delivered[0]).metadata.id, longId(e.id));
	});

	test("test 5a: a late-committed entry with an id older than the previous load is still emitted (R10/R16)", async () => {
		const { fake, rt } = setup();
		const late = fake.addEntry({ feed: 1, ageSec: 7200, title: "Committed late" }, { pending: true });
		const first = await rt.load();
		assert.equal(itemFor(first.delivered, late), undefined);
		fake.commit();
		const r = await rt.load();
		assert.equal(r.delivered.length, 1);
		assert.ok(itemFor(r.delivered, late));
	});

	test("test 5b: 600 new entries → newest 500 emitted, state holds 500, next load emits nothing (R11/R17)", async () => {
		const { fake, rt, storage } = setup();
		await rt.load();
		const bulk = addBulk(fake, 600, { feed: 1, startAgeSec: 1, stepSec: 1 });
		const r = await rt.load();
		assert.equal(r.delivered.length, 500);
		const want = new Set(bulk.slice(0, 500).map((e) => longId(e.id)));
		for (const it of /** @type {any[]} */ (r.delivered)) assert.ok(want.has(it.metadata.id));
		const state = storedState(storage);
		assert.equal(Object.values(state).filter((v) => v !== "x").length, 500);
		assert.equal((await rt.load()).delivered.length, 0);
	});

	test("test 5e: editing an entry older than the window emits nothing (R14)", async () => {
		const { fake, keys, rt } = setup();
		await rt.load();
		fake.editContent(keys.old.id, "<p>edited</p>");
		assert.equal((await rt.load()).delivered.length, 0);
	});

	test("test 5f: an id dropped by an extension is marked x and never requested again (R24)", async () => {
		const { fake, keys, rt, storage } = setup();
		fake.dropIds.add(keys.plain.id);
		const r = await rt.load();
		assert.equal(itemFor(r.delivered, keys.plain), undefined);
		assert.equal(storedState(storage)[keys.plain.id], "x");
		const from = fake.requests.length;
		await rt.load();
		const bodies = fake.requests.slice(from).filter((q) => q.path.endsWith("/stream/items/contents")).map((q) => q.body ?? "");
		assert.ok(bodies.every((b) => !b.includes(keys.plain.id)));
	});

	test("a purged entry does not break the load", async () => {
		const { fake, keys, rt } = setup();
		await rt.load();
		fake.purge(keys.plain.id);
		await assert.doesNotReject(rt.load());
	});

	test("wiped storage (Clear Cache) → re-login and full backfill", async () => {
		const { fake, rt, storage } = setup();
		const first = await rt.load();
		storage.wipe();
		const from = fake.requests.length;
		const r = await rt.load();
		assert.equal(r.delivered.length, first.delivered.length);
		assert.ok(serverCalls(fake, from).includes("POST /accounts/ClientLogin"));
	});

	test("a failure mid-load throws and leaves state unchanged; the next load recovers", async () => {
		const { fake, rt, storage } = setup();
		addBulk(fake, 120, { feed: 1, startAgeSec: 20000, stepSec: 60 });
		fake.failNext(/\/stream\/items\/contents$/, 500, 1);
		await assert.rejects(rt.load(), /FreshRSS error 500/);
		assert.equal(storage.getItem("state"), null);
		const r = await rt.load();
		assert.equal(r.delivered.length, distinctItems(windowEntries(fake, 7)));
	});

	test("subscription/list failing is not fatal (items fall back to origin title, no avatar)", async () => {
		const { fake, keys, rt } = setup();
		fake.failNext(/\/subscription\/list$/, 500, 1);
		const r = await rt.load();
		const p = /** @type {any} */ (itemFor(r.delivered, keys.plain));
		assert.equal(p.author.name, "Tech & Code");
		assert.equal(p.author.avatar, undefined);
	});
});

describe("uri groups split across content requests (R18)", () => {
	/** A newer starred entry and an older unstarred one share a link, with 60 entries between them. */
	function splitSetup() {
		const ctx = setup({ seed: { feeds: [{ id: 1, name: "A", category: "A" }, { id: 2, name: "B", category: "B" }], entries: [] } });
		const A = ctx.fake.addEntry({ feed: 1, ageSec: 100, link: "https://shared.example.test/x", title: "A", starred: true });
		addBulk(ctx.fake, 60, { feed: 1, startAgeSec: 200, stepSec: 10 });
		const B = ctx.fake.addEntry({ feed: 2, ageSec: 5000, link: "https://shared.example.test/x", title: "B" });
		return { ...ctx, A, B };
	}

	test("first load: one item with both ids, the older member's date and merged flags", async () => {
		const { fake, rt, A, B } = splitSetup();
		const r = await rt.load();
		const hits = /** @type {any[]} */ (r.delivered).filter((i) => i.uri === "https://shared.example.test/x");
		assert.equal(hits.length, 1, "emitted once");
		const it = hits[0];
		assert.equal(it.metadata.id, longId(B.id), "representative = smallest id");
		assert.ok(it.metadata.ids.includes(longId(A.id)) && it.metadata.ids.includes(longId(B.id)));
		assert.equal(it.metadata.starred, "1");
		assert.equal(it.title, "B");
		assert.equal(r.delivered.length, 61);
		assert.ok(r.batches.length >= 2);
		await rt.performAction("markRead", it);
		assert.equal(fake.entry(A.id).read, true);
		assert.equal(fake.entry(B.id).read, true);
		assert.equal((await rt.load()).delivered.length, 0);
	});
});

describe("state pruning keeps the window (§7.7)", () => {
	for (const mode of ["Unread Only", "Starred Only"]) {
		test(`${mode}: entries leaving the filter do not push window ids out of state (no refetch churn)`, async () => {
			const { fake, rt } = setup({ seed: { feeds: [{ id: 1, name: "A", category: "A" }], entries: [] }, vars: { show: mode } });
			const es = addBulk(fake, 600, { feed: 1, startAgeSec: 60, stepSec: 60, starred: mode === "Starred Only" ? () => true : undefined });
			assert.equal((await rt.load()).delivered.length, 500);
			for (let i = 100; i < 120; i++) mode === "Starred Only" ? fake.setStarred(es[i].id, false) : fake.setRead(es[i].id, true);
			assert.equal((await rt.load()).delivered.length, 40, "20 left the filter + 20 moved into the newest 500");
			for (let n = 0; n < 3; n++) {
				const from = fake.requests.length;
				const r = await rt.load();
				assert.equal(r.delivered.length, 0);
				assert.equal(fake.requests.slice(from).filter((q) => q.path.endsWith("/items/contents")).length, 0);
			}
		});
	}

	test("more than MAX_GONE dropped ids in the window are never re-requested (5f)", async () => {
		const { fake, rt } = setup({ seed: { feeds: [{ id: 1, name: "A", category: "A" }], entries: [] } });
		const es = addBulk(fake, 300, { feed: 1, startAgeSec: 60, stepSec: 60 });
		for (let i = 0; i < 250; i++) fake.dropIds.add(es[i].id);
		assert.equal((await rt.load()).delivered.length, 50);
		for (let n = 0; n < 2; n++) {
			const from = fake.requests.length;
			await rt.load();
			assert.equal(fake.requests.slice(from).filter((q) => q.path.endsWith("/items/contents")).length, 0);
		}
	});
});

describe("transport and parse failures (§10)", () => {
	test("a 50-id contents request that fails in the transport is retried as requests of 10", async () => {
		const { fake, rt } = setup({ seed: { feeds: [{ id: 1, name: "A", category: "A" }], entries: [] } });
		addBulk(fake, 60, { feed: 1, startAgeSec: 60, stepSec: 60 });
		fake.failNetworkNext(/\/stream\/items\/contents$/, 1);
		const r = await rt.load();
		assert.equal(r.delivered.length, 60);
		const sizes = fake.requests.filter((q) => q.path.endsWith("/items/contents")).map((q) => (q.body ?? "").split("&").length);
		assert.deepEqual(sizes, [50, 10, 10, 10, 10, 10, 10]);
	});

	test("an unreachable server → \"Couldn't reach FreshRSS:\" and no state written", async () => {
		const { fake, rt, storage } = setup();
		fake.failNetworkNext(/./, 1000);
		await assert.rejects(rt.load(), /^Error: Couldn't reach FreshRSS: /);
		assert.equal(storage.getItem("state"), null);
	});

	test("a 200 with a non-JSON body mid-load → 'Unexpected response' with the path; state not written; next load recovers", async () => {
		const { fake, rt, storage } = setup();
		fake.failNext(/\/stream\/items\/contents$/, 200, 1, "<html><body>Proxy error</body></html>");
		await assert.rejects(rt.load(), /Unexpected response from FreshRSS \(\/reader\/api\/0\/stream\/items\/contents\)/);
		assert.equal(storage.getItem("state"), null);
		const r = await rt.load();
		assert.equal(r.delivered.length, distinctItems(windowEntries(fake, 7)));
	});
});

describe("idList paging (test 2, §7.6)", () => {
	test("pages with c= past IDS_PAGE without duplicates", async () => {
		const { fake, rt } = setup({ seed: { feeds: [{ id: 1, name: "A", category: "A" }], entries: [] } });
		addBulk(fake, 1500, { feed: 1, startAgeSec: 60, stepSec: 10 });
		const idList = rt.global("idList");
		const from = fake.requests.length;
		const res = /** @type {{ ids: string[], more: boolean }} */ (await idList(rt.clone({ s: "user/-/state/com.google/reading-list" }), 1400));
		const ids = res.ids;
		assert.equal(res.more, true, "cut at the limit with a continuation left");
		assert.equal(ids.length, 1400);
		assert.equal(new Set(ids).size, 1400);
		const calls = fake.requests.slice(from).filter((q) => q.path.endsWith("/stream/items/ids"));
		assert.equal(calls.length, 2);
		assert.equal(calls[0].query.n, "1000");
		assert.equal(calls[1].query.n, "400");
		assert.match(calls[1].query.c ?? "", /^\d+$/);
	});

	test("reports more=false when the stream ran out before the limit", async () => {
		const { fake, rt } = setup({ seed: { feeds: [{ id: 1, name: "A", category: "A" }], entries: [] } });
		addBulk(fake, 1500, { feed: 1, startAgeSec: 60, stepSec: 10 });
		const idList = rt.global("idList");
		const res = /** @type {{ ids: string[], more: boolean }} */ (await idList(rt.clone({ s: "user/-/state/com.google/reading-list" }), 2000));
		assert.equal(res.ids.length, 1500);
		assert.equal(res.more, false);
	});
});

describe("configuration changes (test 10)", () => {
	for (const [name, value] of /** @type {[string, string][]} */ ([["show", "Unread Only"], ["label", "Tech"], ["maxAge", "14 Days"]])) {
		test(`changing ${name} resets the state and backfills`, async () => {
			const { rt, storage } = setup();
			await rt.load();
			const before = storage.getItem("configKey");
			rt.setVariables({ [name]: value });
			const r = await rt.load();
			assert.ok(r.delivered.length > 0, "backfilled");
			assert.notEqual(storage.getItem("configKey"), before);
		});
	}
});

describe("storage cap (test 11)", () => {
	test("5,000 entries in the window never push storage over 100k", async () => {
		const { fake, rt, storage } = setup({ seed: { feeds: [{ id: 1, name: "Bulk", category: "Bulk" }], entries: [] } });
		addBulk(fake, 5000, { feed: 1, startAgeSec: 16000, stepSec: 60, read: (i) => i % 2 === 0, linkPrefix: "https://bulk.example.test/a-rather-long-path/that/makes/uris/longer?article=" });
		const r = await rt.load();
		assert.equal(r.delivered.length, 500);
		assert.deepEqual(storage.capWarnings, []);
		assert.ok(storage.size() < 100000);
		assert.ok((storage.getItem("state") ?? "").length <= 90000);
		assert.equal((await rt.load()).delivered.length, 0);
		assert.deepEqual(plain(storage.capWarnings), []);
	});
});
