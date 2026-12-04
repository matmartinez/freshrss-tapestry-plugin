# FreshRSS connector for Tapestry: implementation plan

Status: design, ready to implement. Target repo: `/Users/matias/Developer/freshrss-tapestry-plugin`.

Doc citations use the form `[API.md § Section]`, which refers to `Documentation/API.md` in the Tapestry repo (clone at `scratchpad/ref/Tapestry`). `[GS]` is `Documentation/GettingStarted.md`. FreshRSS citations point at files in `scratchpad/ref/FreshRSS` (commit `cc352133`).

---

## 1. Decisions at a glance

| Topic | Decision |
|---|---|
| FreshRSS API | **Google Reader API** (`/api/greader.php`) for reading and writing |
| Tapestry API level | `"minimum_app_version": "2.0"`: return/throw interface, `fetch()`, `item.metadata`, `item.actions` as a `Set`, action `semantic`/`priority`, the `refresh` role, `Item.delete` [API.md § Changes by Version › 2.0] |
| Connector id | `org.freshrss`; bundle folder `org.freshrss/` |
| Layout | `item_style: "article"` |
| Auth | Done in JS: `ClientLogin` → cache `Auth` token → send `Authorization: GoogleLogin auth=…` on each request. Tapestry's built-in OAuth/JWT is not used |
| Timeline content | Unread **and** read entries from `reading-list` (or a chosen label), newest first, within a time window |
| Load strategy | **Id-set diff, no time cursor.** Each load lists the window's ids (`stream/items/ids`), plus unread and starred probes, and fetches contents (`stream/items/contents`) only for ids that are new or whose flags changed (§7) |
| State sync | Re-emitting an item with the same `uri` and `date` is *assumed* to update it in place (A1). Spike S1 checks this first; §7.4 has the fallback |
| Actions | `star`/`unstar` (`semantic: "favorite"`), `markRead`/`markUnread` (primary), `refresh` (`role: "refresh"`) |

---

## 2. Choice of FreshRSS API: Google Reader, not Fever

Reasons for Google Reader:

1. **Configurable paging.** `n` sets the page size, and `c` continues newest-first. Fever is fixed at 50 items per call, and it has no defined order without `max_id`.
2. **`ot` time window.** It bounds the id lists to the Look Back window. Fever has nothing like it.
3. **Read and unread filtering on the server** (`xt`/`it`), and stream selection by label, feed or starred. Fever only filters by feed or group.
4. **`stream/items/ids`** returns compact id lists for unread and starred items. This makes state reconciliation cheap.
5. **`stream/items/contents`** fetches specific items by id. It is used for refreshes and for items whose state changed.
6. **Structured `enclosure[]`.** Fever only has enclosures inside the HTML.
7. **Per-feed favicon URLs** via `subscription/list` `iconUrl`: a public `f.php?h=…`. Fever sends base64 for every feed.
8. FreshRSS's own docs recommend it (`docs/en/users/06_Mobile_access.md`).

Fever's only advantages are a key the client can compute and the ready-made `is_read`/`is_saved` fields. Neither outweighs the points above.

---

## 3. Connector identifier

**`org.freshrss`.**

- Tapestry ids are reverse-DNS names of the *service* the connector talks to: `org.joinmastodon`, `social.bsky`, `com.tumblr`, `blog.micro`, `org.jsonfeed`. FreshRSS's home is `freshrss.org`, so `org.freshrss` follows the convention [API.md § plugin-config.json: "reverse domain name for uniqueness (e.g. org.joinmastodon or blog.micro)"].
- The folder name **must equal** the id [GS]. The bundle therefore lives in `org.freshrss/`.
- `display_name` is "FreshRSS". The README states that this is a community connector, not an official FreshRSS or Iconfactory product.
- Alternative if the user objects: `com.github.<user>.freshrss`. This is listed as open question Q1.

---

## 4. Repository layout

```
freshrss-tapestry-plugin/
├── .gitignore                 # already present; must contain .env, node_modules/, dist/
├── .env.example               # FRESHRSS_URL=, FRESHRSS_USER=, FRESHRSS_API_PASSWORD=
├── README.md                  # developer README (install, test, build .tapestry)
├── package.json               # "type": "module"; scripts: test, live, build; no runtime deps
├── org.freshrss/              # THE CONNECTOR BUNDLE (folder name == id)
│   ├── plugin-config.json
│   ├── ui-config.json
│   ├── actions.json
│   ├── plugin.js              # entry points: verify, load, performAction (+ thin glue)
│   ├── README.md              # user-facing, inline Markdown only
│   └── resources/
│       └── freshrss-shared.js # pure helpers: URL normalisation, mapping, id math, HTML cleanup, API client
├── harness/
│   ├── tapestry-runtime.mjs   # mock Tapestry globals + vm loader
│   ├── run.mjs                # CLI: node harness/run.mjs verify|load|action <id> [--live] [--fixture dir]
│   └── storage.mjs            # in-memory/JSON-file setItem/getItem with 100k cap
├── test/
│   ├── fixtures/              # recorded greader JSON/text responses (sanitised)
│   ├── unit/*.test.mjs        # node:test – helpers in freshrss-shared.js
│   ├── contract/*.test.mjs    # node:test – plugin.js against fixture server
│   └── live/*.test.mjs        # node:test – against real FreshRSS (skipped if no .env)
└── scripts/
    └── build-tapestry.mjs     # optional: zip org.freshrss/ → dist/org.freshrss.tapestry (see Q7)
```

Notes:

- The production code is only `org.freshrss/**`. Tapestry loads `resources/freshrss-shared.js` with `require('freshrss-shared.js')`, which evaluates the file and exports all of its globals [API.md § require].
- Helpers must not use Node APIs. The harness evaluates both files in a `vm` context in the same way Tapestry does, so the code is tested exactly as it ships.
- Write strict JSON with no trailing commas.

---

## 5. Bundle files (exact contents)

### 5.1 `org.freshrss/plugin-config.json`

```json
{
    "id": "org.freshrss",
    "display_name": "FreshRSS",
    "service_name": "FreshRSS",
    "default_color": "orange",
    "icon": "https://raw.githubusercontent.com/FreshRSS/FreshRSS/edge/p/themes/icons/favicon-256.png",
    "item_style": "article",
    "default_service_name_visibility": "hidden",
    "site_prompt": "FreshRSS Server",
    "site_placeholder": "https://rss.example.com",
    "site_help": "The address of your FreshRSS installation, e.g. https://rss.example.com or https://example.com/freshrss. You can also paste the full API address ending in /api/greader.php.\n\nIn FreshRSS, enable API access (Administration › Authentication) and set an API password (Profile › API management).",
    "needs_verification": true,
    "verify_variables": true,
    "hidden_tag_classes": [
        "enclosure",
        "enclosure-content",
        "enclosure-description",
        "enclosure-credits",
        "x-netnewswire-hide",
        "share_submission",
        "wp-smiley",
        "emoji"
    ],
    "refresh_status_code": 0,
    "minimum_app_version": "2.0",
    "version": 1
}
```

Why each key is set:

- **`site` is omitted**, so Tapestry asks the user for the server URL, as it does for self-hosted services like Mastodon or an RSS feed. `site_prompt` and `site_placeholder` are required when `site` is absent [API.md § plugin-config.json].
- **`needs_verification` and `verify_variables`.** `verify()` runs only when `needs_verification` is set. `verify_variables` makes Tapestry verify again when the user, password or label changes [API.md § plugin-config.json].
- **`hidden_tag_classes` includes the enclosure classes.** FreshRSS appends `<figure class="enclosure"><p class="enclosure-content">…` to `summary.content` (`app/Models/Entry.php` ~L258–334). We already turn enclosures, and the `img.enclosure-thumbnail` images inside that figure, into explicit `MediaAttachment`s (§8.8), so hiding the figure stops the timeline preview from showing them twice. The detail view still shows it. Hidden classes affect only the timeline preview [API.md § plugin-config.json, hidden_tag_classes]. The remaining classes are copied from `xml.feed`.
- **`refresh_status_code: 0`.** No built-in credentials are configured, so Tapestry has nothing to refresh. Setting 0 makes sure a 401 reaches our code unchanged, which our own re-login logic needs [API.md § plugin-config.json, § fetch › Errors "Token refresh is automatic"].
- **`provides_attachments` is not set**, so it defaults to false. Tapestry then pulls inline `<img>` tags out as media when we did not set media ourselves, and may make a link card from the first link in the first paragraph [API.md § Item › attachments note; § HTML Inline Attachments].
- **`crosstalk`** is left at the default (`inclusive`), so items that also appear in a user's `xml.feed` feeds are marked as Crosstalk.
- **`default_service_name_visibility: "hidden"`.** Each item's author is the feed name, so also showing "FreshRSS" on every item is redundant. The key is **not documented** in API.md § plugin-config.json; it is copied from the shipped `xml.feed` and `org.jsonfeed` configs. Check it in Loom or the app; if it has no effect, it is harmless (R9).
- **`default_color` is `"orange"`**, matching FreshRSS's brand colour. Valid values are listed in [API.md § plugin-config.json].

### 5.2 `org.freshrss/ui-config.json`

```json
{
    "inputs": [
        {
            "name": "username",
            "type": "text",
            "prompt": "Username",
            "placeholder": "Your FreshRSS username"
        },
        {
            "name": "apiPassword",
            "type": "text",
            "prompt": "API Password",
            "placeholder": "Set in FreshRSS › Profile (not your login password)"
        },
        {
            "name": "show",
            "type": "choices",
            "prompt": "Show",
            "value": "Unread and Read",
            "choices": "Unread and Read, Unread Only, Starred Only"
        },
        {
            "name": "label",
            "type": "text",
            "prompt": "Category or Label",
            "placeholder": "Optional: limit to one category/label name"
        },
        {
            "name": "maxAge",
            "type": "choices",
            "prompt": "Look Back",
            "value": "7 Days",
            "choices": "7 Days, 1 Day, 3 Days, 14 Days, 30 Days"
        },
        {
            "name": "showStatus",
            "type": "switch",
            "prompt": "Show Unread/Starred Labels",
            "value": "on",
            "placeholder": "Annotate items with their category and Unread / Starred state"
        }
    ]
}
```

Variable mapping. Every input becomes a global **String** [API.md § ui-config.json, § Variables].

| Global | Values | Use |
|---|---|---|
| `site` | user URL (from the setup prompt) | normalised to `apiBase` and `webBase` (§6.1) |
| `username` | string | `ClientLogin` `Email` |
| `apiPassword` | string | `ClientLogin` `Passwd` |
| `show` | `"Unread and Read"` \| `"Unread Only"` \| `"Starred Only"` | stream and filter selection (§7.1) |
| `label` | `""` or a name | if not empty, the stream becomes `user/-/label/<label>` |
| `maxAge` | `"N Days"` | window = N × 86400 s; parse with `parseInt` |
| `showStatus` | `"on"` \| `"off"` | annotations (§8.6) |

Notes:

- The default choice is listed first, **and** `value` is set as well. The docs say the first entry is the default, and the docs' own example also sets `value` [API.md § ui-config.json].
- Code must treat a missing or unknown choice as the default, because a new input gets its default value [API.md § ui-config.json].
- There is **no password input type**. The only types are `text`, `switch` and `choices` [API.md § ui-config.json]. The README warns the user and recommends the FreshRSS *API password*, which is separate from the login password.
- Input names do not clash with globals Tapestry defines (`site`, `Item`, `fetch`, …).

### 5.3 `org.freshrss/actions.json`

```json
{
    "items": [
        {
            "id": "star",
            "name": "Star",
            "icon": "tapestry.star",
            "semantic": "favorite"
        },
        {
            "id": "unstar",
            "name": "Unstar",
            "icon": "tapestry.star.fill",
            "semantic": "favorite"
        },
        {
            "id": "markRead",
            "name": "Mark as Read",
            "icon": "circle"
        },
        {
            "id": "markUnread",
            "name": "Mark as Unread",
            "icon": "circle.fill"
        },
        {
            "id": "refresh",
            "name": "Refresh",
            "role": "refresh"
        }
    ]
}
```

- **The star/unstar pair shares `semantic: "favorite"`.** This gives the action the ⌥⌘F shortcut, a consistent position, and makes it render first [API.md § actions.json › Action Semantics: "a toggle pair shares one semantic"].
- **The outline icon is the "do" action and `.fill` is the "undo"**, following the Mastodon convention. The icons are built-in symbols [API.md § Built-in Symbols].
- **Read state** uses SF Symbols. `circle.fill` means "currently read; tap to make unread" and `circle` means "unread; tap to mark read". Apple Mail shows unread as a filled dot, so the opposite mapping could also be argued (see Q5). No standard semantic exists for read state, so it gets no shortcut [API.md § Action Semantics]. It stays `primary` (the default) because toggling read state is a core RSS gesture. If there is not enough room, extra primary actions move to the overflow menu automatically [API.md § Action Presentation].
- **`refresh`** gets a default reload icon and is placed in the overflow menu [API.md § Action Roles › refresh].
- No `group` is used, because a grouped button always opens a menu [API.md § Action Presentation › group].
- No `drafts` or `feeds` targets are needed.

### 5.4 `org.freshrss/README.md` (user-facing; inline Markdown only, no `#` headings, no images [API.md § README.md])

```markdown
Shows the articles from your self-hosted [FreshRSS](https://freshrss.org) server — both unread and read — in your Tapestry timeline. You can **star**/**unstar** articles and mark them **read**/**unread**, and those changes are saved back to FreshRSS. Changes made in other FreshRSS apps show up here on the next refresh.

**Before you start:** in FreshRSS, an administrator must enable *Allow API access* (Administration › Authentication), and you must set an *API password* (Profile › API management). Use that API password here — not your normal login password.

**Server:** the address you use to open FreshRSS in a browser, e.g. `https://rss.example.com` or `https://example.com/freshrss`.

**Options:** choose whether to show *Unread and Read*, *Unread Only* or *Starred Only* articles, optionally limit the feed to one category or label, and choose how far back to look.

**Privacy note:** Tapestry stores connector settings as plain text on your device, so this connector uses your separate FreshRSS API password, which you can change at any time without affecting your login.

This is a community connector and is not affiliated with the FreshRSS project or The Iconfactory.
```

### 5.5 Other optional files

- `suggestions.json`, `apps.json` and `discovery.json` are **not shipped in v1**. They do not apply: there are no well-known public servers, and FreshRSS has no native app scheme.
- No icon file is bundled. `plugin-config.icon` is a URL [API.md § plugin-config.json], and `verify()` returns the user's own server icon (§6.2).

---

## 6. Authentication

### 6.1 URL normalisation (`normalizeBase(site)` in shared.js)

`site` is guaranteed to be a String containing a valid URL [GS L155]. Steps:

1. Drop `#…` and `?…`, and trim whitespace.
2. Strip trailing `/` characters.
3. If the URL ends with `/api/greader.php`, remove that suffix.
4. Else, if it ends with `/api`, remove that suffix.
5. If it then ends with `/i` (the FreshRSS web UI path, e.g. `https://host/i/` or `https://host/p/i/`), remove that suffix.
6. Strip trailing `/` again.
7. The result is `webBase`. Set `apiBase = webBase + "/api/greader.php"`.

Unit-test every pattern: bare host, `/freshrss`, `/freshrss/`, `/p/i/?a=normal`, `…/api/greader.php`, `…/api/`.

Stream ids, including label names, are only ever sent as **query** params (`s=`) through `params`, which encodes them [API.md § fetch › Options]. No stream id goes into a URL path, because Apache without `AllowEncodedSlashes` rejects `%2F`, and the path routes split on `/` (`greader.php` L1162–1167, L1248–1253). This is why `load()` does not use `stream/contents/<path>` (§7.1, R12).

### 6.2 `verify()`

```
async function verify():
  1. if !username || !apiPassword → throw Error("Enter your FreshRSS username and API password.")
  2. clear cached auth: setItem("auth", null); setItem("authKey", null); setItem("actionToken", null)
     // credentials/URL may have just changed (verify_variables)
  3. redirect check (R20): res = await fetch(apiBase).response()   // greader.php replies "OK" for an empty path (L1134-1136)
       if normalizeBase(res.url) != webBase → throw Error(`Your server redirects to ${normalizeBase(res.url)}. Enter that address as the server.`)
       if res.status == 404 or the body is not "OK" → throw "No FreshRSS API found at …"
       (a POST that is redirected becomes a GET and loses its body, so ClientLogin and edit-tag would fail with a misleading 400)
     auth = await login()                       // §6.3, throws friendly errors
  4. info = await api.getJSON("/reader/api/0/user-info")   // {userName, userEmail, ...}
     - user-info replies with no JSON content-type, so use .text() and JSON.parse() (robust against a sniffing difference)
  5. if label != "": check that the label exists with GET /reader/api/0/tag/list?output=json:
       if no tag id equals "user/-/label/"+label → throw Error(`No category or label named "${label}" in FreshRSS.`)
  6. reset sync state so the new configuration backfills cleanly:
       setItem("state", null); setItem("configKey", null)
  7. return {
       displayName: label ? `FreshRSS – ${label}` : `FreshRSS (${info.userName})`,
       icon: webBase + "/themes/icons/favicon-256.png",
       accountIdentity: Identity.create(info.userName, info.userName, webBase + "/themes/icons/favicon-256.png", webBase + "/")
     }
```

- `username` is the account handle, not an email address [API.md L408–410], so it is the FreshRSS user name (R5).
- The return shape follows [API.md § verify]. `accountIdentity` lets the user tell several FreshRSS feeds apart [API.md § verify].
- Throwing blocks saving the feed [API.md § verify].

### 6.3 Token handling (`login()`, `authHeaders()`, `apiFetch()` in shared.js)

Storage keys, all in **local** (not synced) storage [API.md § setItem]:

| Key | Value |
|---|---|
| `auth` | the `Auth=` value, e.g. `alice/8e68…` |
| `authKey` | `webBase + "\n" + username`. If this differs from the current values, ignore the cached `auth` and log in again. This guards against a token left over from different credentials |
| `actionToken` | the `T` token, 57 chars, trimmed |

**`login()`:**

```js
const res = await fetch.post(`${apiBase}/accounts/ClientLogin`, {
  form: { Email: username, Passwd: apiPassword }
}).response();                 // .response(): we judge the status ourselves
if (res.status == 503) throw new Error("FreshRSS API access is disabled. An administrator must enable it under Administration › Authentication.");
if (res.status == 401) throw new Error("FreshRSS rejected the username or API password. Check that an API password is set in your FreshRSS profile.");
if (res.status == 400) throw new Error("FreshRSS rejected the login request: the username is invalid, or a proxy or redirect dropped the form data.");
if (res.status == 404) throw new Error(`No FreshRSS API found at ${apiBase}. Check the server address.`);
if (!res.ok) throw new Error(`FreshRSS login failed (HTTP ${res.status}).`);
const text = await res.text();
const m = text.match(/^Auth=(.+)$/m);
if (!m) throw new Error("Unexpected login response — is this a FreshRSS server?");
setItem("auth", m[1].trim()); setItem("authKey", key);
return m[1].trim();
```

- `.response()` resolves on any status [API.md § fetch › Reading the response].
- POST is used because GET logs the password on the server (FreshRSS research §1).
- `form` takes a Dictionary [API.md § fetch › Options], so it cannot hold repeated keys. ClientLogin has none. Requests with repeated `i=` keys use a literal `body` instead (§9).

**`apiFetch(method, path, {params, body, reader})`**: one wrapper used by every authenticated call.

- `headers: { "Authorization": "GoogleLogin auth=" + token }`, plus `"Content-Type": "application/x-www-form-urlencoded"` when there is a body.
- A manual `Authorization` header is sent literally [API.md L1220 "Values are sent literally"]. Tapestry adds its own header only "if credentials are configured" [API.md L1205, L2092–2096], and this connector configures none, so nothing should override ours. This is still unverified (Q2, spike S2).
- Uses `.response()`, then:
  - **401, or 400 on an authenticated call** (R13): if we have not retried yet, clear `auth` and `actionToken`, run `login()` again, and **retry once**. FreshRSS answers 400, not 401, when the user part of a cached `auth` fails `checkUsername` (`greader.php` L186–206).
  - A second 401 → call `GET {apiBase}/check/compatibility` with the header (§10). If it reports that the header is missing, throw the proxy message. Otherwise `raiseCondition("disable", "FreshRSS sign-in failed", "…")` and throw "FreshRSS accepted the login but refused the API token. Check your API password, and check that your FreshRSS account is enabled." A disabled account (`enabled = false`) passes ClientLogin, which never checks `enabled` (L208–229), but gets 401 on every call (L198–201) [API.md § raiseCondition]. `"authorize"` is not used: it only removes OAuth/JWT tokens.
  - **503** → throw the "API access disabled" error.
  - other non-2xx → throw `new Error(\`FreshRSS error ${status} on ${path}\`)`.
- Returns the text or the parsed JSON. Parse JSON with `JSON.parse(await res.text())` so a missing content-type does not matter.

**`actionToken()`:** `getItem("actionToken")`, or `GET /reader/api/0/token` → `.trim()` → store it.

- The token is deterministic and never expires (`greader.php` L238–250).
- If a write returns 401 (or 400), clear both `auth` and `actionToken`, log in again, fetch the token again, and retry once. A wrong `T` also returns 401, so this one path covers both cases.

**Concurrency.** Only one action per feed runs at a time [API.md § performAction note]. `load()` might run during an action, though; this is unknown. Both use the same idempotent login, so a race costs at most one extra `ClientLogin`.

---

## 7. `load()` algorithm

**Revised after review (R10, R11, R16, R17).** The earlier design found new entries with a time cursor (`ot = lastSync − 120 s`). That loses entries for good: FreshRSS gives an entry its id when it is crawled into `_entrytmp`, but the entry only shows up in `_entry` when the whole refresh batch is committed, possibly minutes later, and a new entry has `lastModified = NULL` (`EntryDAO.php` L265–277 `commitNewEntries`; `feedController.php` L714, L945–1012). The load now works by **id-set diff**: each load lists the ids that are currently inside the window, compares them with `state`, and fetches contents only for ids that are new or whose flags changed. No time cursor is kept, so there is no `lastSync`.

### 7.1 Stream selection

Let `stateRead = "user/-/state/com.google/read"` and `stateStarred = "user/-/state/com.google/starred"`. Every stream is passed as the `s=` **query** parameter of `stream/items/ids` (through `params`, which percent-encodes it). `stream/contents/<path>` is **not used** by `load()`, so a label name never has to go into a URL path. This removes both the Apache `%2F` problem and the `explode('/')` problem for labels that contain `/` (R12). `stream/items/ids` reads `s` from `$_GET` and matches it with `str_starts_with('user/-/label/')` + `substr(…, 13)` (`greader.php` L816–817), so any label name works.

| `show` | window stream `W` (`s=`) | extra params for `W` | unread probe `U` | starred probe `S` |
|---|---|---|---|---|
| Unread and Read | `user/-/state/com.google/reading-list`, or `user/-/label/<label>` | none (read and unread) | same `s`, `xt=stateRead` | same `s`, `it=stateStarred` |
| Unread Only | same | `xt=stateRead` | not needed: `W` is the unread set | same `s`, `it=stateStarred` |
| Starred Only | `stateStarred` (the label is ignored, see Q4) | none | `s=stateStarred`, `xt=stateRead` | not needed: `W` is the starred set |

`reading-list` leaves out feeds with "hidden" priority, which is FreshRSS's own semantics. This is documented in the README.

**Both probes use the window's own stream** (review fix). `s=stateStarred` is FreshRSS type `s`, which drops feeds with priority ≤ hidden, while a tag label (`user/-/label/<tag>`, type `t`) has no priority filter (`EntryDAO::sqlListWhere`). A starred, tagged entry from a hidden feed was then in `W` but never in `S`, read as "unstarred" and refetched on every load. `it=stateStarred` maps to `STATE_FAVORITE` on the same stream (`greader.php` `streamContentsFilters`), so `U` and `S` cover exactly the entries `W` covers. A consequence: the ids ≥ `minW` of either probe are a subset of `W` (at most `MAX_ITEMS`), so `IDS_MAX` is now only a defensive bound (e.g. thousands of entries committed between the `W` and probe requests).

### 7.2 Constants

- `PAGE = 50`: ids per `stream/items/contents` POST. Bodies can be up to 500 KB each. A request timeout of about 30 s is assumed (A2).
- `MAX_ITEMS = 500`: the number of newest window ids tracked per load, and the size cap of `state`. Mastodon uses 800 and Tumblr 300.
- `IDS_PAGE = 1000`: `n` for `stream/items/ids`. `IDS_MAX = 5000`: hard stop on paging an id probe.
- `windowStart = nowSec − maxAgeDays×86400`, where `nowSec = Math.floor(Date.now()/1000)`. `maxAge` is at most 30 days, which matches Tapestry's own 30-day retention (A2, R2).
- `windowFloor = String(windowStart) + "000000"`: the smallest decimal id inside the window. Entry ids are µs crawl timestamps.

### 7.3 Persistent sync state (local storage)

- `state`: JSON `{ "<decimalId>": "<flags>:<uriHash>" }`.
  - `flags = (read?1:0) | (starred?2:0)`, or `x` for an id the server no longer returns from `items/contents` (purged, or dropped by an extension's `EntryBeforeDisplay` hook, R24). An `x` entry is never re-requested.
  - `uriHash` is an 8-hex-char FNV-1a hash of the item's normalised `uri` (§8.2). It groups entries that share one link (R18).
  - Size: about 32 chars × 500 ≈ 16 KB, well under the 100 KB cap [API.md § setItem]. Writes over the cap are silently ignored, so `prune` checks the length before writing.
- `configKey`: `show|label|maxAge`. If it changed since the last load, reset `state` and backfill. This is a second guard after `verify()`, and it also handles storage that was wiped.
- `getItem` can return null at any time, because "Clear Cache" may wipe storage [API.md § setItem/getItem]. A null `state` means a full backfill.

### 7.4 Steps

```
async function load():
  cfg = readConfig()                                   // parse variables, normalise URL
  await ensureAuth()                                   // cached token or login()
  state = parse(getItem("state")) || {}; if configKey changed: state = {}
  subs = await loadSubscriptions().catch(() => ({}))   // §7.5, non-fatal

  // 1. Window set: the newest MAX_ITEMS ids in the window, newest first.
  W = await idList({ s: wStream, ...wExtra, ot: windowStart }, limit = MAX_ITEMS)
  W = W.filter(id => cmpDec(id, windowFloor) >= 0)    // drop old entries that only matched ot via lastModified (R14)
  minW = W.length ? last(W) : windowFloor             // smallest id we track
  complete = (W list ended without a continuation) or (its last raw id < windowFloor)
                                                       // else ids below minW are simply beyond the cap
  leftFloor = complete ? windowFloor : minW

  // 2. Probes. Each pages with c until the last id < minW, no continuation, or IDS_MAX (R15, R25).
  U = (show == "Unread Only") ? W : await idProbe({ s: uStream, xt: stateRead, ot: floor(minW/1e6) }, minW)
  S = (show == "Starred Only") ? W : await idProbe({ s: wStream, it: stateStarred, ot: floor(minW/1e6) }, minW)
  // idProbe returns { ids:Set, floor }: floor = the lowest id the probe proves complete down to
  // (minW if it reached below minW, else the last id returned when IDS_MAX stopped it).

  // 3. Decide what to fetch.
  need = new Set()
  for id of W:                                         // in the window now
     if !(id in state): need.add(id); continue         // new entry (catches late commits, R10/R16)
     if state[id] is "x": continue
     f = flagsFrom(id, U, S)                           // null when id < probe floor ("unknown", keep old flag)
     if f != null && f != flagsOf(state[id]): need.add(id)
  for id in state, not in W, id >= leftFloor, not "x": // left the filter (read in Unread Only, unstarred in Starred Only)
     need.add(id)                                      // re-emit with new flags; it stays in the timeline (Q6)
  expand need by uri group: for each id in need, add every other state id with the same uriHash (R18)

  // 4a. Fetch, newest first, in requests of PAGE ids; then the known members of each uri group.
  returned = new Map()
  for chunk of chunks(sortDesc(need), PAGE):
     json = POST /reader/api/0/stream/items/contents  body: chunk.map(i => "i="+i).join("&")  (form content-type)
     add json.items to returned (by decimal id); for id of chunk not in returned: state[id] = "x"
  extras = state ids not yet fetched, not "x", whose uriHash matches a returned item → fetched the same way
  // 4b. Group only after everything is fetched, so members that landed in different requests are
  //     still one item (R18), then deliver newest group first, PAGE items per processResults.
  update state for every returned id (flags + uriHash)
  items = groupByUri(returned).map(group => mapGroup(group, subs, cfg))   // §8.2, §8.9
  for batch of chunks(items, PAGE): processResults(batch)   // several batches [API.md § processResults]

  // 5. Commit
  prune(state, windowFloor, MAX_ITEMS, W)                // W ids are never evicted by the caps (§7.7)
  setItem("state", JSON.stringify(state)); setItem("configKey", key)
  return []
```

Why each part works this way:

- **Late-committed entries are not missed.** Step 3 compares the *current* window id set with `state`. An entry that was committed after the previous load, with an id older than that load, is still in `W` now and is not in `state`, so it is fetched (R10, R16).
- **Capped loads lose nothing inside the cap.** `W` is recomputed on every load. An entry that is not among the newest `MAX_ITEMS` in the window is not shown, by design: the timeline shows at most the newest 500 entries in the window. This is documented in the README (R11, R17). There is no cursor to advance past unseen entries.
- **Short pages cannot hide entries.** `items/ids` continuation depends on the number of ids, not on rendered items, so extension filtering cannot cut the id list short. An id that `items/contents` drops is marked `x` (R24).
- **Old edited entries are excluded.** `ot` matches `id ≥ ot×10⁶ OR lastModified ≥ ot` (`greader.php` L680–688; `EntryDAO.php` L1004–1022). The client-side `windowFloor` filter removes the `lastModified` matches (R14).
- **Content updates are not tracked in v1.** Read and starred changes do not touch `lastModified`, and the id diff does not see content edits. A user who wants the newest content of one article uses the `refresh` action. This is accepted for v1 and documented.
- **Entries leaving at the bottom of the window are seen (review fix).** Reading the oldest unread entries (or unstarring the oldest starred ones) elsewhere moves `minW` up past them. When `W` is complete, the lower bound for "left the filter" is therefore `windowFloor`, not `minW`; only a `W` cut at `MAX_ITEMS` uses `minW`, because below it an id may simply be beyond the cap.
- **Left but still matching.** A fetched `left` id whose flags still match the Show filter was moved or relabelled out of `W` (or its feed became hidden in Starred Only), not read/unstarred: it is removed from `state` and not re-emitted, so it is not refetched on every load.
- **The probes are bounded.** Each probe uses `ot = floor(minW/1e6)` and stops paging once it has passed `minW`. If it hits `IDS_MAX` first, ids below its last returned id are "unknown" and keep their stored flags. They are never flipped to "read" (R15, R25).
- **A steady-state load costs four small requests:** `subscription/list`, `W`, `U`, `S` (one or two in the single-probe modes). Contents are fetched only for new or changed ids.
- **Re-emitting depends on A1.** Steps 3–4 re-emit an item with the same `uri` and `date` when its flags change. The docs only say that results "re-save records Tapestry already has" for compose submit results [API.md L228], and that a same-URI item with a changed date moves to the top [GS L233]. They do not say it for `load()`. This is spike S1 (§11.4), which runs before anything else is built. **Fallback if S1 fails:** load() emits only new ids (step 3's first branch); state from other clients is not synced, and the `refresh` action (which the docs say "replaces the item in place" [API.md § Action Roles › refresh]) is the only way to update one item. If S1 shows that `Item.delete(uri)` followed by a fresh item works, a second fallback is to emit `[Item.delete(uri, olderDate), item]` (R1, R19).
- **Groups are whole even across requests (review fix).** Fetching first and grouping once means two new entries that share a link but fall into different 50-id requests (e.g. on a first load with 60 entries between them) still become one item with every id, merged flags and the older member's date. The cost is holding at most `MAX_ITEMS` raw items in memory before delivery starts; delivery is still split into batches.
- **Errors.** A failure partway through throws, and Tapestry shows it [API.md § load]. Nothing is delivered before every content request has succeeded. `state` is written only at the end, so the next load repeats the work, which is idempotent. A rejected sign-in anywhere in the load (the first ClientLogin, or the re-login after a stale token) also raises the `disable` condition (§10); an auth failure on `subscription/list` stops the load instead of being treated as a missing feed list.
- **No `fetch.conditional`.** The id lists change whenever any entry arrives or changes state, and a 304 saves almost nothing on these small responses.

### 7.5 Subscriptions (feed metadata)

`GET /reader/api/0/subscription/list?output=json` (`output=json` is mandatory; without it the server returns 501). It is fetched once per load and builds:

```
subs["feed/12"] = { title, htmlUrl, iconUrl: fixIcon(iconUrl), folder: categories[0]?.label }
```

`fixIcon(u)`:
- If `u` is relative, resolve it against `webBase + "/"`.
- If the host differs from `webBase`'s host (the admin set `base_url` wrongly), rebuild it as `webBase + "/f.php?h=" + <h param>` (+ `&t=` if present).
- `f.php` is public, so no auth is needed.

Failure is not fatal: items fall back to `origin.title`/`origin.htmlUrl` and have no avatar. The table is not cached in storage, because of the 100 KB cap.

### 7.6 Id helpers

- **`idList(params, limit)`** pages `GET /reader/api/0/stream/items/ids` with `n = IDS_PAGE` and `c`, returning decimal strings (`{itemRefs:[{id}]}`) newest first, and stops at `limit`. Continuation is emitted whenever the page had `n` ids (`greader.php` L866–875).
- **`idProbe(params, minW)`**: the same paging, stopping when the last id is below `minW`, there is no continuation, or `IDS_MAX` ids were read. It returns the id set and its proven floor.
- **`stream/items/contents` needs a form content-type.** The route requires `isset($_POST['i'])` (`greader.php` L1268). PHP fills `$_POST` only for `application/x-www-form-urlencoded`, so the header is set explicitly. Decimal ids are read as decimal because they are all digits with no leading 0 (`greader.php` L886–890).
- **Starred Only and the 30-day limit (R2).** `W` is the starred stream limited to `ot = windowStart`, so only starred entries *crawled* in the last `maxAge` days (at most 30) show. Tapestry does not keep items older than 30 days (Mastodon connector note, `org.joinmastodon/plugin.js` L114–115), and `item.date` is the publish date, which is never moved forward. Starring an old article therefore does not bring it into the timeline. The README says so.

### 7.7 Pruning

- Drop `state` keys below `windowFloor`. Compare zero-padded decimal strings (`id.padStart(20,"0")`) rather than BigInt (§8.1, Q8).
- **Ids of the current window `W` are never evicted by the count caps** (review fix). A `W` id missing from `state` looks new to the next load, so evicting one would refetch and re-emit it on every load. This mattered in Unread Only / Starred Only, where ids that left the filter stay in `state` (Q6) and pushed the oldest `W` ids out, and for more than 200 `x` ids inside the window.
- Then live ids outside `W` fill what is left of `MAX_ITEMS` after the live `W` ids (largest ids kept), and at most 200 `x` keys outside `W` are kept (largest ids). Dropping an id outside `W` is harmless: it is never consulted unless it re-enters `W`, and then it is new or changed anyway.
- If `JSON.stringify(state).length > 90000`, drop the smallest ids (outside `W` first) until it fits. This prevents a silent `setItem` failure [API.md § setItem]. With at most 500 `W` ids at ~33 chars each, `W` alone stays far below the cap.

---

## 8. Mapping a FreshRSS item to a Tapestry `Item` (`mapItem(raw, subs, cfg)`)

Input: one GReader item (FreshRSS research §2, "Item shape"). Output: a 2.0 Item made with `Item.createWithUriDate` and then mutated [API.md § Objects, § Item].

### 8.1 Identifiers

- `longId = raw.id`, e.g. `tag:google.com,2005:reader/item/00064a1b2c3d4e5f`.
- `hex = longId.split("/").pop()`.
- `dec = BigInt("0x" + hex).toString()`. It is larger than 2^53, so BigInt is required. JavaScriptCore supports BigInt (Q8). Fallback: a pure-string hex→decimal routine in shared.js, which avoids the dependency on BigInt entirely and is unit-tested. **Implement the string routine and use it everywhere**; BigInt is used only in tests to cross-check.
- Comparisons for pruning use zero-padded string comparison (`dec.padStart(20,"0")`) instead of BigInt, for the same reason.

### 8.2 `uri`

1. `link = raw.canonical?.[0]?.href || raw.alternate?.[0]?.href`.
2. If `link` is an http(s) URL, strip tracking params: remove `utm_*`, `fbclid`, `gclid` and `mc_eid` keys. Keep every other param and keep the order. This is more careful than `xml.feed`, which drops the whole query string when it sees any utm param (`xml.feed/plugin.js` L221–227).
3. Else, fall back to `longId`. It is unique and stable but cannot be browsed.
4. The `uri` is used to open the item in a browser and must be unique and stable [API.md § Item › uri].
5. **Group by uri, within a load and across loads (R18).** The same link in two feeds must be one Tapestry item, because Tapestry identifies items by `uri`. Every `state` entry stores `uriHash` (§7.3), so when any member of a group is new or changed, `load()` fetches all members (§7.4 step 3) and emits one item from the whole group (`mapGroup`):
   - The **representative** is the member with the smallest id still in `state`. It supplies the date, title, body, author and media, so the date stays stable as newer duplicates arrive.
   - Flags are merged: **starred if any** member is starred, **read only if all** members are read.
   - `metadata.ids` lists every member's long id, comma-separated (§8.9). Actions apply to all of them in one `edit-tag` call with repeated `i=` (§9).

### 8.3 `date`

```
pub = raw.published (seconds, int); crawl = int(raw.crawlTimeMsec)
ms = pub > 0 ? pub*1000 : crawl
if ms > crawl + 10*60*1000: ms = crawl     // clamp future-dated posts so they don't pin to the top
item.date = new Date(ms)
```

- The date must be **stable** across loads, or the item keeps jumping to the top [GS: same URI with a changed date]. `published` only changes if the feed itself changes it.
- The connector never uses the load time as the date.

### 8.4 `title`

- Take `raw.title`, map the fullwidth `＆＜＞` back to `&<>` (`lib_rss.php` `escapeToUnicodeAlternative` L207–222), and decode leftover basic entities (`&amp; &lt; &gt; &quot; &#39; &#NNN;`).
- If the result is empty, leave the title unset [API.md § Objects: don't assign to leave unset].
- Treated as plain text. **Assumption:** the docs only say "The title." [API.md L308–310]. Shipped connectors pass plain strings. Loom check: a title containing `&` or `<` renders correctly.

### 8.5 `body`

1. `html = raw.summary?.content ?? raw.content?.content ?? ""`.
2. Make relative URLs absolute in `src` and `href` attributes, against the article link or `origin.htmlUrl`. Use a regex over `(src|href)="…"`, only for values that do not start with a scheme, `//`, `#`, `data:` or `mailto:`.
3. If `html` contains no `<` (plain text), wrap it: `"<p>" + escape(decodeEntities(html)).replace(/\n{2,}/g,"</p><p>").replace(/\n/g,"<br>") + "</p>"`. `<br>` works only inside a `<p>` in the preview [API.md § HTML Preview Tags].
   FreshRSS/SimplePie entity-encodes plain-text constructs (`htmlspecialchars`), so the text is decoded first; otherwise `&amp;` would show literally.
4. **Allowlist sanitiser** (`sanitizeHtml(html, base)`, review fix; it replaces the earlier regex passes, which a quoted `>`, `/` as an attribute separator, unquoted or entity-encoded `javascript:` and SVG/`object`/`meta` bypassed). The detail view is a full WebKit view [API.md § How Tapestry uses HTML], and content that an extension's `EntryBeforeDisplay` hook rewrites (`greader.php` L610) skips FreshRSS's own sanitising. The sanitiser:
   - tokenises tags the way a browser does (quoted values may contain `>`; `/` separates attributes; an unterminated tag at the end is dropped) and re-serialises every kept tag from allowed attributes only; text keeps its entities, a stray `<` becomes `&lt;`, comments are dropped;
   - keeps the elements of FreshRSS's `SimplePieCustom` allowlist minus SVG, MathML and form elements; drops `script`, `style`, `template`, `svg`, `math`, `object`, `embed`, `applet`, `frame(set)`, `head`, `title` with their content; drops any other tag but keeps its content;
   - keeps per-element attributes from that list plus `class` (FreshRSS's enclosure figures, hidden via `hidden_tag_classes`), `dir`, `lang`, `title`, `hidden`, `role`, `data-*`, `aria-*`; never `on*`, `style`, `srcdoc`, `xlink:href`, `action`, `formaction`, `data`;
   - for URL attributes (`href`, `src`, `poster`, `cite`, `longdesc`) entity-decodes and removes control characters and whitespace before judging the scheme, with or without a base: `http`/`https` always, `mailto`/`ftp` for links, `data:image/…` for images; anything else drops the attribute. Relative (and protocol-relative) URLs are resolved against the base (step 2 happens here).
   **Iframes are kept** when their `src` is `https:` (or `http:`), so embedded videos still play in the detail view (R22). They are **rebuilt** from `src`, `width`, `height`, `title`, `allow`, `loading`, `frameborder`, `allowfullscreen`, always with the connector's own `sandbox="allow-scripts allow-same-origin"` (a feed's `sandbox` is never kept, and `srcdoc` is dropped, since a srcdoc document would inherit the embedding origin). Iframes with another scheme become a link to the src; with no src, or a script/data src, they are removed.
5. Do **not** truncate. The preview shows only 100–200 words anyway, and the detail view needs the full article [API.md § How Tapestry uses HTML]. The server already caps content at 500 KB.
6. If there is no body and no title, still emit the item with `body = "<p>(no content)</p>"`.

The appended `<figure class="enclosure">` block is left in place. It is hidden from the preview through `hidden_tag_classes` (§5.1).

### 8.6 `author` (`Identity`)

```
sub = subs[raw.origin?.streamId]
feedName = unescapeExtended(sub?.title ?? raw.origin?.title ?? "FreshRSS")
author = Identity.createWithName(feedName)
if raw.author: author.username = unescape(raw.author)        // article byline (may be "A; B")
if sub?.iconUrl: author.avatar = sub.iconUrl                  // public f.php favicon
if (sub?.htmlUrl || raw.origin?.htmlUrl): author.uri = that
item.author = author
```

- The feed is the "creator" in the article style, which puts the emphasis on the source and the title [GS].
- `xml.feed` also sets `identity.uri` to the feed URL.
- `unescapeExtended` reverses the extended fullwidth set except `’`, which may be a real apostrophe.
- Identity fields are described in [API.md § Identity].
- **`lookupIcon` is not used**, because it costs a request per feed. `f.php` already gives us the icon.

### 8.7 `annotations`

Annotations are only added when `showStatus == "on"`. Build at most one `Annotation` whose text is the parts joined with `" · "`:

- the folder name (`sub.folder`), if any, and only when `label` is empty. With a label filter the folder is redundant.
- `"Unread"`, if the item is unread and `show == "Unread and Read"`.
- `"★ Starred"`, if starred.
- Annotation `uri` = `sub.htmlUrl`. Annotation `icon` = `sub.iconUrl` when available: it is a public `f.php` favicon URL, and `icon` takes a URL [API.md L440] (R6).

If there are no parts, set no annotations. The same builder (`annotationsFor(meta, cfg)`) runs in `performAction`, so a toggle updates the annotation [API.md § actions.json: any part of the item can be modified].

### 8.8 `attachments`

Enclosure mapping, for `e` in `raw.enclosure ?? []`, up to 4 media items:

`e.href` is **entity-decoded first** (review fix): SimplePie stores enclosure URLs `htmlspecialchars`-escaped (`sanitize(…, CONSTRUCT_IRI)`), and `Entry::toGReader` outputs them without `htmlspecialchars_decode` (unlike `canonical`/`alternate`), so `?a=1&amp;b=2` must become `?a=1&b=2`. Only `http(s)` results are kept, as for thumbnails.

First work out the kind (R23). `kind = e.type` if it is not empty. When `e.type` is empty, infer the kind from the URL with the same regex FreshRSS uses (`Entry::enclosureIsImage`, `Entry.php` L203–204: `/[.](avif|gif|jpe?g|png|svg|webp)([?#]|$)/i` → image), plus `/[.](mp3|m4a|aac|ogg|opus|wav)([?#]|$)/i` → audio and `/[.](mp4|m4v|mov|webm|m3u8)([?#]|$)/i` → video. FreshRSS emits `type: ""` rather than null for some enclosures (`Entry.php` L1313–1314).

| kind | Result |
|---|---|
| starts with `image` | `MediaAttachment.createWithUrl(e.href)`; `mediaType = "image"` unless the path ends in an extension Tapestry recognises [API.md L466–488] |
| starts with `video` | `MediaAttachment`; **always** `mediaType = "video"` |
| starts with `audio` | `MediaAttachment`; **always** `mediaType = "audio"` |
| anything else (e.g. `application/x-shockwave-flash`) | skipped |

- `mediaType` replaces `mimeType`, which is ignored on 2.0 [API.md § Changes › 2.0; § MediaAttachment › mediaType L516–522]. Declaring the kind is harmless and avoids misclassification, which matters for `.m4a`, `.mov`, `.webm`, `.ogg` and URLs with query strings.

**Thumbnails (R21).** FreshRSS keeps feed thumbnails (the `thumbnail` attribute, and `thumbnails` inside enclosures, e.g. YouTube) only as `<img class="enclosure-thumbnail" src="…">` inside `<figure class="enclosure">` in `summary.content` (`Entry.php` L253–263, L289–300). The `enclosure` JSON does not carry them (L1309–1321). Because that figure is hidden from the preview, if no image came from `enclosure[]`, the mapper extracts the `src` of every `img.enclosure-thumbnail` (regex over the HTML, HTML-entity-decoded, made absolute) and adds them as image `MediaAttachment`s, after any audio/video. Fixtures include a YouTube-style entry (flash enclosure + thumbnail) and a thumbnail-only entry.

If any media attachments were made, set `item.attachments = media`. When media attachments are set, Tapestry does **not** pull inline `<img>` tags out of the body [API.md § Item › attachments note]. This is intended: the enclosure is the canonical media.

If there are no enclosures, leave `attachments` **unset**. Tapestry then pulls inline images out of the body and may build a link card from the first link in the first paragraph [API.md § HTML Inline Attachments].

**There is no explicit `LinkAttachment` for the article itself.** The item's `uri` already is the article. A card pointing at the same URL is redundant, and link cards show only in the timeline [API.md § LinkAttachment]. *Optional, behind a code constant and off in v1:* following `xml.feed`, add `LinkAttachment.createWithUrl(link)` when the link's host differs from `origin.htmlUrl`'s host (link blogs) and there is no media. Only the first LinkAttachment is used, and it should not be combined with media [GS].

### 8.9 `metadata` and `actions`

```
read = raw.categories.includes(stateRead); starred = raw.categories.includes(stateStarred)
item.metadata = {
  id: longId,                   // representative's long id
  ids: groupLongIds.join(","),  // every member of the uri group (R18); sent as repeated i= to edit-tag
  read: read ? "1" : "0",       // merged flags; strings only [API.md § Item › metadata]
  starred: starred ? "1" : "0",
  folder: sub?.folder ?? "",
  feedUrl: sub?.htmlUrl ?? ""
}
item.actions.add(starred ? "unstar" : "star")
item.actions.add(read ? "markUnread" : "markRead")
item.actions.add("refresh")
```

- `metadata` holds the identifiers that actions need [API.md § actions.json; § Item › metadata].
- `item.actions` is a `Set` [API.md § Item › actions].
- Unread means the read marker is absent from `categories`. FreshRSS compat mode never emits an "unread" marker (FreshRSS research §2).
- In metadata, `id` stays the long form. In `state`, the key is the decimal id. Converting between them is the job of `hexIdToDecimal`.

`contentWarning` and `shortcodes` are not set.

---

## 9. `performAction(actionId, item, actionValue)`

`item` is the Item for an `items` action. `actionValue` is ignored; it exists only for items made before 2.0, and there are none [API.md § performAction].

```
async function performAction(actionId, item, actionValue):
  cfg = readConfig()
  id = item.metadata?.id
  if !id: throw Error("This item is missing its FreshRSS id; pull to refresh and try again.")
  ids = (item.metadata.ids || id).split(",")
  switch actionId:
    case "star":       await editTag(ids, "a", stateStarred); setStarred(item, true);  break
    case "unstar":     await editTag(ids, "r", stateStarred); setStarred(item, false); break
    case "markRead":   await editTag(ids, "a", stateRead);    setRead(item, true);     break
    case "markUnread": await editTag(ids, "r", stateRead);    setRead(item, false);    break
    case "refresh":    return await refreshItem(item, cfg)
    default: throw Error(`Unknown action "${actionId}"`)
  updateStoredFlags(ids.map(decimal), item.metadata) // keep state in sync so the next load does not refetch needlessly
  item.annotations = annotationsFor(item.metadata, cfg)  (or delete item.annotations when empty → assign [] )
  return item                                       // in-place update [API.md § actions.json example]
```

**`editTag(ids, op, tag)`**, with the exact request:

```
POST {apiBase}/reader/api/0/edit-tag
Authorization: GoogleLogin auth=<auth>
Content-Type: application/x-www-form-urlencoded

i=<enc(longId1)>&i=<enc(longId2)>…&<op>=<encodeURIComponent(tag)>&T=<encodeURIComponent(token)>
```

- Built with `body:` and an explicit content-type header [API.md § fetch › Options: body is sent literally, an explicit header overrides]. `form:` takes a Dictionary and cannot repeat `i`. The server accepts repeated `i=` (`greader.php` `multiplePosts` L84–96, `editTag` L934–1015).
- The server reads `i`, `a` and `r` from the raw body and `T` from `$_POST` (FreshRSS research §4; `greader.php` `multiplePosts`).
- A JSON body or query string would be **silently ignored**, and the server would still answer `OK`.
- Read the reply with `.response()`:
  - `200` with body `OK` → success.
  - `401` → clear `auth` and `actionToken`, log in again, fetch the token again, retry once.
  - Any other response → throw `Error("Couldn't <star/unstar/...> in FreshRSS (HTTP n).")`. The error is shown to the user [API.md § performAction].
- An unknown id still returns `OK` (FreshRSS has no per-item validation). This is acceptable.

**`setStarred(item, v)`** sets `item.metadata.starred = v ? "1" : "0"`, then runs `item.actions.delete(v ? "star" : "unstar")` and `item.actions.add(v ? "unstar" : "star")`. **`setRead`** does the same thing for `markRead`/`markUnread` [API.md § actions.json "connector's responsibility to manage the list of actions"].

- Mutate `item.metadata` and `item.annotations` in place. 2.0 items are plain objects you may "mutate freely in place" [API.md L23], and the shipped Mastodon connector mutates `target.actions` and returns `target` (`_shared/mastodon-shared.js` L771–781). Always use `item.actions.add/delete`, never assign `item.actions` [API.md L2875] (R3).

**`refreshItem(item)`:**

```
POST {apiBase}/reader/api/0/stream/items/contents   body: i=<enc(id1)>&i=<enc(id2)>…  (all ids in metadata.ids; form content-type)
→ json.items
  none     → return [Item.delete(item.uri)]           // purged on server [API.md § Removing an Item]
  some     → mapped = mapGroup(returned, subs?, cfg); update state; return [mapped]
```

- For a `refresh` action, returning the item, or an array containing it, replaces the item in place [API.md § Action Roles › refresh].
- The `uri` and `date` mapping is deterministic, so the refreshed item matches the existing one.
- `subs` for the avatar: fetch `subscription/list` here too; on failure, reuse `item.author`.

The date is never changed in an action, and the action result is not re-sorted (Tapestry research §6.7).

---

## 10. Error handling and edge cases

| Case | Behaviour |
|---|---|
| Missing username or password | `verify` and `load` throw "Enter your FreshRSS username and API password." |
| API disabled (503 `Service Unavailable!`) | Throw "FreshRSS API access is disabled…" with instructions |
| Wrong credentials (401 on ClientLogin) | Throw a friendly message. In `load`, also `raiseCondition("disable", …)` [API.md § raiseCondition], wherever the ClientLogin happens (first sign-in or the re-login after a stale cached token, e.g. after the API password was changed) |
| Token goes stale (password changed, or user part rejected) | 401 or 400 → re-login → retry once → otherwise the rows above/below |
| Account disabled in FreshRSS | ClientLogin succeeds but every call is 401. Message mentions both a wrong API password and a disabled account (§6.3) |
| Server redirects (http→https, canonical host/path) | `verify` detects it and asks for the final address (§6.2). POSTs are never sent to a redirecting URL |
| Proxy strips the `Authorization` header | Every authed call returns 401 even though ClientLogin works. Detect it: if ClientLogin succeeds and the immediate retry is still 401, call `GET {apiBase}/check/compatibility` with the header. If the body contains `FAIL get HTTP Authorization header`, throw "Your web server is removing the Authorization header; see FreshRSS docs (Apache: `CGIPassAuth On`)." |
| Wrong URL / not FreshRSS (404, HTML body, no `Auth=` line) | "No FreshRSS API found at …" |
| Network or TLS failure (plain `Error`) | Let it propagate with the prefix "Couldn't reach FreshRSS: " |
| JSON parse failure | Throw "Unexpected response from FreshRSS (…path)". `state` is not written |
| Label doesn't exist | `verify` throws. In `load`, the label stream returns an empty list; no error |
| Empty or edge `published` (0, or future) | Handled by the date clamp (§8.3) |
| Item without a link | `uri = longId` |
| The same link in multiple feeds | One item per uri group, merged flags, actions applied to every member (§8.2) |
| Entry committed late (id older than the previous load) | Found by the id diff (§7.4) |
| More than `MAX_ITEMS` entries in the window | Only the newest 500 are shown. Documented |
| Entry dropped by an extension hook | Marked `x` in `state`, not re-requested |
| Article content edited on the feed | Not re-synced by `load()` in v1. The `refresh` action fetches the latest |
| Starred Only with an old starred article | Not shown: only entries crawled within the window (≤ 30 days) appear (§7.6) |
| Huge bodies | `PAGE = 50` ids per contents POST. If a chunk times out, retry it once split into chunks of 10; if that fails, the error surfaces and the next load retries |
| Hidden-priority feeds | Not included (FreshRSS reading-list semantics). Documented |
| Storage wiped mid-run | Every function re-reads `getItem`. Null means re-login or backfill |
| Clock skew | Only `windowStart` uses the device clock; a skew of minutes only moves the window edge |
| Item whose state changes during a pending action | The next load's id diff corrects it (if A1 holds) |
| `edit-tag` `OK` but nothing changed | Accepted. The next load's id diff shows the true state (if A1 holds) |
| Plain-HTTP or LAN server | Untested in Tapestry (Q3). The code does not depend on the scheme |

`console.log` is safe to leave in the code; it only shows when debugging is on [API.md § console.log]. **Never log** the password or the auth token. Log only the user name and the endpoint path.

---

## 11. Test strategy

### 11.1 Mock Tapestry runtime (`harness/tapestry-runtime.mjs`)

Node 20+ with no dependencies. Loading:

1. Create a `vm` context.
2. Inject the globals below.
3. Evaluate `org.freshrss/plugin.js` from the actual bundle. `require(name)` reads `org.freshrss/resources/<name>` and evaluates it **in the same context**, returning `true`, which mimics "all globals are exported" [API.md § require].

Globals to provide, faithful to 2.0:

- **Variables:** `site`, `username`, `apiPassword`, `show`, `label`, `maxAge`, `showStatus`, from options or `.env`.
- **Factories:**
  - `Item.createWithUriDate(uri, date)` → `{kind:"item", uri, date, actions:new Set()}`
  - `Item.delete(uri, date)` → an opaque object tagged with a harness-private Symbol, recording `uri` and `date`. The docs define only the call [API.md L359–382], not the shape, so tests assert only that `Item.delete` was called with the expected `uri`. Production code never inspects removal objects (R7).
  - `Identity.createWithName`, `Identity.create(name, username, avatar, uri)`
  - `Annotation.createWithText`
  - `MediaAttachment.createWithUrl` → `{kind:"media", url}`
  - `LinkAttachment.createWithUrl` → `{kind:"link", url}`
- **`fetch(url, opts)` with the full 2.0 semantics** [API.md § fetch]:
  - Validate option names. Throw `TypeError` on an unknown key, on more than one of `body`/`json`/`form`/`multipart`/`base64`, and on a body with GET/HEAD.
  - `params` are appended with percent-encoding. `form` sets the urlencoded content-type, `json` sets the JSON content-type, and an explicit `headers` content-type wins.
  - Return a *pending request* with `.json()`, `.text()`, `.response()` and `.file()` (`file` is unused, so it throws `"not mocked"`). It is also thenable: a bare await resolves to the Response, or throws on non-2xx. Only one underlying request is made, however many readers are used.
  - Non-2xx (not via `.response()`) throws `HTTPError {name:"HTTPError", status, statusText, response, userMessage, message}`.
  - Presets: `fetch.get/post/put/patch/delete/head`, and `fetch.conditional` (returns null on 304).
  - The transport can be swapped: a `FixtureTransport` (in-memory routes) or a `LiveTransport` (Node's global `fetch`).
  - **Strictness hooks:** record every request (method, url, headers, body) for assertions, and **fail if any request goes to a host other than `site`'s host or the f.php icon host**.
- **`processResults(arr)`** appends to `runtime.results` and validates every item:
  - `uri` is a non-empty string and `date` a valid Date.
  - `actions` is a Set of ids that exist in `actions.json`.
  - every `metadata` value is a string.
  - attachments have a `kind`.
  - There is **no** `isComplete` handling.
- **Storage:** `setItem(key, val, synced)`, `getItem(key, synced)` and `clearItems()`, with separate local and synced maps. Enforce the 100,000-char cap per store **by silently ignoring** a write over the cap, and record a warning so tests can assert it never happens. The data can be saved to a JSON file (`--state file.json`) so live runs can test incremental loads.
- **Other functions:**
  - `raiseCondition` records its call.
  - `console.log` writes to stdout when `--debug` is passed.
  - `lookupIcon` → null.
  - `sleep`.
  - `crypto.randomUUID`, `btoa`, `atob`, `TextEncoder`, `TextDecoder` come from Node.
- **Deliberately absent:** `sendRequest`, `sendConditionalRequest`, `processError`, `processVerification`, `actionComplete`. Calling them throws `ReferenceError`, matching 2.0 [API.md § Changes by Version › 2.0].
- **Entry points:** `runtime.verify()`, `runtime.load()` (returns `{returned, delivered: runtime.results}`), and `runtime.performAction(id, item)`. Items are passed through a structured clone before an action, to mimic the bridge: Set and Date are preserved.

### 11.2 Fixture server (contract tests)

`FixtureTransport` acts as a small FreshRSS fake built from JSON fixtures, with **behaviour** rather than static replay:

- An in-memory entry table (id, published, title, content, enclosures, thumbnails, feed, read, starred, lastModified).
- **Delayed commit model (R10, R16):** entries can be added to a pending "tmp" table with ids assigned at crawl time and become visible only when the test calls `commit()`, with their original ids and `lastModified = null`.
- An extension-filter switch that makes `items/contents` and `stream/contents` drop chosen ids.
- Labels with `/`, spaces and non-ASCII names, honoured only on the `s=` query form.
- It implements the server-side semantics in §§7 and 9:
  - `ClientLogin` (only the correct password succeeds), `token`, `user-info`, `tag/list`, `subscription/list` (output=json required, otherwise 501).
  - `stream/contents/*` with `n`, `c`, `ot`, `xt`, `it`, and the continuation rule.
  - `stream/items/ids`, `stream/items/contents` (which needs the urlencoded content-type, otherwise it is a no-op), and `edit-tag` (which needs a valid `T` and a urlencoded body).
- Switches to simulate: API disabled (503), a header-stripping proxy, the token being rotated mid-run, a failed page (`failNext(match, status, times, body)`, including a 200 with a non-JSON body), and a transport failure such as a timeout (`failNetworkNext(match, times)`, the transport throws).
- Seed data from **real** greader responses captured from the user's server once, with titles, content and URLs sanitised. Include hand-made cases:
  - an item with no link;
  - an item with a future published date;
  - fullwidth titles;
  - image, audio and `.m3u8` enclosures;
  - a relative `src`;
  - the same link in two feeds;
  - a plain-text summary;
  - a label with a space and non-ASCII name, and a label containing `/`;
  - a YouTube-style entry (flash enclosure plus `enclosure-thumbnail`) and a thumbnail-only entry;
  - an enclosure with `type: ""` and an image/audio URL; `.m4a`, `.webm` and query-string podcast URLs;
  - a body with an https iframe and one with a `javascript:` iframe;
  - the same link in two feeds with different read/starred states.

Contract tests (`node --test test/contract`):

1. `verify` returns `displayName` and an `accountIdentity`, caches `auth`, and makes no requests other than ClientLogin, user-info and tag/list.
2. The first `load` (Unread and Read) emits both read and unread items within `maxAge`, respects `MAX_ITEMS`, pages the id list with `continuation`, delivers several `processResults` batches (chunks of 50), and sets `state` and `configKey`.
3. The second `load` with no changes makes only `subscription/list` and the id requests (`W`, `U`, `S`), and emits nothing (R14).
4. An item starred or read "in another client" (fixture mutation) → the next `load` re-emits exactly that item with the same `uri` and `date`, and with updated actions, metadata and annotation. (This proves the connector's side only; whether Tapestry applies it is spike S1.)
5. A new entry added → only that entry is emitted.
5a. **Late commit:** load; add an entry to tmp with a crawl id before that load; commit; load again → the entry is emitted (R10, R16).
5b. **Cap:** 600 new entries between loads → the newest 500 are emitted, `state` holds 500, and a later load with no change emits nothing (R11, R17).
5c. **Duplicate link:** two entries with one link, one starred, one read → one item, starred, unread, `metadata.ids` has both. `star`/`markRead` send both ids as repeated `i=` (R18).
5d. **Probe cap:** `idProbe` stops at `IDS_MAX` with `floor` = its last id; candidates below an overflowing `U` or `S` floor keep their stored read *and* starred flags and are not refetched (R15, R25). Since the probes share `W`'s stream they cannot overflow with the real constants, so the load-level test shrinks `IDS_PAGE`/`IDS_MAX` and seeds read/starred flags before the first load.
5e′. **Leaving the filter:** the oldest unread/starred entry leaving the filter is re-emitted then settles; an entry moved/untagged out of the label (Unread Only) or whose feed became hidden (Starred Only) while still matching is forgotten; a starred, tagged entry of a hidden feed under a tag label settles.
5e. **Old edited entry:** an entry older than the window with a fresh `lastModified` is not emitted (R14).
5f. **Extension filter:** an id that `items/contents` drops is marked `x` and is not requested on the next load (R24).
6. `performAction("star")` sends the exact `edit-tag` body, `i=tag%3Agoogle.com%2C2005%3Areader%2Fitem%2F<hex>&a=user%2F-%2Fstate%2Fcom.google%2Fstarred&T=<token>`, with the urlencoded content-type. It returns the item with `unstar` in place of `star`. The same holds for unstar, markRead and markUnread, and the fake's state changes.
7. `refresh` returns `[item]`, or a removal created by `Item.delete(item.uri)` when the entry was purged (asserted on the call, not the shape).
8. Auth: a stale token (401, and 400 for an invalid user part) gives exactly one re-login and a retry. A wrong password gives a thrown error plus `raiseCondition("disable")`. A disabled account gives the "password or disabled account" message. 503 gives the API-disabled message. A header-stripping proxy gives the specific message. A 301 redirect and an http→https redirect make `verify` ask for the final address and send no POST (R20).
9. Unread Only sends `xt` and never shows the "Unread" annotation. Starred Only shows starred entries crawled inside the window; a starred entry older than the window does **not** appear (R2). Unstarring elsewhere re-emits the item as unstarred.
9a. A label containing `/` works: no request path contains the label (R12).
10. A changed label, show or maxAge resets the state.
11. Storage never goes over 100k, even with 5000 seeded entries.
12. Mapping golden tests: for each fixture item, check the mapped Item JSON (uri tracking-strip, date clamp, title unescape, body absolutisation and sanitisation incl. iframes, author, annotation icon, enclosures and thumbnails → media with `mediaType` per §8.8, metadata as strings).

Unit tests (`node --test test/unit`) cover the pure helpers: `normalizeBase`, `hexIdToDecimal` (cross-checked against BigInt over 10k random ids), `cmpDec`, `fnv1a8`, `stripTracking`, `unescapeCompat`, `absolutize`, `sanitizeIframes`, `mediaKind`, `thumbnailsFrom`, `annotationsFor`, `mapGroup` flag merging, `prune`.

### 11.3 Live tests (`npm run live`)

- Load `.env` (FRESHRSS_URL, FRESHRSS_USER, FRESHRSS_API_PASSWORD) with a tiny parser, with no dotenv dependency. If any value is missing, **skip** the suite. `.env` is gitignored, and `.env.example` is committed.
- Use `LiveTransport` with Node's fetch. Storage is persisted to `.harness-state.json`, which is also gitignored.
- **Read-only by default:**
  - `verify`;
  - `load` twice (the second should make only the id requests and emit nothing);
  - print counts (read, unread, starred, with media) and a sample mapped item;
  - assert that every item passes runtime validation.
- **Write tests run only with `LIVE_WRITE=1`:**
  1. pick the newest **unread** item;
  2. `star` → reload it with `stream/items/contents` → assert starred;
  3. `unstar` → assert it is restored;
  4. `markRead` → `markUnread` → assert the original state is restored.

  These always restore the original state in `finally`: every id is restored on its own (retried once) before anything is asserted, so one failed restore cannot skip the other member or hide the test's own failure.
- **Output safety:** every runtime/client call goes through a wrapper that rethrows a new error whose message has the server URL, host, user, password and tokens replaced by placeholders; list checks (violations, validation errors) print counts and scrubbed entries only.
- **Capture mode:** `node harness/run.mjs capture` saves sanitised raw responses into `test/fixtures/live-*` for the contract seed. Only coarse numbers survive: ages in 10-minute steps, publish offsets as whole hours (future/past/at crawl), synthetic enclosure sizes; exact byte lengths and timestamps would fingerprint real articles.
- **Credential safety:** never print the password or token. Redact the `Authorization` header in request logs.

### 11.4 Spikes and in-app acceptance (manual, by the user)

**Spikes run first, before Phase 2 of §12 is built (R1, R4, R19).** They use a throwaway `org.freshrss` bundle with a hard-coded `load()`.

- **S2 (Loom is enough):** `verify()` sends `GET /reader/api/0/user-info` with the manual `Authorization: GoogleLogin auth=…` header. Pass = HTTP 200 with the user name. Fail = 401 → the header is being replaced or stripped; stop and rethink auth (Q2). Also check Q3 (http/LAN/self-signed), and whether `default_service_name_visibility` has any visible effect.
- **S1 (needs the real Tapestry app, not Loom).** Loom's guide covers only Verify, Load and a results list, with no persisted timeline and no actions ('Tapestry Loom - User Guide.md' L40–70), so A1 cannot be checked there. Steps:
  1. Install the spike bundle in Tapestry. Its `load()` emits one fixed item (fixed `uri` and `date`) whose annotation text, metadata and actions come from a value the test can change (for example the `label` input, or a counter in `setItem`).
  2. Pull to refresh twice with different values.
  3. Pass = the same timeline row shows the new annotation/button state, with no duplicate and no jump in position.
  4. Repeat with `[Item.delete(uri, olderDate), freshItem]` to qualify the fallback.
  The result decides §7.4: on pass, build as written; on fail, use the fallback (emit only new ids; state sync only via `refresh` and actions).

**Acceptance in the real app (after implementation):**

1. Open Tapestry Loom, then File › Select Connectors Folder → the repo root, which contains `org.freshrss/`. Press Cmd-R, add a feed, check that verify succeeds and Load lists items. Save the `.tapestry` file with Cmd-S [GS].
2. Install it in Tapestry. For each action (star, unstar, mark read, mark unread, refresh): run it in the app, check the button, annotation and FreshRSS web UI.
3. Star and read an article in the FreshRSS web UI, pull to refresh in Tapestry, and confirm the existing item updates in place, with no duplicate and no jump.
4. Check a YouTube-style item shows its thumbnail in the timeline and the embed in the detail view.

## 12. Implementation order (suggested split for implementers)

0. **Spikes S2 and S1 (§11.4).** Their outcome fixes the auth approach and the §7.4 re-emit design.
1. `resources/freshrss-shared.js`: pure helpers plus the API client (`login`, `apiFetch`, `actionToken`, `editTag`, `idList`, `idProbe`, `contentsByIds`, `loadSubscriptions`) and the mapping (`mapItem`, `mapGroup`, `annotationsFor`, the flag helpers).
2. `plugin.js`: `verify`, `load` (id diff, §7.4), `performAction`. Keep it thin and use `require('freshrss-shared.js')` with a `=== false` guard [API.md § require].
3. The JSON bundle files and the README, exactly as in §5.
4. The harness, the fixture fake and the unit/contract tests.
5. The live test and capture tool, then run them against the user's server.
6. Developer README: Loom install steps and the `.env` setup.

The two parts (bundle and harness) can be built in parallel once the shared function signatures in step 1 are fixed.

---

## 13. Open questions and assumptions

**Need the user's decision:**

| # | Question | Default taken |
|---|---|---|
| Q1 | Is `org.freshrss` acceptable as the id, given that it is the FreshRSS project's domain and this is not an official connector? | Use it, with a disclaimer in the README. Switch to `com.github.<user>.freshrss` if the user prefers |
| Q3 | Does the user's server use https on 443 with a public certificate, or http/LAN/self-signed? Tapestry's support for the latter is undocumented. | Code does not depend on the scheme; checked in spike S2 |
| Q4 | In Starred Only mode, should the Category/Label filter also apply? | Ignored in v1, documented |
| Q5 | Icons for read state (`circle`/`circle.fill`, `envelope.open`/`envelope.badge`, or `tapestry.mark`/`.fill`). Should read/unread be `secondary` (overflow)? | Primary, `circle`/`circle.fill` |
| Q6 | Should items that leave the filter (read in Unread Only, unstarred in Starred Only, purged) be removed with `Item.delete`? | v1 updates them in place and never deletes from `load()`. `refresh` deletes purged items |
| Q12 | Should the item cap (500, newest in the window) be user-configurable? | No; constant, tunable after live testing |
| Q14 | Is it acceptable that `load()` does not pick up edits to article content in v1 (only the `refresh` action does)? | Yes |
| Q15 | Is it acceptable that Starred Only shows only articles crawled within the Look Back window (≤ 30 days), so starring an old article does not add it? Tapestry itself drops items older than 30 days. | Yes, documented |
| Q16 | If spike S1 fails (Tapestry ignores re-emits from `load()`), is "no sync of read/star changes made in other clients; use Refresh per item" acceptable for v1? | Yes, as the fallback |

**Technical, resolved by spikes or implementation:**

| # | Question / assumption | Default taken |
|---|---|---|
| Q2 | Does Tapestry send our manual `Authorization: GoogleLogin auth=…` header unchanged when no credentials are configured? [API.md L1205, L1220, L2092–2096] suggest yes. | Spike S2: 200 from `user-info` |
| Q7 | How do we produce a `.tapestry` file outside Loom? The format is undocumented. | Loom Cmd-S is the source of truth. `scripts/build-tapestry.mjs` is optional |
| Q8 | JavaScriptCore features: BigInt, optional chaining, `replaceAll`. | No BigInt in production code (string hex→decimal). `?.`/`??` are fine; shipped connectors use them |
| Q9 | Does Tapestry call `load()` concurrently with `performAction()`? | Possibly. State writes are idempotent and last-write-wins |
| Q11 | Mark read automatically on open? Tapestry has no "item opened" hook. | Not possible. Manual `markRead` only |
| A1 | **Assumption, unverified:** re-emitting a known `uri` with the same `date` from `load()` updates the existing record (actions, metadata, annotations). The docs state "results only re-save records Tapestry already has" only for compose submit results [API.md L228]; [GS L233] only says a changed date moves the item to the top. | Spike S1 first; fallback in §7.4 |
| A2 | The request timeout is about 30 s (Tumblr comment), and Tapestry keeps about 3000 items for 30 days (`org.joinmastodon/plugin.js` L114–115). Not in the official docs. | |
| A3 | In compat mode, `stream/items/contents` returns the same item shape as `stream/contents` (same `entriesToArray`). | Covered by live capture |
| A4 | `default_service_name_visibility: "hidden"` works, although undocumented (copied from `xml.feed`, `org.jsonfeed`). | Harmless if ignored |

Closed: **Q10** (in-place mutation is fine: [API.md L23], `mastodon-shared.js` L771–781). **Q13** (moot: `load()` no longer relies on `ot` matching `lastModified`; the client filters by `windowFloor`).

---

## 14. Review log

Adversarial review, round 1. Every finding was checked against `ref/Tapestry` and `ref/FreshRSS`.

| # | Lens | Sev. | Finding | Verdict | Reason / change |
|---|---|---|---|---|---|
| R1 | tapestry-api | major | A1 (load() re-emit updates in place) undocumented; citation wrong | **Accepted** | API.md L228 is in "Editing an existing post" about submit results; "Removing an Item" (L359–382) says nothing about re-saving. Citation fixed; A1 marked unverified; spike S1 runs first; fallback written in §7.4 |
| R2 | tapestry-api | major | Starred Only promised old starred items; Tapestry drops >30-day items | **Accepted** | Mastodon note L114–115 confirmed. Starred `W` now uses `ot = windowStart` (≤ 30 days); test 9 changed; README note; Q15 |
| R3 | tapestry-api | minor | Q10 is answered by the docs | **Accepted** | API.md L23 and mastodon-shared.js L771–781 confirmed. Q10 closed; §9 mutates in place, `actions.add/delete` only |
| R4 | tapestry-api | minor | Bluesky citation for Q2 is irrelevant | **Accepted** | bluesky header is cross-host with JWT creds. Replaced with API.md L1205/L1220/L2092–2096; spike S2 checks `user-info` returns 200 |
| R5 | tapestry-api | minor | Identity `username` set to email | **Accepted** | API.md L408–410: handle. Now `Identity.create(userName, userName, icon, webBase+"/")` |
| R6 | tapestry-api | minor | Annotation icon could use `sub.iconUrl` | **Accepted** | API.md L440: icon is a URL. Set when available |
| R7 | tapestry-api | minor | Harness invents removal shape | **Accepted** | Docs define only `Item.delete(uri[, date])`. Harness returns an opaque tagged object; tests assert on the call |
| R8 | tapestry-api | minor | Several citations point to the wrong text | **Accepted** | `site` guarantee → GS L155; title plain-text marked as an assumption (API.md L308–310 says only "The title."); `form` note rewritten (Dictionary, so no repeated keys) |
| R9 | tapestry-api | minor | Consider `default_service_name_visibility: "hidden"` | **Accepted** | Found in `xml.feed` and `org.jsonfeed` configs; not in API.md. Added, flagged undocumented (A4), checked in S2 |
| R10 | freshrss-api | major | `ot = lastSync − 120 s` misses late-committed entries | **Accepted** | Confirmed: `commitNewEntries` (EntryDAO L265–277) copies tmp ids and leaves `lastModified` NULL; commit happens after the batch. Load redesigned as id-set diff (§7); `lastSync`/OVERLAP removed; delayed-commit fixture + test 5a |
| R11 | freshrss-api | major | `lastSync` advances past capped entries | **Accepted** | Confirmed in old §7.4. Moot with the id diff: no cursor; `W` recomputed each load; newest-500 cap documented; test 5b |
| R12 | freshrss-api | minor | Labels with `/` break the path route | **Accepted** | Confirmed (path regex/`explode`, Apache `%2F`). `load()` no longer uses `stream/contents/<path>`; labels go only through `s=` on `items/ids` (L816–817); test 9a |
| R13 | freshrss-api | minor | Stale auth can give 400; disabled user gives 401 after good login | **Accepted** | greader.php L186–206 confirmed. apiFetch re-logs in on 400 too; message covers disabled accounts |
| R14 | freshrss-api | minor | `ot` also matches old edited entries; test 3 wrong | **Accepted** | EntryDAO L1004–1022 confirmed (and `ot` applies to `items/ids` too). Client-side `windowFloor` filter; no per-load re-emits now; test 3 rewritten; test 5e |
| R15 | freshrss-api | minor | Unread set capped at 5000 → false "read" | **Accepted** | Probes bounded by `ot = floor(minW/1e6)` and stop below `minW`; ids below a capped probe's floor are "unknown", flags kept; test 5d |
| R16 | product-edge | blocker | Same as R10 | **Accepted** | Same fix as R10 |
| R17 | product-edge | major | Same as R11 | **Accepted** | Same fix as R11; README documents the cap |
| R18 | product-edge | major | uri dedupe breaks state/actions across duplicate entries | **Accepted** | Real: old plan deduped by id only and stored one id. Now `state` keeps a `uriHash`; groups are fetched and emitted together with merged flags; `metadata.ids`; repeated `i=` in edit-tag (multiplePosts L84–96); test 5c |
| R19 | product-edge | major | Tests never check A1 | **Accepted** | Loom guide confirmed to lack a persisted timeline/actions. Spike S1 in the real app plus acceptance steps (§11.4) |
| R20 | product-edge | major | Redirects turn POST into GET; misleading 400 | **Accepted** (simplified) | ClientLogin fall-through to 400 confirmed (L1166–1176, L1374). `verify` GETs `apiBase` first and asks the user to enter the final address if `response.url` differs, rather than silently rebasing (rebasing cannot change `site`). 400 message reworded |
| R21 | product-edge | major | Thumbnails only in hidden `enclosure-thumbnail` HTML | **Accepted** | Entry.php L253–263, L289–300, L1309–1321 confirmed. Mapper extracts `img.enclosure-thumbnail` when `enclosure[]` gave no image; fixtures added |
| R22 | product-edge | minor | Iframe stripping removes embeds | **Accepted** | SimplePieCustom L134, L237–241 confirmed. Keep http(s) iframes with a forced `sandbox`; others become a link |
| R23 | product-edge | minor | Empty enclosure `type`; fragile `mediaType` | **Accepted** | Entry.php L1313–1314 confirmed. Kind inferred from URL when type empty; `mediaType` always set for audio/video and for images without a recognised extension |
| R24 | product-edge | minor | Short pages end paging early | **Accepted** (resolved by redesign) | entriesToArray L612–621 and the continuation rule confirmed. `load()` pages `items/ids`, whose continuation counts ids; ids dropped by `items/contents` are marked `x`; test 5f |
| R25 | product-edge | minor | Same as R15 | **Accepted** | Same fix as R15 |

No finding was rejected.

---

## 15. User decisions (2026-12-04) — these OVERRIDE anything above

- **Connector id: `me.matias.freshrss`** (not `org.freshrss`). Bundle folder is `me.matias.freshrss/`, shared helper file stays `resources/freshrss-shared.js`. Replace every `org.freshrss` reference (paths, build script, docs, `.tapestry` output name). README states it is an unofficial, community connector.
- **Language: plain JavaScript, type-checked.** Every JS file starts with `// @ts-check` and uses JSDoc types. Add `types/tapestry.d.ts` (ambient declarations of Tapestry globals used: Item, Identity, Annotation, MediaAttachment, LinkAttachment, fetch/sendRequest, processResults, processError, setItem/getItem, require, variables like site/username, etc., matching API.md) and `types/greader.d.ts` (FreshRSS GReader response shapes). Add `tsconfig.json` (checkJs, noEmit, strict where practical, target ES2022, lib without DOM, include the bundle + harness + tests) and `npm run typecheck` = `tsc --noEmit`. `typescript` is the only devDependency. No build/transpile step: Tapestry runs the files exactly as written.
- **Q3 resolved:** the user's server is https on a public hostname with a valid certificate, serving `/api/greader.php` at the base URL with no redirect.
- **Q6:** keep items that leave the filter and update their state in place (the default).
- **Q16 / spike S1:** the user has the real Tapestry app and will side-load the build to confirm in-place updates. Implement the full sync design; keep per-item Refresh as the fallback.
- All other defaults in §13 stand.
- **Label input (found in Loom):** Tapestry rejects an empty text input, so `label` defaults to `"All"`; `readConfig` treats `All`, `*` or blank (case-insensitive) as no filter. A real category literally named "All" cannot be selected.
- **Layout (found in Loom):** `item_style` is now `"post"`. In article style the large avatar is always the feed icon (GettingStarted.md, "Stylish Items" diagram), so it can't show each publication's favicon; post style uses `item.author.avatar` (the feed's favicon) with `item.author.name` (publication) and `username` (byline). Feed `displayName` is now just the username (or the label when filtered), since the service name "FreshRSS" is already shown above it.
- **Annotation icon removed (found in Loom):** FreshRSS categories have no image, and in post style the feed favicon is already the avatar, so the folder/status annotation is text-only.
