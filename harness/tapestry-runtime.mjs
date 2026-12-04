// @ts-check
// Mock Tapestry runtime: loads the REAL connector bundle (me.matias.freshrss/) into a node:vm
// context the way Tapestry loads it into JavaScriptCore, and provides the Tapestry globals
// described in Documentation/API.md (2.0 interface).
//
//   const rt = createRuntime({ variables: { site, username, apiPassword }, transport });
//   await rt.verify();  const { delivered, returned } = await rt.load();
//   const updated = await rt.performAction("star", item);
//
// Faithfulness notes (see docs/PLAN.md §11.1):
//  - The context starts with only ECMAScript built-ins: no setTimeout, URL, Buffer, process, or
//    structuredClone, because JavaScriptCore in Tapestry has none of them. BigInt is removed too
//    (project rule: the bundle must not depend on it).
//  - Tapestry factories (Item, Identity, ...) and the objects they return live in the context's
//    realm, so `instanceof Set` / `instanceof Date` behave as in the app.
//  - Errors handed to the bundle (HTTPError, TypeError, network Error, SyntaxError) are created
//    with the context's constructors, so `instanceof Error` works inside the bundle.
//  - minimum_app_version >= 2.0: fetch() and the 2.0 environment are provided; sendRequest,
//    sendConditionalRequest, processError, processVerification and actionComplete are absent
//    (calling them is a ReferenceError). Below 2.0 the legacy functions exist instead of fetch.

import vm from "node:vm";
import { readFileSync, existsSync, realpathSync } from "node:fs";
import { join, extname, resolve, dirname, sep } from "node:path";
import { fileURLToPath, URL } from "node:url";
import { TextEncoder, TextDecoder, inspect } from "node:util";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import console from "node:console";
import { TapestryStorage } from "./storage.mjs";
import { STATUS_TEXT } from "./transports.mjs";

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const BUNDLE_ID = "me.matias.freshrss";
export const BUNDLE_DIR = join(REPO_ROOT, BUNDLE_ID);

/** Harness-private tag on objects made by Item.delete(); production code never sees inside. */
export const REMOVAL = Symbol("tapestry.removal");

const FETCH_OPTIONS = new Set(["headers", "params", "method", "body", "json", "form", "multipart", "base64", "authorizedField"]);
const BODY_OPTIONS = ["body", "json", "form", "multipart", "base64"];
const ATTACHMENT_KINDS = new Set(["media", "link", "item", "poll"]);
const MEDIA_TYPES = new Set(["image", "video", "animation", "audio"]);

/**
 * @typedef {import("./transports.mjs").Transport} Transport
 * @typedef {import("./transports.mjs").TransportResult} TransportResult
 *
 * @typedef {object} RecordedRequest
 * @property {string} phase           entry point running when the request was made
 * @property {string} method
 * @property {string} url
 * @property {Record<string, string>} headers   as sent (NOT redacted; use redactRequest() before printing)
 * @property {string | null} body
 * @property {boolean} conditional
 * @property {number} [status]
 * @property {string} [finalUrl]
 * @property {{method: string, url: string, status: number}[]} [hops]
 * @property {string} [error]
 *
 * @typedef {object} RuntimeOptions
 * @property {string} [bundleDir]                 default: <repo>/me.matias.freshrss
 * @property {Record<string, string>} [variables] ui-config inputs + `site`; missing inputs get their ui-config default
 * @property {Transport} [transport]              required unless the test never makes a request
 * @property {TapestryStorage} [storage]          share one between runtimes to model one feed across app launches
 * @property {string[]} [extraHosts]              hosts besides site's host that requests may go to
 * @property {boolean} [enforceHosts]             default true
 * @property {boolean} [strict]                   default true: invalid results throw inside processResults/entry points
 * @property {boolean} [debug]                    print console.log output (redacted) to stderr
 * @property {boolean} [realSleep]                default false: sleep() resolves immediately
 * @property {boolean} [loadPlugin]               default true: evaluate plugin.js (false: only globals, for unit tests)
 * @property {boolean} [cloneActionItems]         default true: pass items through a structured clone before performAction
 * @property {Partial<Record<string, unknown>>} [configOverrides] merged over plugin-config.json
 */

/**
 * The context realm's own constructors (so values handed to the bundle belong to its realm).
 * @typedef {{ Set: SetConstructor, Date: DateConstructor, Array: ArrayConstructor, Object: ObjectConstructor, Error: ErrorConstructor, TypeError: TypeErrorConstructor, ReferenceError: ReferenceErrorConstructor, JSON: JSON, Promise: PromiseConstructor }} Intrinsics
 */

/** @param {string} file */
function readJSON(file) {
	return JSON.parse(readFileSync(file, "utf8"));
}

/** @param {string} v */
function versionAtLeast(v, min = "2.0") {
	const a = String(v ?? "0").split(".").map(Number);
	const b = min.split(".").map(Number);
	for (let i = 0; i < Math.max(a.length, b.length); i++) {
		const x = a[i] ?? 0, y = b[i] ?? 0;
		if (x !== y) return x > y;
	}
	return true;
}

/** @param {unknown} x */
const tag = (x) => Object.prototype.toString.call(x);
/** @param {unknown} x */
export const isSet = (x) => tag(x) === "[object Set]";
/** @param {unknown} x */
export const isDate = (x) => tag(x) === "[object Date]" && !Number.isNaN(/** @type {Date} */ (x).getTime());
/** @param {unknown} x @returns {x is Record<string, any>} */
const isObject = (x) => typeof x === "object" && x !== null;

/** @param {unknown} x */
export function isRemoval(x) {
	return isObject(x) && /** @type {any} */ (x)[REMOVAL] !== undefined;
}

/** @param {unknown} x @returns {{uri: unknown, date: unknown} | null} */
export function removalInfo(x) {
	return isRemoval(x) ? /** @type {any} */ (x)[REMOVAL] : null;
}

/**
 * Converts a bundle value to plain JSON-able data for assertions/golden output:
 * Set → sorted array, Date → ISO string, removal → {removal: uri}.
 * @param {unknown} v
 * @returns {any}
 */
export function plain(v) {
	if (v === null || typeof v !== "object") return v;
	if (isRemoval(v)) {
		const info = /** @type {any} */ (removalInfo(v));
		return { removal: info.uri };
	}
	if (tag(v) === "[object Date]") return isDate(v) ? /** @type {Date} */ (v).toISOString() : "Invalid Date";
	if (isSet(v)) return [.../** @type {Set<any>} */ (v)].map(plain).sort();
	if (Array.isArray(v)) return Array.from(v, plain); // host-realm array, even for a bundle array
	/** @type {Record<string, any>} */
	const out = {};
	for (const k of Object.keys(v)) out[k] = plain(/** @type {any} */ (v)[k]);
	return out;
}

/**
 * Copy of a recorded request that is safe to print: Authorization and auth-looking values redacted.
 * @param {RecordedRequest} r
 */
export function redactRequest(r) {
	/** @type {Record<string, string>} */
	const headers = {};
	for (const [k, v] of Object.entries(r.headers)) headers[k] = /^authorization$/i.test(k) ? v.replace(/(auth=)?\S+$/, "$1<redacted>") : v;
	let body = r.body;
	if (body) body = body.replace(/(^|&)(Passwd|T)=[^&]*/g, "$1$2=<redacted>");
	return { ...r, headers, body };
}

/**
 * Validates one item/removal against the 2.0 object model [API.md § Objects].
 * @param {unknown} it
 * @param {string} where
 * @param {Set<string>} actionIds
 * @param {string[]} errors
 */
export function validateItem(it, where, actionIds, errors) {
	if (isRemoval(it)) {
		const info = /** @type {any} */ (removalInfo(it));
		if (typeof info.uri !== "string" || info.uri === "") errors.push(`${where}: Item.delete() without a uri`);
		return;
	}
	if (!isObject(it)) { errors.push(`${where}: not an object`); return; }
	const item = /** @type {Record<string, any>} */ (it);
	if (item.kind !== undefined && item.kind !== "item") errors.push(`${where}: kind is "${item.kind}", expected "item"`);
	if (typeof item.uri !== "string" || item.uri.trim() === "") errors.push(`${where}: uri must be a non-empty String`);
	if (!isDate(item.date)) errors.push(`${where}: date must be a valid Date`);
	for (const k of ["title", "body", "contentWarning"]) {
		if (item[k] !== undefined && typeof item[k] !== "string") errors.push(`${where}: ${k} must be a String when set`);
	}
	if (item.actions !== undefined) {
		const list = isSet(item.actions) ? [...item.actions] : Array.isArray(item.actions) ? item.actions : null;
		if (!list) errors.push(`${where}: actions must be a Set`);
		else for (const a of list) if (!actionIds.has(a)) errors.push(`${where}: action "${a}" is not in actions.json`);
	}
	if (item.metadata !== undefined) {
		if (!isObject(item.metadata) || Array.isArray(item.metadata)) errors.push(`${where}: metadata must be a Dictionary`);
		else for (const [k, v] of Object.entries(item.metadata)) if (typeof v !== "string") errors.push(`${where}: metadata.${k} must be a String (got ${typeof v})`);
	}
	if (item.author !== undefined) validateIdentity(item.author, `${where}.author`, errors);
	if (item.annotations !== undefined) {
		if (!Array.isArray(item.annotations)) errors.push(`${where}: annotations must be an Array`);
		else item.annotations.forEach((a, i) => {
			if (!isObject(a) || typeof a.text !== "string" || a.text === "") errors.push(`${where}.annotations[${i}]: text is required`);
			else for (const k of ["icon", "uri"]) if (a[k] !== undefined && typeof a[k] !== "string") errors.push(`${where}.annotations[${i}].${k} must be a String`);
		});
	}
	if (item.attachments !== undefined) {
		if (!Array.isArray(item.attachments)) errors.push(`${where}: attachments must be an Array`);
		else item.attachments.forEach((a, i) => {
			const w = `${where}.attachments[${i}]`;
			if (!isObject(a) || !ATTACHMENT_KINDS.has(a.kind)) { errors.push(`${w}: attachment needs kind media|link|item|poll`); return; }
			if (a.kind === "media") {
				if (typeof a.url !== "string" || a.url === "") errors.push(`${w}: media url is required`);
				if (a.mediaType !== undefined && !MEDIA_TYPES.has(a.mediaType)) errors.push(`${w}: mediaType "${a.mediaType}" is not image|video|animation|audio`);
				if (a.mimeType !== undefined) errors.push(`${w}: mimeType is ignored on 2.0, use mediaType`);
			} else if (a.kind === "link") {
				if (typeof a.url !== "string" || a.url === "") errors.push(`${w}: link url is required`);
			} else if (a.kind === "item") {
				validateItem(a, w, actionIds, errors);
			}
		});
	}
	if (item.shortcodes !== undefined && (!isObject(item.shortcodes) || Array.isArray(item.shortcodes))) errors.push(`${where}: shortcodes must be a Dictionary`);
}

/**
 * @param {unknown} id
 * @param {string} where
 * @param {string[]} errors
 */
function validateIdentity(id, where, errors) {
	if (!isObject(id)) { errors.push(`${where}: must be an Identity`); return; }
	if (id.kind !== undefined && id.kind !== "identity") errors.push(`${where}: kind must be "identity"`);
	if (typeof id.name !== "string" || id.name === "") errors.push(`${where}: name is required`);
	for (const k of ["username", "avatar", "uri"]) if (id[k] !== undefined && id[k] !== null && typeof id[k] !== "string") errors.push(`${where}.${k} must be a String`);
}

/** Source evaluated inside the context to create the factories in the context's own realm. */
const PRELUDE = `(function (host) {
	"use strict";
	const REMOVAL = host.REMOVAL;
	const set = (o, k, v) => { if (v !== undefined && v !== null) o[k] = v; return o; };
	globalThis.Item = Object.freeze({
		createWithUriDate(uri, date) { return { kind: "item", uri: uri, date: date, actions: new Set() }; },
		delete(uri, date) {
			const when = date === undefined ? new Date() : date;
			host.onDelete(uri, when);
			const removal = {};
			Object.defineProperty(removal, REMOVAL, { value: { uri: uri, date: when }, enumerable: false });
			return Object.freeze(removal);
		}
	});
	globalThis.Identity = Object.freeze({
		createWithName(name) { return { kind: "identity", name: name }; },
		create(name, username, avatar, uri) {
			const o = { kind: "identity", name: name };
			set(o, "username", username); set(o, "avatar", avatar); set(o, "uri", uri);
			return o;
		}
	});
	globalThis.Annotation = Object.freeze({
		createWithText(text) { return { kind: "annotation", text: text }; }
	});
	globalThis.MediaAttachment = Object.freeze({
		createWithUrl(url) { return { kind: "media", url: url }; }
	});
	globalThis.LinkAttachment = Object.freeze({
		createWithUrl(url) { return { kind: "link", url: url }; }
	});
	globalThis.PollAttachment = Object.freeze({
		create() { return { kind: "poll", options: [] }; }
	});
	globalThis.PollOption = Object.freeze({
		create(title, votes) { const o = { title: title }; set(o, "votes", votes); return o; }
	});
	if (host.removeBigInt) { delete globalThis.BigInt; }
})`;

/**
 * Reads the bundle's JSON configuration files.
 * @param {string} bundleDir
 */
export function readBundleConfig(bundleDir = BUNDLE_DIR) {
	const pluginConfig = readJSON(join(bundleDir, "plugin-config.json"));
	const uiConfig = existsSync(join(bundleDir, "ui-config.json")) ? readJSON(join(bundleDir, "ui-config.json")) : { inputs: [] };
	const actions = existsSync(join(bundleDir, "actions.json")) ? readJSON(join(bundleDir, "actions.json")) : { items: [] };
	return { pluginConfig, uiConfig, actions };
}

/**
 * Default value Tapestry gives an input the user never touched [API.md § ui-config.json].
 * @param {{type: string, value?: string, choices?: string}} input
 */
export function defaultInputValue(input) {
	if (input.value !== undefined) return String(input.value);
	if (input.type === "choices") return String(input.choices ?? "").split(",").map((s) => s.trim())[0] ?? "";
	if (input.type === "switch") return "off";
	return "";
}

/** @param {RuntimeOptions} [options] */
export function createRuntime(options = {}) {
	return new TapestryRuntime(options);
}

export class TapestryRuntime {
	/** @type {Intrinsics} */
	intrinsics = /** @type {any} */ (null);
	/** @type {any} the vm context (the bundle's global object) */
	context = null;

	/** @param {RuntimeOptions} options */
	constructor(options) {
		this.options = options;
		this.bundleDir = resolve(options.bundleDir ?? BUNDLE_DIR);
		const { pluginConfig, uiConfig, actions } = readBundleConfig(this.bundleDir);
		this.pluginConfig = { ...pluginConfig, ...(options.configOverrides ?? {}) };
		this.uiConfig = uiConfig;
		this.actionsConfig = actions;
		/** @type {Set<string>} */
		this.actionIds = new Set((actions.items ?? []).map((/** @type {{id: string}} */ a) => a.id));
		this.modern = versionAtLeast(String(this.pluginConfig.minimum_app_version ?? "0"), "2.0");
		this.transport = options.transport ?? null;
		this.storage = options.storage ?? new TapestryStorage();
		this.strict = options.strict ?? true;
		this.debug = options.debug ?? false;
		this.phase = "init";

		/** @type {RecordedRequest[]} */ this.requests = [];
		/** @type {unknown[][]} */ this.batches = [];
		/** @type {unknown[]} */ this.results = [];
		/** @type {{type: string, title: string, message: string}[]} */ this.conditions = [];
		/** @type {{uri: unknown, date: unknown}[]} */ this.deleteCalls = [];
		/** @type {string[]} */ this.logs = [];
		/** @type {string[]} */ this.validationErrors = [];
		/** @type {string[]} */ this.violations = [];
		/** @type {string[]} */ this.warnings = [];
		/** @type {string[]} */ this.secretLeaks = [];
		/** @type {string[]} */ this.required = [];
		/** @type {Map<string, {etag?: string, lastModified?: string}>} */ this.conditionalCache = new Map();

		/** @type {Record<string, string>} */
		this.variables = {};
		for (const input of uiConfig.inputs ?? []) this.variables[input.name] = defaultInputValue(input);
		if (typeof this.pluginConfig.site === "string") this.variables.site = this.pluginConfig.site;
		for (const [k, v] of Object.entries(options.variables ?? {})) if (v !== undefined && v !== null) this.variables[k] = String(v);

		this.context = this.#createContext();
		if (options.loadPlugin ?? true) this.#evaluate(join(this.bundleDir, "plugin.js"));
	}

	// ---------------------------------------------------------------- context setup

	#createContext() {
		const sandbox = /** @type {Record<string, any>} */ ({});
		const ctx = vm.createContext(sandbox, { name: `Tapestry:${BUNDLE_ID}`, codeGeneration: { strings: true, wasm: false } });
		this.intrinsics = /** @type {Intrinsics} */ (vm.runInContext("({ Set, Date, Array, Object, Error, TypeError, ReferenceError, JSON, Promise })", ctx));

		const prelude = vm.runInContext(PRELUDE, ctx, { filename: "tapestry-prelude.js" });
		prelude({
			REMOVAL,
			removeBigInt: true,
			onDelete: (/** @type {unknown} */ uri, /** @type {unknown} */ date) => { this.deleteCalls.push({ uri, date }); },
		});

		for (const [k, v] of Object.entries(this.variables)) sandbox[k] = v;

		const rt = this;
		sandbox.require = (/** @type {unknown} */ name) => rt.#require(String(name));
		sandbox.setItem = (/** @type {unknown} */ k, /** @type {unknown} */ v, /** @type {unknown} */ s) => rt.storage.setItem(k, v, rt.modern ? s : false);
		sandbox.getItem = (/** @type {unknown} */ k, /** @type {unknown} */ s) => rt.storage.getItem(k, rt.modern ? s : false);
		sandbox.clearItems = () => rt.storage.clearItems();
		sandbox.raiseCondition = (/** @type {unknown} */ type, /** @type {unknown} */ title, /** @type {unknown} */ message) => {
			rt.conditions.push({ type: String(type), title: String(title), message: String(message) });
		};
		sandbox.console = Object.freeze({ log: (/** @type {unknown[]} */ ...args) => rt.#log(args) });
		sandbox.lookupIcon = (/** @type {unknown} */ _url) => Promise.resolve(null);
		sandbox.processResults = (/** @type {unknown} */ results, /** @type {unknown} */ isComplete) => rt.#processResults(results, isComplete);

		const notMocked = (/** @type {string} */ name) => () => { throw new rt.intrinsics.Error(`${name}() is not mocked by the harness`); };
		for (const name of ["xmlParse", "plistParse", "extractProperties", "extractLinks"]) sandbox[name] = notMocked(name);

		if (this.modern) {
			sandbox.fetch = this.#makeFetch();
			sandbox.sleep = (/** @type {number} */ ms) => (rt.options.realSleep ? delay(Math.max(0, Number(ms) || 0)) : Promise.resolve()).then(() => undefined);
			sandbox.poll = async (/** @type {() => any} */ fn, /** @type {any} */ opts = {}) => {
				const interval = opts.interval ?? 1000, backoff = opts.backoff ?? 2, max = opts.max ?? 3000, timeout = opts.timeout ?? 300000;
				let wait = interval, spent = 0;
				for (;;) {
					const v = await fn();
					if (v) return v;
					if (spent >= timeout) throw new rt.intrinsics.Error("poll() timed out");
					await sandbox.sleep(wait);
					spent += wait;
					wait = Math.min(wait * backoff, max);
				}
			};
			sandbox.crypto = Object.freeze({ randomUUID: () => randomUUID() });
			sandbox.TextEncoder = TextEncoder;
			sandbox.TextDecoder = TextDecoder;
			sandbox.btoa = /** @type {any} */ (globalThis).btoa;
			sandbox.atob = /** @type {any} */ (globalThis).atob;
			for (const name of ["assetType", "imageTransform", "videoTransform", "animationTransform", "audioTransform", "imageInfo", "videoInfo", "animationInfo", "audioInfo", "sharable"]) sandbox[name] = notMocked(name);
		} else {
			this.#installLegacy(sandbox);
		}
		return ctx;
	}

	/** @param {string} file */
	#evaluate(file) {
		const src = readFileSync(file, "utf8");
		const rel = file.startsWith(REPO_ROOT + sep) ? file.slice(REPO_ROOT.length + 1) : file;
		return vm.runInContext(src, this.context, { filename: rel });
	}

	/** [API.md § require] — resources/<name>; .js evaluated in the same context, .json parsed, else text. */
	/** @param {string} name */
	#require(name) {
		this.required.push(name);
		const resources = join(this.bundleDir, "resources");
		const file = resolve(resources, name);
		if (!file.startsWith(resources + sep) || !existsSync(file)) return false;
		const real = realpathSync(file);
		const connectorsFolder = dirname(realpathSync(this.bundleDir));
		if (!real.startsWith(connectorsFolder + sep)) {
			throw new this.intrinsics.Error(`require('${name}'): symlink points outside the connectors folder`);
		}
		const ext = extname(name).toLowerCase();
		if (ext === ".js") return this.#evaluate(file);
		const buf = readFileSync(real);
		if (buf.includes(0)) return false;
		const text = buf.toString("utf8");
		if (ext === ".json") {
			try { return this.intrinsics.JSON.parse(text); } catch { return false; }
		}
		return text;
	}

	/** @param {unknown[]} args */
	#log(args) {
		const line = args.map((a) => (typeof a === "string" ? a : inspect(a, { depth: 4 }))).join(" ");
		for (const secret of this.#secrets()) {
			if (line.includes(secret)) this.secretLeaks.push(`console.log during ${this.phase} contained a secret`);
		}
		this.logs.push(line);
		if (this.debug) console.error(`[connector] ${this.redact(line)}`);
	}

	/** Values that must never show up in logs: the API password and any cached tokens. */
	#secrets() {
		const out = [];
		const pw = this.variables.apiPassword;
		if (pw && pw.length >= 4) out.push(pw);
		for (const k of ["auth", "actionToken"]) {
			const v = this.storage.local.get(k);
			if (v && v.length >= 8) {
				out.push(v);
				const hash = v.split("/").pop();
				if (hash && hash.length >= 8) out.push(hash);
			}
		}
		return out;
	}

	/** Replaces secrets in a string. @param {string} s */
	redact(s) {
		let out = s;
		for (const secret of this.#secrets()) out = out.split(secret).join("<redacted>");
		return out.replace(/GoogleLogin auth=\S+/g, "GoogleLogin auth=<redacted>");
	}

	// ---------------------------------------------------------------- fetch (2.0)

	#makeFetch() {
		const rt = this;
		/**
		 * @param {unknown} url
		 * @param {unknown} [opts]
		 * @param {{method?: string, conditional?: boolean}} [preset]
		 */
		const doFetch = (url, opts, preset = {}) => rt.#startFetch(url, opts, preset);
		/** @param {unknown} url @param {unknown} [opts] */
		const fetch = (url, opts) => doFetch(url, opts);
		for (const m of ["get", "post", "put", "patch", "delete", "head"]) {
			/** @type {any} */ (fetch)[m] = (/** @type {unknown} */ url, /** @type {unknown} */ opts) => doFetch(url, opts, { method: m.toUpperCase() });
		}
		/** @type {any} */ (fetch).conditional = (/** @type {unknown} */ url, /** @type {unknown} */ opts) => doFetch(url, opts, { method: "GET", conditional: true });
		return Object.freeze(fetch);
	}

	/**
	 * @param {unknown} rawUrl
	 * @param {unknown} rawOpts
	 * @param {{method?: string, conditional?: boolean}} preset
	 */
	#startFetch(rawUrl, rawOpts, preset) {
		const { TypeError: CtxTypeError, Error: CtxError } = this.intrinsics;
		if (typeof rawUrl !== "string" || rawUrl === "") throw new CtxTypeError("fetch: url must be a non-empty String");
		if (rawOpts !== undefined && rawOpts !== null && (typeof rawOpts !== "object" || Array.isArray(rawOpts))) throw new CtxTypeError("fetch: options must be an Object");
		const opts = /** @type {Record<string, any>} */ (rawOpts ?? {});
		for (const k of Object.keys(opts)) if (!FETCH_OPTIONS.has(k)) throw new CtxTypeError(`fetch: unknown option "${k}"`);
		const bodyKeys = BODY_OPTIONS.filter((k) => opts[k] !== undefined);
		if (bodyKeys.length > 1) throw new CtxTypeError(`fetch: more than one body option (${bodyKeys.join(", ")})`);
		if (preset.method && opts.method !== undefined) this.warnings.push(`fetch.${preset.method.toLowerCase()} called with a method option`);
		const method = String(preset.method ?? opts.method ?? "GET").toUpperCase();
		if (bodyKeys.length && (method === "GET" || method === "HEAD")) throw new CtxTypeError(`fetch: a ${method} request can't have a body`);
		if (preset.conditional && method !== "GET") throw new CtxTypeError("fetch.conditional is GET-only");
		if (opts.multipart !== undefined || opts.base64 !== undefined || opts.authorizedField !== undefined) {
			throw new CtxError("fetch: multipart/base64/authorizedField are not mocked by the harness");
		}

		/** @type {Record<string, string>} */
		const headers = {};
		/** @param {string} name */
		const hasHeader = (name) => Object.keys(headers).some((h) => h.toLowerCase() === name.toLowerCase());
		if (opts.headers !== undefined) {
			if (typeof opts.headers !== "object" || opts.headers === null) throw new CtxTypeError("fetch: headers must be a Dictionary");
			for (const [k, v] of Object.entries(opts.headers)) headers[k] = String(v);
		}

		let url = rawUrl;
		if (opts.params !== undefined) {
			if (typeof opts.params !== "object" || opts.params === null) throw new CtxTypeError("fetch: params must be a Dictionary");
			const parts = [];
			for (const [k, v] of Object.entries(opts.params)) {
				if (v === undefined || v === null) { this.warnings.push(`fetch: params.${k} is ${v}; dropped`); continue; }
				parts.push(`${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`);
			}
			if (parts.length) url += (url.includes("?") ? "&" : "?") + parts.join("&");
		}

		/** @type {string | null} */
		let body = null;
		if (opts.body !== undefined) {
			if (typeof opts.body !== "string") throw new CtxError("fetch: a FileAsset body is not mocked by the harness");
			body = opts.body;
		} else if (opts.json !== undefined) {
			body = JSON.stringify(opts.json);
			if (!hasHeader("content-type")) headers["content-type"] = "application/json";
		} else if (opts.form !== undefined) {
			if (typeof opts.form !== "object" || opts.form === null || Array.isArray(opts.form)) throw new CtxTypeError("fetch: form must be a Dictionary");
			body = Object.entries(opts.form).map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`).join("&");
			if (!hasHeader("content-type")) headers["content-type"] = "application/x-www-form-urlencoded";
		}

		if (preset.conditional) {
			const cached = this.conditionalCache.get(url);
			if (cached?.etag && !hasHeader("if-none-match")) headers["If-None-Match"] = cached.etag;
			if (cached?.lastModified && !hasHeader("if-modified-since")) headers["If-Modified-Since"] = cached.lastModified;
		}

		/** @type {RecordedRequest} */
		const record = { phase: this.phase, method, url, headers: { ...headers }, body, conditional: !!preset.conditional };
		this.requests.push(record);

		/** @type {Promise<TransportResult>} */
		const exchange = (async () => {
			let host;
			try { host = new URL(url).host; } catch { throw new CtxTypeError(`fetch: invalid URL "${url}"`); }
			if ((this.options.enforceHosts ?? true) && !this.#hostAllowed(host)) {
				const msg = `request to disallowed host "${host}" (${method} ${url})`;
				this.violations.push(msg);
				throw new CtxError(`harness: ${msg}`);
			}
			if (!this.transport) throw new CtxError("harness: no transport configured");
			try {
				const res = await this.transport.send({ method, url, headers, body });
				record.status = res.status;
				record.finalUrl = res.url;
				record.hops = res.hops;
				if (preset.conditional && res.status >= 200 && res.status < 300) {
					this.conditionalCache.set(url, { etag: res.headers["etag"], lastModified: res.headers["last-modified"] });
				}
				return res;
			} catch (err) {
				record.error = String(/** @type {any} */ (err)?.message ?? err);
				throw new CtxError(String(/** @type {any} */ (err)?.message ?? err));
			}
		})();
		exchange.catch(() => {}); // a request nobody reads must not become an unhandled rejection

		const rt = this;
		const notModified = (/** @type {TransportResult} */ r) => !!preset.conditional && r.status === 304;
		const isOk = (/** @type {TransportResult} */ r) => (r.status >= 200 && r.status < 300) || notModified(r);
		/** @param {TransportResult} r */
		const toResponse = (r) => rt.#makeResponse(r, method, notModified(r));
		/** @param {TransportResult} r */
		const checked = (r) => { if (!isOk(r)) throw rt.#httpError(r, method); return r; };

		const pending = {
			response: () => exchange.then(toResponse),
			text: () => exchange.then(checked).then((r) => (notModified(r) ? null : r.body)),
			json: () => exchange.then(checked).then((r) => (notModified(r) ? null : rt.intrinsics.JSON.parse(r.body))),
			file: () => exchange.then(() => { throw new CtxError("fetch().file() is not mocked by the harness"); }),
			/** @param {any} onFulfilled @param {any} [onRejected] */
			then: (onFulfilled, onRejected) => exchange.then(checked).then(toResponse).then(onFulfilled, onRejected),
			/** @param {any} onRejected */
			catch: (onRejected) => exchange.then(checked).then(toResponse).catch(onRejected),
			/** @param {any} onFinally */
			finally: (onFinally) => exchange.then(checked).then(toResponse).finally(onFinally),
		};
		return Object.freeze(pending);
	}

	/** @param {string} host */
	#hostAllowed(host) {
		const allowed = new Set(this.options.extraHosts ?? []);
		try { if (this.variables.site) allowed.add(new URL(this.variables.site).host); } catch { /* invalid site */ }
		if (typeof this.pluginConfig.site === "string") { try { allowed.add(new URL(this.pluginConfig.site).host); } catch { /* ignore */ } }
		return allowed.has(host);
	}

	/**
	 * @param {TransportResult} r
	 * @param {string} method
	 * @param {boolean} notModified
	 */
	#makeResponse(r, method, notModified) {
		const rt = this;
		const headers = Object.freeze({ get: (/** @type {unknown} */ name) => r.headers[String(name).toLowerCase()] ?? null });
		return Object.freeze({
			status: r.status,
			ok: r.status >= 200 && r.status < 300,
			statusText: r.statusText || STATUS_TEXT[r.status] || "",
			url: r.url,
			headers,
			text: async () => (notModified ? null : r.body),
			json: async () => (notModified ? null : rt.intrinsics.JSON.parse(r.body)),
			file: async () => { throw new rt.intrinsics.Error(`fetch().file() is not mocked by the harness (${method})`); },
		});
	}

	/**
	 * HTTPError [API.md § fetch › Errors].
	 * @param {TransportResult} r
	 * @param {string} method
	 */
	#httpError(r, method) {
		let userMessage = null;
		try {
			const j = JSON.parse(r.body);
			const m = j?.error_description ?? j?.error ?? j?.message ?? j?.detail;
			if (typeof m === "string") userMessage = m;
		} catch { /* not JSON */ }
		const statusText = r.statusText || STATUS_TEXT[r.status] || "";
		const err = /** @type {any} */ (new this.intrinsics.Error(`HTTP ${r.status} ${statusText} from ${method} ${r.url}: ${r.body.slice(0, 120)}`));
		err.name = "HTTPError";
		err.status = r.status;
		err.statusText = statusText;
		err.response = this.#makeResponse(r, method, false);
		err.userMessage = userMessage;
		return err;
	}

	// ---------------------------------------------------------------- legacy (< 2.0)

	/** @param {Record<string, any>} sandbox */
	#installLegacy(sandbox) {
		const rt = this;
		/** @param {any} url @param {any} method @param {any} parameters @param {any} extraHeaders @param {any} fullResponse @param {boolean} conditional */
		const send = async (url, method = "GET", parameters = null, extraHeaders = null, fullResponse = false, conditional = false) => {
			const m = String(method || "GET").toUpperCase();
			/** @type {Record<string, any>} */
			const opts = { headers: { ...(extraHeaders ?? {}) } };
			if (parameters != null && m !== "GET" && m !== "HEAD") {
				opts.body = String(parameters);
				if (!Object.keys(opts.headers).some((h) => h.toLowerCase() === "content-type")) opts.headers["content-type"] = "application/x-www-form-urlencoded";
			}
			const r = await rt.#startFetch(String(url), opts, { method: m, conditional }).response();
			const hdrs = /** @type {TransportResult} */ (/** @type {any} */ (r)).headers;
			if (m === "HEAD") return JSON.stringify({ status: r.status, headers: hdrs, url: r.url });
			if (fullResponse) return JSON.stringify({ status: r.status, headers: hdrs, url: r.url, body: await r.text() });
			if (conditional && r.status === 304) return null;
			if (!r.ok) throw new rt.intrinsics.Error(`HTTP ${r.status}`);
			return r.text();
		};
		sandbox.sendRequest = (/** @type {any[]} */ ...a) => send(a[0], a[1], a[2], a[3], a[4], false);
		sandbox.sendConditionalRequest = (/** @type {any[]} */ ...a) => send(a[0], a[1], a[2], a[3], a[4], true);
		sandbox.processError = (/** @type {unknown} */ e) => rt.#settleLegacy("error", e);
		sandbox.processVerification = (/** @type {unknown} */ v) => rt.#settleLegacy("value", v);
		sandbox.actionComplete = (/** @type {unknown} */ results, /** @type {unknown} */ error) => (error ? rt.#settleLegacy("error", error) : rt.#settleLegacy("value", results));
	}

	/** @type {{resolve: (v: unknown) => void, reject: (e: unknown) => void} | null} */
	#legacyWaiter = null;

	/** @param {"value" | "error"} kind @param {unknown} v */
	#settleLegacy(kind, v) {
		const w = this.#legacyWaiter;
		if (!w) { this.warnings.push(`legacy ${kind} reported outside an entry point`); return; }
		this.#legacyWaiter = null;
		if (kind === "error") w.reject(v); else w.resolve(v);
	}

	/** @param {() => unknown} start */
	#legacyCall(start) {
		return new Promise((resolve, reject) => {
			this.#legacyWaiter = { resolve, reject };
			try { start(); } catch (e) { this.#legacyWaiter = null; reject(e); }
		});
	}

	// ---------------------------------------------------------------- results

	/** @param {unknown} results @param {unknown} isComplete */
	#processResults(results, isComplete) {
		if (!Array.isArray(results)) {
			this.#fail([`processResults: expected an Array, got ${tag(results)}`]);
			return;
		}
		/** @type {string[]} */
		const errors = [];
		results.forEach((it, i) => validateItem(it, `processResults batch ${this.batches.length} [${i}]`, this.actionIds, errors));
		this.batches.push(results);
		this.results.push(...results);
		if (errors.length) this.#fail(errors);
		if (!this.modern && isComplete !== false) this.#settleLegacy("value", undefined);
	}

	/** @param {string[]} errors */
	#fail(errors) {
		this.validationErrors.push(...errors);
		if (this.strict) throw new this.intrinsics.TypeError(`[harness validation] ${errors.slice(0, 5).join("; ")}${errors.length > 5 ? ` (+${errors.length - 5} more)` : ""}`);
	}

	// ---------------------------------------------------------------- helpers for tests

	/**
	 * Reads a global binding from the context, including top-level const/let/class (which are
	 * not properties of the global object).
	 * @param {string} name
	 */
	global(name) {
		if (!/^[A-Za-z_$][\w$]*$/.test(name)) throw new Error(`bad identifier ${name}`);
		return vm.runInContext(`typeof ${name} === "undefined" ? undefined : ${name}`, this.context);
	}

	/** True if the bundle defines a global with this name. @param {string} name */
	has(name) {
		return this.global(name) !== undefined;
	}

	/**
	 * Calls a bundle global function with arguments cloned into the context realm.
	 * @param {string} name
	 * @param {...unknown} args
	 */
	call(name, ...args) {
		const fn = this.global(name);
		if (typeof fn !== "function") throw new Error(`bundle global ${name} is not a function`);
		return fn(...args.map((a) => this.clone(a)));
	}

	/** Evaluates a resource with require(), as plugin.js would. @param {string} name */
	require(name) {
		return this.#require(name);
	}

	/** Evaluates an expression in the context. @param {string} src */
	evaluate(src) {
		return vm.runInContext(src, this.context);
	}

	/**
	 * Structured clone into the context realm (Set, Date, Array, plain objects preserved), as the
	 * bridge does when it hands an item back to performAction.
	 * @param {unknown} v
	 * @returns {any}
	 */
	clone(v) {
		const I = this.intrinsics;
		if (v === null || typeof v !== "object") return v;
		if (tag(v) === "[object Date]") return new I.Date(/** @type {Date} */ (v).getTime());
		if (isSet(v)) return new I.Set([.../** @type {Set<unknown>} */ (v)].map((x) => this.clone(x)));
		if (Array.isArray(v)) return I.Array.from(v, (x) => this.clone(x));
		const out = /** @type {Record<string, any>} */ (new I.Object());
		for (const k of Object.keys(v)) out[k] = this.clone(/** @type {any} */ (v)[k]);
		return out;
	}

	/**
	 * Changes feed variables (Set Variables… in Loom). Values are Strings.
	 * @param {Record<string, string | undefined>} vars
	 */
	setVariables(vars) {
		for (const [k, v] of Object.entries(vars)) {
			if (v === undefined) continue;
			this.variables[k] = String(v);
			/** @type {any} */ (this.context)[k] = String(v);
		}
	}

	/** Index markers so a caller can slice what happened during one call. */
	mark() {
		return { requests: this.requests.length, results: this.results.length, batches: this.batches.length, conditions: this.conditions.length, deletes: this.deleteCalls.length };
	}

	/** @param {string} name */
	#entry(name) {
		const fn = /** @type {any} */ (this.context)[name];
		if (typeof fn !== "function") throw new Error(`plugin.js does not define ${name}()`);
		return fn;
	}

	/**
	 * @template T
	 * @param {string} phase
	 * @param {() => Promise<T>} body
	 * @returns {Promise<T>}
	 */
	async #run(phase, body) {
		const prev = this.phase;
		this.phase = phase;
		try { return await body(); } finally { this.phase = prev; }
	}

	// ---------------------------------------------------------------- entry points

	/** Calls verify() [API.md § verify]. */
	async verify() {
		return this.#run("verify", async () => {
			const fn = this.#entry("verify");
			const result = this.modern ? await fn() : await this.#legacyCall(() => fn());
			/** @type {string[]} */
		const errors = [];
			if (typeof result === "string") { /* display name */ } else if (isObject(result)) {
				for (const k of ["displayName", "icon", "baseUrl"]) if (result[k] !== undefined && typeof result[k] !== "string") errors.push(`verify(): ${k} must be a String`);
				if (result.accountIdentity !== undefined) validateIdentity(result.accountIdentity, "verify().accountIdentity", errors);
			} else {
				errors.push(`verify(): must return an Object or a String, got ${tag(result)}`);
			}
			if (errors.length) this.#fail(errors);
			return result;
		});
	}

	/**
	 * Calls load() [API.md § load].
	 * @returns {Promise<{returned: unknown[], delivered: unknown[], all: unknown[], batches: unknown[][], requests: RecordedRequest[]}>}
	 */
	async load() {
		return this.#run("load", async () => {
			const m = this.mark();
			const fn = this.#entry("load");
			let returned = this.modern ? await fn() : await this.#legacyCall(() => fn());
			if (returned === undefined || returned === null) {
				if (this.modern) this.warnings.push("load() returned nothing; 2.0 expects an Array");
				returned = [];
			}
			if (!Array.isArray(returned)) {
				this.#fail([`load(): must return an Array, got ${tag(returned)}`]);
				returned = [];
			}
			const arr = Array.from(/** @type {unknown[]} */ (returned)); // host-realm array of the bundle's items
			/** @type {string[]} */
		const errors = [];
			arr.forEach((it, i) => validateItem(it, `load() returned [${i}]`, this.actionIds, errors));
			if (errors.length) this.#fail(errors);
			const delivered = this.results.slice(m.results);
			return { returned: arr, delivered, all: [...delivered, ...arr], batches: this.batches.slice(m.batches), requests: this.requests.slice(m.requests) };
		});
	}

	/**
	 * Calls performAction(actionId, item, actionValue) [API.md § performAction].
	 * @param {string} actionId
	 * @param {unknown} item
	 * @param {unknown} [actionValue]
	 */
	async performAction(actionId, item, actionValue) {
		return this.#run(`action:${actionId}`, async () => {
			if (!this.actionIds.has(actionId)) throw new Error(`harness: "${actionId}" is not defined in actions.json`);
			const fn = this.#entry("performAction");
			const target = (this.options.cloneActionItems ?? true) ? this.clone(item) : item;
			const result = this.modern ? await fn(actionId, target, actionValue) : await this.#legacyCall(() => fn(actionId, actionValue, target));
			/** @type {string[]} */
		const errors = [];
			if (Array.isArray(result)) result.forEach((it, i) => validateItem(it, `performAction(${actionId}) [${i}]`, this.actionIds, errors));
			else if (result !== undefined && result !== null) validateItem(result, `performAction(${actionId})`, this.actionIds, errors);
			if (errors.length) this.#fail(errors);
			return result;
		});
	}
}
