// @ts-check
// Mock of Tapestry's per-feed key/value storage: setItem/getItem/clearItems [API.md § setItem].
//
// - Two independent stores: local (default) and synced.
// - Each store is capped at 100,000 total characters (keys + values). A write that would exceed
//   the cap is silently ignored, like Tapestry; the harness records a warning so tests can assert
//   it never happens.
// - Optional JSON-file persistence (`--state file.json`) so incremental loads can be exercised
//   across CLI runs. The file holds the cached auth token: keep it out of git (node_modules/.cache
//   is the suggested location) and it is written with mode 0600.

import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

export const STORE_CAP = 100000;

/** @typedef {{ store: "local" | "synced", key: string, attempted: number, cap: number }} CapWarning */

export class TapestryStorage {
	/**
	 * @param {{ cap?: number, file?: string | null }} [options]
	 */
	constructor(options = {}) {
		this.cap = options.cap ?? STORE_CAP;
		/** @type {string | null} */
		this.file = options.file ?? null;
		/** @type {Map<string, string>} */
		this.local = new Map();
		/** @type {Map<string, string>} */
		this.synced = new Map();
		/** @type {CapWarning[]} */
		this.capWarnings = [];
		/** @type {string[]} */
		this.typeWarnings = [];
		/** @type {{ op: string, key: string | null, synced: boolean }[]} */
		this.log = [];
		if (this.file && existsSync(this.file)) {
			this.loadFile(this.file);
		}
	}

	/** @param {boolean | undefined} synced */
	storeFor(synced) {
		return synced === true ? this.synced : this.local;
	}

	/** @param {Map<string, string>} store */
	static sizeOf(store) {
		let n = 0;
		for (const [k, v] of store) n += k.length + v.length;
		return n;
	}

	/** Total characters in a store. @param {boolean} [synced] */
	size(synced) {
		return TapestryStorage.sizeOf(this.storeFor(synced));
	}

	/**
	 * @param {unknown} key
	 * @param {unknown} value
	 * @param {unknown} [synced]
	 */
	setItem(key, value, synced) {
		const k = String(key);
		const isSynced = synced === true;
		const store = this.storeFor(isSynced);
		this.log.push({ op: "set", key: k, synced: isSynced });
		if (value === null || value === undefined) {
			store.delete(k);
			this.persist();
			return;
		}
		let v;
		if (typeof value === "string") {
			v = value;
		} else {
			// The API takes a String. Record misuse; store the string form like a JS bridge would.
			this.typeWarnings.push(`setItem("${k}") got a ${typeof value}, not a String`);
			v = String(value);
		}
		const current = TapestryStorage.sizeOf(store) - (store.has(k) ? k.length + /** @type {string} */ (store.get(k)).length : 0);
		const attempted = current + k.length + v.length;
		if (attempted > this.cap) {
			this.capWarnings.push({ store: isSynced ? "synced" : "local", key: k, attempted, cap: this.cap });
			return; // silently ignored, like Tapestry
		}
		store.set(k, v);
		this.persist();
	}

	/**
	 * @param {unknown} key
	 * @param {unknown} [synced]
	 * @returns {string | null}
	 */
	getItem(key, synced) {
		const k = String(key);
		this.log.push({ op: "get", key: k, synced: synced === true });
		const v = this.storeFor(synced === true).get(k);
		return v === undefined ? null : v;
	}

	clearItems() {
		this.log.push({ op: "clear", key: null, synced: false });
		this.local.clear();
		this.synced.clear();
		this.persist();
	}

	/** Simulates Tapestry's "Clear Cache" wiping storage behind the connector's back. */
	wipe() {
		this.local.clear();
		this.synced.clear();
		this.persist();
	}

	toJSON() {
		return { local: Object.fromEntries(this.local), synced: Object.fromEntries(this.synced) };
	}

	/** @param {string} file */
	loadFile(file) {
		const data = JSON.parse(readFileSync(file, "utf8"));
		this.local = new Map(Object.entries(data.local ?? {}));
		this.synced = new Map(Object.entries(data.synced ?? {}));
	}

	persist() {
		if (!this.file) return;
		mkdirSync(dirname(this.file), { recursive: true });
		writeFileSync(this.file, JSON.stringify(this.toJSON(), null, 2), { mode: 0o600 });
	}
}
