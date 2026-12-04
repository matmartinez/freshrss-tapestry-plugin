// @ts-check
// Static checks on the shipped bundle: strict JSON, config contract, and JavaScriptCore
// compatibility (no Node APIs, no BigInt, no browser-only globals).

import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { BUNDLE_DIR, BUNDLE_ID } from "../../harness/tapestry-runtime.mjs";
import { requireBundle } from "../helpers.mjs";

requireBundle();

/** @param {string} dir @returns {string[]} */
function walk(dir) {
	return readdirSync(dir).flatMap((/** @type {string} */ name) => {
		const p = join(dir, name);
		return statSync(p).isDirectory() ? walk(p) : [p];
	});
}

const files = walk(BUNDLE_DIR);
const jsFiles = files.filter((f) => f.endsWith(".js"));
const jsonFiles = files.filter((f) => f.endsWith(".json"));

/** Removes comments and string/template/regex-free noise well enough for token checks. @param {string} src */
function codeOnly(src) {
	return src
		.replace(/\/\*[\s\S]*?\*\//g, "")
		.replace(/(^|[^:\\])\/\/.*$/gm, "$1")
		.replace(/"(?:[^"\\\n]|\\.)*"/g, '""')
		.replace(/'(?:[^'\\\n]|\\.)*'/g, "''");
}

describe("bundle files", () => {
	test("the folder name equals the id", () => {
		const cfg = JSON.parse(readFileSync(join(BUNDLE_DIR, "plugin-config.json"), "utf8"));
		assert.equal(cfg.id, BUNDLE_ID);
		assert.equal(cfg.minimum_app_version, "2.0");
	});
	for (const f of jsonFiles) {
		test(`${relative(BUNDLE_DIR, f)} is strict JSON`, () => {
			assert.doesNotThrow(() => JSON.parse(readFileSync(f, "utf8")));
		});
	}
	test("actions.json has unique ids and the refresh role", () => {
		const { items } = JSON.parse(readFileSync(join(BUNDLE_DIR, "actions.json"), "utf8"));
		const ids = items.map((/** @type {{id: string}} */ a) => a.id);
		assert.equal(new Set(ids).size, ids.length);
		for (const id of ["star", "unstar", "markRead", "markUnread", "refresh"]) assert.ok(ids.includes(id), id);
		assert.equal(items.find((/** @type {any} */ a) => a.id === "refresh").role, "refresh");
	});
	test("ui-config inputs don't shadow Tapestry globals", () => {
		const { inputs } = JSON.parse(readFileSync(join(BUNDLE_DIR, "ui-config.json"), "utf8"));
		const reserved = new Set(["site", "Item", "Identity", "Annotation", "fetch", "require", "setItem", "getItem", "console", "load", "verify", "performAction"]);
		for (const i of inputs) {
			assert.ok(!reserved.has(i.name), i.name);
			assert.ok(["text", "switch", "choices"].includes(i.type), `${i.name}: ${i.type}`);
		}
	});
	test("README.md uses inline Markdown only (no headings, no images)", () => {
		const md = readFileSync(join(BUNDLE_DIR, "README.md"), "utf8");
		assert.doesNotMatch(md, /^#{1,6}\s/m);
		assert.doesNotMatch(md, /!\[[^\]]*\]\(/);
	});
});

describe("JavaScriptCore compatibility", () => {
	const forbidden = [
		[/\bBigInt\b/, "BigInt"],
		[/\b\d+n\b/, "BigInt literal"],
		[/\bprocess\./, "process"],
		[/\bBuffer\b/, "Buffer"],
		[/\b(?:setTimeout|setInterval|setImmediate|queueMicrotask)\s*\(/, "timers (use sleep())"],
		[/\bnew\s+URL\s*\(|\bURLSearchParams\b/, "URL / URLSearchParams"],
		[/\bstructuredClone\b/, "structuredClone"],
		[/\b(?:window|document|navigator|localStorage)\./, "browser globals"],
		[/\bimport\s*\(|^\s*import\s|^\s*export\s/m, "ES modules (bundle files are scripts)"],
		[/\bmodule\.exports\b|\bexports\./, "CommonJS exports"],
		[/\b(?:sendRequest|sendConditionalRequest|processError|processVerification|actionComplete)\s*\(/, "pre-2.0 API"],
		[/\.mimeType\s*=/, "mimeType (ignored on 2.0; use mediaType)"],
		[/\bitem\.actions\s*=\s*\[/, "assigning item.actions an array"],
	];
	for (const f of jsFiles) {
		const code = codeOnly(readFileSync(f, "utf8"));
		test(`${relative(BUNDLE_DIR, f)} avoids non-JSC APIs`, () => {
			for (const [re, what] of forbidden) {
				assert.doesNotMatch(code, /** @type {RegExp} */ (re), `${relative(BUNDLE_DIR, f)} uses ${what}`);
			}
		});
		test(`${relative(BUNDLE_DIR, f)} starts with // @ts-check`, () => {
			assert.match(readFileSync(f, "utf8"), /^\/\/ @ts-check/);
		});
		test(`${relative(BUNDLE_DIR, f)} only require()s resources that exist`, () => {
			const src = readFileSync(f, "utf8");
			for (const m of src.matchAll(/require\(\s*["']([^"']+)["']\s*\)/g)) {
				assert.ok(files.some((x) => x === join(BUNDLE_DIR, "resources", m[1])), `missing resources/${m[1]}`);
			}
		});
	}
	test("no secrets or real hosts in the bundle", () => {
		for (const f of files) {
			const s = readFileSync(f, "utf8");
			assert.doesNotMatch(s, /GoogleLogin auth=[A-Za-z0-9_.@-]+\/[0-9a-f]{40}/, relative(BUNDLE_DIR, f));
		}
	});
});
