// @ts-check
// Contract tests: Show modes and label streams (PLAN §7.1; §11.2 tests 9 and 9a).

import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { setup, itemFor, STATE_READ, STATE_STARRED } from "../helpers.mjs";
import { PRIORITY } from "../../harness/fake-freshrss.mjs";

/** @param {unknown[]} items */
const texts = (items) => items.flatMap((i) => (/** @type {any} */ (i).annotations ?? []).map((/** @type {any} */ a) => a.text));

describe("Unread Only (test 9)", () => {
	test("W is filtered with xt=read; no unread probe; no 'Unread' annotation; only unread items", async () => {
		const { fake, rt } = setup({ vars: { show: "Unread Only" } });
		const r = await rt.load();
		assert.ok(r.delivered.length > 0);
		for (const it of /** @type {any[]} */ (r.delivered)) assert.equal(it.metadata.read, "0");
		const idCalls = fake.requests.filter((q) => q.path.endsWith("/stream/items/ids"));
		assert.equal(idCalls.length, 2, "W and S only");
		assert.equal(idCalls[0].query.xt, STATE_READ);
		assert.equal(idCalls[1].query.s, "user/-/state/com.google/reading-list");
		assert.equal(idCalls[1].query.it, STATE_STARRED);
		assert.ok(texts(r.delivered).every((t) => !/Unread/.test(t)));
	});

	test("an item read elsewhere is re-emitted as read and kept (Q6)", async () => {
		const { fake, keys, rt } = setup({ vars: { show: "Unread Only" } });
		await rt.load();
		fake.setRead(keys.plain.id, true);
		const r = await rt.load();
		const p = itemFor(r.delivered, keys.plain);
		assert.ok(p);
		assert.equal(p.metadata.read, "1");
		assert.equal((await rt.load()).delivered.length, 0, "settles");
	});
});

describe("Starred Only (test 9)", () => {
	test("shows starred entries crawled inside the window only (R2)", async () => {
		const { keys, rt } = setup({ vars: { show: "Starred Only" } });
		const r = await rt.load();
		for (const it of /** @type {any[]} */ (r.delivered)) assert.equal(it.metadata.starred, "1");
		for (const k of ["starred", "readStarred", "dupA"]) assert.ok(itemFor(r.delivered, keys[k]), k);
		assert.equal(itemFor(r.delivered, keys.oldStarred), undefined);
		assert.equal(itemFor(r.delivered, keys.plain), undefined);
	});

	test("the label is ignored in Starred Only (Q4)", async () => {
		const { keys, rt } = setup({ vars: { show: "Starred Only", label: "Audio" } });
		const r = await rt.load();
		assert.ok(itemFor(r.delivered, keys.starred));
	});

	test("unstarring elsewhere re-emits the item as unstarred", async () => {
		const { fake, keys, rt } = setup({ vars: { show: "Starred Only" } });
		await rt.load();
		fake.setStarred(keys.starred.id, false);
		const r = await rt.load();
		const s = itemFor(r.delivered, keys.starred);
		assert.ok(s);
		assert.equal(s.metadata.starred, "0");
		assert.ok(s.actions.has("star"));
	});
});

describe("labels (test 9a, R12)", () => {
	const cases = /** @type {const} */ ([
		["News/World", ["slash", "important"]],
		["Café Society", ["cafe"]],
		["Read Later", ["labeled"]],
		["Tech", ["plain", "read", "starred", "readStarred", "tracking", "plaintext"]],
	]);
	for (const [label, expected] of cases) {
		test(`label ${JSON.stringify(label)} goes only through s= and selects its entries`, async () => {
			const { fake, keys, rt } = setup({ vars: { label } });
			const r = await rt.load();
			for (const k of expected) assert.ok(itemFor(r.delivered, keys[k]), `${label}: ${k}`);
			assert.equal(itemFor(r.delivered, keys.audio), undefined);
			assert.equal(itemFor(r.delivered, keys.hidden), undefined);
			for (const q of fake.requests) {
				assert.ok(!decodeURIComponent(q.path).includes(label), `label in path: ${q.path}`);
			}
			const W = fake.requests.find((q) => q.path.endsWith("/stream/items/ids"));
			assert.equal(W?.query.s, `user/-/label/${label}`);
			const ann = texts(r.delivered);
			assert.ok(ann.every((t) => !t.startsWith(`${label} ·`) && t !== label), "folder is not repeated in the annotation when filtering by label");
		});
	}

	test("a label that disappeared after verify → empty load, no error", async () => {
		const { rt } = setup({ vars: { label: "Gone" } });
		const r = await rt.load();
		assert.equal(r.delivered.length, 0);
	});
});

describe("Look Back", () => {
	test("1 Day only includes entries crawled in the last day", async () => {
		const { fake, rt } = setup({ vars: { maxAge: "1 Day" } });
		const e = fake.addEntry({ feed: 1, ageSec: 2 * 86400, title: "two days old" });
		const r = await rt.load();
		assert.equal(itemFor(r.delivered, e), undefined);
		assert.ok(r.delivered.length > 0);
	});
});

describe("entries leaving the filter at the bottom of the window (§7.4 complete)", () => {
	for (const mode of ["Unread Only", "Starred Only"]) {
		test(`${mode}: the OLDEST matching entry leaving the filter is re-emitted, then settles`, async () => {
			const { fake, rt } = setup({ seed: null, vars: { show: mode } });
			fake.addFeed({ name: "F" });
			const es = [];
			for (let i = 0; i < 5; i++) es.push(fake.addEntry({ ageSec: 3600 * (i + 1), starred: true, title: "E" + i }));
			assert.equal((await rt.load()).delivered.length, 5);
			const oldest = es[4];
			if (mode === "Unread Only") fake.setRead(oldest.id, true);
			else fake.setStarred(oldest.id, false);
			const r = await rt.load();
			const it = itemFor(r.delivered, oldest);
			assert.ok(it, "oldest re-emitted");
			assert.equal(r.delivered.length, 1);
			if (mode === "Unread Only") assert.equal(it.metadata.read, "1");
			else assert.equal(it.metadata.starred, "0");
			for (let n = 0; n < 2; n++) {
				const from = fake.requests.length;
				assert.equal((await rt.load()).delivered.length, 0, "settles");
				assert.equal(fake.requests.slice(from).filter((q) => q.path.endsWith("/items/contents")).length, 0);
			}
		});

	}

test(`Unread Only: an entry that leaves the label but still matches the filter is forgotten, not re-emitted`, async () => {
		const { fake, rt } = setup({ seed: { feeds: [{ id: 1, name: "T", category: "Tech" }, { id: 2, name: "O", category: "Other" }], entries: [] }, vars: { show: "Unread Only", label: "Tech" } });
		const older = fake.addEntry({ feed: 1, ageSec: 7200, starred: true, title: "older" });
		const moved = fake.addEntry({ feed: 1, ageSec: 3600, starred: true, title: "moved" });
		assert.equal((await rt.load()).delivered.length, 2);
		fake.entry(moved.id).feedId = 2;   // feed moved to another category
		let from = fake.requests.length;
		assert.equal((await rt.load()).delivered.length, 0);
		assert.equal(fake.requests.slice(from).filter((q) => q.path.endsWith("/items/contents")).length, 1, "checked once");
		for (let n = 0; n < 2; n++) {
			from = fake.requests.length;
			assert.equal((await rt.load()).delivered.length, 0);
			assert.equal(fake.requests.slice(from).filter((q) => q.path.endsWith("/items/contents")).length, 0, "then forgotten");
		}
		void older;
	});

test(`Unread Only: an entry untagged from a tag label but still matching the filter is forgotten`, async () => {
		const { fake, rt } = setup({ seed: null, vars: { show: "Unread Only", label: "ToRead" } });
		fake.addFeed({ name: "F" });
		fake.addEntry({ ageSec: 7200, starred: true, labels: ["ToRead"], title: "stays" });
		const untagged = fake.addEntry({ ageSec: 3600, starred: true, labels: ["ToRead"], title: "untagged" });
		assert.equal((await rt.load()).delivered.length, 2);
		fake.entry(untagged.id).labels = [];
		for (let n = 0; n < 3; n++) {
			const from = fake.requests.length;
			assert.equal((await rt.load()).delivered.length, 0);
			assert.ok(fake.requests.slice(from).filter((q) => q.path.endsWith("/items/contents")).length <= (n === 0 ? 1 : 0));
		}
	});

	test("Starred Only: a starred entry whose feed becomes hidden leaves W but stays starred: forgotten, not re-emitted", async () => {
		const { fake, rt } = setup({ seed: null, vars: { show: "Starred Only" } });
		fake.addFeed({ name: "A" });
		fake.addFeed({ name: "B" });
		fake.addEntry({ feed: 1, ageSec: 7200, starred: true, title: "stays" });
		fake.addEntry({ feed: 2, ageSec: 3600, starred: true, title: "hidden later" });
		assert.equal((await rt.load()).delivered.length, 2);
		/** @type {any} */ (fake.feeds.get(2)).priority = PRIORITY.hidden;
		for (let n = 0; n < 3; n++) {
			const from = fake.requests.length;
			assert.equal((await rt.load()).delivered.length, 0, `load ${n + 2}`);
			assert.equal(fake.requests.slice(from).filter((q) => q.path.endsWith("/items/contents")).length, n === 0 ? 1 : 0);
		}
	});
});

describe("probes cover the window's own entries (hidden feeds, tag labels)", () => {
	for (const mode of ["Unread and Read", "Unread Only"]) {
		test(`${mode}: a starred, tagged entry from a hidden feed is not re-emitted on every load`, async () => {
			const { fake, rt } = setup({ seed: null, vars: { show: mode, label: "ToRead" } });
			fake.addFeed({ name: "Visible" });
			fake.addFeed({ name: "Hidden", priority: PRIORITY.hidden });
			const a = fake.addEntry({ feed: 2, ageSec: 3600, starred: true, labels: ["ToRead"], title: "hidden-feed starred tagged" });
			fake.addEntry({ feed: 1, ageSec: 7200, labels: ["ToRead"], title: "normal" });
			const first = await rt.load();
			assert.equal(first.delivered.length, 2);
			assert.equal(itemFor(first.delivered, a).metadata.starred, "1");
			for (let n = 0; n < 3; n++) {
				const from = fake.requests.length;
				assert.equal((await rt.load()).delivered.length, 0, `load ${n + 2}`);
				assert.equal(fake.requests.slice(from).filter((q) => q.path.endsWith("/items/contents")).length, 0);
			}
			fake.setStarred(a.id, false);
			const r = await rt.load();
			assert.equal(itemFor(r.delivered, a)?.metadata.starred, "0", "a real unstar is still seen");
		});
	}
});
