// @ts-check
// Builds a FakeFreshRSS from a synthetic JSON fixture (test/fixtures/*.json) and generates bulk data.

import { readFileSync } from "node:fs";
import { FakeFreshRSS } from "./fake-freshrss.mjs";

/**
 * @typedef {import("./fake-freshrss.mjs").Entry} Entry
 * @typedef {object} SeedEntry
 * @property {string} [key]
 * @property {number | string} [feed]
 * @property {number} [ageSec]
 * @property {number} [published]
 * @property {number} [publishedOffsetSec]
 * @property {number} [lastModifiedAgeSec]
 * @property {string} [title]
 * @property {string} [content]
 * @property {string} [link]
 * @property {string} [author]
 * @property {import("./fake-freshrss.mjs").Enclosure[]} [enclosures]
 * @property {string} [thumbnail]
 * @property {boolean} [read]
 * @property {boolean} [starred]
 * @property {string[]} [labels]
 * @property {boolean} [pending]
 *
 * @typedef {object} Seed
 * @property {string} [user]
 * @property {string} [apiPassword]
 * @property {string} [email]
 * @property {{ id?: number, name: string, category?: string, website?: string, url?: string, priority?: number }[]} feeds
 * @property {SeedEntry[]} entries
 */

/** @param {string} file @returns {Seed} */
export function loadSeed(file) {
	return JSON.parse(readFileSync(file, "utf8"));
}

/**
 * Adds a seed's feeds and entries to `fake`. Returns entries by their `key`.
 * @param {FakeFreshRSS} fake
 * @param {Seed} seed
 * @returns {Record<string, Entry>}
 */
export function applySeed(fake, seed) {
	for (const f of seed.feeds) fake.addFeed(f);
	/** @type {Record<string, Entry>} */
	const byKey = {};
	for (const s of seed.entries) {
		const crawl = fake.now - (s.ageSec ?? 3600);
		const e = fake.addEntry({
			feed: s.feed,
			crawl,
			published: s.published ?? (s.publishedOffsetSec !== undefined ? crawl + s.publishedOffsetSec : crawl - 60),
			lastModified: s.lastModifiedAgeSec !== undefined ? fake.now - s.lastModifiedAgeSec : null,
			title: s.title,
			content: s.content,
			link: s.link,
			author: s.author,
			enclosures: s.enclosures,
			thumbnail: s.thumbnail,
			read: s.read,
			starred: s.starred,
			labels: s.labels,
		}, { pending: s.pending });
		if (s.key) byKey[s.key] = e;
	}
	return byKey;
}

/**
 * Creates a fake server seeded from a fixture file (or object).
 * @param {string | Seed} seedOrFile
 * @param {ConstructorParameters<typeof FakeFreshRSS>[0]} [options]
 */
export function fakeFromSeed(seedOrFile, options = {}) {
	const seed = typeof seedOrFile === "string" ? loadSeed(seedOrFile) : seedOrFile;
	const fake = new FakeFreshRSS({ user: seed.user, apiPassword: seed.apiPassword, email: seed.email, ...options });
	const keys = applySeed(fake, seed);
	return { fake, keys, seed };
}

/**
 * Adds `count` simple entries, newest first from `startAgeSec`, `stepSec` apart.
 * @param {FakeFreshRSS} fake
 * @param {number} count
 * @param {{ feed?: number | string, startAgeSec?: number, stepSec?: number, read?: (i: number) => boolean, starred?: (i: number) => boolean, pending?: boolean, titlePrefix?: string, linkPrefix?: string }} [o]
 */
export function addBulk(fake, count, o = {}) {
	const out = [];
	const start = o.startAgeSec ?? 60;
	const step = o.stepSec ?? 30;
	for (let i = 0; i < count; i++) {
		const crawl = fake.now - (start + i * step);
		out.push(fake.addEntry({
			feed: o.feed,
			crawl,
			title: `${o.titlePrefix ?? "Bulk"} ${i}`,
			link: o.linkPrefix ? `${o.linkPrefix}${i}` : undefined,
			read: o.read ? o.read(i) : false,
			starred: o.starred ? o.starred(i) : false,
		}, { pending: o.pending }));
	}
	return out;
}
