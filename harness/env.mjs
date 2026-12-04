// @ts-check
// Tiny .env reader (no dotenv dependency). Values are only ever returned to the calling process:
// never print them, write them to files, or put them in test names/assertion messages.

import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { REPO_ROOT } from "./tapestry-runtime.mjs";

export const ENV_FILE = join(REPO_ROOT, ".env");

/**
 * @param {string} [file]
 * @returns {Record<string, string>}
 */
export function readDotEnv(file = ENV_FILE) {
	if (!existsSync(file)) return {};
	/** @type {Record<string, string>} */
	const out = {};
	for (const rawLine of readFileSync(file, "utf8").split(/\r?\n/)) {
		const line = rawLine.trim();
		if (!line || line.startsWith("#")) continue;
		const m = line.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
		if (!m) continue;
		let v = m[2];
		if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
		else v = v.replace(/\s+#.*$/, "");
		out[m[1]] = v;
	}
	return out;
}

/**
 * Live credentials from process.env (wins) or .env. Returns null when any is missing.
 * @returns {{ url: string, user: string, apiPassword: string } | null}
 */
export function liveCredentials() {
	const env = { ...readDotEnv(), ...pick(/** @type {any} */ (globalThis).process?.env ?? {}) };
	const url = env.FRESHRSS_URL, user = env.FRESHRSS_USER, apiPassword = env.FRESHRSS_API_PASSWORD;
	if (!url || !user || !apiPassword) return null;
	return { url, user, apiPassword };
}

/** @param {Record<string, string | undefined>} env */
function pick(env) {
	/** @type {Record<string, string>} */
	const out = {};
	for (const k of ["FRESHRSS_URL", "FRESHRSS_USER", "FRESHRSS_API_PASSWORD"]) {
		const v = env[k];
		if (v) out[k] = v;
	}
	return out;
}
