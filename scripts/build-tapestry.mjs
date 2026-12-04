#!/usr/bin/env node
// @ts-check
// Packs me.matias.freshrss/ into dist/me.matias.freshrss.tapestry.
//
// The .tapestry format is not documented (PLAN Q7). Tapestry Loom's File › Save Connector (Cmd-S)
// is the source of truth. This script writes a ZIP archive whose single top-level folder is the
// connector folder, with symbolic links resolved (as API.md § require says Loom does). That layout
// is a best guess: if Tapestry refuses the file, save the connector from Loom instead.
//
// Before packing it validates the bundle: strict JSON, id == folder name, required files present,
// no stray files. `--check` validates without writing.
//
//   node scripts/build-tapestry.mjs [--check] [--out dist/me.matias.freshrss.tapestry]

import { readFileSync, writeFileSync, mkdirSync, readdirSync, statSync, realpathSync } from "node:fs";
import { join, relative, dirname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { deflateRawSync, crc32 as zlibCrc32 } from "node:zlib";
import process from "node:process";
import console from "node:console";
import { Buffer } from "node:buffer";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ID = "me.matias.freshrss";
const BUNDLE = join(ROOT, ID);
const args = process.argv.slice(2);
const checkOnly = args.includes("--check");
const outArg = args.indexOf("--out");
const OUT = resolve(outArg >= 0 ? args[outArg + 1] : join(ROOT, "dist", `${ID}.tapestry`));

const REQUIRED = ["plugin-config.json", "plugin.js"];
const ALLOWED_TOP = new Set(["plugin-config.json", "ui-config.json", "actions.json", "plugin.js", "README.md", "suggestions.json", "apps.json", "discovery.json", "resources"]);
const IGNORED = /(^|\/)(\.DS_Store|Thumbs\.db|\.[^/]*\.swp)$/;

/** @param {string} dir @returns {string[]} files relative to BUNDLE, following symlinks */
function walk(dir) {
	return readdirSync(dir).sort().flatMap((/** @type {string} */ name) => {
		const p = join(dir, name);
		const st = statSync(p); // follows symlinks
		if (st.isDirectory()) return walk(p);
		return [relative(BUNDLE, p).split(sep).join("/")];
	});
}

/** @returns {string[]} */
function validate() {
	const problems = [];
	const files = walk(BUNDLE).filter((f) => !IGNORED.test(f));
	for (const r of REQUIRED) if (!files.includes(r)) problems.push(`missing ${r}`);
	for (const f of files) {
		const top = f.split("/")[0];
		if (!ALLOWED_TOP.has(top)) problems.push(`unexpected file ${f}`);
		if (f.endsWith(".json")) {
			try { JSON.parse(readFileSync(join(BUNDLE, f), "utf8")); } catch (e) { problems.push(`${f}: invalid JSON (${/** @type {Error} */ (e).message})`); }
		}
		const real = realpathSync(join(BUNDLE, f));
		if (!real.startsWith(ROOT + sep)) problems.push(`${f} links outside the repository`);
	}
	try {
		const cfg = JSON.parse(readFileSync(join(BUNDLE, "plugin-config.json"), "utf8"));
		if (cfg.id !== ID) problems.push(`plugin-config.json id is "${cfg.id}", expected "${ID}" (must equal the folder name)`);
		if (!cfg.display_name) problems.push("plugin-config.json has no display_name");
	} catch { /* reported above */ }
	return problems;
}

// ---- minimal ZIP writer (deflate, no external dependencies)

/** @type {number[] | null} */
let crcTable = null;
/** @param {any} buf */
function crc32(buf) {
	if (typeof zlibCrc32 === "function") return zlibCrc32(buf) >>> 0;
	crcTable ??= Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
	let c = 0xffffffff;
	for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
	return (c ^ 0xffffffff) >>> 0;
}

/** @param {Date} d */
function dosDateTime(d) {
	const time = (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2);
	const date = ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
	return { time, date };
}

/** @param {{ name: string, data: any, mtime: Date }[]} entries */
function zip(entries) {
	const locals = [];
	const centrals = [];
	let offset = 0;
	for (const e of entries) {
		const name = Buffer.from(e.name, "utf8");
		const raw = e.data;
		const deflated = deflateRawSync(raw, { level: 9 });
		const useDeflate = deflated.length < raw.length;
		const body = useDeflate ? deflated : raw;
		const crc = crc32(raw);
		const { time, date } = dosDateTime(e.mtime);
		const local = Buffer.alloc(30);
		local.writeUInt32LE(0x04034b50, 0);
		local.writeUInt16LE(20, 4);              // version needed
		local.writeUInt16LE(0x0800, 6);          // UTF-8 names
		local.writeUInt16LE(useDeflate ? 8 : 0, 8);
		local.writeUInt16LE(time, 10);
		local.writeUInt16LE(date, 12);
		local.writeUInt32LE(crc, 14);
		local.writeUInt32LE(body.length, 18);
		local.writeUInt32LE(raw.length, 22);
		local.writeUInt16LE(name.length, 26);
		local.writeUInt16LE(0, 28);
		locals.push(local, name, body);
		const central = Buffer.alloc(46);
		central.writeUInt32LE(0x02014b50, 0);
		central.writeUInt16LE(0x0314, 4);        // made by: Unix, 2.0
		central.writeUInt16LE(20, 6);
		central.writeUInt16LE(0x0800, 8);
		central.writeUInt16LE(useDeflate ? 8 : 0, 10);
		central.writeUInt16LE(time, 12);
		central.writeUInt16LE(date, 14);
		central.writeUInt32LE(crc, 16);
		central.writeUInt32LE(body.length, 20);
		central.writeUInt32LE(raw.length, 24);
		central.writeUInt16LE(name.length, 28);
		central.writeUInt32LE(((e.name.endsWith("/") ? 0o40755 : 0o100644) << 16) >>> 0, 38);
		central.writeUInt32LE(offset, 42);
		centrals.push(central, name);
		offset += local.length + name.length + body.length;
	}
	const cd = Buffer.concat(centrals);
	const end = Buffer.alloc(22);
	end.writeUInt32LE(0x06054b50, 0);
	end.writeUInt16LE(entries.length, 8);
	end.writeUInt16LE(entries.length, 10);
	end.writeUInt32LE(cd.length, 12);
	end.writeUInt32LE(offset, 16);
	return Buffer.concat([...locals, cd, end]);
}

const problems = validate();
if (problems.length) {
	console.error(`${ID}: not packable:\n  ${problems.join("\n  ")}`);
	process.exit(1);
}
const files = walk(BUNDLE).filter((f) => !IGNORED.test(f));
if (checkOnly) {
	console.log(`${ID}: OK (${files.length} files)`);
	process.exit(0);
}
const dirs = new Set([`${ID}/`]);
for (const f of files) {
	const parts = f.split("/");
	for (let i = 1; i < parts.length; i++) dirs.add(`${ID}/${parts.slice(0, i).join("/")}/`);
}
const mtime = new Date();
const entries = [
	...[...dirs].sort().map((name) => ({ name, data: Buffer.alloc(0), mtime })),
	...files.map((f) => ({ name: `${ID}/${f}`, data: readFileSync(join(BUNDLE, f)), mtime: statSync(join(BUNDLE, f)).mtime })),
];
mkdirSync(dirname(OUT), { recursive: true });
writeFileSync(OUT, zip(entries));
console.log(`wrote ${relative(ROOT, OUT)} (${files.length} files)`);
