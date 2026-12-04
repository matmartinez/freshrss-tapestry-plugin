// @ts-check
// Contract tests: performAction (PLAN §9; §11.2 tests 6 and 7).

import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { setup, itemFor, actionsOf, serverCalls, longId, USER, STATE_READ, STATE_STARRED } from "../helpers.mjs";

/** @param {string} key @param {import("../helpers.mjs").SetupOptions} [o] */
async function loaded(key, o = {}) {
	const ctx = setup(o);
	const r = await ctx.rt.load();
	const item = itemFor(r.delivered, ctx.keys[key]);
	assert.ok(item, `no item for ${key}`);
	return { ...ctx, item, entry: ctx.keys[key] };
}

/**
 * @param {import("../../harness/fake-freshrss.mjs").FakeFreshRSS} fake
 * @param {number} from
 */
function editTags(fake, from) {
	return fake.requests.slice(from).filter((q) => q.path.endsWith("/reader/api/0/edit-tag"));
}

const cases = /** @type {const} */ ([
	{ action: "star", key: "plain", op: "a", tag: STATE_STARRED, field: "starred", value: true, swapsTo: "unstar", from: "star" },
	{ action: "unstar", key: "starred", op: "r", tag: STATE_STARRED, field: "starred", value: false, swapsTo: "star", from: "unstar" },
	{ action: "markRead", key: "plain", op: "a", tag: STATE_READ, field: "read", value: true, swapsTo: "markUnread", from: "markRead" },
	{ action: "markUnread", key: "read", op: "r", tag: STATE_READ, field: "read", value: false, swapsTo: "markRead", from: "markUnread" },
]);

describe("edit-tag actions (test 6)", () => {
	for (const c of cases) {
		test(`${c.action}: exact edit-tag request, swapped action, updated metadata/annotation and server state`, async () => {
			const { fake, rt, item, entry } = await loaded(c.key);
			const from = fake.requests.length;
			const res = /** @type {any} */ (await rt.performAction(c.action, item));

			const [edit] = editTags(fake, from);
			assert.ok(edit, "edit-tag sent");
			assert.equal(edit.method, "POST");
			assert.match(edit.headers["content-type"], /^application\/x-www-form-urlencoded/);
			assert.equal(edit.headers["authorization"], `GoogleLogin auth=${fake.authFor(USER)}`);
			const expected = `i=${encodeURIComponent(longId(entry.id))}&${c.op}=${encodeURIComponent(c.tag)}&T=${encodeURIComponent(fake.actionTokenFor(USER))}`;
			assert.equal(edit.body, expected);

			assert.equal(fake.entry(entry.id)[c.field], c.value);
			const acts = actionsOf(res);
			assert.ok(acts.includes(c.swapsTo));
			assert.ok(!acts.includes(c.from));
			assert.ok(acts.includes("refresh"));
			assert.equal(res.metadata[c.field], c.value ? "1" : "0");
			assert.equal(res.uri, item.uri);
			assert.equal(res.date.getTime(), item.date.getTime());
			const text = (res.annotations ?? []).map((/** @type {any} */ a) => a.text).join(" ");
			if (c.field === "starred") assert.equal(/★ Starred/.test(text), c.value);
			else assert.equal(/Unread/.test(text), !c.value);

			const next = await rt.load();
			assert.equal(next.delivered.length, 0, "state was updated, so the next load does not re-emit");
		});
	}

	test("the action token is fetched once and cached", async () => {
		const { fake, rt, item } = await loaded("plain");
		await rt.performAction("star", item);
		await rt.performAction("unstar", item);
		assert.equal(serverCalls(fake).filter((c) => c === "GET /reader/api/0/token").length, 1);
	});

	test("rotated credentials during an action: one re-login, token refetched, retried once", async () => {
		const { fake, rt, item, entry } = await loaded("plain");
		await rt.performAction("star", item);
		fake.rotateSalt();
		const from = fake.requests.length;
		await rt.performAction("markRead", item);
		const calls = serverCalls(fake, from);
		assert.equal(calls.filter((c) => c === "POST /accounts/ClientLogin").length, 1);
		assert.equal(fake.entry(entry.id).read, true);
	});

	test("a failing edit-tag surfaces a user-facing error", async () => {
		const { fake, rt, item } = await loaded("plain");
		fake.failNext(/\/edit-tag$/, 500);
		await assert.rejects(rt.performAction("star", item), /Couldn't star in FreshRSS \(HTTP 500\)/);
	});

	test("an item without metadata.id is rejected", async () => {
		const { rt } = setup();
		await assert.rejects(rt.performAction("star", { kind: "item", uri: "https://x.example.test/", date: new Date(), actions: new Set(["star"]) }), /missing its FreshRSS id/);
	});

	test("showStatus off: actions leave no annotation", async () => {
		const { rt, item } = await loaded("plain", { vars: { showStatus: "off" } });
		const res = /** @type {any} */ (await rt.performAction("star", item));
		assert.ok(!res.annotations || res.annotations.length === 0);
	});
});

describe("refresh (test 7)", () => {
	test("returns [item] with the same uri and date and the latest content", async () => {
		const { fake, rt, item, entry } = await loaded("plain");
		fake.editContent(entry.id, "<p>Updated body</p>");
		fake.setStarred(entry.id, true);
		const res = /** @type {any[]} */ (await rt.performAction("refresh", item));
		assert.ok(Array.isArray(res));
		assert.equal(res.length, 1);
		assert.equal(res[0].uri, item.uri);
		assert.equal(res[0].date.getTime(), item.date.getTime());
		assert.match(res[0].body, /Updated body/);
		assert.equal(res[0].metadata.starred, "1");
		assert.ok(actionsOf(res[0]).includes("unstar"));
	});

	test("a purged entry → Item.delete(item.uri)", async () => {
		const { fake, rt, item, entry } = await loaded("plain");
		fake.purge(entry.id);
		const res = /** @type {any[]} */ (await rt.performAction("refresh", item));
		assert.equal(res.length, 1);
		assert.equal(rt.deleteCalls.length, 1);
		assert.equal(rt.deleteCalls[0].uri, item.uri);
	});

	test("refreshing a duplicate group fetches every member", async () => {
		const { fake, keys, rt, item } = await loaded("dupA");
		const from = fake.requests.length;
		await rt.performAction("refresh", item);
		const contents = fake.requests.slice(from).find((q) => q.path.endsWith("/stream/items/contents"));
		const body = contents?.body ?? "";
		assert.ok(body.includes(encodeURIComponent(longId(keys.dupA.id))));
		assert.ok(body.includes(encodeURIComponent(longId(keys.dupB.id))));
	});
});
