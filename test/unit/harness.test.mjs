// @ts-check
// Self-tests for the mock Tapestry runtime, using a throwaway connector bundle so they don't
// depend on me.matias.freshrss. They pin the API.md semantics the contract tests rely on.

import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import process from "node:process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRuntime, plain, isRemoval, REPO_ROOT } from "../../harness/tapestry-runtime.mjs";
import { FixtureTransport } from "../../harness/transports.mjs";
import { TapestryStorage, STORE_CAP } from "../../harness/storage.mjs";
import { URL } from "node:url";

const root = mkdtempSync(join(tmpdir(), "tapestry-harness-"));
after(() => rmSync(root, { recursive: true, force: true }));

/**
 * @param {string} pluginJs
 * @param {{ version?: string, shared?: string, actions?: string[] }} [o]
 */
function makeBundle(pluginJs, o = {}) {
	const dir = join(root, `com.example.t${Math.random().toString(36).slice(2, 8)}`);
	mkdirSync(join(dir, "resources"), { recursive: true });
	writeFileSync(join(dir, "plugin-config.json"), JSON.stringify({ id: "x", display_name: "X", minimum_app_version: o.version ?? "2.0" }));
	writeFileSync(join(dir, "ui-config.json"), JSON.stringify({ inputs: [{ name: "mode", type: "choices", choices: "A, B" }, { name: "flag", type: "switch" }, { name: "note", type: "text" }] }));
	writeFileSync(join(dir, "actions.json"), JSON.stringify({ items: (o.actions ?? ["like"]).map((id) => ({ id, name: id })) }));
	writeFileSync(join(dir, "resources", "shared.js"), o.shared ?? "function sharedHelper() { return 42; }\nvar sharedVar = 'v';\n");
	writeFileSync(join(dir, "resources", "data.json"), '{"a":1}');
	writeFileSync(join(dir, "resources", "bad.json"), "{bad");
	writeFileSync(join(dir, "resources", "note.txt"), "hello");
	writeFileSync(join(dir, "plugin.js"), pluginJs);
	return dir;
}

/** Echo server: returns the request it got as JSON, with status from ?status=. */
const echo = new FixtureTransport({
	/** @param {import("../../harness/transports.mjs").WireRequest} req @returns {import("../../harness/transports.mjs").WireResponse} */
	handle(req) {
		const u = new URL(req.url);
		const status = Number(u.searchParams.get("status") ?? 200);
		if (u.pathname === "/redirect") return { status: 301, statusText: "", headers: { location: "https://api.test/final" }, body: "" };
		return { status, statusText: "", headers: { "content-type": "application/json", etag: '"e1"' }, body: JSON.stringify({ method: req.method, url: req.url, headers: req.headers, body: req.body, error: status >= 400 ? "nope" : undefined }) };
	},
});

describe("globals and loading", () => {
	test("variables default from ui-config; require() semantics", () => {
		const dir = makeBundle(`
			var info = {
				mode, flag, note, site,
				js: require("shared.js"), helper: sharedHelper(), v: sharedVar,
				json: require("data.json"), bad: require("bad.json"), txt: require("note.txt"), missing: require("nope.js"),
			};`);
		const rt = createRuntime({ bundleDir: dir, variables: { site: "https://api.test" } });
		const info = plain(rt.global("info"));
		assert.equal(info.mode, "A");
		assert.equal(info.flag, "off");
		assert.equal(info.note, "");
		assert.equal(info.site, "https://api.test");
		assert.equal(info.helper, 42);
		assert.equal(info.v, "v");
		assert.deepEqual(info.json, { a: 1 });
		assert.equal(info.bad, false);
		assert.equal(info.txt, "hello");
		assert.equal(info.missing, false);
	});
	test("2.0 context: no Node/browser globals, no BigInt, no pre-2.0 functions", () => {
		const dir = makeBundle(`var kinds = ["setTimeout","URL","Buffer","process","structuredClone","BigInt","sendRequest","sendConditionalRequest","processError","processVerification","actionComplete","fetch","TextEncoder","btoa","sleep","crypto"].map(function (n) { return n + ":" + eval("typeof " + n); });`);
		const rt = createRuntime({ bundleDir: dir });
		const kinds = Object.fromEntries(plain(rt.global("kinds")).map((/** @type {string} */ s) => s.split(":")));
		for (const n of ["setTimeout", "URL", "Buffer", "process", "structuredClone", "BigInt", "sendRequest", "sendConditionalRequest", "processError", "processVerification", "actionComplete"]) {
			assert.equal(kinds[n], "undefined", n);
		}
		for (const n of ["fetch", "TextEncoder", "btoa", "sleep"]) assert.equal(kinds[n], "function", n);
		assert.equal(kinds.crypto, "object");
	});
	test("pre-2.0 context: sendRequest/processError exist, fetch does not", async () => {
		const dir = makeBundle(`
			function load() {
				sendRequest("https://api.test/x", "POST", "a=1").then(function (text) {
					var j = JSON.parse(text);
					var item = Item.createWithUriDate("https://api.test/" + j.method, new Date());
					processResults([item], true);
				}).catch(processError);
			}
			function verify() { processError(new Error("legacy failure")); }
			var fetchType = typeof fetch;`, { version: "1.4" });
		const rt = createRuntime({ bundleDir: dir, transport: echo, variables: { site: "https://api.test" } });
		assert.equal(rt.global("fetchType"), "undefined");
		const r = await rt.load();
		assert.equal(/** @type {any} */ (r.delivered[0]).uri, "https://api.test/POST");
		await assert.rejects(rt.verify(), /legacy failure/);
	});
});

describe("fetch (API.md § fetch)", () => {
	const dir = makeBundle(`
		async function run(kind) {
			switch (kind) {
				case "unknownOption": return fetch("https://api.test/", { bogus: 1 });
				case "twoBodies": return fetch.post("https://api.test/", { json: {}, form: {} });
				case "getBody": return fetch("https://api.test/", { body: "x" });
				case "json": return await fetch.post("https://api.test/p", { json: { a: 1 }, params: { q: "a b/c", n: 2 } }).json();
				case "form": return await fetch.post("https://api.test/p", { form: { Email: "a@b", Passwd: "p&q" } }).json();
				case "override": return await fetch.post("https://api.test/p", { body: "i=1&i=2", headers: { "Content-Type": "application/x-www-form-urlencoded", Authorization: "GoogleLogin auth=u/x" } }).json();
				case "error": try { await fetch("https://api.test/p?status=404").json(); } catch (e) { return { name: e.name, status: e.status, isError: e instanceof Error, userMessage: e.userMessage, body: await e.response.json() }; }
				case "response": { const r = await fetch("https://api.test/p?status=503").response(); return { status: r.status, ok: r.ok, ct: r.headers.get("Content-Type"), text: (await r.text()).length > 0 }; }
				case "bare": { const r = await fetch("https://api.test/p"); return { status: r.status, url: r.url }; }
				case "bareError": try { await fetch.post("https://api.test/p?status=500"); return "no throw"; } catch (e) { return e.name; }
				case "redirect": { const r = await fetch("https://api.test/redirect").response(); return r.url; }
				case "otherHost": try { await fetch("https://evil.test/").text(); return "no throw"; } catch (e) { return e.message; }
				case "parse": try { await fetch("https://api.test/p").text().then(function (t) { return JSON.parse("{" + t); }); } catch (e) { return e.name; }
				case "conditional": { const a = await fetch.conditional("https://api.test/c").response(); return a.status; }
			}
		}`);
	const rt = createRuntime({ bundleDir: dir, transport: echo, variables: { site: "https://api.test" } });
	/** @param {string} kind @returns {Promise<any>} */
	const run = async (kind) => plain(await rt.call("run", kind));

	test("unknown option, two bodies, GET body → TypeError", async () => {
		for (const k of ["unknownOption", "twoBodies", "getBody"]) await assert.rejects(rt.call("run", k), { name: "TypeError" }, k);
	});
	test("json sets content-type; params are percent-encoded", async () => {
		const r = await run("json");
		assert.equal(r.headers["content-type"], "application/json");
		assert.equal(r.body, '{"a":1}');
		assert.equal(r.url, "https://api.test/p?q=a%20b%2Fc&n=2");
	});
	test("form is urlencoded with the form content-type", async () => {
		const r = await run("form");
		assert.equal(r.headers["content-type"], "application/x-www-form-urlencoded");
		assert.equal(r.body, "Email=a%40b&Passwd=p%26q");
	});
	test("literal body and explicit headers are sent as-is", async () => {
		const r = await run("override");
		assert.equal(r.body, "i=1&i=2");
		assert.equal(r.headers["Authorization"], "GoogleLogin auth=u/x");
	});
	test("non-2xx readers throw HTTPError (an Error of the bundle's realm)", async () => {
		assert.deepEqual(await run("error"), { name: "HTTPError", status: 404, isError: true, userMessage: "nope", body: (await run("error")).body });
	});
	test(".response() resolves on any status", async () => {
		assert.deepEqual(await run("response"), { status: 503, ok: false, ct: "application/json", text: true });
	});
	test("bare await resolves to the Response, or throws on error", async () => {
		assert.deepEqual(await run("bare"), { status: 200, url: "https://api.test/p" });
		assert.equal(await run("bareError"), "HTTPError");
	});
	test("redirects are followed and response.url is the final URL", async () => {
		assert.equal(await run("redirect"), "https://api.test/final");
	});
	test("requests to other hosts are refused and recorded", async () => {
		assert.match(await run("otherHost"), /disallowed host/);
		assert.ok(rt.violations.some((v) => v.includes("evil.test")));
	});
	test("requests are recorded", () => {
		assert.ok(rt.requests.some((r) => r.method === "POST" && r.body === "i=1&i=2"));
	});
});

describe("results and storage", () => {
	test("processResults validates items against actions.json and metadata types", async () => {
		const dir = makeBundle(`
			async function load() {
				const a = Item.createWithUriDate("https://x.test/1", new Date());
				a.actions.add("like");
				a.metadata = { id: "1" };
				processResults([a]);
				const b = Item.createWithUriDate("https://x.test/2", new Date());
				b.actions.add("nope");
				b.metadata = { n: 2 };
				return [b];
			}`);
		const rt = createRuntime({ bundleDir: dir });
		await assert.rejects(rt.load(), /not in actions\.json/);
		assert.ok(rt.validationErrors.some((e) => e.includes("metadata.n must be a String")));
		const lenient = createRuntime({ bundleDir: dir, strict: false });
		const r = await lenient.load();
		assert.equal(r.delivered.length, 1);
		assert.equal(r.returned.length, 1);
	});
	test("Item.delete is recorded and opaque", async () => {
		const dir = makeBundle(`async function performAction(id, item) { return [Item.delete(item.uri)]; }`);
		const rt = createRuntime({ bundleDir: dir });
		const res = /** @type {unknown[]} */ (await rt.performAction("like", { kind: "item", uri: "https://x.test/1", date: new Date(), actions: new Set(["like"]) }));
		assert.equal(rt.deleteCalls[0].uri, "https://x.test/1");
		assert.ok(isRemoval(res[0]));
		assert.deepEqual(Object.keys(/** @type {object} */ (res[0])), []);
	});
	test("performAction gets a structured clone with Set and Date in the bundle realm", async () => {
		const dir = makeBundle(`async function performAction(id, item) { item.metadata.seen = String(item.actions instanceof Set) + "," + String(item.date instanceof Date); return item; }`);
		const rt = createRuntime({ bundleDir: dir });
		const original = { kind: "item", uri: "https://x.test/1", date: new Date(0), actions: new Set(["like"]), metadata: {} };
		const res = /** @type {any} */ (await rt.performAction("like", original));
		assert.equal(res.metadata.seen, "true,true");
		assert.deepEqual(original.metadata, {}, "caller's object is not mutated");
	});
	test("storage: local/synced namespaces, null deletes, writes over 100k are ignored", () => {
		const s = new TapestryStorage();
		s.setItem("k", "v");
		s.setItem("k", "w", true);
		assert.equal(s.getItem("k"), "v");
		assert.equal(s.getItem("k", true), "w");
		s.setItem("k", null);
		assert.equal(s.getItem("k"), null);
		s.setItem("big", "x".repeat(STORE_CAP - 10));
		assert.equal(s.capWarnings.length, 0);
		s.setItem("more", "x".repeat(20));
		assert.equal(s.getItem("more"), null);
		assert.equal(s.capWarnings.length, 1);
		s.setItem("big", "y".repeat(STORE_CAP - 10)); // replacing a value counts only the new size
		assert.equal(s.getItem("big")?.[0], "y");
	});
	test("console.log containing the API password is flagged", async () => {
		const dir = makeBundle(`async function load() { console.log("pw=" + apiPassword); return []; }`);
		const rt = createRuntime({ bundleDir: dir, variables: { apiPassword: "s3cret-value" } });
		await rt.load();
		assert.equal(rt.secretLeaks.length, 1);
	});
});

describe("capture (synthetic seed)", () => {
	test("keeps no exact enclosure sizes or second-level times", () => {
		const dir = mkdtempSync(join(tmpdir(), "capture-"));
		try {
			const out = join(dir, "seed.json");
			execFileSync(process.execPath, [join(REPO_ROOT, "harness", "run.mjs"), "capture", "--out", out], { stdio: "pipe" });
			const seed = JSON.parse(readFileSync(out, "utf8"));
			const fixture = readFileSync(join(REPO_ROOT, "test", "fixtures", "standard.json"), "utf8");
			assert.ok(fixture.includes("123456"), "the source fixture has a distinctive enclosure length");
			assert.ok(!JSON.stringify(seed).includes("123456"));
			for (const e of seed.entries) {
				assert.equal(e.ageSec % 600, 0);
				if (e.publishedOffsetSec !== undefined) assert.ok(e.publishedOffsetSec % 3600 === 0);
				for (const enc of e.enclosures ?? []) if (enc.length !== undefined) assert.equal(enc.length % 1000000, 0);
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
