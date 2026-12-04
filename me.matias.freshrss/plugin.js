// @ts-check
// me.matias.freshrss — FreshRSS (Google Reader API) connector for Tapestry.
// Unofficial community connector. Entry points: verify(), load(), performAction().
// Helpers live in resources/freshrss-shared.js (see docs/PLAN.md §6–§9).

// The name is held in a variable only so that TypeScript does not try to resolve it as a
// CommonJS module; Tapestry's require() loads resources/freshrss-shared.js [API.md § require].
var SHARED_RESOURCE = "freshrss-shared.js";
if (require(SHARED_RESOURCE) === false) {
	throw new Error("Failed to load freshrss-shared.js");
}

/**
 * PLAN §6.2: checks the server and credentials and names the feed.
 * @returns {Promise<TapestryVerification>}
 */
async function verify() {
	const cfg = readConfig();
	if (!cfg.username || !cfg.apiPassword) {
		throw new Error("Enter your FreshRSS username and API password.");
	}
	quietConditions = true;
	try {
		// The server, user or password may just have changed (verify_variables).
		clearAuth();

		// Redirect check (R20): a redirected POST turns into a GET and loses its form body.
		const res = await send(cfg.apiBase, {});
		const finalBase = normalizeBase(res.url || cfg.apiBase);
		if (finalBase !== cfg.webBase) {
			throw freshError(`Your server redirects to ${finalBase}. Enter that address as the server.`, "redirect");
		}
		const probe = res.status == 404 ? "" : (await res.text()).trim();
		if (probe !== "OK") {
			throw notFoundError(cfg.apiBase);
		}

		await login(cfg);

		const infoText = /** @type {string} */ (await apiFetch("GET", "/reader/api/0/user-info", { reader: "text" }, cfg));
		/** @type {GReaderUserInfo} */
		let info;
		try {
			info = JSON.parse(infoText);
		}
		catch (error) {
			throw freshError("Unexpected response from FreshRSS (/reader/api/0/user-info)", "parse");
		}
		const userName = info && info.userName ? String(info.userName) : cfg.username;

		if (cfg.label) {
			/** @type {GReaderTagList} */
			const tags = await apiFetch("GET", "/reader/api/0/tag/list", { params: { output: "json" }, reader: "json" }, cfg);
			const wanted = LABEL_PREFIX + cfg.label;
			const list = tags && Array.isArray(tags.tags) ? tags.tags : [];
			if (!list.some((tag) => tag && tag.id === wanted)) {
				throw freshError(`No category or label named "${cfg.label}" in FreshRSS.`, "label");
			}
		}

		// Start the new configuration with a clean backfill.
		setItem("state", null);
		setItem("configKey", null);

		const icon = cfg.webBase + "/themes/icons/favicon-256.png";
		return {
			displayName: cfg.label || userName,
			icon,
			accountIdentity: Identity.create(userName, userName, icon, cfg.webBase + "/"),
		};
	}
	finally {
		quietConditions = false;
	}
}

/**
 * PLAN §7.4: id-set diff. Lists the window's ids plus unread/starred probes, fetches contents
 * only for ids that are new or whose flags changed, and delivers them in batches.
 * PLAN §10: a rejected sign-in (ClientLogin 401) raises the "disable" condition, wherever in the
 * load it happens (first sign-in, or the re-login after a stale token).
 * @returns {Promise<TapestryLoadResult>}
 */
async function load() {
	const cfg = readConfig();
	try {
		return await loadWindow(cfg);
	}
	catch (error) {
		if (errorCode(error) === "credentials" && !quietConditions && typeof raiseCondition === "function") {
			raiseCondition("disable", "FreshRSS sign-in failed", error instanceof Error ? error.message : String(error));
		}
		throw error;
	}
}

/** Error codes that mean no authenticated call can succeed, so load() must stop. */
var FATAL_AUTH_CODES = ["credentials", "credentials-missing", "auth-refused", "proxy", "api-disabled"];

/**
 * The body of load().
 * @param {FreshRSSConfig} cfg
 * @returns {Promise<TapestryLoadResult>}
 */
async function loadWindow(cfg) {
	await ensureAuth(cfg);

	/** @type {FreshRSSState} */
	let state = loadState();
	if (getItem("configKey") !== cfg.configKey) {
		state = {};
	}

	/** @type {FreshRSSSubs} */
	let subs = {};
	try {
		subs = await loadSubscriptions(cfg);
	}
	catch (error) {
		if (FATAL_AUTH_CODES.indexOf(errorCode(error)) >= 0) throw error;
		console.log(`FreshRSS: subscription/list failed, continuing without feed metadata`);
		subs = {};
	}

	const nowSec = Math.floor(Date.now() / 1000);
	const windowStart = nowSec - cfg.maxAgeDays * 86400;
	const windowFloor = String(windowStart) + "000000";

	// §7.1 stream selection. Streams only ever travel as the `s=` query parameter (R12).
	const starredOnly = cfg.show === SHOW_STARRED;
	const unreadOnly = cfg.show === SHOW_UNREAD;
	const wStream = starredOnly ? STATE_STARRED : cfg.label ? LABEL_PREFIX + cfg.label : READING_LIST;

	// 1. Window set: the newest MAX_ITEMS ids in the window, newest first.
	/** @type {Record<string, string>} */
	const wParams = { s: wStream, ot: String(windowStart) };
	if (unreadOnly) wParams.xt = STATE_READ;
	const list = await idList(wParams, MAX_ITEMS, cfg);
	const rawLast = list.ids.length ? list.ids[list.ids.length - 1] : "";
	const W = list.ids.filter((id) => cmpDec(id, windowFloor) >= 0);	// drop old entries matched via lastModified (R14)
	const minW = W.length ? W[W.length - 1] : windowFloor;
	// W is complete when the list ran out, or already reached below the window: then a stored id
	// below minW that is missing from W has left the filter; otherwise it may be beyond the cap.
	const complete = !list.more || (rawLast !== "" && cmpDec(rawLast, windowFloor) < 0);
	const probeOt = decShift(minW, 6);

	// 2. Probes, on the window's own stream so they cover exactly the entries W covers
	//    (`user/-/state/com.google/starred` alone leaves out hidden feeds, which a label keeps).
	/** @type {FreshRSSProbe} */
	const wProbe = { ids: new Set(W), floor: minW };
	const U = unreadOnly ? wProbe : await idProbe({ s: wStream, xt: STATE_READ, ot: probeOt }, minW, cfg);
	const S = starredOnly ? wProbe : await idProbe({ s: wStream, it: STATE_STARRED, ot: probeOt }, minW, cfg);

	// 3. Decide what to fetch.
	const { need, left } = computeNeed(W, U, S, state, complete ? windowFloor : minW, cfg.show);
	console.log(`FreshRSS: ${W.length} ids in window, ${need.length} to fetch`);

	// 4a. Fetch every needed id (PAGE per request), then the already-known members of each uri
	//     group (same uriHash in state). Grouping happens only once everything is fetched, so
	//     members that land in different requests still become one item (R18).
	/** @type {Map<string, GReaderItem>} */
	const returned = new Map();
	/** @type {Set<string>} */
	const fetched = new Set();
	/** @param {string[]} ids */
	const fetchAll = async (ids) => {
		for (let i = 0; i < ids.length; i += PAGE) {
			const chunk = ids.slice(i, i + PAGE);
			for (const raw of await contentsByIds(chunk, cfg)) {
				returned.set(hexIdToDecimal(raw.id), raw);
			}
			for (const id of chunk) {
				fetched.add(id);
				if (!returned.has(id)) state[id] = "x";	// purged or dropped by an extension (R24)
			}
		}
	};
	await fetchAll(need);
	const hashes = new Set(Array.from(returned.values(), (raw) => fnv1a8(itemUri(raw))));
	await fetchAll(sortDesc(Object.keys(state).filter((id) => !fetched.has(id) && state[id] !== "x" && hashes.has(hashOf(state[id])))));

	// An id that left the Show filter but still matches it was moved or relabelled, not
	// read/unstarred: forget it rather than refetching it on every load.
	for (const id of Array.from(returned.keys())) {
		const raw = /** @type {GReaderItem} */ (returned.get(id));
		if (left.has(id) && matchesShow(rawFlags(raw), cfg.show)) {
			delete state[id];
			returned.delete(id);
		}
	}

	// 4b. Map each whole group and deliver, newest group first, PAGE items per batch.
	const raws = Array.from(returned.values());
	for (const raw of raws) {
		state[hexIdToDecimal(raw.id)] = stateValue(rawFlags(raw), fnv1a8(itemUri(raw)));
	}
	const groups = groupByUri(raws).map((group) => ({
		group,
		newest: sortDesc(group.map((raw) => hexIdToDecimal(raw.id)))[0],
	}));
	groups.sort((a, b) => cmpDec(b.newest, a.newest));
	for (let i = 0; i < groups.length; i += PAGE) {
		processResults(groups.slice(i, i + PAGE).map((g) => mapGroup(g.group, subs, cfg)));
	}

	// 5. Commit. Ids still in the window are never pruned by the caps (they would look new).
	saveState(state, windowFloor, W);
	setItem("configKey", cfg.configKey);
	return [];
}

/**
 * PLAN §9: star/unstar, mark read/unread (edit-tag on every member of the uri group), refresh.
 * @param {string} actionId
 * @param {TapestryItem} item
 * @param {unknown} [actionValue] unused (pre-2.0 compatibility only)
 * @returns {Promise<TapestryItem | Array<TapestryItem | TapestryItemRemoval>>}
 */
async function performAction(actionId, item, actionValue) {
	const cfg = readConfig();
	const meta = item && item.metadata ? item.metadata : null;
	const id = meta ? meta.id : "";
	if (!meta || !id) {
		throw new Error("This item is missing its FreshRSS id; pull to refresh and try again.");
	}
	const ids = splitIds(meta.ids || id);
	const decIds = ids.map(hexIdToDecimal);
	switch (actionId) {
		case "star":
			await editTag(ids, "a", STATE_STARRED, cfg);
			setStarred(item, true);
			updateStoredFlags(decIds, { starred: true });
			break;
		case "unstar":
			await editTag(ids, "r", STATE_STARRED, cfg);
			setStarred(item, false);
			updateStoredFlags(decIds, { starred: false });
			break;
		case "markRead":
			await editTag(ids, "a", STATE_READ, cfg);
			setRead(item, true);
			updateStoredFlags(decIds, { read: true });
			break;
		case "markUnread":
			await editTag(ids, "r", STATE_READ, cfg);
			setRead(item, false);
			updateStoredFlags(decIds, { read: false });
			break;
		case "refresh":
			return await refreshItem(item, cfg);
		default:
			throw new Error(`Unknown action "${actionId}"`);
	}
	item.annotations = annotationsFor(item.metadata, cfg);
	return item;
}
