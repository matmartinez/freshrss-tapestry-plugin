// @ts-check
// Minimal, independent Google Reader API client (Node side). Live tests use it to check and
// RESTORE server state without going through the connector under test. It never logs tokens.

import { LiveTransport } from "./transports.mjs";

export const STATE_READ = "user/-/state/com.google/read";
export const STATE_STARRED = "user/-/state/com.google/starred";

/** @param {string} site */
export function apiBaseFor(site) {
	let s = site.trim().replace(/[?#].*$/, "").replace(/\/+$/, "");
	if (s.endsWith("/api/greader.php")) s = s.slice(0, -"/api/greader.php".length);
	else if (s.endsWith("/api")) s = s.slice(0, -4);
	if (s.endsWith("/i")) s = s.slice(0, -2);
	return s.replace(/\/+$/, "") + "/api/greader.php";
}

export class GReaderClient {
	/**
	 * @param {{ site: string, user: string, apiPassword: string, transport?: import("./transports.mjs").Transport }} o
	 */
	constructor(o) {
		this.apiBase = apiBaseFor(o.site);
		this.user = o.user;
		/** @type {string} */
		this.#password = o.apiPassword;
		this.transport = o.transport ?? new LiveTransport();
	}

	/** @type {string} */ #password;
	/** @type {string | null} */ #auth = null;
	/** @type {string | null} */ #token = null;

	async login() {
		const body = `Email=${encodeURIComponent(this.user)}&Passwd=${encodeURIComponent(this.#password)}`;
		const r = await this.transport.send({ method: "POST", url: `${this.apiBase}/accounts/ClientLogin`, headers: { "content-type": "application/x-www-form-urlencoded" }, body });
		const m = r.body.match(/^Auth=(.+)$/m);
		if (r.status !== 200 || !m) throw new Error(`GReaderClient: login failed (HTTP ${r.status})`);
		this.#auth = m[1].trim();
	}

	/** @param {string} method @param {string} path @param {string | null} [body] */
	async #call(method, path, body = null) {
		if (!this.#auth) await this.login();
		/** @type {Record<string, string>} */
		const headers = { authorization: `GoogleLogin auth=${this.#auth}` };
		if (body !== null) headers["content-type"] = "application/x-www-form-urlencoded";
		const r = await this.transport.send({ method, url: this.apiBase + path, headers, body });
		if (r.status < 200 || r.status >= 300) throw new Error(`GReaderClient: HTTP ${r.status} on ${path.split("?")[0]}`);
		return r.body;
	}

	async token() {
		if (!this.#token) this.#token = (await this.#call("GET", "/reader/api/0/token")).trim();
		return this.#token;
	}

	/** @param {string[]} longIds @returns {Promise<any[]>} */
	async contents(longIds) {
		const body = longIds.map((i) => `i=${encodeURIComponent(i)}`).join("&");
		return JSON.parse(await this.#call("POST", "/reader/api/0/stream/items/contents", body)).items ?? [];
	}

	/** @param {string} longId */
	async flags(longId) {
		const [item] = await this.contents([longId]);
		if (!item) return null;
		const cats = /** @type {string[]} */ (item.categories ?? []);
		return { read: cats.includes(STATE_READ), starred: cats.includes(STATE_STARRED) };
	}

	/** @param {string[]} longIds @param {"a" | "r"} op @param {string} tag */
	async editTag(longIds, op, tag) {
		const t = await this.token();
		const body = [...longIds.map((i) => `i=${encodeURIComponent(i)}`), `${op}=${encodeURIComponent(tag)}`, `T=${encodeURIComponent(t ?? "")}`].join("&");
		const res = await this.#call("POST", "/reader/api/0/edit-tag", body);
		if (res.trim() !== "OK") throw new Error("GReaderClient: edit-tag did not answer OK");
	}

	/** Restores read/starred flags exactly. @param {string} longId @param {{read: boolean, starred: boolean}} f */
	async setFlags(longId, f) {
		await this.editTag([longId], f.read ? "a" : "r", STATE_READ);
		await this.editTag([longId], f.starred ? "a" : "r", STATE_STARRED);
	}

	/** @param {Record<string, string>} params */
	async ids(params) {
		const q = Object.entries(params).map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join("&");
		return JSON.parse(await this.#call("GET", `/reader/api/0/stream/items/ids?${q}`));
	}

	/** @param {string} path e.g. "/reader/api/0/subscription/list?output=json" */
	async getRaw(path) {
		return this.#call("GET", path);
	}
}
