// @ts-check
// A behavioural fake of FreshRSS's Google Reader API (p/api/greader.php, FreshRSS commit cc352133),
// used by the contract tests and by `harness/run.mjs --fixture`. It is NOT a static replay: it
// keeps an entry table and implements the server-side semantics the connector depends on:
//
//  - ClientLogin (POST form or GET), Auth = user/sha1(salt+user+passwordHash), token (57 chars),
//    user-info (no JSON content-type, like FreshRSS), tag/list & subscription/list (output=json
//    required, else 501), check/compatibility.
//  - stream/items/ids with s, n, c, r, ot, nt, xt, it; FreshRSS's continuation rule (emitted when a
//    page is full; the next page includes id <= c and drops the first element).
//  - stream/items/contents (needs $_POST['i'], i.e. a urlencoded content-type, else 400) and the
//    path form stream/contents/<stream> (+ ?s= BazQux form).
//  - edit-tag (T from $_POST, i/a/r from the raw body via multiplePosts, unknown ids → OK).
//  - `ot` = id >= ot*1e6 OR lastModified >= ot; delayed commit (_entrytmp) with lastModified NULL;
//    extension filter that drops ids from contents; feed priorities incl. hidden.
//  - Switches: API disabled (503), header-stripping proxy, disabled account, rotated salt,
//    redirects, injected failures.
//
// Entry ids are µs crawl timestamps as decimal strings (BigInt is fine here: this is Node code,
// not bundle code).

import { createHash } from "node:crypto";
import { URL } from "node:url";

export const STREAM = Object.freeze({
	readingList: "user/-/state/com.google/reading-list",
	read: "user/-/state/com.google/read",
	unread: "user/-/state/com.google/unread",
	starred: "user/-/state/com.google/starred",
	main: "user/-/state/org.freshrss/main",
	important: "user/-/state/org.freshrss/important",
	hidden: "user/-/state/org.freshrss/hidden",
});

export const PRIORITY = Object.freeze({ important: 20, main: 10, category: 0, feed: -5, hidden: -10 });

const STATE_READ = 1, STATE_NOT_READ = 2, STATE_ALL = 3, STATE_FAVORITE = 4, STATE_NOT_FAVORITE = 8;
const USERNAME = /^([0-9a-zA-Z_][0-9a-zA-Z_.@-]{1,38}|[0-9a-zA-Z])$/;
const LONG_PREFIX = "tag:google.com,2005:reader/item/";

/**
 * @typedef {{ url: string, type?: string, medium?: string, length?: number, thumbnails?: string[], title?: string }} Enclosure
 * @typedef {{ id: number, name: string, website: string, url: string, category: string, priority: number, iconHash: string }} Feed
 * @typedef {object} Entry
 * @property {string} id             decimal µs id
 * @property {number} feedId
 * @property {number} published      seconds (0 allowed)
 * @property {string} title
 * @property {string} content        raw content (enclosure figures are appended at output time)
 * @property {string} link
 * @property {string} author
 * @property {Enclosure[]} enclosures
 * @property {string} [thumbnail]
 * @property {boolean} read
 * @property {boolean} starred
 * @property {number | null} lastModified
 * @property {string[]} labels
 *
 * @typedef {object} EntrySpec
 * @property {number | string} [feed]   feed id or name (default: first feed)
 * @property {string} [id]              explicit decimal id (else derived from crawl time)
 * @property {number} [crawl]           crawl time, unix seconds (default: now - ageSec)
 * @property {number} [ageSec]          crawl age relative to `now` (default 3600)
 * @property {number} [published]       seconds; default crawl - 60
 * @property {string} [title]
 * @property {string} [content]
 * @property {string} [link]
 * @property {string} [author]
 * @property {Enclosure[]} [enclosures]
 * @property {string} [thumbnail]
 * @property {boolean} [read]
 * @property {boolean} [starred]
 * @property {number | null} [lastModified]
 * @property {string[]} [labels]
 *
 * @typedef {{ method: string, url: string, headers: Record<string, string>, body: string | null }} WireRequest
 * @typedef {{ status: number, statusText: string, headers: Record<string, string>, body: string }} WireResponse
 * @typedef {{ method: string, url: string, path: string, query: Record<string, string>, headers: Record<string, string>, body: string | null, status?: number }} ServerLogEntry
 */

/** @param {string} s */
const sha1 = (s) => createHash("sha1").update(s).digest("hex");

/** PHP urldecode: '+' is a space. @param {string} s */
function urldecode(s) {
	try { return decodeURIComponent(s.replace(/\+/g, " ")); } catch { return s; }
}

/** PHP parse_str of a query/body (last value wins; no array syntax). @param {string} s */
function parseStr(s) {
	/** @type {Record<string, string>} */
	const out = {};
	for (const part of s.split("&")) {
		if (!part) continue;
		const i = part.indexOf("=");
		const k = urldecode(i < 0 ? part : part.slice(0, i));
		out[k.replace(/[ .]/g, "_")] = urldecode(i < 0 ? "" : part.slice(i + 1));
	}
	return out;
}

/** escapeToUnicodeAlternative() from lib_rss.php. @param {string} text @param {boolean} extended */
export function escapeToUnicodeAlternative(text, extended) {
	/** @type {[string, string][]} */
	const pairs = [["&", "＆"], ["<", "＜"], [">", "＞"]];
	if (extended) pairs.push(["'", "’"], ['"', "＂"], ["^", "＾"], ["?", "？"], ["\\", "＼"], ["/", "／"], [",", "，"], [";", "；"]);
	let out = text.replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#0?39;/g, "'");
	for (const [a, b] of pairs) out = out.split(a).join(b);
	return out.trim();
}

/** Decimal id → 16-hex (Entry::dec2hex). @param {string} dec */
export function decToHex(dec) {
	return BigInt(dec).toString(16).padStart(16, "0");
}

/** Long or hex id → decimal (greader hex2dec(basename())). @param {string} id */
export function toDecimalId(id) {
	if (/^[1-9]\d*$/.test(id)) return id;
	const hex = id.split("/").pop() ?? "";
	return BigInt("0x" + hex).toString();
}

/** @param {string} dec */
export function longId(dec) {
	return LONG_PREFIX + decToHex(dec);
}

/** @param {string} a @param {string} b */
const cmpId = (a, b) => { const x = BigInt(a), y = BigInt(b); return x < y ? -1 : x > y ? 1 : 0; };

/** PHP htmlspecialchars(ENT_COMPAT, double_encode). @param {string} text */
export function htmlspecialchars(text) {
	return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/** Entry::enclosureIsImage. @param {Enclosure} e */
function enclosureIsImage(e) {
	const mime = e.type ?? "";
	return (e.url !== "" && e.medium === "image") || mime.startsWith("image") ||
		(mime === "" && !e.length && /[.](avif|gif|jpe?g|png|svg|webp)([?#]|$)/i.test(e.url));
}

export class FakeFreshRSS {
	/**
	 * @param {{ baseUrl?: string, user?: string, apiPassword?: string, email?: string, salt?: string, now?: number, iconBase?: string }} [options]
	 */
	constructor(options = {}) {
		this.baseUrl = (options.baseUrl ?? "https://rss.example.test").replace(/\/+$/, "");
		/** Base used to build iconUrl (FreshRSS base_url); set to another host to simulate a misconfigured base_url. */
		this.iconBase = (options.iconBase ?? this.baseUrl).replace(/\/+$/, "");
		/** @type {Map<string, { password: string, passwordHash: string, enabled: boolean, email: string }>} */
		this.users = new Map();
		this.addUser(options.user ?? "alice", options.apiPassword ?? "test-api-password", options.email ?? "alice@example.test");
		this.salt = options.salt ?? "fake-salt-0001";
		/** Server clock in unix seconds; entries default to times relative to it. */
		this.now = options.now ?? Math.floor(Date.now() / 1000);

		/** @type {Map<string, number>} */ this.categories = new Map();
		/** @type {Map<string, number>} */ this.labels = new Map();
		/** @type {Map<number, Feed>} */ this.feeds = new Map();
		/** @type {Map<string, Entry>} */ this.entries = new Map();
		/** @type {Map<string, Entry>} */ this.pending = new Map();
		this.seq = 0;
		/** @type {string[] | null} */ this.sortedCache = null;

		// ---- switches
		this.apiEnabled = true;
		this.stripAuthHeader = false;
		/** Ids that an extension's EntryBeforeDisplay hook drops from contents output. @type {Set<string>} */
		this.dropIds = new Set();
		/** @type {{ from: string, to: string, status: number }[]} prefix rewrites answered with a redirect */
		this.redirects = [];
		/** @type {{ match: RegExp, status: number, body?: string, times: number }[]} */
		this.failures = [];
		/** Transport-level failures (the request never gets an HTTP answer). @type {{ match: RegExp, message: string, times: number }[]} */
		this.networkFailures = [];

		/** @type {ServerLogEntry[]} */ this.requests = [];
	}

	// ------------------------------------------------------------------ data setup

	/** @param {string} name @param {string} password @param {string} [email] */
	addUser(name, password, email = "") {
		this.users.set(name, { password, passwordHash: sha1("pw:" + password), enabled: true, email });
	}

	/** @param {string} name */
	addCategory(name) {
		if (!this.categories.has(name)) this.categories.set(name, this.categories.size + 1);
		return this.categories.get(name);
	}

	/** @param {string} name */
	addLabel(name) {
		if (!this.labels.has(name)) this.labels.set(name, this.labels.size + 1);
		return this.labels.get(name);
	}

	/** @param {Partial<Feed> & { name: string }} f */
	addFeed(f) {
		const id = f.id ?? this.feeds.size + 1;
		const category = f.category ?? "Uncategorized";
		this.addCategory(category);
		const host = `feed${id}.example.test`;
		/** @type {Feed} */
		const feed = {
			id,
			name: f.name,
			website: f.website ?? `https://${host}/`,
			url: f.url ?? `https://${host}/feed.xml`,
			category,
			priority: f.priority ?? PRIORITY.main,
			iconHash: f.iconHash ?? sha1("icon" + id).slice(0, 8),
		};
		this.feeds.set(id, feed);
		return feed;
	}

	/** @param {number | string | undefined} ref */
	feedRef(ref) {
		if (ref === undefined) {
			const first = this.feeds.values().next().value;
			if (!first) throw new Error("fake: add a feed first");
			return first;
		}
		if (typeof ref === "number") {
			const f = this.feeds.get(ref);
			if (!f) throw new Error(`fake: no feed ${ref}`);
			return f;
		}
		for (const f of this.feeds.values()) if (f.name === ref) return f;
		throw new Error(`fake: no feed named ${ref}`);
	}

	/** Allocates an id from a crawl time (µs timestamp, unique). @param {number} crawlSec */
	allocId(crawlSec) {
		let id;
		do {
			id = (BigInt(Math.floor(crawlSec)) * 1000000n + BigInt(this.seq++ % 1000000)).toString();
		} while (this.entries.has(id) || this.pending.has(id));
		return id;
	}

	/**
	 * Adds an entry. With { pending: true } it goes to the tmp table (crawled, id assigned, but
	 * invisible until commit()).
	 * @param {EntrySpec} spec
	 * @param {{ pending?: boolean }} [options]
	 */
	addEntry(spec = {}, options = {}) {
		const feed = this.feedRef(spec.feed);
		const crawl = spec.crawl ?? this.now - (spec.ageSec ?? 3600);
		const id = spec.id ?? this.allocId(crawl);
		/** @type {Entry} */
		const entry = {
			id,
			feedId: feed.id,
			published: spec.published ?? crawl - 60,
			title: spec.title ?? `Entry ${id.slice(-6)}`,
			content: spec.content ?? `<p>Body of entry ${id.slice(-6)}.</p>`,
			link: spec.link ?? `${feed.website.replace(/\/$/, "")}/posts/${id}`,
			author: spec.author ?? "",
			enclosures: spec.enclosures ?? [],
			thumbnail: spec.thumbnail,
			read: spec.read ?? false,
			starred: spec.starred ?? false,
			lastModified: spec.lastModified === undefined ? null : spec.lastModified,
			labels: spec.labels ?? [],
		};
		for (const l of entry.labels) this.addLabel(l);
		(options.pending ? this.pending : this.entries).set(id, entry);
		this.sortedCache = null;
		return entry;
	}

	/** Moves tmp entries to the entry table, keeping their ids, lastModified NULL (commitNewEntries). */
	commit() {
		for (const [id, e] of this.pending) {
			e.lastModified = null;
			this.entries.set(id, e);
		}
		this.pending.clear();
		this.sortedCache = null;
	}

	/** @param {string} id decimal or long id */
	entry(id) {
		const e = this.entries.get(toDecimalId(id));
		if (!e) throw new Error(`fake: no entry ${id}`);
		return e;
	}

	/** @param {string} id @param {boolean} v */
	setRead(id, v) { this.entry(id).read = v; }
	/** @param {string} id @param {boolean} v */
	setStarred(id, v) { this.entry(id).starred = v; }
	/** Content edit on the feed side; FreshRSS bumps lastModified. @param {string} id @param {string} content */
	editContent(id, content) { const e = this.entry(id); e.content = content; e.lastModified = this.now; }
	/** @param {string} id */
	purge(id) { this.entries.delete(toDecimalId(id)); this.sortedCache = null; }

	/** Makes every previously issued auth token / action token invalid. */
	rotateSalt() { this.salt = this.salt + "+"; }

	/** @param {string} user */
	authFor(user) {
		const u = this.users.get(user);
		if (!u) throw new Error(`fake: no user ${user}`);
		return `${user}/${sha1(this.salt + user + u.passwordHash)}`;
	}

	/** @param {string} user */
	actionTokenFor(user) {
		const u = this.users.get(user);
		if (!u) throw new Error(`fake: no user ${user}`);
		return sha1(this.salt + user + u.passwordHash).padEnd(57, "Z");
	}

	/**
	 * Makes the next `times` requests whose path matches answer `status` (with `body`, default
	 * "Injected failure"; a 200 with a non-JSON body simulates a proxy error page).
	 * @param {RegExp} match @param {number} status @param {number} [times] @param {string} [body]
	 */
	failNext(match, status, times = 1, body) { this.failures.push({ match, status, times, body }); }

	/**
	 * Makes the next `times` requests whose path matches fail in the transport (timeout, TLS or
	 * connection error): handle() throws, so the connector's fetch rejects.
	 * @param {RegExp} match @param {number} [times] @param {string} [message]
	 */
	failNetworkNext(match, times = 1, message = "The request timed out.") { this.networkFailures.push({ match, message, times }); }

	/** Requests whose path matches (default: all). @param {RegExp} [re] */
	requestsTo(re) { return this.requests.filter((r) => !re || re.test(r.path)); }

	sortedIds() {
		if (!this.sortedCache) this.sortedCache = [...this.entries.keys()].sort((a, b) => cmpId(b, a));
		return this.sortedCache;
	}

	// ------------------------------------------------------------------ item rendering

	/** Entry::content(true): raw content + thumbnail/enclosure figures. @param {Entry} e */
	contentWithEnclosures(e) {
		let html = e.content;
		/** @param {string} link */
		const contains = (link) => html.includes(`"${link}"`) || html.includes(`'${link}'`);
		if (e.thumbnail && !contains(e.thumbnail)) {
			html += `<figure class="enclosure">\n\t<p class="enclosure-content">\n\t\t<img class="enclosure-thumbnail" src="${e.thumbnail}" alt="" />\n\t</p>\n</figure>`;
		}
		for (const raw of e.enclosures) {
			if (!raw.url || contains(raw.url)) continue;
			const enc = { ...raw, url: htmlspecialchars(raw.url) };
			const mime = enc.type ?? "", medium = enc.medium ?? "", title = enc.title ?? "";
			html += "\n<figure class=\"enclosure\">";
			for (const t of enc.thumbnails ?? []) html += `<p><img class="enclosure-thumbnail" src="${t}" alt="" /></p>`;
			if (enclosureIsImage(enc)) html += `<p class="enclosure-content"><img src="${enc.url}" alt="" title="${title}" /></p>`;
			else if (medium === "audio" || mime.startsWith("audio")) html += `<p class="enclosure-content"><audio preload="none" src="${enc.url}" controls="controls" title="${title}"></audio> <a download="" href="${enc.url}">💾</a></p>`;
			else if (medium === "video" || mime.startsWith("video")) html += `<p class="enclosure-content"><video preload="none" src="${enc.url}" controls="controls" title="${title}"></video> <a download="" href="${enc.url}">💾</a></p>`;
			else html += `<p class="enclosure-content"><a download="" href="${enc.url}"${mime ? ` data-type="${mime}"` : ""} title="${title}">💾</a></p>`;
			html += "</figure>\n";
		}
		return html;
	}

	/** Entry::toGReader('compat'). @param {Entry} e */
	toGReader(e) {
		const feed = /** @type {Feed} */ (this.feeds.get(e.feedId));
		const crawlUsec = e.id;
		/** @type {Record<string, any>} */
		const item = {
			id: longId(e.id),
			crawlTimeMsec: crawlUsec.slice(0, -3),
			timestampUsec: crawlUsec,
			published: e.published,
			title: escapeToUnicodeAlternative(e.title, false),
			canonical: [{ href: e.link }],
			alternate: [{ href: e.link }],
			categories: [STREAM.readingList],
			origin: { streamId: `feed/${feed.id}` },
			summary: { content: this.contentWithEnclosures(e).slice(0, 500000) },
		};
		item.categories.push(`user/-/label/${feed.category}`);
		item.origin.htmlUrl = feed.website;
		item.origin.title = escapeToUnicodeAlternative(feed.name, true);
		if (feed.priority >= PRIORITY.main) {
			item.categories.push(STREAM.main);
			if (feed.priority >= PRIORITY.important) item.categories.push(STREAM.important);
		} else if (feed.priority <= PRIORITY.hidden) {
			item.categories.push(STREAM.hidden);
		}
		for (const enc of e.enclosures) {
			if (!enc.url) continue;
			/** @type {Record<string, any>} */
			// SimplePie stores the enclosure URL htmlspecialchars-escaped (sanitize CONSTRUCT_IRI) and
			// Entry::toGReader outputs it as is, without htmlspecialchars_decode.
			const media = { href: htmlspecialchars(enc.url), type: enc.type ?? enc.medium ?? (enclosureIsImage(enc) ? "image" : "") };
			if (enc.length) media.length = enc.length;
			(item.enclosure ??= []).push(media);
		}
		const author = e.author.replace(/^[;\s]+|[;\s]+$/g, "");
		if (author) item.author = escapeToUnicodeAlternative(author, false);
		if (e.read) item.categories.push(STREAM.read);
		if (e.starred) item.categories.push(STREAM.starred);
		for (const l of e.labels) item.categories.push(`user/-/label/${l}`);
		return item;
	}

	// ------------------------------------------------------------------ queries

	/**
	 * listIdsWhere(): returns matching ids, newest first.
	 * @param {{ type: string, streamId: string, state: number, ot: number, nt: number, order: string, continuation: string, count: number }} q
	 */
	listIds(q) {
		let catId = -1, tagId = -1, feedId = -1, type = q.type;
		if (type === "c") {
			const c = this.categories.get(q.streamId);
			if (c !== undefined) catId = c;
			else {
				const t = this.labels.get(q.streamId);
				if (t !== undefined) { type = "t"; tagId = t; }
			}
		} else if (type === "f") {
			feedId = /^\d+$/.test(q.streamId) ? Number(q.streamId) : ([...this.feeds.values()].find((f) => f.url === q.streamId)?.id ?? -1);
		}
		const catName = [...this.categories].find(([, id]) => id === catId)?.[0];
		const tagName = [...this.labels].find(([, id]) => id === tagId)?.[0];
		const otMin = q.ot ? BigInt(q.ot) * 1000000n : null;
		const ntMax = q.nt ? BigInt(q.nt) * 1000000n : null;
		const cont = q.continuation !== "0" ? BigInt(q.continuation) : null;
		const asc = q.order === "o";

		const ids = asc ? [...this.sortedIds()].reverse() : this.sortedIds();
		/** @type {string[]} */
		const out = [];
		for (const id of ids) {
			const e = /** @type {Entry} */ (this.entries.get(id));
			const feed = /** @type {Feed} */ (this.feeds.get(e.feedId));
			const big = BigInt(id);
			if (cont !== null && (asc ? big < cont : big > cont)) continue;
			switch (type) {
				case "A": if (feed.priority < PRIORITY.category) continue; break;
				case "a": if (feed.priority < PRIORITY.main) continue; break;
				case "i": if (feed.priority < PRIORITY.important) continue; break;
				case "s": if (feed.priority <= PRIORITY.hidden || !e.starred) continue; break;
				case "c": if (feed.priority < PRIORITY.category || feed.category !== catName) continue; break;
				case "f": if (feed.id !== feedId) continue; break;
				case "t": if (!tagName || !e.labels.includes(tagName)) continue; break;
			}
			const s = q.state;
			if (s & (STATE_READ | STATE_NOT_READ | STATE_FAVORITE | STATE_NOT_FAVORITE)) {
				if (s & STATE_NOT_READ) { if (!(s & STATE_READ) && e.read) continue; }
				else if (s & STATE_READ) { if (!e.read) continue; }
				if (s & STATE_FAVORITE) { if (!(s & STATE_NOT_FAVORITE) && !e.starred) continue; }
				else if (s & STATE_NOT_FAVORITE) { if (e.starred) continue; }
			}
			if (otMin !== null && !(big >= otMin || (e.lastModified !== null && e.lastModified >= q.ot))) continue;
			if (ntMax !== null && !(big <= ntMax && (e.lastModified ?? 0) <= q.nt)) continue;
			out.push(id);
			if (out.length >= q.count) break;
		}
		return out;
	}

	/** streamContentsFilters() state computation. @param {string} it @param {string} xt */
	static stateFor(it, xt) {
		let state = it === STREAM.read ? STATE_READ : it === STREAM.unread ? STATE_NOT_READ : it === STREAM.starred ? STATE_FAVORITE : STATE_ALL;
		if (xt === STREAM.read) state &= STATE_NOT_READ;
		else if (xt === STREAM.unread) state &= STATE_READ;
		else if (xt === STREAM.starred) state &= STATE_NOT_FAVORITE;
		return state;
	}

	// ------------------------------------------------------------------ HTTP

	/**
	 * @param {number} status
	 * @param {string} body
	 * @param {Record<string, string>} [headers]
	 * @returns {WireResponse}
	 */
	static reply(status, body, headers = {}) {
		const text = { 200: "OK", 204: "No Content", 301: "Moved Permanently", 302: "Found", 307: "Temporary Redirect", 308: "Permanent Redirect", 400: "Bad Request", 401: "Unauthorized", 404: "Not Found", 500: "Internal Server Error", 501: "Not Implemented", 503: "Service Unavailable" };
		return { status, statusText: /** @type {Record<number, string>} */ (text)[status] ?? "", headers: { "content-type": "text/plain; charset=UTF-8", ...headers }, body };
	}

	/** @param {WireRequest} req @returns {WireResponse} */
	handle(req) {
		const url = new URL(req.url);
		/** @type {Record<string, string>} */
		const headers = {};
		for (const [k, v] of Object.entries(req.headers)) headers[k.toLowerCase()] = v;
		if (this.stripAuthHeader) delete headers["authorization"];
		/** @type {ServerLogEntry} */
		const log = { method: req.method, url: req.url, path: url.pathname, query: parseStr(url.search.slice(1)), headers, body: req.body };
		this.requests.push(log);
		for (const f of this.networkFailures) {
			if (f.times > 0 && f.match.test(url.pathname)) {
				f.times--;
				log.status = 0;
				throw new Error(f.message);
			}
		}
		const res = this.#route(req, url, headers, log);
		log.status = res.status;
		return res;
	}

	/**
	 * @param {WireRequest} req
	 * @param {any} url
	 * @param {Record<string, string>} headers
	 * @param {ServerLogEntry} log
	 * @returns {WireResponse}
	 */
	#route(req, url, headers, log) {
		const R = FakeFreshRSS.reply;
		for (const r of this.redirects) {
			if (req.url.startsWith(r.from)) return R(r.status, "", { location: r.to + req.url.slice(r.from.length), "content-type": "text/html" });
		}
		const base = new URL(this.baseUrl + "/");
		if (url.origin !== base.origin || !url.pathname.startsWith(base.pathname)) return R(404, "<html><body>Not Found</body></html>", { "content-type": "text/html" });
		const rel = "/" + url.pathname.slice(base.pathname.length);

		for (const f of this.failures) {
			if (f.times > 0 && f.match.test(rel)) { f.times--; return R(f.status, f.body ?? "Injected failure"); }
		}

		if (rel === "/" || rel === "/i/") return R(200, "<!DOCTYPE html><html><head><title>FreshRSS</title></head><body></body></html>", { "content-type": "text/html; charset=UTF-8" });
		if (rel === "/f.php") return R(200, "PNG", { "content-type": "image/png" });
		if (rel.startsWith("/themes/icons/")) return R(200, "PNG", { "content-type": "image/png" });
		if (!rel.startsWith("/api/greader.php")) return R(404, "<html><body>Not Found</body></html>", { "content-type": "text/html" });

		// ---- greader.php
		const pathInfo = decodeURIComponent(rel.slice("/api/greader.php".length));
		const query = log.query;
		if (pathInfo === "" && url.search === "") return R(200, "OK", { "content-type": "text/html; charset=UTF-8" });
		const parts = pathInfo.split("/");
		if (parts.length < 3) return R(400, "Bad Request!");
		if (!this.apiEnabled) return R(503, "Service Unavailable!");
		if (parts[1] === "check" && parts[2] === "compatibility") {
			return R(200, this.#headerAuth(headers) === "" ? "FAIL get HTTP Authorization header! Wrong Web server configuration." : "PASS");
		}

		const isForm = /application\/x-www-form-urlencoded/i.test(headers["content-type"] ?? "");
		const raw = req.body ?? "";
		const post = req.method === "POST" && isForm ? parseStr(raw) : {};
		/** @param {string} name */
		const multiplePosts = (name) => raw.split("&").filter((s) => s.startsWith(name + "=")).map((s) => urldecode(s.slice(name.length + 1)));

		/** @type {string | null} */
		let user = null;
		if (parts[1] !== "accounts") {
			const a = this.#authorizationToUser(headers);
			if (typeof a === "object") return a;
			user = a || null;
		}

		if (parts[1] === "accounts") {
			if (parts[2] === "ClientLogin") {
				const email = post.Email ?? query.Email;
				const passwd = post.Passwd ?? query.Passwd;
				if (typeof email === "string" && typeof passwd === "string") return this.#clientLogin(email, passwd);
			}
			return R(400, "Bad Request!");
		}
		if (!(parts[1] === "reader" && parts[2] === "api" && parts[3] === "0" && parts[4] !== undefined)) return R(400, "Bad Request!");
		if (user === null) return R(401, "Unauthorized!", { "google-bad-token": "true" });

		const u = /** @type {{enabled: boolean, email: string}} */ (this.users.get(user));
		switch (parts[4]) {
			case "stream": {
				const xt = query.xt ?? "", it = query.it ?? "";
				const count = /^-?\d+(\.\d+)?$/.test(query.n ?? "") ? Math.trunc(Number(query.n)) : 20;
				const order = query.r ?? "d";
				const ot = /^\d+$/.test(query.ot ?? "") ? Number(query.ot) : 0;
				const nt = /^\d+$/.test(query.nt ?? "") ? Number(query.nt) : 0;
				let c = (query.c ?? "").trim();
				if (!/^\d+$/.test(c)) c = "0";
				if (parts[5] === "contents") {
					let streamParts = parts.slice(6);
					if (streamParts.length === 0 && typeof query.s === "string") streamParts = query.s.split("/");
					return this.#streamContents(streamParts, { xt, it, count, order, ot, nt, c });
				}
				if (parts[5] === "items") {
					if (parts[6] === "ids" && typeof query.s === "string") return this.#itemsIds(query.s, { xt, it, count, order, ot, nt, c });
					if (parts[6] === "contents" && post.i !== undefined) return this.#itemsContents(multiplePosts("i"), order);
				}
				break;
			}
			case "tag":
				if (parts[5] === "list") {
					if (query.output !== "json") return R(501, "Not Implemented!");
					const tags = [{ id: STREAM.starred }, { id: STREAM.readingList }, { id: STREAM.main }, { id: STREAM.important }];
					for (const name of this.categories.keys()) tags.push(/** @type {any} */ ({ id: `user/-/label/${name}`, type: "folder" }));
					for (const name of this.labels.keys()) {
						const unread = [...this.entries.values()].filter((e) => e.labels.includes(name) && !e.read).length;
						tags.push(/** @type {any} */ ({ id: `user/-/label/${name}`, type: "tag", unread_count: unread }));
					}
					return R(200, JSON.stringify({ tags }) + "\n", { "content-type": "application/json; charset=UTF-8" });
				}
				break;
			case "subscription":
				if (parts[5] === "list") {
					if (query.output !== "json") return R(501, "Not Implemented!");
					const subscriptions = [...this.feeds.values()].filter((f) => f.priority > PRIORITY.hidden).map((f) => ({
						id: `feed/${f.id}`,
						title: escapeToUnicodeAlternative(f.name, true),
						categories: [{ id: `user/-/label/${f.category}`, label: f.category }],
						url: f.url,
						htmlUrl: f.website,
						iconUrl: `${this.iconBase}/f.php?h=${f.iconHash}`,
						"frss:priority": f.priority >= PRIORITY.important ? "important" : f.priority >= PRIORITY.main ? "main" : f.priority >= PRIORITY.category ? "category" : "feed",
					}));
					return R(200, JSON.stringify({ subscriptions }) + "\n", { "content-type": "application/json; charset=UTF-8" });
				}
				break;
			case "edit-tag": {
				const token = (post.T ?? "").trim();
				if (!(token === "" || token === "x" || token === this.actionTokenFor(user))) return R(401, "Unauthorized!", { "google-bad-token": "true" });
				const ids = multiplePosts("i").map((i) => (/^[1-9]\d*$/.test(i) ? i : toDecimalId(i)));
				/** @param {string} tagName @param {boolean} on */
				const apply = (tagName, on) => {
					for (const id of ids) {
						const e = this.entries.get(id);
						if (!e) continue;
						if (tagName === STREAM.read) e.read = on;
						else if (tagName === STREAM.starred) e.starred = on;
						else if (tagName.startsWith("user/-/label/")) {
							const l = tagName.slice(13);
							if (on) { this.addLabel(l); if (!e.labels.includes(l)) e.labels.push(l); } else e.labels = e.labels.filter((x) => x !== l);
						}
					}
				};
				for (const a of multiplePosts("a")) apply(a, true);
				for (const r of multiplePosts("r")) apply(r, false);
				return R(200, "OK", { "content-type": "text/html; charset=UTF-8" });
			}
			case "token":
				return R(200, this.actionTokenFor(user) + "\n", { "content-type": "text/html; charset=UTF-8" });
			case "user-info":
				// FreshRSS sends no JSON content-type here (PHP default text/html).
				return R(200, JSON.stringify({ userId: user, userName: user, userProfileId: user, userEmail: u.email }), { "content-type": "text/html; charset=UTF-8" });
		}
		return R(400, "Bad Request!");
	}

	/** headerVariable('Authorization', 'GoogleLogin_auth'). @param {Record<string, string>} headers */
	#headerAuth(headers) {
		const h = headers["authorization"] ?? "";
		const pairs = parseStr(h);
		return pairs["GoogleLogin_auth"] ?? "";
	}

	/** @param {Record<string, string>} headers @returns {string | WireResponse} */
	#authorizationToUser(headers) {
		const R = FakeFreshRSS.reply;
		const auth = this.#headerAuth(headers);
		if (auth === "") return "";
		const i = auth.indexOf("/");
		if (i < 0) return "";
		const user = auth.slice(0, i), hash = auth.slice(i + 1);
		if (!USERNAME.test(user)) return R(400, "Bad Request!");
		const u = this.users.get(user);
		if (!u || !u.enabled) return R(401, "Unauthorized!", { "google-bad-token": "true" });
		if (sha1(this.salt + user + u.passwordHash) !== hash) return R(401, "Unauthorized!", { "google-bad-token": "true" });
		return user;
	}

	/** @param {string} email @param {string} passwd */
	#clientLogin(email, passwd) {
		const R = FakeFreshRSS.reply;
		if (!USERNAME.test(email)) return R(400, "Bad Request!");
		const u = this.users.get(email);
		if (!u) return R(401, "Unauthorized!", { "google-bad-token": "true" });
		// NB: like FreshRSS, ClientLogin does not check whether the account is enabled.
		if (passwd !== u.password) return R(401, "Unauthorized!", { "google-bad-token": "true" });
		const auth = this.authFor(email);
		return R(200, `SID=${auth}\nLSID=null\nAuth=${auth}\n`);
	}

	/**
	 * @param {string} streamId
	 * @param {{ xt: string, it: string, count: number, order: string, ot: number, nt: number, c: string }} p
	 */
	#itemsIds(streamId, p) {
		let type = "A", id = "", it = p.it;
		if (streamId === STREAM.readingList) type = "A";
		else if (streamId === STREAM.starred) type = "s";
		else if (streamId === STREAM.main) type = "a";
		else if (streamId === STREAM.important) type = "i";
		else if (streamId === STREAM.read || streamId === STREAM.unread) { it = streamId; type = "A"; }
		else if (streamId.startsWith("feed/")) { type = "f"; id = streamId.slice(5); }
		else if (streamId.startsWith("user/-/label/")) { type = "c"; id = streamId.slice(13); }
		let count = p.count;
		if (p.c !== "0") count++;
		let ids = this.listIds({ type, streamId: id, state: FakeFreshRSS.stateFor(it, p.xt), ot: p.ot, nt: p.nt, order: p.order, continuation: p.c, count });
		if (p.c !== "0") { ids = ids.slice(1); count--; }
		/** @type {Record<string, any>} */
		const out = { itemRefs: ids.map((i) => ({ id: i })) };
		if (ids.length >= count && ids.length > 0) out.continuation = ids[ids.length - 1];
		return FakeFreshRSS.reply(200, JSON.stringify(out) + "\n", { "content-type": "application/json; charset=UTF-8" });
	}

	/** @param {string[]} rawIds @param {string} order */
	#itemsContents(rawIds, order) {
		const ids = rawIds.map((i) => (/^[1-9]\d*$/.test(i) ? i : toDecimalId(i)));
		const found = ids.map((i) => this.entries.get(i)).filter((e) => e !== undefined && !this.dropIds.has(e.id));
		const sorted = /** @type {Entry[]} */ (found).sort((a, b) => (order === "o" ? cmpId(a.id, b.id) : cmpId(b.id, a.id)));
		const body = { id: STREAM.readingList, updated: this.now, items: sorted.map((e) => this.toGReader(e)) };
		return FakeFreshRSS.reply(200, JSON.stringify(body) + "\n", { "content-type": "application/json; charset=UTF-8" });
	}

	/**
	 * stream/contents/<stream path> (not used by load(); implemented for completeness/capture).
	 * @param {string[]} sp
	 * @param {{ xt: string, it: string, count: number, order: string, ot: number, nt: number, c: string }} p
	 */
	#streamContents(sp, p) {
		let type = "A", id = "";
		if (sp[0] === "feed") { type = "f"; id = sp[1] ?? ""; }
		else if (sp[0] === "user" && sp[2] === "state") {
			const m = { "reading-list": "A", starred: "s", main: "a", important: "i" };
			type = /** @type {Record<string, string>} */ (m)[sp[4] ?? ""] ?? "A";
		} else if (sp[0] === "user" && sp[2] === "label") { type = "c"; id = sp[3] ?? ""; }
		let count = p.count;
		if (p.c !== "0") count++;
		const ids = this.listIds({ type, streamId: id, state: FakeFreshRSS.stateFor(p.it, p.xt), ot: p.ot, nt: p.nt, order: p.order, continuation: p.c, count });
		let entries = ids.map((i) => /** @type {Entry} */ (this.entries.get(i))).filter((e) => !this.dropIds.has(e.id));
		if (p.c !== "0") { entries = entries.slice(1); count--; }
		/** @type {Record<string, any>} */
		const out = { id: STREAM.readingList, updated: this.now, items: entries.map((e) => this.toGReader(e)) };
		const last = entries[entries.length - 1];
		if (entries.length >= count && last) out.continuation = last.id;
		return FakeFreshRSS.reply(200, JSON.stringify(out) + "\n", { "content-type": "application/json; charset=UTF-8" });
	}
}
