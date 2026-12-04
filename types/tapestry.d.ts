// Ambient declarations for the Tapestry connector runtime (minimum_app_version 2.0).
//
// Source of truth: Tapestry `Documentation/API.md`. Only what a JavaScriptCore connector can see
// is declared here: there is no DOM and no Node.js. The connector's own ui-config variables are
// declared at the bottom.
//
// Script files (no import/export) such as `plugin.js` and `resources/*.js` share one global scope,
// exactly as Tapestry evaluates them, so their top-level functions are visible to each other.

// ---------------------------------------------------------------------------------------------
// Objects [API.md § Objects]. On 2.0 these are plain, `kind`-tagged objects.
// ---------------------------------------------------------------------------------------------

/** A person, feed or account [API.md § Identity]. */
interface TapestryIdentity {
	kind?: "identity";
	/** Required display name. */
	name: string;
	/** Account handle. */
	username?: string;
	/** Avatar image URL (or data URL). */
	avatar?: string;
	/** Browsable URI for the creator. */
	uri?: string;
}

/** Context shown alongside an item ("Boosted by …") [API.md § Annotation]. */
interface TapestryAnnotation {
	kind?: "annotation";
	text: string;
	/** URL of an icon image. */
	icon?: string;
	uri?: string;
}

type TapestryMediaType = "image" | "video" | "animation" | "audio";

/** [API.md § MediaAttachment] */
interface TapestryMediaAttachment {
	kind: "media";
	url?: string;
	file?: TapestryFileAsset;
	thumbnail?: string;
	/** Retired on 2.0 (silently ignored). Use `mediaType`. */
	mimeType?: string;
	mediaType?: TapestryMediaType;
	blurhash?: string;
	text?: string;
	aspectSize?: { width: number; height: number };
	focalPoint?: { x: number; y: number };
	metadata?: Record<string, string>;
}

/** [API.md § LinkAttachment] */
interface TapestryLinkAttachment {
	kind: "link";
	url: string;
	type?: string;
	title?: string;
	subtitle?: string;
	siteName?: string;
	authorName?: string;
	authorProfile?: string;
	image?: string;
	blurhash?: string;
	aspectSize?: { width: number; height: number };
	metadata?: Record<string, string>;
}

/** [API.md § PollOption] */
interface TapestryPollOption {
	title: string;
	votes?: number;
	id?: string;
}

/** [API.md § PollAttachment] */
interface TapestryPollAttachment {
	kind: "poll";
	options: TapestryPollOption[];
	endDate?: Date;
	duration?: number;
	multipleChoice?: boolean;
	voters?: number;
	value?: string;
	action?: string;
	metadata?: Record<string, string>;
}

type TapestryAttachment = TapestryMediaAttachment | TapestryLinkAttachment | TapestryPollAttachment | TapestryItem;

/** A timeline item [API.md § Item]. */
interface TapestryItem {
	kind?: "item";
	/** Required: unique, stable URI; opened in a browser when it is an http(s) URL. */
	uri: string;
	/** Required: creation date, used for ordering. */
	date: Date;
	title?: string;
	/** HTML (or plain text). */
	body?: string;
	contentWarning?: string;
	author?: TapestryIdentity;
	annotations?: TapestryAnnotation[];
	attachments?: TapestryAttachment[];
	shortcodes?: Record<string, string>;
	/** Action ids from actions.json. Manage with add/delete; never reassign on 2.0. */
	actions: Set<string>;
	/** Per-item String→String bag for the connector's own use (2.0). */
	metadata?: Record<string, string>;
}

/**
 * A removal created by `Item.delete(uri, date?)` [API.md § Removing an Item].
 * Its shape is not documented; connectors must treat it as opaque.
 */
interface TapestryItemRemoval {
	readonly __tapestryRemoval?: unique symbol;
}

/** A file kept in the app [API.md § FileAsset]. Opaque to this connector. */
interface TapestryFileAsset {
	readonly mimeType?: string;
	readonly size?: number;
	readonly filename?: string;
}

/** The composer draft [API.md § Draft]. Unused by this connector; kept loose. */
interface TapestryDraft {
	kind?: "draft";
	body?: string;
	title?: string;
	contentWarning?: string;
	metadata?: Record<string, string>;
	actions?: Set<string>;
	[key: string]: unknown;
}

declare var Item: {
	createWithUriDate(uri: string, date: Date): TapestryItem;
	/** Reports the item with `uri` as removed; `date` defaults to now. */
	delete(uri: string, date?: Date): TapestryItemRemoval;
};

declare var Identity: {
	createWithName(name: string): TapestryIdentity;
	create(name: string, username?: string | null, avatar?: string | null, uri?: string | null): TapestryIdentity;
};

declare var Annotation: {
	createWithText(text: string): TapestryAnnotation;
};

declare var MediaAttachment: {
	createWithUrl(url: string): TapestryMediaAttachment;
};

declare var LinkAttachment: {
	createWithUrl(url: string): TapestryLinkAttachment;
};

// ---------------------------------------------------------------------------------------------
// Results of the interface functions [API.md § Interface Functions].
// ---------------------------------------------------------------------------------------------

/** What `verify()` may return (or a display-name String). */
interface TapestryVerification {
	displayName?: string;
	icon?: string;
	baseUrl?: string;
	accountIdentity?: TapestryIdentity;
}

type TapestryLoadResult = Array<TapestryItem | TapestryItemRemoval>;

// ---------------------------------------------------------------------------------------------
// fetch [API.md § fetch]
// ---------------------------------------------------------------------------------------------

interface TapestryFetchOptions {
	/** Header names are case-insensitive; values are sent literally. */
	headers?: Record<string, string>;
	/** Query parameters; keys and values are percent-encoded and appended. */
	params?: Record<string, string>;
	method?: string;
	/** Literal body (at most one body option). */
	body?: string | TapestryFileAsset;
	json?: unknown;
	/** URL-encoded with `application/x-www-form-urlencoded`. A Dictionary: no repeated keys. */
	form?: Record<string, string>;
	multipart?: Array<{ name: string; value?: string; file?: TapestryFileAsset; filename?: string; contentType?: string }>;
	base64?: TapestryFileAsset;
	/** Form field Tapestry fills with the account's access token. */
	authorizedField?: string;
}

interface TapestryHeaders {
	get(name: string): string | null;
}

/** [API.md § The Response object] */
interface TapestryResponse {
	readonly status: number;
	readonly ok: boolean;
	readonly statusText: string;
	/** Final URL after redirects. */
	readonly url: string;
	readonly headers: TapestryHeaders;
	text(): Promise<string>;
	json(): Promise<any>;
	file(): Promise<TapestryFileAsset>;
}

/**
 * A started request [API.md § Reading the response]. Awaiting it (or a body reader) throws an
 * `HTTPError` on a non-2xx status; `.response()` resolves on any status.
 */
interface TapestryPendingRequest extends PromiseLike<TapestryResponse> {
	json(): Promise<any>;
	text(): Promise<string>;
	file(): Promise<TapestryFileAsset>;
	response(): Promise<TapestryResponse>;
}

/** Thrown for a non-2xx status outside `.response()` [API.md § Errors]. */
interface TapestryHTTPError extends Error {
	name: "HTTPError";
	status: number;
	statusText: string;
	response: TapestryResponse;
	userMessage: string | null;
}

/** Like a pending request, but readers resolve to `null` on HTTP 304 [API.md § fetch.conditional]. */
interface TapestryConditionalRequest extends PromiseLike<TapestryResponse> {
	json(): Promise<any | null>;
	text(): Promise<string | null>;
	file(): Promise<TapestryFileAsset | null>;
	response(): Promise<TapestryResponse>;
}

/** The fetch function and its verb presets [API.md § Verb presets]. */
interface TapestryFetch {
	(url: string, options?: TapestryFetchOptions): TapestryPendingRequest;
	get(url: string, options?: TapestryFetchOptions): TapestryPendingRequest;
	post(url: string, options?: TapestryFetchOptions): TapestryPendingRequest;
	put(url: string, options?: TapestryFetchOptions): TapestryPendingRequest;
	patch(url: string, options?: TapestryFetchOptions): TapestryPendingRequest;
	delete(url: string, options?: TapestryFetchOptions): TapestryPendingRequest;
	head(url: string, options?: TapestryFetchOptions): TapestryPendingRequest;
	conditional(url: string, options?: TapestryFetchOptions): TapestryConditionalRequest;
}
declare var fetch: TapestryFetch;

/**
 * Pre-2.0 networking. NOT provided when `minimum_app_version` >= 2.0 (calling it throws).
 * @deprecated Use `fetch()`.
 */
declare function sendRequest(url: string, method?: string, parameters?: string, extraHeaders?: Record<string, string>, returnHeaders?: boolean): Promise<string>;
/**
 * Pre-2.0 conditional networking. NOT provided on 2.0+.
 * @deprecated Use `fetch.conditional()`.
 */
declare function sendConditionalRequest(url: string, method?: string, parameters?: string, extraHeaders?: Record<string, string>): Promise<string | null>;

// ---------------------------------------------------------------------------------------------
// Delivery and status [API.md § processResults … § raiseCondition]
// ---------------------------------------------------------------------------------------------

/** Delivers a batch from inside `load()`. The 1.x `isComplete` argument is ignored on 2.0. */
declare function processResults(results: Array<TapestryItem | TapestryItemRemoval>, isComplete?: boolean): void;
/** @deprecated Pre-2.0 only; throw an Error instead. */
declare function processError(error: Error): void;
/** @deprecated Pre-2.0 only; return from verify() instead. */
declare function processVerification(verification: TapestryVerification | string): void;
/** @deprecated Pre-2.0 only; return from performAction() instead. */
declare function actionComplete(results: TapestryItem | TapestryItem[] | null, error?: Error | null): void;

/** Raises a persistent condition: "authorize" (drops OAuth/JWT tokens) or "disable". */
declare function raiseCondition(type: "authorize" | "disable", title: string, message: string): void;

/** Looks up an icon for an HTML page; resolves to null when none is found. */
declare function lookupIcon(url: string): Promise<string | null>;

// ---------------------------------------------------------------------------------------------
// Storage [API.md § setItem, § getItem, § clearItems]. 100,000 chars per store; over-cap
// writes are silently ignored. Values may vanish at any time ("Clear Cache").
// ---------------------------------------------------------------------------------------------

declare function setItem(key: string, value: string | null, synced?: boolean): void;
declare function getItem(key: string, synced?: boolean): string | null;
declare function clearItems(): void;

// ---------------------------------------------------------------------------------------------
// Environment [API.md § sleep … § console.log]
// ---------------------------------------------------------------------------------------------

declare function sleep(ms: number): Promise<void>;
declare function poll<T>(fn: () => T | Promise<T>, options?: { interval?: number; backoff?: number; max?: number; timeout?: number }): Promise<T>;

/**
 * Loads `resources/<name>`: `.js` is evaluated (its globals become visible) and returns its
 * value, `.json` returns the parsed object, other text returns a String; failure returns false.
 */
declare function require(resourceName: string): unknown;

declare function xmlParse(text: string): Promise<any>;
declare function plistParse(text: string): Promise<any>;
declare function extractProperties(text: string): Promise<any>;
declare function extractLinks(text: string): string[];

interface Console {
	/** Writes to the feed's debug log (no-op unless debugging is on). */
	log(...message: unknown[]): void;
}
declare var console: Console;

interface Crypto {
	randomUUID(): string;
}
declare var crypto: Crypto;

declare function btoa(binaryString: string): string;
declare function atob(base64String: string): string;

interface TextEncoder {
	encode(input?: string): Uint8Array;
}
declare var TextEncoder: { new (): TextEncoder; prototype: TextEncoder };
interface TextDecoder {
	decode(input?: Uint8Array | ArrayBuffer): string;
}
declare var TextDecoder: { new (label?: string): TextDecoder; prototype: TextDecoder };

// ---------------------------------------------------------------------------------------------
// Variables [API.md § Variables]. `site` comes from the setup prompt; the rest are this
// connector's ui-config.json inputs. Every value is a String; a new input gets its default.
// ---------------------------------------------------------------------------------------------

/** The server URL the user entered (guaranteed to be a valid URL). */
declare var site: string;
/** FreshRSS user name. */
declare var username: string;
/** FreshRSS API password (Profile › API management). */
declare var apiPassword: string;
/** "Unread and Read" | "Unread Only" | "Starred Only". */
declare var show: string;
/** Optional category/label name. */
declare var label: string;
/** "N Days". */
declare var maxAge: string;
/** "on" | "off". */
declare var showStatus: string;
