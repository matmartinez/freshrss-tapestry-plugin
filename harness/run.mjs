#!/usr/bin/env node
// @ts-check
// CLI for the mock Tapestry runtime.
//
//   node harness/run.mjs verify|load [options]
//   node harness/run.mjs action <actionId> [--uri <uri> | --index <n>] [options]
//   node harness/run.mjs capture [--out <file>] [--live]
//
// Options:
//   --live                 real FreshRSS from .env (FRESHRSS_URL, FRESHRSS_USER, FRESHRSS_API_PASSWORD)
//   --fixture <file.json>  seed for the fake server (default: test/fixtures/standard.json)
//   --state <file.json>    persist Tapestry storage across runs (holds the auth token: keep it out
//                          of git; node_modules/.cache/freshrss-harness/state.json is a good place)
//   --var name=value       set a connector variable, repeatable (e.g. --var "show=Unread Only")
//   --limit <n>            items to list (default 10)
//   --json                 print the full delivered items as JSON
//   --requests             print the request log (Authorization/T/Passwd redacted)
//   --debug                print the connector's console.log output (secrets redacted)
//
// Live write actions (star, unstar, markRead, markUnread) need LIVE_WRITE=1.

import { parseArgs } from "node:util";
import { writeFileSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import process from "node:process";
import { URL } from "node:url";
import console from "node:console";
import { createRuntime, plain, redactRequest, REPO_ROOT, isRemoval, removalInfo } from "./tapestry-runtime.mjs";
import { FixtureTransport, LiveTransport } from "./transports.mjs";
import { TapestryStorage } from "./storage.mjs";
import { fakeFromSeed } from "./seed.mjs";
import { liveCredentials } from "./env.mjs";
import { GReaderClient } from "./greader-client.mjs";

const USAGE = `Usage:
  node harness/run.mjs verify|load [--live] [--fixture f.json] [--state s.json] [--var k=v]... [--json] [--requests] [--debug]
  node harness/run.mjs action <actionId> [--uri <uri> | --index <n>] [same options]
  node harness/run.mjs capture [--live] [--out test/fixtures/live-seed.json]`;

const { values: opts, positionals } = parseArgs({
	allowPositionals: true,
	options: {
		live: { type: "boolean", default: false },
		fixture: { type: "string" },
		state: { type: "string" },
		var: { type: "string", multiple: true, default: [] },
		uri: { type: "string" },
		index: { type: "string" },
		limit: { type: "string", default: "10" },
		json: { type: "boolean", default: false },
		requests: { type: "boolean", default: false },
		debug: { type: "boolean", default: false },
		out: { type: "string" },
		help: { type: "boolean", short: "h", default: false },
	},
});

const [command, actionId] = positionals;
if (opts.help || !command || !["verify", "load", "action", "capture"].includes(command)) {
	console.log(USAGE);
	process.exit(command ? 2 : 0);
}

/** @type {Record<string, string>} */
const extraVars = {};
for (const kv of /** @type {string[]} */ (opts.var)) {
	const i = kv.indexOf("=");
	if (i < 1) { console.error(`--var expects name=value, got ${kv}`); process.exit(2); }
	extraVars[kv.slice(0, i)] = kv.slice(i + 1);
}

/** Builds the runtime for --live or the fixture server. */
function build() {
	const storage = new TapestryStorage({ file: opts.state ? resolve(opts.state) : null });
	if (opts.live) {
		const creds = liveCredentials();
		if (!creds) { console.error("--live needs FRESHRSS_URL, FRESHRSS_USER and FRESHRSS_API_PASSWORD in .env"); process.exit(2); throw new Error("unreachable"); }
		const rt = createRuntime({
			variables: { site: creds.url, username: creds.user, apiPassword: creds.apiPassword, ...extraVars },
			transport: new LiveTransport(), storage, debug: opts.debug, strict: false,
		});
		return { rt, fake: null, creds };
	}
	const { fake } = fakeFromSeed(opts.fixture ? resolve(opts.fixture) : join(REPO_ROOT, "test", "fixtures", "standard.json"));
	const rt = createRuntime({
		variables: { site: fake.baseUrl, username: [...fake.users.keys()][0], apiPassword: /** @type {any} */ ([...fake.users.values()][0]).password, ...extraVars },
		transport: new FixtureTransport(fake), storage, debug: opts.debug, strict: false,
	});
	return { rt, fake, creds: null };
}

/** @param {unknown} v @param {number} n */
const trunc = (v, n) => { const s = String(v ?? ""); return s.length > n ? s.slice(0, n - 1) + "…" : s; };

/** @param {unknown[]} items */
function summarize(items) {
	const real = items.filter((i) => !isRemoval(i)).map((i) => /** @type {any} */ (i));
	const count = (/** @type {(i: any) => boolean} */ f) => real.filter(f).length;
	console.log(`items: ${real.length}  removals: ${items.length - real.length}  unread: ${count((i) => i.metadata?.read === "0")}  read: ${count((i) => i.metadata?.read === "1")}  starred: ${count((i) => i.metadata?.starred === "1")}  with media: ${count((i) => (i.attachments ?? []).length > 0)}`);
	const limit = Number(opts.limit);
	real.slice(0, limit).forEach((i, n) => {
		const flags = `${i.metadata?.read === "1" ? "R" : "U"}${i.metadata?.starred === "1" ? "★" : " "}`;
		console.log(`  [${n}] ${i.date?.toISOString?.() ?? "?"} ${flags} ${trunc(i.title ?? "(untitled)", 70)}\n       ${trunc(i.uri, 110)}`);
	});
	if (real.length > limit) console.log(`  … ${real.length - limit} more (--limit)`);
}

/** @param {import("./tapestry-runtime.mjs").TapestryRuntime} rt */
function report(rt) {
	if (opts.requests) {
		console.log("\nrequests:");
		for (const r of rt.requests) {
			const red = redactRequest(r);
			console.log(`  ${red.method} ${rt.redact(red.url)} → ${r.status ?? r.error ?? "?"}${red.body ? `  body: ${trunc(rt.redact(red.body), 160)}` : ""}`);
		}
	}
	for (const [label, list] of /** @type {[string, string[]][]} */ ([["validation errors", rt.validationErrors], ["host violations", rt.violations], ["warnings", rt.warnings], ["secret leaks in console.log", rt.secretLeaks], ["storage over cap", rt.storage.capWarnings.map((w) => `${w.store}:${w.key} (${w.attempted} chars)`)]])) {
		if (list.length) console.log(`\n${label}:\n  ${list.slice(0, 20).join("\n  ")}`);
	}
	if (rt.conditions.length) console.log(`\nraiseCondition: ${rt.conditions.map((c) => `${c.type}: ${c.title}`).join("; ")}`);
	console.log(`\nstorage: local ${rt.storage.size(false)} chars, synced ${rt.storage.size(true)} chars`);
}

async function main() {
	if (command === "capture") return capture();
	const { rt } = build();
	try {
		if (command === "verify") {
			const res = plain(await rt.verify());
			console.log(JSON.stringify(res, null, 2));
		} else if (command === "load") {
			const t0 = Date.now();
			const r = await rt.load();
			console.log(`load: ${r.requests.length} requests, ${r.batches.length} batches, ${Date.now() - t0} ms`);
			summarize(r.all);
			if (opts.json) console.log(JSON.stringify(plain(r.all), null, 2));
		} else {
			if (!actionId) { console.error("action needs an <actionId>"); process.exit(2); }
			if (opts.live && actionId !== "refresh" && process.env.LIVE_WRITE !== "1") {
				console.error(`"${actionId}" changes your FreshRSS data; re-run with LIVE_WRITE=1 to allow it.`);
				process.exit(2);
			}
			const r = await rt.load();
			const items = r.all.filter((i) => !isRemoval(i)).map((i) => /** @type {any} */ (i));
			const item = opts.uri ? items.find((i) => i.uri === opts.uri) : items[Number(opts.index ?? 0)];
			if (!item) {
				console.error(opts.uri ? "no delivered item has that uri (a load with saved --state delivers only new/changed items)" : "no item at that index");
				process.exit(1);
			}
			console.log(`action ${actionId} on: ${trunc(item.title, 70)} (${trunc(item.uri, 80)})`);
			const res = await rt.performAction(actionId, item);
			const list = Array.isArray(res) ? res : res ? [res] : [];
			for (const x of list) {
				if (isRemoval(x)) console.log(`→ removal of ${/** @type {any} */ (removalInfo(x)).uri}`);
				else console.log(`→ actions: ${plain(/** @type {any} */ (x).actions).join(", ")}  metadata: ${JSON.stringify(plain(/** @type {any} */ (x).metadata))}`);
			}
			if (opts.json) console.log(JSON.stringify(plain(res), null, 2));
		}
	} catch (err) {
		const e = /** @type {any} */ (err);
		console.error(`\n${e?.name ?? "Error"}: ${rt.redact(String(e?.message ?? e))}`);
		process.exitCode = 1;
	}
	report(rt);
}

// ------------------------------------------------------------------------------------------------
// capture: turns real responses into a fully SYNTHETIC seed (same shape as test/fixtures/*.json).
// Nothing real is kept: feed/category/label names, titles, content, links, hosts and the user are
// replaced. Only structure survives: flags, coarse relative times (ages in 10-minute steps,
// publish offsets reduced to future/past/at-crawl in whole hours), enclosure MIME types and
// extensions (with synthetic sizes), counts of images/iframes/thumbnails, feed priorities.

async function capture() {
	const out = resolve(opts.out ?? join(REPO_ROOT, "test", "fixtures", "live-seed.json"));
	/** @type {GReaderClient} */
	let client;
	/** @type {string[]} */
	const secrets = [];
	if (opts.live) {
		const creds = liveCredentials();
		if (!creds) { console.error("capture --live needs .env credentials"); process.exit(2); throw new Error("unreachable"); }
		client = new GReaderClient({ site: creds.url, user: creds.user, apiPassword: creds.apiPassword });
		secrets.push(creds.user, creds.apiPassword, new URL(creds.url).host);
	} else {
		const { fake } = fakeFromSeed(opts.fixture ? resolve(opts.fixture) : join(REPO_ROOT, "test", "fixtures", "standard.json"));
		client = new GReaderClient({ site: fake.baseUrl, user: [...fake.users.keys()][0], apiPassword: /** @type {any} */ ([...fake.users.values()][0]).password, transport: new FixtureTransport(fake) });
	}
	const now = Math.floor(Date.now() / 1000);
	const subs = JSON.parse(await client.getRaw("/reader/api/0/subscription/list?output=json")).subscriptions ?? [];
	const ids = (await client.ids({ s: "user/-/state/com.google/reading-list", n: "60", ot: String(now - 7 * 86400) })).itemRefs ?? [];
	const raws = ids.length ? await client.contents(ids.map((/** @type {{id: string}} */ r) => r.id)) : [];

	/** @type {Map<string, string>} */ const catNames = new Map();
	/** @type {Map<string, number>} */ const feedIds = new Map();
	const feeds = [];
	const prio = { important: 20, main: 10, category: 0, feed: -5 };
	for (const s of subs) {
		const cat = s.categories?.[0]?.label ?? "";
		if (!catNames.has(cat)) catNames.set(cat, `Category ${catNames.size + 1}`);
		const id = feedIds.size + 1;
		feedIds.set(s.id, id);
		feeds.push({ id, name: `Feed ${id}`, category: catNames.get(cat), website: `https://feed${id}.example.test/`, priority: /** @type {any} */ (prio)[s["frss:priority"]] ?? 10 });
	}
	/** @type {Map<string, string>} */ const labelNames = new Map();
	const exts = /\.(jpe?g|png|gif|webp|avif|svg|mp3|m4a|aac|ogg|opus|wav|mp4|m4v|mov|webm|m3u8)(?=[?#]|$)/i;
	const entries = raws.map((/** @type {any} */ raw, /** @type {number} */ n) => {
		const cats = /** @type {string[]} */ (raw.categories ?? []);
		const crawl = Math.floor(Number(raw.crawlTimeMsec) / 1000);
		const html = String(raw.summary?.content ?? "");
		const body = html.replace(/<figure class="enclosure">[\s\S]*?<\/figure>/g, "");
		const imgs = Math.min((body.match(/<img\b/gi) ?? []).length, 3);
		const iframes = (body.match(/<iframe[^>]*src="https:/gi) ?? []).length ? 1 : 0;
		const paras = Math.max(1, Math.min((body.match(/<p\b/gi) ?? []).length, 4));
		let content = Array.from({ length: paras }, (_, i) => `<p>Synthetic paragraph ${i + 1}.</p>`).join("");
		for (let i = 0; i < imgs; i++) content += `<p><img src="https://img.example.test/e${n}-${i}.jpg" alt=""></p>`;
		if (iframes) content += `<iframe src="https://video.example.test/embed/e${n}" allowfullscreen></iframe>`;
		if (html.indexOf("<") < 0 && html) content = "Synthetic plain text.\n\nSecond paragraph.";
		const labels = cats.filter((c) => c.startsWith("user/-/label/") && !catNames.has(c.slice(13))).map((c) => {
			if (!labelNames.has(c)) labelNames.set(c, `Label ${labelNames.size + 1}`);
			return /** @type {string} */ (labelNames.get(c));
		});
		const thumbs = (html.match(/class="enclosure-thumbnail"/g) ?? []).length;
		/** @type {Record<string, any>} */
		const e = {
			key: `live${n}`,
			feed: feedIds.get(raw.origin?.streamId) ?? 1,
			// Coarse times only: exact crawl/publish seconds would fingerprint real articles.
			ageSec: Math.max(600, Math.round((now - crawl) / 600) * 600),
			title: raw.title ? `Captured title ${n}${/[＆＜＞]/.test(raw.title) ? " ＆ fullwidth" : ""}` : "",
			content,
			link: /^https?:/.test(raw.canonical?.[0]?.href ?? "") ? `https://feed${feedIds.get(raw.origin?.streamId) ?? 1}.example.test/post/${n}` : "",
			read: cats.includes("user/-/state/com.google/read"),
			starred: cats.includes("user/-/state/com.google/starred"),
		};
		if (raw.published > 0) {
			// Keep only the class that matters to the connector: future-dated (> 10 min, clamped),
			// published before the crawl, or about at crawl time; rounded to hours.
			const off = Number(raw.published) - crawl;
			e.publishedOffsetSec = off > 600 ? Math.max(3600, Math.round(off / 3600) * 3600) : off < 0 ? Math.min(-3600, Math.round(off / 3600) * 3600) : 0;
		}
		else e.published = 0;
		if (raw.author) e.author = `Author ${n}`;
		if (labels.length) e.labels = labels;
		if (Array.isArray(raw.enclosure)) {
			e.enclosures = raw.enclosure.map((/** @type {any} */ enc, /** @type {number} */ i) => {
				const ext = (String(enc.href ?? "").match(exts)?.[0] ?? "").toLowerCase();
				/** @type {Record<string, any>} */
				const x = { url: `https://media.example.test/e${n}-${i}${ext}`, type: String(enc.type ?? "") };
				// Never the real byte length (it identifies the episode); a synthetic size if one was given.
				if (enc.length) x.length = 1000000 * (i + 1);
				return x;
			});
		}
		if (thumbs && !(e.enclosures ?? []).length) e.thumbnail = `https://img.example.test/thumb-${n}.jpg`;
		return e;
	});

	const seed = {
		_comment: `Synthetic seed generated by 'harness/run.mjs capture' from the SHAPE of ${opts.live ? "a live" : "the fixture"} server (no real names, hosts, titles or content). Times are relative to the fake server's clock.`,
		user: "alice", apiPassword: "test-api-password", email: "alice@example.test",
		feeds, entries,
	};
	const text = JSON.stringify(seed, null, 2) + "\n";
	// Safety net: refuse to write if anything real leaked through.
	const realStrings = [...secrets, ...subs.flatMap((/** @type {any} */ s) => [s.title, s.htmlUrl, s.url, s.categories?.[0]?.label]), ...raws.flatMap((/** @type {any} */ r) => [r.title, r.canonical?.[0]?.href, r.author, ...(Array.isArray(r.enclosure) ? r.enclosure.map((/** @type {any} */ x) => (x.length && Number(x.length) % 1000000 !== 0 ? String(x.length) : "")) : [])])]
		.filter((s) => typeof s === "string" && s.length >= 5);
	if (opts.live && realStrings.some((s) => text.includes(s))) {
		console.error("capture: refusing to write: a real string survived sanitising");
		process.exit(1);
	}
	mkdirSync(dirname(out), { recursive: true });
	writeFileSync(out, text);
	console.log(`capture: wrote ${feeds.length} feeds and ${entries.length} entries (synthetic) to ${out}`);
}

main().catch((err) => {
	console.error(String(/** @type {any} */ (err)?.stack ?? err));
	process.exit(1);
});
