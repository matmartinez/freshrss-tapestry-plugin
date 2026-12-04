# Bundle interface: `me.matias.freshrss/resources/freshrss-shared.js`

All names below are top-level globals once `plugin.js` runs `require("freshrss-shared.js")`.
Types (`FreshRSSConfig`, `FreshRSSProbe`, `FreshRSSState`, `FreshRSSSubs`, `FreshRSSMeta`, `GReader*`,
`Tapestry*`) are declared in `types/greader.d.ts` and `types/tapestry.d.ts`.

`cfg` is optional on every API-client function. When it is omitted, `readConfig()` is used.

## Constants (`var`)

`STATE_READ`, `STATE_STARRED`, `READING_LIST`, `LABEL_PREFIX` (`"user/-/label/"`), `ITEM_ID_PREFIX`,
`PAGE` (50), `RETRY_PAGE` (10), `MAX_ITEMS` (500), `IDS_PAGE` (1000), `IDS_MAX` (5000), `MAX_GONE` (200),
`STATE_MAX_CHARS` (90000), `FUTURE_SLACK_MS`, `MAX_MEDIA` (4), `SHOW_ALL`, `SHOW_UNREAD`, `SHOW_STARRED`,
`FORM_CONTENT_TYPE`, `quietConditions` (set to true while `verify()` runs, which stops `raiseCondition`).

## Errors

- `freshError(message, code, status?) → Error & {code, status?}`. Codes: `credentials-missing`,
  `credentials` (ClientLogin 401), `api-disabled` (503), `not-found`, `login`, `auth-refused`,
  `proxy`, `network`, `http`, `parse`, `redirect`, `label`, `action`.
- `errorCode(error) → string`
- `send(url, options) → Promise<TapestryResponse>`: `fetch(url, options).response()`. A transport
  failure is rethrown as `"Couldn't reach FreshRSS: …"` with code `network`. A `TypeError` passes through.

## URL helpers

- `normalizeBase(site) → string` returns **webBase** (no trailing `/`). apiBase = webBase + `/api/greader.php`.
- `parseUrl(url) → {scheme, host, path, query, fragment} | null`, `hostOf(url) → string`
- `resolveUrl(ref, base) → string`, `removeDotSegments(path) → string`
- `stripTracking(url) → string`, `queryParam(url, name) → string | null`
- `fixIcon(iconUrl, webBase) → string` (returns `""` when `iconUrl` is empty)

## Id math

- `hexIdToDecimal(id) → string`. Accepts the long id, bare hex, or a decimal id (all digits with no
  leading 0), which is returned unchanged. Returns `"0"` for garbage.
- `cmpDec(a, b) → -1|0|1`, `sortDesc(iterable) → string[]` (largest first)
- `decShift(dec, digits) → string`: integer division by 10^digits. µs id → seconds is `decShift(id, 6)`.
- `fnv1a8(text) → string`: 8 hex chars, FNV-1a 32-bit over UTF-16 code units.
- `splitIds(metadataIds) → string[]`: **new**, see deviation 1.

## Text and HTML

- `decodeEntities(s)`, `escapeHtml(s)`
- `unescapeCompat(s)` (＆＜＞ → &<>), `unescapeExtended(s)` (also ＂＾？＼／，；, but not ’)
- `cleanText(s, extended?)`: unescape, decode entities, collapse whitespace, trim
- `absolutize(html, base)`, `attrValue(attrs, name)`
- `sanitizeHtml(html, base?)`: allowlist sanitiser (browser-like tag tokeniser via `parseTag`, URL
  scheme checks via `safeUrl`, iframes rebuilt with a forced sandbox via `rebuildIframe`, relative
  URLs resolved against `base`); `sanitizeIframes(html)` = `sanitizeHtml(html, "")`
- `thumbnailsFrom(html, base?) → string[]`
- `mediaKind(type, href) → "image"|"video"|"audio"|null`, `hasTapestryImageExtension(url)`,
  `mediaFor(url, kind) → TapestryMediaAttachment`

## Config and state

- `readConfig() → FreshRSSConfig`
  `{webBase, apiBase, username, apiPassword, show, label, maxAgeDays, showStatus: "on"|"off", configKey}`.
  `configKey` = `` `${show}|${label}|${maxAgeDays}` ``. An unknown `show` value becomes "Unread and Read".
  `maxAge` is parsed with parseInt and clamped to 1…30 (default 7).
- `parseState(text) → FreshRSSState`, `loadState()`, `saveState(state, windowFloor, windowIds?)` (prunes, then writes)
- `stateValue(flags, uriHash) → "<flags>:<hash>"`, `flagsOf(value) → number|null` (null for `"x"`),
  `hashOf(value) → string`, `rawFlags(rawItem) → number` (read=1 | starred=2)
- `flagsFrom(id, U, S, prev?) → number|null`: `U` is the **unread** probe and `S` the starred probe
  (both `{ids:Set, floor}`). A bit for an id below that probe's floor is unknown and comes from `prev`.
  The result is null when a bit is unknown and `prev` is null.
- `prune(state, windowFloor, maxItems = MAX_ITEMS, windowIds?) → state` (mutates; ids in `windowIds` are never evicted by the count caps)

## API client

- `authKeyFor(cfg)`, `authHeaders(token) → {Authorization}`, `clearAuth()`
- `login(cfg?) → Promise<string>`: stores `auth` and `authKey` and clears `actionToken`
- `ensureAuth(cfg?) → Promise<string>`
- `diagnoseAuthFailure(cfg, token) → Promise<never>`
- `apiFetch(method, path, {params?, body?, reader?: "json"|"text"}?, cfg?) → Promise<any>`
- `actionToken(cfg?) → Promise<string>`, `editVerb(op, tag)`
- `editTag(ids, op: "a"|"r", tag, cfg?) → Promise<void>`. Body: `i=…&i=…&<op>=…&T=…`
- `idList(params, limit, cfg?) → Promise<string[]>` (decimal ids, newest first; `n`/`c` are managed internally)
- `idProbe(params, minW, cfg?) → Promise<{ids:Set<string>, floor:string}>`
- `contentsRequest(ids, cfg?)`, `contentsByIds(ids, cfg?) → Promise<GReaderItem[]>`
- `loadSubscriptions(cfg?) → Promise<FreshRSSSubs>` (`{ "feed/N": {title, htmlUrl, iconUrl, folder} }`)

## Mapping

- `itemLink(raw)`, `itemUri(raw)`, `itemDate(raw) → Date`, `itemBody(raw, base)`, `itemMedia(raw, base)`
- `annotationsFor(meta, cfg, icon?) → TapestryAnnotation[]`. Returns `[]` when there is nothing to show.
  `cfg` needs only `show`, `label` and `showStatus` (`"on"`/`"off"`). See deviation 2.
- `actionSet(item)`, `setStarred(item, bool)`, `setRead(item, bool)`
- `buildItem(rep, flags, longIds, subs, cfg)`, `mapItem(raw, subs, cfg)`, `mapGroup(group, subs, cfg)`

## Sync

- `groupByUri(raws) → GReaderItem[][]`, `matchesShow(flags, show) → boolean`
- `computeNeed(W, U, S, state, minW, show) → {need: string[] (desc), left: Set<string>}`
- `updateStoredFlags(decIds, {read?, starred?})`: see deviation 3
- `recordInState(raws)`
- `refreshItem(item, cfg?) → Promise<[TapestryItem] | [removal]>`

`plugin.js` defines `verify()`, `load()` and `performAction(actionId, item, actionValue)`, plus
`SHARED_RESOURCE`.

## Deviations from PLAN.md

1. **`metadata.ids` cannot be split on ","**: every long id contains a comma
   (`tag:google.com,2005:…`). The stored format is still comma-joined, as the plan specifies.
   Read it back with `splitIds()`, which matches long ids by pattern.
2. **`annotationsFor(meta, cfg, icon?)`** takes the favicon as a third argument. This avoids adding
   a key to the metadata that §8.9 specifies. `performAction` passes `item.author.avatar`.
3. **`updateStoredFlags(decIds, {starred} | {read})`** updates only the bit that changed, not
   every bit from metadata. Writing a merged flag to each member of a group would otherwise cause
   needless refetches.
4. **Uri-group expansion (§7.4 step 3) happens per chunk, not ahead of time.** After a contents
   POST, any stored id with the same uriHash that has not been fetched yet is fetched in one extra
   POST, and the group is emitted whole. New duplicates (ids with no hash yet) are covered by the
   same mechanism.
5. **Ids that leave the filter** (§7.4 step 3, second loop) are only considered in Unread Only and
   Starred Only. They are fetched only when their stored flags still say they match the filter.
   An id whose fetched flags still match was moved, not read or unstarred, so it is dropped from
   `state` and not emitted. Without this rule it would be refetched on every load.
6. **Iframes with `javascript:`, `data:` or `vbscript:` src are removed**, not turned into a link.
   Other non-http(s) srcs still become a link.
7. `plugin.js` calls `require(SHARED_RESOURCE)` (a variable holding `"freshrss-shared.js"`) so that
   `tsc` does not try to resolve a CommonJS module.
8. The bundle README adds a short "Good to know" paragraph covering the limits the plan says to
   document: the 500-item cap, hidden-priority feeds, the Starred Only window and ignored label, and
   that content edits are picked up only by Refresh.
