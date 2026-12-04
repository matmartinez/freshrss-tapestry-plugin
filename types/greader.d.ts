// Response shapes of FreshRSS's Google Reader API (`p/api/greader.php`, compat mode), plus the
// connector's own internal types. Global (ambient) declarations, usable from JSDoc anywhere.

// ---------------------------------------------------------------------------------------------
// Server shapes
// ---------------------------------------------------------------------------------------------

/** `GET /reader/api/0/user-info` (sent without a JSON content-type). */
interface GReaderUserInfo {
	userId: string;
	userName: string;
	userProfileId: string;
	userEmail: string;
}

/** One entry of `GET /reader/api/0/tag/list?output=json`. */
interface GReaderTag {
	/** e.g. `user/-/state/com.google/starred` or `user/-/label/<name>`. */
	id: string;
	/** `folder` for a category, `tag` for a label (Inoreader extension). */
	type?: "folder" | "tag";
	unread_count?: number;
}

interface GReaderTagList {
	tags: GReaderTag[];
}

/** One entry of `GET /reader/api/0/subscription/list?output=json`. */
interface GReaderSubscription {
	/** `feed/<numeric id>`. */
	id: string;
	/** Feed name, escaped with the *extended* fullwidth set (`escapeToUnicodeAlternative(…, true)`). */
	title: string;
	categories: Array<{ id: string; label: string }>;
	/** Feed (XML) URL. */
	url: string;
	/** Website URL. */
	htmlUrl: string;
	/** Absolute favicon URL, normally `<base>/f.php?h=<hash>[&t=<mtime>]` (public, no auth). */
	iconUrl: string;
	"frss:priority"?: string;
}

interface GReaderSubscriptionList {
	subscriptions: GReaderSubscription[];
}

/** One id of `GET /reader/api/0/stream/items/ids`: the entry id as a 64-bit decimal string. */
interface GReaderItemRef {
	id: string;
}

/** `GET /reader/api/0/stream/items/ids?s=…&n=…[&c=…][&xt=…][&ot=…]`. */
interface GReaderItemIds {
	itemRefs: GReaderItemRef[];
	/** Present when the page had `n` ids; pass back as `c`. */
	continuation?: string;
}

interface GReaderLink {
	href: string;
	type?: string;
}

interface GReaderEnclosure {
	href: string;
	/** MIME type or medium; may be `""` (then infer from the URL). */
	type: string;
	length?: number;
}

/** One item of `stream/items/contents` / `stream/contents` (compat mode, `Entry::toGReader`). */
interface GReaderItem {
	/** `tag:google.com,2005:reader/item/<16 hex digits>`. */
	id: string;
	/** Crawl time in ms, as a string. */
	crawlTimeMsec: string;
	/** Crawl time in µs, as a string. */
	timestampUsec: string;
	/** Publish date, Unix seconds. */
	published: number;
	/** Title, escaped with the basic fullwidth set (＆＜＞). */
	title: string;
	canonical?: GReaderLink[];
	alternate?: GReaderLink[];
	/** Stream ids: reading-list, label(s), `…/com.google/read`, `…/com.google/starred`, … */
	categories: string[];
	origin?: {
		streamId: string;
		htmlUrl?: string;
		title?: string;
	};
	/** Compat mode: content (≤ 500 KB) with `<figure class="enclosure">` blocks appended. */
	summary?: { content: string };
	/** Non-compat modes. */
	content?: { content: string };
	/** Byline, basic-fullwidth-escaped; several authors joined by "; ". */
	author?: string;
	enclosure?: GReaderEnclosure[];
}

/** `POST /reader/api/0/stream/items/contents` with `i=<id>&i=<id>…`. */
interface GReaderContents {
	id: string;
	updated: number;
	items: GReaderItem[];
}

// ---------------------------------------------------------------------------------------------
// Connector types (resources/freshrss-shared.js)
// ---------------------------------------------------------------------------------------------

type FreshRSSShow = "Unread and Read" | "Unread Only" | "Starred Only";

/** Parsed connector settings, from `readConfig()`. */
interface FreshRSSConfig {
	/** Web root of the FreshRSS install, no trailing slash (e.g. `https://rss.example.com`). */
	webBase: string;
	/** `webBase + "/api/greader.php"`. */
	apiBase: string;
	username: string;
	apiPassword: string;
	show: FreshRSSShow;
	/** Trimmed category/label name, or "". */
	label: string;
	/** Look Back in days, 1…30. */
	maxAgeDays: number;
	/** The raw switch value: "on" | "off". */
	showStatus: "on" | "off";
	/** `show|label|maxAgeDays`: a change resets sync state. */
	configKey: string;
}

/** Feed metadata from `subscription/list`, keyed by `feed/<id>`. */
interface FreshRSSSub {
	title: string;
	htmlUrl: string;
	/** Favicon URL after `fixIcon`, or "". */
	iconUrl: string;
	/** First category label, or "". */
	folder: string;
}

type FreshRSSSubs = Record<string, FreshRSSSub>;

/** Result of an id probe: the ids found and the lowest id the probe proves complete down to. */
interface FreshRSSProbe {
	ids: Set<string>;
	floor: string;
}

/**
 * Persistent sync state: decimal entry id → `"<flags>:<uriHash>"` (flags = read|starred<<1,
 * uriHash = 8 hex chars), or `"x"` for an id the server no longer returns.
 */
type FreshRSSState = Record<string, string>;

/** Item metadata (all strings) [PLAN §8.9]. */
interface FreshRSSMeta {
	/** Representative's long id. */
	id: string;
	/** Every member of the uri group, comma-separated long ids. */
	ids: string;
	read: "0" | "1";
	starred: "0" | "1";
	folder: string;
	feedUrl: string;
}
