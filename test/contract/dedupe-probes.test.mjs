// @ts-check
// Contract tests: duplicate links across feeds (R18, test 5c) and bounded id probes (R15/R25, 5d).

import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { setup, itemFor, actionsOf, longId, STATE_READ, STATE_STARRED } from "../helpers.mjs";
import { addBulk } from "../../harness/seed.mjs";

describe("same link in two feeds (test 5c)", () => {
	test("one item, starred if any, unread unless all read, metadata.ids lists both", async () => {
		const { keys, rt } = setup();
		const r = await rt.load();
		const a = itemFor(r.delivered, keys.dupA);
		const b = itemFor(r.delivered, keys.dupB);
		assert.ok(a);
		assert.equal(a, b, "one item for both entries");
		assert.equal(r.delivered.filter((i) => /** @type {any} */ (i).uri === "https://shared.example.test/story").length, 1);
		assert.equal(a.metadata.starred, "1");
		assert.equal(a.metadata.read, "0");
		assert.ok(a.metadata.ids.includes(longId(keys.dupA.id)));
		assert.ok(a.metadata.ids.includes(longId(keys.dupB.id)));
		assert.equal(a.metadata.id, longId(keys.dupB.id), "representative = smallest id");
		assert.deepEqual(actionsOf(a), ["markRead", "refresh", "unstar"]);
	});

	test("actions send every member as repeated i= and update both entries", async () => {
		const { fake, keys, rt } = setup();
		const r = await rt.load();
		const item = itemFor(r.delivered, keys.dupA);
		const from = fake.requests.length;
		await rt.performAction("markRead", item);
		const edit = fake.requests.slice(from).find((q) => q.path.endsWith("/edit-tag"));
		assert.ok(edit);
		const iParams = (edit?.body ?? "").split("&").filter((p) => p.startsWith("i="));
		assert.deepEqual(iParams.map((p) => decodeURIComponent(p.slice(2))).sort(), [longId(keys.dupA.id), longId(keys.dupB.id)].sort());
		assert.ok((edit?.body ?? "").includes(`a=${encodeURIComponent(STATE_READ)}`));
		assert.equal(fake.entry(keys.dupA.id).read, true);
		assert.equal(fake.entry(keys.dupB.id).read, true);
		await rt.performAction("unstar", item);
		assert.equal(fake.entry(keys.dupA.id).starred, false);
		assert.equal(fake.entry(keys.dupB.id).starred, false);
	});

	test("a change to one member re-emits the whole group with merged flags", async () => {
		const { fake, keys, rt } = setup();
		await rt.load();
		fake.setRead(keys.dupA.id, true); // now both read
		const r = await rt.load();
		const item = itemFor(r.delivered, keys.dupA);
		assert.ok(item);
		assert.equal(r.delivered.length, 1);
		assert.equal(item.metadata.read, "1");
		assert.equal(item.metadata.starred, "1");
		assert.ok(item.metadata.ids.includes(longId(keys.dupB.id)));
	});

	test("a new duplicate arriving later keeps the original item's date (smallest id stays representative)", async () => {
		const { fake, keys, rt } = setup();
		const first = await rt.load();
		const before = itemFor(first.delivered, keys.dupA);
		const dupC = fake.addEntry({ feed: 2, ageSec: 1, title: "Shared story (feed C)", link: "https://shared.example.test/story" });
		const r = await rt.load();
		const after = itemFor(r.delivered, dupC);
		assert.ok(after);
		assert.equal(after.uri, before.uri);
		assert.equal(after.date.getTime(), before.date.getTime());
		assert.equal(after.metadata.id, before.metadata.id);
		assert.equal(after.title, before.title);
	});
});

describe("bounded probes (test 5d)", () => {
	const READING_LIST = "user/-/state/com.google/reading-list";

	test("idProbe pages with continuation, stops at IDS_MAX, and reports the last id as its floor", async () => {
		const { fake, rt } = setup({ seed: { feeds: [{ id: 1, name: "Big", category: "Big" }], entries: [] } });
		const es = addBulk(fake, 5200, { feed: 1, startAgeSec: 60, stepSec: 60, starred: () => true });
		const idProbe = rt.global("idProbe");
		const from = fake.requests.length;
		const minW = es[es.length - 1].id;
		const p = /** @type {{ ids: Set<string>, floor: string }} */ (await idProbe(rt.clone({ s: READING_LIST, it: STATE_STARRED }), minW));
		const calls = fake.requests.slice(from).filter((q) => q.path.endsWith("/stream/items/ids"));
		assert.equal(calls.length, 5, "5 pages of 1,000 = IDS_MAX");
		assert.ok(calls.slice(1).every((q) => /^\d+$/.test(q.query.c ?? "")), "pages 2..5 use c=");
		for (const q of calls) assert.ok(Number(q.query.n) <= 1000);
		assert.equal(p.ids.size, 5000);
		assert.equal(p.floor, es[4999].id, "floor = the last id returned, not minW");
	});

	test("idProbe that passes below minW is complete down to minW", async () => {
		const { fake, rt } = setup({ seed: { feeds: [{ id: 1, name: "A", category: "A" }], entries: [] } });
		const es = addBulk(fake, 1500, { feed: 1, startAgeSec: 60, stepSec: 60 });
		const idProbe = rt.global("idProbe");
		const p = /** @type {{ ids: Set<string>, floor: string }} */ (await idProbe(rt.clone({ s: READING_LIST }), es[100].id));
		assert.equal(p.floor, es[100].id);
	});

	// The probes run on the window's own stream, so with the real IDS_MAX they cannot overflow
	// (W already holds the newest MAX_ITEMS ids ≥ minW). Shrink the paging constants so the
	// unknown-below-floor path runs inside a real load.
	for (const mode of ["Unread and Read", "Starred Only", "Unread Only"]) {
		test(`${mode}: ids below an overflowing probe's floor keep their stored flags (not refetched, not flipped)`, async () => {
			const { fake, rt } = setup({ seed: { feeds: [{ id: 1, name: "A", category: "A" }], entries: [] }, vars: { show: mode } });
			rt.evaluate("IDS_PAGE = 2; IDS_MAX = 4;");
			// Newest first. Starred and unread throughout, except two read entries below the U floor
			// (not in Unread Only, where the window is the unread set itself).
			const es = addBulk(fake, 10, { feed: 1, startAgeSec: 60, stepSec: 60, starred: () => true, read: (i) => mode !== "Unread Only" && (i === 7 || i === 8) });
			const first = await rt.load();
			assert.equal(first.delivered.length, 10);
			for (let n = 0; n < 2; n++) {
				const from = fake.requests.length;
				const r = await rt.load();
				assert.equal(r.delivered.length, 0, `load ${n + 2} re-emits nothing`);
				assert.equal(fake.requests.slice(from).filter((q) => q.path.endsWith("/items/contents")).length, 0);
				const probes = fake.requests.slice(from).filter((q) => q.path.endsWith("/stream/items/ids"));
				assert.ok(probes.some((q) => q.query.c), "a probe paged and stopped at IDS_MAX");
			}
			// A change above the floor is still seen.
			if (mode === "Starred Only") fake.setStarred(es[0].id, false);
			else fake.setRead(es[0].id, true);
			const r = await rt.load();
			assert.equal(r.delivered.length, 1);
			assert.equal(/** @type {any} */ (r.delivered[0]).metadata.id, longId(es[0].id));
		});
	}
});
