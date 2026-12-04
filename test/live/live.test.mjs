// @ts-check
// Live tests against the real FreshRSS server in .env (PLAN §11.3). Run with `npm run live`.
//
//  - Skipped when FRESHRSS_URL / FRESHRSS_USER / FRESHRSS_API_PASSWORD are missing.
//  - Read-only by default: verify, two loads, a refresh.
//  - LIVE_WRITE=1 adds the write tests: they touch ONE item (at most 2 ids, if it is a duplicate
//    group), toggle star and read through the connector, and ALWAYS restore the original flags in
//    `finally` using an independent GReader client.
//  - Output is counts and shapes only: no titles, URLs, user names or tokens are printed.

import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import process from "node:process";
import { URL } from "node:url";
import { createRuntime, isRemoval } from "../../harness/tapestry-runtime.mjs";
import { LiveTransport } from "../../harness/transports.mjs";
import { liveCredentials } from "../../harness/env.mjs";
import { GReaderClient } from "../../harness/greader-client.mjs";
import { requireBundle } from "../helpers.mjs";

const creds = liveCredentials();
const skip = creds ? false : "no FRESHRSS_URL/FRESHRSS_USER/FRESHRSS_API_PASSWORD in .env";
const writeSkip = skip || (process.env.LIVE_WRITE === "1" ? false : "set LIVE_WRITE=1 to run the restoring write tests");

/**
 * Replaces every real value (server URL, host, user, password, cached tokens) with a placeholder.
 * Applied to every message that can reach the test output.
 * @param {unknown} text
 * @param {{ redact(s: string): string } | null} [rt]
 */
function scrub(text, rt) {
	let out = String(text);
	if (rt) out = rt.redact(out);
	if (!creds) return out;
	/** @type {[string, string][]} */
	const pairs = [[creds.apiPassword, "<password>"], [creds.url.replace(/\/+$/, ""), "<server>"]];
	try {
		const u = new URL(creds.url);
		pairs.push([u.origin, "<server>"], [u.host, "<host>"], [u.hostname, "<host>"]);
	} catch { /* not a URL */ }
	pairs.push([creds.user, "<user>"]);
	for (const [secret, placeholder] of pairs) {
		if (secret && secret.length >= 3) out = out.split(secret).join(placeholder);
	}
	return out;
}

/**
 * Runs `fn` and rethrows any failure as a new Error whose message is scrubbed (no stack, no
 * cause, no attached response), so node:test cannot print the user's server address.
 * @template T
 * @param {() => Promise<T>} fn
 * @param {{ redact(s: string): string } | null} [rt]
 * @returns {Promise<T>}
 */
async function safely(fn, rt) {
	try {
		return await fn();
	} catch (error) {
		const e = /** @type {any} */ (error);
		const clean = new Error(scrub(e && e.message !== undefined ? e.message : e, rt));
		if (e && typeof e.code === "string") /** @type {any} */ (clean).code = e.code;
		clean.stack = `Error: ${clean.message}`;
		throw clean;
	}
}

/**
 * Asserts a list is empty, printing only its length and scrubbed entries.
 * @param {unknown[]} list @param {string} what @param {{ redact(s: string): string } | null} [rt]
 */
function assertEmpty(list, what, rt) {
	if (list.length) throw new Error(`${list.length} ${what}: ${scrub(list.map(String).join(" | "), rt)}`);
}

/** @param {string} s */
const splitIds = (s) => s.match(/tag:google\.com,2005:reader\/item\/[0-9a-fA-F]+/g) ?? [];

/** @param {any} it */
function shape(it) {
	return {
		keys: Object.keys(it).sort(),
		titleLength: (it.title ?? "").length,
		bodyLength: (it.body ?? "").length,
		attachments: (it.attachments ?? []).map((/** @type {any} */ a) => `${a.kind}${a.mediaType ? ":" + a.mediaType : ""}`),
		actions: [...it.actions].sort(),
		metadataKeys: Object.keys(it.metadata ?? {}).sort(),
		annotation: (it.annotations ?? []).length,
		authorKeys: Object.keys(it.author ?? {}).sort(),
	};
}

describe("live FreshRSS (read-only)", { skip }, () => {
	/** @type {import("../../harness/tapestry-runtime.mjs").TapestryRuntime} */
	let rt;
	/** @type {any[]} */
	let firstItems = [];

	before(() => {
		requireBundle();
		const c = /** @type {NonNullable<typeof creds>} */ (creds);
		rt = createRuntime({ variables: { site: c.url, username: c.user, apiPassword: c.apiPassword }, transport: new LiveTransport({ retries: 1 }) });
	});

	after(() => {
		if (!rt) return;
		// Counts only: an entry could hold a real URL or token.
		assert.ok(rt.secretLeaks.length === 0, `connector logged a secret (${rt.secretLeaks.length})`);
		assertEmpty(rt.violations, "request(s) to a host other than the server", rt);
		assertEmpty(rt.storage.capWarnings, "storage cap warning(s)", rt);
	});

	test("verify", async (t) => {
		const res = /** @type {any} */ (await safely(() => rt.verify(), rt));
		assert.equal(typeof res.displayName, "string");
		assert.equal(res.accountIdentity?.kind, "identity");
		assert.equal(typeof res.icon, "string");
		t.diagnostic(`verify: ok (${rt.requests.length} requests)`);
	});

	test("first load: every item passes runtime validation", async (t) => {
		const t0 = Date.now();
		const r = await safely(() => rt.load(), rt);
		firstItems = r.all.filter((i) => !isRemoval(i));
		assertEmpty(rt.validationErrors, "validation error(s)", rt);
		const n = (/** @type {(i: any) => boolean} */ f) => firstItems.filter(f).length;
		t.diagnostic(`first load: ${firstItems.length} items in ${r.batches.length} batches, ${r.requests.length} requests, ${Date.now() - t0} ms`);
		t.diagnostic(`unread ${n((i) => i.metadata.read === "0")}, read ${n((i) => i.metadata.read === "1")}, starred ${n((i) => i.metadata.starred === "1")}, with media ${n((i) => (i.attachments ?? []).length > 0)}, duplicate groups ${n((i) => splitIds(i.metadata.ids).length > 1)}`);
		t.diagnostic(`state: ${(rt.storage.getItem("state") ?? "").length} chars; storage total ${rt.storage.size()} chars`);
		if (firstItems.length) t.diagnostic(`sample item shape: ${JSON.stringify(shape(firstItems[0]))}`);
		for (const it of firstItems) {
			assert.ok(splitIds(it.metadata.ids).length >= 1);
			assert.match(it.metadata.read, /^[01]$/);
			assert.match(it.metadata.starred, /^[01]$/);
		}
	});

	test("second load: no login, no contents unless the server changed in between", async (t) => {
		const r = await safely(() => rt.load(), rt);
		const paths = r.requests.map((q) => q.url.replace(/^.*\/api\/greader\.php/, "").replace(/\?.*$/, ""));
		assert.ok(!paths.includes("/accounts/ClientLogin"), "re-logged in");
		const ids = paths.filter((p) => p === "/reader/api/0/stream/items/ids").length;
		assert.ok(ids >= 2 && ids <= 3, `id requests: ${ids}`);
		if (r.delivered.length) t.diagnostic(`server changed between loads: ${r.delivered.length} item(s) re-emitted`);
		else assert.deepEqual(paths.filter((p) => p.endsWith("/stream/items/contents")), []);
		t.diagnostic(`second load: ${r.requests.length} requests, ${r.delivered.length} items`);
	});

	test("refresh action (read-only) returns the same uri and date", async (t) => {
		if (!firstItems.length) return t.skip("no items in the window");
		const item = firstItems[0];
		const res = /** @type {any[]} */ (await safely(() => rt.performAction("refresh", item), rt));
		assert.equal(res.length, 1);
		// Boolean asserts on purpose: a failure must not print the user's URLs.
		assert.ok(res[0].uri === item.uri, "same uri");
		assert.ok(res[0].date.getTime() === item.date.getTime(), "same date");
	});
});

describe("live FreshRSS (LIVE_WRITE=1, restoring)", { skip: writeSkip }, () => {
	test("star/unstar and markRead/markUnread on one unread item, then restore", async (t) => {
		requireBundle();
		const c = /** @type {NonNullable<typeof creds>} */ (creds);
		const rt = createRuntime({ variables: { site: c.url, username: c.user, apiPassword: c.apiPassword }, transport: new LiveTransport({ retries: 1 }) });
		const client = new GReaderClient({ site: c.url, user: c.user, apiPassword: c.apiPassword });
		const items = /** @type {any[]} */ ((await safely(() => rt.load(), rt)).all.filter((i) => !isRemoval(i)));
		// Newest unread, unstarred item; prefer one that is not a duplicate group (touches 1 id).
		const candidates = items.filter((i) => i.metadata.read === "0" && i.metadata.starred === "0");
		const item = candidates.find((i) => splitIds(i.metadata.ids).length === 1) ?? candidates.find((i) => splitIds(i.metadata.ids).length <= 2);
		if (!item) return t.skip("no unread, unstarred item in the window");
		const ids = splitIds(item.metadata.ids);
		assert.ok(ids.length >= 1 && ids.length <= 2, "touches at most 2 items");

		/** @type {Map<string, {read: boolean, starred: boolean}>} */
		const original = new Map();
		for (const id of ids) {
			const f = await safely(() => client.flags(id), rt);
			if (!f) throw new Error("item not found on the server");
			original.set(id, f);
		}
		t.diagnostic(`write test touches ${ids.length} id(s)`);
		const first = /** @type {string} */ (ids[0]);
		/** @type {unknown} */
		let testError = null;
		try {
			await safely(async () => {
				let cur = /** @type {any} */ (await rt.performAction("star", item));
				assert.equal((await client.flags(first))?.starred, true, "starred on the server");
				assert.ok(cur.actions.has("unstar"));
				cur = await rt.performAction("unstar", cur);
				assert.equal((await client.flags(first))?.starred, false, "unstarred on the server");
				cur = await rt.performAction("markRead", cur);
				assert.equal((await client.flags(first))?.read, true, "read on the server");
				cur = await rt.performAction("markUnread", cur);
				assert.equal((await client.flags(first))?.read, false, "unread on the server");
				assert.ok(cur.actions.has("star") && cur.actions.has("markRead"));
			}, rt);
		} catch (error) {
			testError = error;
		} finally {
			// Restore every id, each on its own (retried once), before judging anything, so one
			// failure cannot leave the other member changed or hide the test's own failure.
			/** @type {string[]} */
			const problems = [];
			let n = 0;
			for (const [id, f] of original) {
				n++;
				let restored = false;
				for (let attempt = 0; attempt < 2 && !restored; attempt++) {
					try {
						await client.setFlags(id, f);
						const now = await client.flags(id);
						restored = !!now && now.read === f.read && now.starred === f.starred;
					} catch (error) {
						if (attempt === 1) problems.push(`id #${n}: restore failed: ${scrub(/** @type {any} */ (error)?.message ?? error, rt)}`);
					}
				}
				if (!restored && !problems.some((p) => p.startsWith(`id #${n}:`))) problems.push(`id #${n}: flags differ after restore`);
			}
			if (problems.length) {
				const prefix = testError ? `test failed (${scrub(/** @type {any} */ (testError)?.message ?? testError, rt)}) and ` : "";
				// eslint-disable-next-line no-unsafe-finally
				throw new Error(`${prefix}original state NOT restored: ${problems.join("; ")}`);
			}
		}
		if (testError) throw testError;
	});
});
