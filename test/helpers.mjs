// @ts-check
// Shared setup for unit and contract tests.

import { existsSync } from "node:fs";
import { join } from "node:path";
import { createRuntime, BUNDLE_DIR, REPO_ROOT, plain } from "../harness/tapestry-runtime.mjs";
import { FixtureTransport } from "../harness/transports.mjs";
import { fakeFromSeed } from "../harness/seed.mjs";
import { FakeFreshRSS, longId } from "../harness/fake-freshrss.mjs";
import { TapestryStorage } from "../harness/storage.mjs";

export const STANDARD_FIXTURE = join(REPO_ROOT, "test", "fixtures", "standard.json");
export const USER = "alice";
export const PASSWORD = "test-api-password";
export const STATE_READ = "user/-/state/com.google/read";
export const STATE_STARRED = "user/-/state/com.google/starred";

/** Fails fast with a clear message while the bundle is still being written. */
export function requireBundle() {
	for (const f of ["plugin.js", "plugin-config.json", "resources/freshrss-shared.js"]) {
		if (!existsSync(join(BUNDLE_DIR, f))) throw new Error(`me.matias.freshrss/${f} not found: the connector bundle has not been written yet`);
	}
}

/**
 * A runtime with only the shared helpers loaded (no plugin.js), for unit tests.
 * @param {Record<string, string>} [variables]
 */
export function sharedRuntime(variables = {}) {
	requireBundle();
	const rt = createRuntime({ loadPlugin: false, variables: { site: "https://rss.example.test", username: USER, apiPassword: PASSWORD, ...variables } });
	const loaded = rt.require("freshrss-shared.js");
	if (loaded === false) throw new Error("require('freshrss-shared.js') returned false");
	return rt;
}

/**
 * @typedef {object} SetupOptions
 * @property {Record<string, string>} [vars]         connector variables (merged over site/username/apiPassword)
 * @property {string | import("../harness/seed.mjs").Seed | null} [seed]  fixture (default standard.json; null = empty server)
 * @property {ConstructorParameters<typeof FakeFreshRSS>[0]} [fakeOptions]
 * @property {TapestryStorage} [storage]
 * @property {Partial<import("../harness/tapestry-runtime.mjs").RuntimeOptions>} [runtime]
 */

/**
 * A fake FreshRSS + a runtime with the real bundle loaded and pointed at it.
 * @param {SetupOptions} [o]
 */
export function setup(o = {}) {
	requireBundle();
	let fake, keys = /** @type {Record<string, import("../harness/fake-freshrss.mjs").Entry>} */ ({});
	if (o.seed === null) {
		fake = new FakeFreshRSS({ user: USER, apiPassword: PASSWORD, ...(o.fakeOptions ?? {}) });
	} else {
		({ fake, keys } = fakeFromSeed(o.seed ?? STANDARD_FIXTURE, o.fakeOptions ?? {}));
	}
	const transport = new FixtureTransport(fake);
	const storage = o.storage ?? new TapestryStorage();
	const rt = createRuntime({
		variables: { site: fake.baseUrl, username: USER, apiPassword: PASSWORD, ...(o.vars ?? {}) },
		transport,
		storage,
		...(o.runtime ?? {}),
	});
	return { fake, keys, rt, storage, transport };
}

/**
 * The delivered item that contains `entry` (by metadata.id or metadata.ids).
 * @param {unknown[]} items
 * @param {{ id: string }} entry
 * @returns {any}
 */
export function itemFor(items, entry) {
	const lid = longId(entry.id);
	return items.find((it) => {
		const m = /** @type {any} */ (it)?.metadata;
		return m && (m.id === lid || String(m.ids ?? "").includes(lid));
	});
}

/** @param {unknown} item */
export function actionsOf(item) {
	return /** @type {string[]} */ (plain(/** @type {any} */ (item).actions));
}

/**
 * Server-side request summary since index `from`: "METHOD /path-after-greader.php".
 * @param {FakeFreshRSS} fake
 * @param {number} [from]
 */
export function serverCalls(fake, from = 0) {
	return fake.requests.slice(from).map((r) => `${r.method} ${r.path.replace(/^.*\/api\/greader\.php/, "") || "/"}`);
}

/**
 * Entries in the fake's table that are inside a `days` window and visible in reading-list.
 * @param {FakeFreshRSS} fake
 * @param {number} days
 */
export function windowEntries(fake, days = 7) {
	const floor = BigInt(fake.now - days * 86400) * 1000000n;
	return [...fake.entries.values()].filter((e) => BigInt(e.id) >= floor && (fake.feeds.get(e.feedId)?.priority ?? 0) >= 0);
}

export { plain, longId };
