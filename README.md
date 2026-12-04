# FreshRSS connector for Tapestry

An unofficial, community-built [Tapestry](https://usetapestry.com) connector that shows the
articles from a self-hosted [FreshRSS](https://freshrss.org) server in your Tapestry timeline. You
can star, unstar, and mark articles read or unread, and those changes are saved back to FreshRSS.
It uses FreshRSS's Google Reader API. It is not affiliated with the FreshRSS project or The
Iconfactory.

This README is for developers. The text users see in the app is
[`me.matias.freshrss/README.md`](me.matias.freshrss/README.md). The design is in
[`docs/PLAN.md`](docs/PLAN.md); where its §15 conflicts with earlier sections, §15 wins.

## Layout

```
me.matias.freshrss/          the connector bundle, exactly as Tapestry runs it (folder name == id)
  plugin-config.json, ui-config.json, actions.json, README.md
  plugin.js                  verify(), load(), performAction()
  resources/freshrss-shared.js   helpers, API client and mapping, loaded with require()
types/                       ambient .d.ts for Tapestry globals and GReader responses (type-checking only)
harness/                     mock Tapestry runtime, fake FreshRSS server, CLI
test/unit, test/contract     run by `npm test`
test/live                    run by `npm run live` against your server (.env)
test/fixtures/               synthetic seed data for the fake server
scripts/build-tapestry.mjs   packs the bundle into dist/me.matias.freshrss.tapestry
```

The bundle is plain JavaScript with `// @ts-check` and JSDoc types. There is no build or
transpile step: Tapestry runs the files exactly as they are written. They run in
JavaScriptCore with Tapestry's globals only, so they can't use Node APIs, `URL`, `setTimeout`
or `BigInt`.

## Setup

You need Node 22 or later. `typescript` is the only dependency:

```sh
npm install
```

To run the live tests or try the connector against your own server, copy `.env.example` to `.env`
and fill it in:

```sh
FRESHRSS_URL=https://rss.example.com      # the address you open FreshRSS at
FRESHRSS_USER=your-user-name
FRESHRSS_API_PASSWORD=...                 # FreshRSS › Profile › API management, not your login password
```

`.env` is gitignored. In FreshRSS, an administrator must enable *Allow API access*
(Administration › Authentication).

## Running it in Tapestry Loom

[Tapestry Loom](https://apps.apple.com/app/tapestry-loom/id6578414736) is Iconfactory's Mac app for
developing connectors. It runs them with the same engine as the iOS app.

1. Choose **File › Select Plugins Folder…** and select **this repository's root folder**, the one
   that contains `me.matias.freshrss/`. Newer builds of Loom call this *Select Connectors Folder…*
   (Cmd-F). Loom lists every subfolder whose name matches its `plugin-config.json` id.
2. Choose **FreshRSS** in the *Source* menu.
3. Click **Set Variables…** and enter:
   - **site**: your FreshRSS address, for example `https://rss.example.com` or
     `https://example.com/freshrss`. The full API address ending in `/api/greader.php` also works.
   - **Username** and **API Password**: the same values as in `.env`.
   - Optionally **Show**, **Category or Label**, **Look Back** and **Show Unread/Starred Labels**.
4. Click **Reload Plugins** (the ↻ button) whenever you change variables, `plugin.js`, the
   resources or the JSON files. After a `git pull`, use **File › Reload Plugins Folder**.
5. Click **Verify**, then **Load**. The results list shows each item's date, uri, content and
   attachment count.
6. **File › Save Plugin…** (Cmd-S, called *Save Connector* in newer builds) writes a `.tapestry`
   file. On the iPhone, open Tapestry › Settings › Connectors › Add a Connector and pick that file.

Loom has no persisted timeline and no action buttons. Check actions (star, mark read, refresh) and
in-place updates in the Tapestry app itself; there is a checklist at the end of this README.

## Tests

| Command | What it runs |
|---|---|
| `npm test` | Unit and contract tests. Offline and fast (well under a second). |
| `npm run typecheck` | `tsc --noEmit` over the bundle, `types/`, the harness, the tests and the scripts |
| `npm run live` | Read-only tests against the server in `.env`. Skipped when `.env` is missing |
| `LIVE_WRITE=1 npm run live` | Also runs the write test, which restores what it changes |
| `npm run build` | Writes `dist/me.matias.freshrss.tapestry` |

- **Unit tests** (`test/unit`) cover the pure helpers in `freshrss-shared.js`: URL normalisation,
  hex→decimal ids (checked against BigInt), FNV hashing, tracking-parameter stripping, HTML
  cleanup, media kinds, annotations, group flag merging and state pruning. They also run static
  JavaScriptCore checks on the bundle (no BigInt, no Node or browser globals, strict JSON,
  `// @ts-check`), self-tests of the mock runtime, and a privacy check that your server's host and
  password appear in no repository file.
- **Contract tests** (`test/contract`) load the real bundle into the mock runtime and point it at
  the fake FreshRSS server. They cover the scenarios in PLAN §11.2:
  - verify, auth retries, the disabled-account, API-disabled and stripping-proxy errors, and
    redirects;
  - the id-set diff: first load, steady state, changes made in another client, late-committed
    entries, the 500-item cap, entries filtered out by an extension, configuration changes and the
    storage cap;
  - duplicate links across feeds and bounded probes;
  - the exact `edit-tag` request bodies, refresh and removal;
  - the Show modes, and labels containing `/`, spaces or non-ASCII characters;
  - golden checks on every hand-made fixture case.
- **Live tests** (`test/live`) run verify, two loads (the second should make only the id
  requests), and one read-only refresh. With `LIVE_WRITE=1` they also pick the newest unread,
  unstarred item, and star, unstar, mark read and mark unread it through the connector. They
  check each step with an independent GReader client, and in `finally` they restore the original
  flags. The write test touches one item, or two ids when that item is a duplicate group. Live
  tests print only counts and shapes, never titles, URLs or tokens.

## The harness

`harness/tapestry-runtime.mjs` loads `me.matias.freshrss/plugin.js` into a `node:vm` context the
way Tapestry loads it. `require()` evaluates `resources/*.js` in the same context, and the
connector gets the 2.0 globals from `Documentation/API.md`:

- `Item`, `Identity`, `Annotation`, `MediaAttachment` and `LinkAttachment`, created in the
  bundle's own realm. `Item.delete()` returns an opaque, recorded removal.
- `fetch` with the presets, `params`/`form`/`json`/`body`, `.json()`/`.text()`/`.response()`,
  `HTTPError`, `TypeError` for bad options, and `fetch.conditional`.
- `processResults`, which checks every item against the object model and `actions.json`.
- `setItem`/`getItem`/`clearItems`, with a local and a synced store and the 100,000-character cap
  (a write over the cap is silently ignored, as in Tapestry).
- `raiseCondition`, `console.log`, `sleep`, `crypto.randomUUID`, `TextEncoder` and `btoa`.

The 2.0 context leaves out `sendRequest`, `processError` and the other pre-2.0 functions, plus
Node and browser globals and `BigInt`. A connector that targets an older `minimum_app_version`
gets the legacy functions instead of `fetch`.

The runtime also checks the connector's behaviour:

- It refuses requests to any host other than the server's.
- It flags any `console.log` line that contains the API password or a token.
- It passes each item to `performAction` as a structured clone, the way the app's bridge does.

`harness/fake-freshrss.mjs` is a behavioural fake of `p/api/greader.php`, not a replay. It
implements:

- ClientLogin, the token and user-info endpoints, and tag and subscription lists;
- `stream/items/ids` with `n`/`c`/`ot`/`xt`/`it` and FreshRSS's continuation rule;
- `stream/items/contents`, which requires a form content-type;
- `edit-tag`, including repeated `i=`;
- feed priorities, the `ot`-or-`lastModified` quirk, delayed commits, extension filtering,
  redirects and injected failures.

The CLI runs the same runtime by hand:

```sh
node harness/run.mjs verify                       # against the fake server (test/fixtures/standard.json)
node harness/run.mjs load --requests --limit 5
node harness/run.mjs load --var "show=Unread Only" --var label=Tech
node harness/run.mjs action star --index 0
node harness/run.mjs load --live                  # your server from .env
node harness/run.mjs load --live --state node_modules/.cache/freshrss-harness/state.json   # run twice: incremental
LIVE_WRITE=1 node harness/run.mjs action markRead --live --index 0                         # changes your data
node harness/run.mjs capture --live               # writes test/fixtures/live-seed.json (synthetic)
```

- `--debug` prints the connector's `console.log` output, with secrets redacted.
- `--json` prints the full items.
- `--state` keeps Tapestry storage between runs. That file contains the cached auth token, so keep
  it under `node_modules/.cache/` or somewhere else that is gitignored.

`capture` reads your server and writes a fully synthetic seed with the same shape: feed priorities,
read/starred flags, relative times, enclosure MIME types and extensions, and counts of images,
iframes and thumbnails. Every name, title, link and host is replaced. If any real string survives,
the command refuses to write. Use it with `--fixture` to reproduce your server's mix offline.

## Building a `.tapestry` file

```sh
npm run build            # validates the bundle, then writes dist/me.matias.freshrss.tapestry
node scripts/build-tapestry.mjs --check   # validate only
```

The `.tapestry` format is not documented. The script writes a ZIP archive that contains the
`me.matias.freshrss/` folder, with symbolic links resolved and stray files rejected. This is a best
guess at what Loom produces. **Loom's Save Plugin… (Cmd-S) is the reference.** If Tapestry rejects
the built file, save the connector from Loom instead. `dist/` is gitignored.

## In-app acceptance checklist

Use the real Tapestry app. Loom can't check these.

1. Add a FreshRSS feed. Check that verify succeeds and that articles appear.
2. Run star, unstar, mark read, mark unread and refresh on an article. For each one, check that the
   button and the status label change, and that FreshRSS's web UI shows the change.
3. Star an article and mark one read in FreshRSS's web UI. Pull to refresh in Tapestry. The
   existing rows should update in place, with no duplicates and no jumps (PLAN A1 / spike S1).
4. Check that a YouTube-style article shows its thumbnail in the timeline and plays the embedded
   video in the detail view.

## Credential safety

- Never commit `.env`, a `--state` file or anything under `dist/`.
- The connector never logs the password or the auth token. The runtime and the contract tests
  check this.
- The fixtures are synthetic and use only `*.example.test` hosts. `test/unit/privacy.test.mjs`
  fails if your real host or password shows up in the repository, or if your user name shows up
  in a fixture.

## CI and releases

`.github/workflows/build.yml` type-checks, tests and builds on every push to `main` and on pull requests, and uploads the connector (`.tapestry` plus the same file as `.zip`) as a workflow artifact.

To publish a release, bump `version` in `me.matias.freshrss/plugin-config.json`, then tag and push:

```sh
git tag v2 && git push origin v2
```

The tag build attaches both files to a GitHub release.
