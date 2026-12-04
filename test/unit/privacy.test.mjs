// @ts-check
// Guards against leaking the developer's real FreshRSS details into the repository: the server
// host and API password from .env must not appear in any committed-style file, and the user name
// must not appear in fixtures. Values are only compared in-process and never printed.
// Skipped when there is no .env.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync, existsSync } from "node:fs";
import { join, relative } from "node:path";
import { URL } from "node:url";
import { execFileSync } from "node:child_process";
import { REPO_ROOT } from "../../harness/tapestry-runtime.mjs";
import { liveCredentials } from "../../harness/env.mjs";

const creds = liveCredentials();

/** Local-only files that legitimately hold the real host (gitignored, never committed). */
const LOCAL_ONLY = new Set([".harness-state.json"]);

/**
 * Files that could be committed under `dir`: tracked plus untracked-but-not-ignored, as git
 * reports them (so gitignored local files such as .env or .harness-state.json are skipped).
 * Falls back to a directory walk when git is unavailable.
 * @param {string} dir @returns {string[]}
 */
function walk(dir) {
	if (!existsSync(dir)) return [];
	try {
		const out = /** @type {string} */ (execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", "."], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }));
		const files = out.split("\0").filter((/** @type {string} */ f) => f !== "").map((/** @type {string} */ f) => join(dir, f));
		return files.filter((/** @type {string} */ p) => existsSync(p) && statSync(p).isFile());
	} catch {
		return walkDir(dir);
	}
}

/** @param {string} dir @returns {string[]} */
function walkDir(dir) {
	return readdirSync(dir).flatMap((/** @type {string} */ name) => {
		if (name === "node_modules" || name === ".git" || name === "dist" || name.startsWith(".env") || LOCAL_ONLY.has(name)) return [];
		const p = join(dir, name);
		return statSync(p).isDirectory() ? walkDir(p) : [p];
	});
}

test("no real host or API password in repository files", { skip: creds ? false : "no .env" }, () => {
	const c = /** @type {NonNullable<typeof creds>} */ (creds);
	const host = new URL(c.url).host;
	for (const f of walk(REPO_ROOT)) {
		const text = readFileSync(f, "utf8");
		assert.ok(!text.includes(host), `${relative(REPO_ROOT, f)} contains the FRESHRSS_URL host`);
		if (c.apiPassword.length >= 6) assert.ok(!text.includes(c.apiPassword), `${relative(REPO_ROOT, f)} contains the API password`);
	}
});

test("no real user name in fixtures", { skip: creds ? false : "no .env" }, () => {
	const c = /** @type {NonNullable<typeof creds>} */ (creds);
	const re = new RegExp(`(^|[^A-Za-z0-9_])${c.user.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([^A-Za-z0-9_]|$)`);
	for (const f of walk(join(REPO_ROOT, "test", "fixtures"))) {
		assert.ok(!re.test(readFileSync(f, "utf8")), `${relative(REPO_ROOT, f)} contains the FRESHRSS_USER name`);
	}
});
