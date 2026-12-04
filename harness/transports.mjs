// @ts-check
// Transports behind the mock `fetch()`: they turn one connector request into one HTTP exchange,
// following redirects the way URLSession does, and report the final URL.
//
//  - FixtureTransport: in-memory, backed by FakeFreshRSS (harness/fake-freshrss.mjs).
//  - LiveTransport:    real HTTP through Node's global fetch (undici).

import { setTimeout as delay } from "node:timers/promises";
import { URL } from "node:url";

/** Node globals are reached through globalThis so the bundle's type-check never sees them. */
const AbortSignal = /** @type {any} */ (globalThis).AbortSignal;

/**
 * @typedef {{ method: string, url: string, headers: Record<string, string>, body: string | null }} WireRequest
 * @typedef {{ status: number, statusText: string, headers: Record<string, string>, body: string, url?: string }} WireResponse
 * @typedef {{ method: string, url: string, status: number }} Hop
 * @typedef {WireResponse & { url: string, hops: Hop[] }} TransportResult
 * @typedef {{ send(req: WireRequest): Promise<TransportResult> }} Transport
 */

export const STATUS_TEXT = /** @type {Record<number, string>} */ ({
	200: "OK", 204: "No Content", 301: "Moved Permanently", 302: "Found", 303: "See Other",
	304: "Not Modified", 307: "Temporary Redirect", 308: "Permanent Redirect", 400: "Bad Request",
	401: "Unauthorized", 403: "Forbidden", 404: "Not Found", 500: "Internal Server Error",
	501: "Not Implemented", 502: "Bad Gateway", 503: "Service Unavailable", 504: "Gateway Timeout",
});

/**
 * @param {string} location
 * @param {string} base
 */
function resolveLocation(location, base) {
	return new URL(location, base).toString();
}

/**
 * In-memory transport. `handler` is anything with `handle(WireRequest) => WireResponse | Promise<WireResponse>`.
 * @implements {Transport}
 */
export class FixtureTransport {
	/**
	 * @param {{ handle(req: WireRequest): WireResponse | Promise<WireResponse> }} handler
	 * @param {{ maxRedirects?: number }} [options]
	 */
	constructor(handler, options = {}) {
		this.handler = handler;
		this.maxRedirects = options.maxRedirects ?? 10;
	}

	/** @param {WireRequest} req */
	async send(req) {
		/** @type {Hop[]} */
		const hops = [];
		let current = { ...req, headers: { ...req.headers } };
		for (let i = 0; ; i++) {
			const res = await this.handler.handle(current);
			hops.push({ method: current.method, url: current.url, status: res.status });
			const location = res.headers["location"];
			if ([301, 302, 303, 307, 308].includes(res.status) && location && i < this.maxRedirects) {
				const next = resolveLocation(location, current.url);
				// URLSession/fetch semantics: 303 always, and 301/302 for POST, become a body-less GET.
				const toGet = res.status === 303 || ((res.status === 301 || res.status === 302) && current.method === "POST");
				const headers = { ...current.headers };
				if (toGet) {
					for (const h of Object.keys(headers)) {
						if (/^content-(type|length)$/i.test(h)) delete headers[h];
					}
				}
				// Cross-origin redirects drop the Authorization header (fetch spec / URLSession).
				if (new URL(next).origin !== new URL(current.url).origin) {
					for (const h of Object.keys(headers)) {
						if (/^authorization$/i.test(h)) delete headers[h];
					}
				}
				current = { method: toGet ? "GET" : current.method, url: next, headers, body: toGet ? null : current.body };
				continue;
			}
			return { ...res, url: current.url, hops };
		}
	}
}

/**
 * Real HTTP via Node's fetch. Only used by live tests / `run.mjs --live`.
 * @implements {Transport}
 */
export class LiveTransport {
	/** @param {{ timeoutMs?: number, retries?: number }} [options] */
	constructor(options = {}) {
		this.timeoutMs = options.timeoutMs ?? 30000; // Tapestry's request timeout is ~30 s (PLAN A2)
		this.retries = options.retries ?? 0;
	}

	/** @param {WireRequest} req */
	async send(req) {
		const nodeFetch = /** @type {any} */ (globalThis).fetch;
		for (let attempt = 0; ; attempt++) {
			try {
				const res = await nodeFetch(req.url, {
					method: req.method,
					headers: req.headers,
					body: req.body ?? undefined,
					redirect: "follow",
					signal: AbortSignal.timeout(this.timeoutMs),
				});
				const body = await res.text();
				/** @type {Record<string, string>} */
				const headers = {};
				res.headers.forEach((/** @type {string} */ v, /** @type {string} */ k) => { headers[k.toLowerCase()] = v; });
				return {
					status: res.status,
					statusText: res.statusText || STATUS_TEXT[res.status] || "",
					headers,
					body,
					url: res.url || req.url,
					hops: [{ method: req.method, url: res.url || req.url, status: res.status }],
				};
			} catch (err) {
				if (attempt >= this.retries) {
					// Tapestry reports a transport failure as a plain Error.
					const e = /** @type {any} */ (err);
					throw new Error(`The network connection failed (${e?.cause?.code ?? e?.name ?? "error"})`);
				}
				await delay(250 * (attempt + 1));
			}
		}
	}
}
