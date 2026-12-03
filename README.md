# html-artifact-publisher

A Cloudflare Worker that publishes HTML pages as private, versioned links. Every artifact is a [Fossil](https://fossil-scm.org) repository held by its own SQLite-backed Durable Object: each publish or update is a check-in, a page can have several files, pages can save their own edits and data, and the whole artifact can be cloned with `fossil clone`.

```
you run  →  publish-html.mjs page.html  →  https://<host>/v/<id>#<readToken>      share this
                                           https://<host>/v/<id>#<writeToken>     keep this: it can update
                                           https://editor:<writeToken>@<host>/r/<id>   fossil clone
```

The design, the spike that proved it and the alternatives that were set aside are written up in [the design document](https://claude.ai/artifact/Bf1cJt7wSt7iV9QAn2mst1).

## Run your own

Everything runs on your own Cloudflare account: a Worker, Durable Objects, R2 and Email Service, with no other service required. It costs Cloudflare's Workers Paid plan, **$5 a month**, which covers most personal and team use. **[docs/self-hosting.md](docs/self-hosting.md)** takes you, or an agent working for you, from a fresh clone to a working publisher: costs with examples, the credentials to create, deploying, checking it works, a custom domain, automatic deploys, and pointing your agents at it. Agents can load the `self-host-publisher` skill, which follows the same guide.

## Architecture

```mermaid
flowchart LR
    cli["publish-html.mjs"]
    fossilc["fossil clone / push"]
    browser["Viewer\n(sandboxed iframe)"]
    worker["Worker\nroutes + access"]
    registry["Registry DO\nids, slugs, titles"]
    repo["Repo DO, one per artifact\ngo-libfossil (wasm) + SQLite"]
    sink["wake sink\nwebhook, notify, nats\n(optional)"]

    cli -- "HTTP API" --> worker
    fossilc -- "POST /r/:id" --> worker
    browser -- "GET /v/:id, API" --> worker
    worker --> registry
    worker --> repo
    worker -- "X-Wake, comments" --> sink
```

**The Repo object** holds one Fossil repository in its own SQLite database: Fossil's real tables (`blob`, `event`, `mlink`, `leaf` and the rest), plus one row naming the artifact and the hashes of its two tokens. [go-libfossil](https://github.com/danmestas/go-libfossil), compiled to WebAssembly with TinyGo (`fossil/`, about 1.0 MB gzipped), runs inside the object and reaches that database through `dosql`, a small `database/sql` driver over the object's synchronous `ctx.storage.sql`. Each request is one call into go-libfossil inside one SQLite transaction, so it either completes or leaves nothing behind.

**The Registry object** maps ids and slugs to artifacts and lists them for the owner. It holds no content.

**The Worker** routes requests and serves the viewer. It never parses Fossil itself.

**The viewer** (`public/viewer.html`, `viewer.js`) loads the chosen check-in through the API and renders it inside a sandboxed iframe with a per-response CSP nonce. It has a History panel, notices when a newer version is published, and gives the page the `window.artifact` API below. The access token never enters the iframe.

**Comments** open over the page without resizing it. The bar's pin button toggles placement mode: click a location to open a new-comment bubble there, or click an existing numbered pin to open its thread and reply card beside that pin. Placement stays on until switched off or canceled, including after posting or opening a thread. The separate discussion button opens the full thread index and general-comment composer as an overlay. Every valid link holder sees the threads, open ones first and resolved ones collapsed. Read-link holders can save an optional guest name/private email and post text-only comments and replies; no account or email is required. Their authors are marked as guests, and private email never appears in threads. Comment and edit links additionally allow Resolve or Reopen and attachments. Owners can review guest participants, block their current browser identity, and approve named access only after that guest independently signs in and claims their browser identity. See [guest discussion](docs/accounts-api.md#guest-discussion) for the identity and rollout boundaries. A placed comment stores a `hap-point:` location relative to the clicked element; text selections remain available as element-id or quoted-text anchors. The page draws a numbered pin at each anchor it finds (the id first, else the quote, whitespace ignored) and the pin opens its thread; an anchor the version shown no longer has leaves its thread marked "Not found in this version", with no pin. A reply naming a check-in as `@<hash>` links that version. The page is told only each pin's anchor, number and whether it is resolved: no ticket text and no token.

### Reviewing discussions

The discussion index puts comments before identity settings. A compact **Commenting as … → Change** control exposes the optional guest profile or a deliberately selected verified account identity; selecting an identity never increases content or moderation access. General comments use the same compact composition flow as pinned comments, and the document never resizes when either opens.

Threads have stable references: replies, sorting, resolution and loading older discussions do not renumber them. **Copy thread link** targets the discussion and selected version without copying an edit or comment credential. When no read capability is available, the copied link requires named account access rather than pretending to grant anonymous access. Search and Open/Resolved/Mine/Unread/Following filters, activity ordering and explicit older-discussion retrieval help navigate larger reviews. **Page order · loaded discussions** uses actual rendered pin positions for the discussions already loaded, with general/unplaced comments last; loading more discussions adds them to that ordering. It does not pretend to sort unseen threads by their current page positions.

Unsent new comments, replies and corrections can be recovered after a reload in the same tab for up to 24 hours. Recovery is scoped to artifact, version, thread and comment identity, with explicit **Restore / Discard** controls. Posting or discarding removes the saved draft. Recovery is not cross-device synchronization; blocked or exhausted browser storage retains live text only and does not promise reload recovery. Draft storage never contains access credentials or private guest email. Changing identity must not expose another identity's recoverable draft.

Discussion history expansion is bounded per page. The engine's existing `TicketList` still enumerates full ticket metadata; this inherited metadata cost is not a new bounded-index claim. Large histories fail explicitly rather than returning an apparently complete, shortened conversation. If normal results precede an oversized history, they are returned with a cursor before that history. Otherwise `413 discussion_too_large` identifies the thread (`ticketUuid`, stable `ref`) and supplies a query/identity-bound `resumeCursor`; the viewer may continue past it only after the user explicitly chooses, retaining a warning. Direct thread lookup has no skip cursor. Search traversal may return an empty page with a continuation cursor; the viewer must keep older-result navigation available in that case.

Unread markers and following are personal in-app review state, not shared read receipts. Followed threads appear in the private Following view; following is not email opt-in. A saved discussion is not a delivery acknowledgement or an agent request. Offline/stale data and rate-limit retry timing are shown explicitly; retry never automatically reposts a comment. No outbound notification email is sent by these controls.

**Edit my message** is available only where the server can prove that the current identity authored the original message. Corrections preserve the original Fossil change and visible edit history; they cannot rewrite another person's message, its author, anchor, status or permissions. Legacy/imported messages without trusted authorship remain readable but cannot be claimed through a matching display name or shared capability link. Hard deletion of message history is not offered.

**Attached responder.** Whoever answers comments says so by setting an unversioned file, `attached.json`, in the artifact's repository: `{"responder": "local session", "since": "2026-10-26T12:00:00Z", "contact": "dan@example.com"}`. From a clone: `fossil uv add attached.json -R clone.fossil && fossil uv sync <cloneUrl> -R clone.fossil`; `fossil uv rm attached.json` and a sync clears it. It never makes a check-in. The thread panel then says "A responder is attached" and its name; with no file it says "Comments are recorded; nothing is listening right now". Every link holder sees it, the read link included, because it is state about the artifact. Only an edit link can push it. The file is untrusted, so `GET /api/artifacts/:id` returns `attached` as `{responder, since, contact}` only when the file is JSON of at most 4096 bytes whose `responder` is one line of 1 to 100 characters; `since` must be an ISO 8601 time with a zone and `contact` one line of up to 200 characters, and either is `null` otherwise. Anything else, and no file, is `attached: null`. The viewer shows the fields as text, never as markup or a link.

**Responder status.** While it works, the responder says what it is doing about a thread with `PUT /api/artifacts/:id/responder-status` and an edit link (or a write-capable account): `{"change": "<10 to 64 hex digits of a ticket change's hash>", "state": "delivered" | "seen" | "working" | "done" | "failed", "step"?: "<one line, 1 to 80 characters>"}`, no other keys. The prefix is matched against the changes of the newest 200 threads: one thread → `200 {"ticketUuid"}`, none → `404 {"error": "no such change"}`, more than one → `409`. Read and comment links get `403`. The status is kept in the unversioned file `responder-status.json`, `{"threads": {"<ticketUuid>": {"change": "<full hash>", "state", "step"?, "since", "updated"}}}`: `since` stays while the change is the same and restarts for another, `updated` is the time of every write, `done` removes the thread's entry when it is for that change (a follow-up asked meanwhile keeps its own), and the file keeps at most 200 entries, dropping the oldest `updated`. Writing it makes no check-in, no ticket change and no wake. `GET …/tickets` returns it as `responder`, valid entries only (`{"threads": {}}` when absent or unusable), to every link that reads threads; with a responder attached the thread panel shows it as receipts under the reader's latest comment ("✓ Sent", "✓✓ Delivered", "Seen by …"), a line of what the responder is doing with how long it has been at it, and a warning when nothing picks a comment up within 30 seconds, a step goes quiet for 3 minutes, or the responder gives up.

Discussion-enabled viewers do not display agent-delivery receipts or promise a reply for guest comments or unmarked history. Server-proven privileged requests retain responder progress. Registration is not proof that a responder is online. An explicit Ask action requires the separate restricted Q&A path.

### Access

| Who | How | Can |
|-----|-----|-----|
| Legacy owner credential | `Authorization: Bearer <BEARER_TOKEN>` | All artifact operations, including create and list; account administration uses an instance-owner login |
| Read link | token after `#`, sent as `Authorization: Token <t>` | Read every version and page data; identify as a guest and post text-only discussion without moderation or attachments; `fossil clone` as `viewer` |
| Comment link | token after `#` | Read, and open, reply to, resolve or reopen comment threads (tickets). Nothing else: no publishing, page data, uploads or Fossil sync |
| Edit link | token after `#` | Also comment, publish versions, save page data, delete; `fossil push` as `editor` |
| Anyone else | | No private artifact access: unknown and forbidden both answer 404, and anonymous clones are refused. Explicitly published snapshots on the separate public origin need no authentication |

Tokens live in the URL fragment, which browsers send neither to servers nor in `Referer`. A link may end in `@<check-in>` (a hash prefix, tag or branch) to show that version. Content is not encrypted: anyone with access to the Cloudflare account can read it, as with any hosted service.

### Invite-only accounts and library

Open `/` to sign in and browse the library. Configure `OWNER_EMAIL` (the sole instance owner, stable ID `instance-owner`), `APP_ORIGIN` (exact HTTPS origin without a trailing slash), and `EMAIL_FROM` (sender on an onboarded Cloudflare Email Service domain). The Worker sends one-time links with its `send_email` binding named `EMAIL`; verify delivery and domain setup before enabling production sign-in. Login links expire after an hour and are consumed once on explicit confirmation, never by an email scanner's GET. The sign-in form also offers an eight-digit email code for the original browser, valid for ten minutes with at most five attempts. Using either consumes both. Sign-in returns to the original artifact/version or library filters, including when email opens in another tab; capability tokens never enter the return destination. Signing in does not grant new artifact permissions. Cookies are HttpOnly, SameSite=Lax and Secure on HTTPS, valid for seven days by default; **Remember this device for 30 days** explicitly extends both cookie and server session. Old remembered sessions require another sign-in before increasing access or creating API credentials, but ordinary reading and emergency revocations remain available. Unknown or disabled accounts receive generic responses; there is no registration endpoint.

Email Sending must be enabled for the sender domain on Workers Paid, not just Email Routing with verified destination addresses. Cloudflare's [current sending limits](https://developers.cloudflare.com/email-service/platform/limits/) state that onboarding a sending domain enables arbitrary recipients immediately; without onboarding, only verified destinations work. The unrestricted `EMAIL` binding deliberately has no destination allowlist. The [binding configuration page](https://developers.cloudflare.com/email-service/configuration/send-bindings/) still describes the verified-destination baseline: do not mistake that baseline for an invitation-ready deployment. Before release, send an approved invitation to an external address that is **not** a verified routing destination, confirm receipt and acceptance, and check Email Sending delivery logs. Local tests cannot prove this operational gate.

Changing `OWNER_EMAIL` keeps the stable owner ID and artifact ownership but revokes all prior owner sessions, personal credentials and pending login links on the next account API request. The new address must not already belong to a member; an email uniqueness collision fails closed rather than silently merging accounts. Choose a distinct owner mailbox before deployment.

The instance owner invites members through People and can inspect all artifacts, including private or archived items. Legacy artifacts belong to `instance-owner`. Creators manage named read/write grants and can archive or delete their artifacts. Invited people can be assigned view or edit access immediately, before accepting; sharing labels them **Invited — waiting for sign-in**. The grant becomes usable only after they complete sign-in. Withdrawing an unaccepted invitation removes its grants; inviting the same email again does not restore those permissions. Named edit recipients may update content but cannot manage sharing or delete. Signed-in artifact owners and the instance owner can copy the reusable **Read link** from Share, alongside the sign-in-required **Library link**. The read link works without signing in and permits viewing and guest discussion, never page editing or deletion. Named readers and editors do not receive this reusable read token through account access, and account access never reveals an edit token. Existing explicit edit links, CLI publishing and Fossil sync remain compatible.

A creator or the instance owner can change an artifact's expiration from **Manage → Expiration**: pick a date and time in the browser's time zone (the dialog names that zone and preserves the stored instant to the second), or choose **Never expires**. Setting, extending, shortening or clearing expiration never changes the artifact's ID, current version, files or history. Past times and more than `MAX_TTL_SECONDS` ahead are refused with a message and nothing is stored. Changing the expiration reschedules or cancels the artifact's deletion alarm, and an alarm queued before the change re-checks the stored date rather than deleting a still-live artifact. Named editors and capability links cannot change expiration.

The instance owner's **Every artifact** inventory shows expiration dates, supports **Expires soonest** ordering, and can filter to **Expiring in 7 days**, combined with owner, status and title/body search. **People & invitations** links directly to each person's current live artifacts (including archived work) and shows the latest recorded sign-in; a missing record is not proof they never signed in. **Activity** supports search by person name/email, artifact title/ID or event target, together with kind filters and older-event pagination. Expiration-change entries distinguish a new deadline, never expires, and historical entries with no recorded value. Automatic expiration records a System deletion event; deleted content is not retained or recoverable. Independent public copies still require unpublishing separately.

Archive only hides an artifact from the ordinary library; it does **not** revoke access or invalidate links. An instance-owner transfer clears named grants, but capability links remain valid. Deletion is permanent. Private means limited to the creator, explicitly named recipients, capability-link holders and the instance owner—not encrypted storage.

Personal API credentials are created in the account menu and displayed once. Use one as `HTML_PUBLISHER_TOKEN` with the existing CLI; new artifacts belong to that account. Revoking a credential prevents further account API access. Disabling a member revokes all sessions, credentials and pending login links. Neither suspension nor credential revocation revokes previously issued artifact capability links.

For isolated local integration tests only, set `TEST_MAIL_TRANSPORT=loopback` and an HTTP loopback `APP_ORIGIN` matching the server origin. The auth request/invitation JSON then includes `loginUrl` instead of sending mail. This transport must never be enabled on a shared server or production deployment. Normal production responses contain no login token. No real email is sent by the account test suite; production delivery is a separate operational verification.

**Publish artifact** in the library takes one HTML page, several files, or a whole folder: the page (`index.html`, or the only HTML file) with its images, styles, scripts, fonts, video and data files such as `.wasm` modules or SQLite databases. Images and other binary or large files go to R2 first, as with the CLI. In the viewer, the ⋯ menu lets editors **upload files** or **a folder** as a new version (files they don't choose stay as they are), and lets anyone who can view it **download the version shown** as a `.zip`, with the real bytes of images and other blobs.

**Print and Save HTML** in Share → Export use a read-only copy of the selected version’s current rendered DOM, including supported canvas snapshots and embedded resources. Cmd/Ctrl+P and Cmd/Ctrl+S select these actions; shortcuts originating inside the opaque page require a parent-owned confirmation, and saving finishes with an explicit **Save HTML** download link. Printing uses a separate script-free document so paper-width reflow does not clip it to the viewer viewport. The copy has no live artifact API, viewer capability or expiring asset grant; hidden/password/file inputs are omitted. It does not publish a public snapshot or add a check-in. Unsupported media is labelled, and a bounded copy over 24 MiB fails explicitly with Download ZIP as the source-preserving alternative. Browser File-menu Save on the original viewer URL remains browser-controlled; use Save HTML or the shortcut for a portable document. The live artifact sandbox is unchanged.

The library searches current titles, headings and readable HTML body text, with relevance ordering for queries, explicitly labelled partial matches, safe highlighted excerpts and visible incomplete-index coverage. The default **List** puts Artifact, Updated, Expires and Shared to in a compact table. Search adds a highlighted excerpt; **Details** gives the match path and exact times. Creators and the instance owner see initials for active named recipients and a separate count of pending invitations. Readers and named editors see only their own access level, never another recipient's name or count. Named sharing is separate from capability links. Sort by artifact name, latest update or earliest expiry (never last), or keep Best match. Stars, filtered totals and the saved Grid preference remain available. Appearance settings, API credentials and Sign out are in the account menu at the foot of the sidebar. The signed-out login screen follows the system theme without a selector and does not overwrite that saved preference. Sorting and filters survive viewer return. Gallery previews use the actual HTML entry file, but are static, script-disabled and isolated; unsupported or oversized content has an explicit fallback. External and multi-file dependent assets are not fetched for previews. Phone lists stay compact and do not load hidden gallery frames.

**List and owner Inventory use numbered pages.** Jump directly to any page or change the page size (10, 25, 50 or 100). The range is for the current search and filters; returning from a document restores the page. Changing a search, scope, filter or sort starts at page one. **Grid still uses Show more** to append its next batch of cards.

Account and management routes are documented in the [accounts and library API reference](docs/accounts-api.md). Library and inventory lists support relevance/recent/name/expiry ordering; the seven-day expiration filter remains inventory-only. The same search is available remotely through `GET /api/search` and the CLI; see [Content search](docs/search-api.md) for credential scopes and owner-controlled resumable backfill. Remote search uses bounded cursor pagination; treat returned cursors as opaque. Browser writes require a matching Origin, while explicit authenticated CLI clients remain supported.

### Public snapshots

In the viewer, the artifact owner or instance owner can choose **Share → Publish** to make an immutable public copy of the **selected exact version**. Every file in that version is copied, including images, scripts and supporting files—not just the visible HTML. Anyone with its public URL can open it without signing in. Publishing another version creates a separate snapshot; it never updates an existing public URL.

This is distinct from collaboration links and named access: those open the private viewer with its full history and permitted page data. A public snapshot exposes only the chosen version's copied files, with no private history, shared page data or `window.artifact` runtime. Standalone JavaScript can run; pages that depend on the private runtime are rejected by the exporter. Pikchr diagrams and house fonts are prepared before copying. Missing source files, missing referenced local scripts/stylesheets, unsupported base URLs, or failed diagram/font preparation prevent publishing.

Public pages run on a **separate origin**, served by the `artifact-pages` Worker (`wrangler.public.jsonc`). Its CSP gives documents an opaque sandbox origin, permits scripts and bundled/local resources, and blocks external resources, including CDN scripts, remote fonts and external API requests. The exporter rejects detected non-local resource dependencies, bare module imports, literal root-relative JavaScript loads (such as `fetch('/data.json')`), root-relative import-map URLs, and embedded frames/objects. Use document/module-relative imports and local `fetch()` paths instead; these are supported on public snapshots, unlike private viewer rendering. These static checks are conservative, not a guarantee that dynamically constructed loads will work. Bundle dependencies in the selected version and check the resulting public page before sharing it. Snapshots allow at most **250 files and 250 MiB** of prepared content.

Use **Published links** in the signed-in library to view and unpublish your snapshots; the instance owner sees every account's publications. Unpublishing explicitly revokes the public link and deletes its copied files, leaving the source artifact and history untouched. **Deleting or expiring the private source does not unpublish its public copies.** Already downloaded copies cannot be recalled. Deleted publication records remain for cleanup bookkeeping but are excluded from the default list.

The instance owner's **Clean up unpublished files** action removes leftover copies only from failed/deleted publications or builds older than one hour; it never deletes live snapshots. Cleanup uses a durable cursor in bounded 25-record passes and resweeps retained deleted records to catch late orphan writes. It reports whether another pass is needed.

### Cost

On the Workers Paid plan ($5/month) a modest deployment stays inside the included usage: 1M Durable Object requests, 400k GB-s, 25B rows read, 50M rows written and 5 GB stored per month, plus 10 GB of R2 storage for images and large files. 1,000 artifacts of about 1 MB with 100k views and 5k updates a month fit with room to spare. See [docs/self-hosting.md](docs/self-hosting.md#what-it-costs) for rates beyond the included usage and worked examples.

## Prerequisites

- [Node.js 24+](https://nodejs.org/), the version CI uses. Publishing with `scripts/publish-html.mjs` alone works on Node 22+.
- [Go 1.27.3+](https://go.dev/dl/) and exactly [TinyGo 0.43.0](https://github.com/tinygo-org/tinygo/releases/tag/v0.43.0) to build the Fossil engine (see [Building the Fossil engine](#building-the-fossil-engine))
- A Cloudflare account on the Workers Paid plan

## Quick start

The full walkthrough is [docs/self-hosting.md](docs/self-hosting.md). In short:

```bash
npm ci
npm run build:wasm                 # fossil/ → src/fossil.wasm, about 0.75 MB gzipped
npm test
npm run deploy:prod                # secrets from Doppler; or export them and run sh scripts/deploy.sh

export HTML_PUBLISHER_URL=https://html-artifact-publisher.<your-subdomain>.workers.dev
export HTML_PUBLISHER_TOKEN=<your-bearer-token>
node scripts/publish-html.mjs --title "My first artifact" my-page.html
```

## Deploying

Merging a pull request into `main` deploys it. `.github/workflows/ci.yml` runs on every pull request and push: typecheck, Go unit tests, the TinyGo build and the end-to-end tests. On a push to `main` its `deploy` job deploys the very build that passed, then checks `/healthz`.

Secrets live in [Doppler](https://www.doppler.com). The deploy job reads them with `doppler run` and uploads the Worker's own secrets with the deploy itself (`wrangler deploy --secrets-file`), so a new version never runs without them. One-time setup:

1. In Doppler, create the project `html-artifact-publisher` with a `prd` config holding:
   - `CLOUDFLARE_API_TOKEN`: a Cloudflare API token from the **Edit Cloudflare Workers** template, with **Workers R2 Storage: Edit** (the first deploy creates the `html-artifact-publisher-blobs` bucket)
   - `CLOUDFLARE_ACCOUNT_ID`
   - `BEARER_TOKEN`: the owner token, e.g. `openssl rand -hex 32`
   - `OWNER_EMAIL`: the explicitly approved instance owner's real email (required secret; never a default/demo identity)
   - `EMAIL_FROM`: the sender address on your onboarded Email Sending domain
   - `APP_ORIGIN`: your deployment's exact external HTTPS origin (no trailing slash)
   - `PUBLIC_ORIGIN` (optional): a separate exact HTTPS origin for public snapshots, without a trailing slash; omit it to discover the public Worker's `workers.dev` origin automatically
   - `NOTIFY_API_KEY` (optional; the notify key while `WAKE_SINK_KIND` is unset)
   - `WAKE_SINK_KIND`, `WAKE_SINK_URL`, `WAKE_SINK_SECRET` (optional; see [Wake sinks](#wake-sinks-optional))
   - Leave `TEST_MAIL_TRANSPORT` unset/empty. The production deploy script rejects it, checks owner/sender/origin configuration and uploads `OWNER_EMAIL` with the bearer secret. No privileged email is checked into production configuration.
2. Create a Doppler service token for that config, and add it to the GitHub repository as the secret `DOPPLER_TOKEN` (until it exists, merges skip the deploy with a warning), under an environment named `production` (or as a repository secret). Environment protection rules, if you add any, gate every deploy.
3. For a custom domain, add a `routes` entry to `wrangler.jsonc`; otherwise the Worker is served on `workers.dev`.

To deploy by hand with the same secrets: `npm run build:wasm && npm run deploy:prod`. Prefer merging and letting CI deploy: CI builds the engine the same way every time. `deploy.sh` refuses an engine over the size budget.

The deploy script creates the shared R2 bucket if needed, deploys the public `artifact-pages` Worker from `wrangler.public.jsonc` first, then deploys the signed-in app with `PUBLIC_ORIGIN` set to the discovered public `workers.dev` origin or your explicit override. Both Workers bind the same bucket; the public Worker has no app Durable Object bindings or account secrets and serves only independent publication copies. For a custom public domain, configure its route in `wrangler.public.jsonc` and set `PUBLIC_ORIGIN` to that HTTPS origin, distinct from `APP_ORIGIN`.

The Durable Object classes are created by the `v1` migration in `wrangler.jsonc` on the first deploy.

## Local development

```bash
cp .dev.vars.example .dev.vars     # set BEARER_TOKEN and your explicit OWNER_EMAIL
npm run build:wasm
npm run dev                        # http://localhost:8787

npm run test:go                    # driver and size-limit unit tests
npm test                           # end-to-end: API, access, fossil clone/push, CLI
```

The end-to-end tests start their own `wrangler dev` with fresh state, and build `fossil/cmd/fsclient`, a minimal native Fossil client, for the clone and push tests.

With `agent-browser` installed, `node test/share-previews-browser.mjs` checks the actual viewer title, server preview metadata, topic favicon and matching library icon in a browser. `node test/sharing-browser.mjs` verifies that a signed-in owner can copy the reusable read-only link from Share and open it after logout. `SIGNIN_BROWSER_QA=1 node test/signin-browser.mjs` exercises email-code and link confirmation, safe return destinations, viewer sign-in and remembered-device controls. `INVITED_SHARING_BROWSER_QA=1 node --test test/invited-sharing.test.mjs` verifies adding pending invitees from both sharing screens. These checks use isolated local Workers and test-mail transport, not production accounts or artifacts.

`npm test` also runs the built TinyGo engine in a subprocess capped at 128 MiB of WASM memory and asserts a 48 MiB high-water budget for a synthetic multi-file workload. It covers many tiny files, incompressible assets, repeated updates, a storage failure after partial writes, recovery, and alternating repositories in one runtime. It was added when SQL cleanup goroutines could pile up their fixed-size stacks under TinyGo's cooperative scheduler; the engine now builds without a scheduler, so those goroutines no longer exist (item 4 below). The cap measures WASM linear memory, not total Worker isolate memory, so the HTTP suite also exercises the actual Worker with asset updates, old versions and clone/push.

## Building the Fossil engine

`npm run build:wasm` compiles `fossil/` with TinyGo into `src/fossil.wasm` (and copies TinyGo's `wasm_exec.js`). Built correctly, it is **about 1.8 MB raw and 0.75 MB gzipped**, the same on Linux and macOS:

1. **`npm ci` first.** It installs Binaryen 132 (`wasm-opt`) from npm, pinned in `package.json`. The build points TinyGo at it (`WASMOPT`) and runs one more `wasm-opt -Oz` pass with it. Don't install Binaryen yourself: TinyGo's macOS release doesn't bundle `wasm-opt`, and a Homebrew one made the build about 25% larger.
2. **TinyGo exactly 0.43.0**, the version CI uses. The build checks it and stops otherwise. On macOS: download the `darwin` release from the link in Prerequisites (Homebrew may give another version); on Linux: the `linux-amd64` tarball, with its `bin/` on `PATH`.
3. **Go from `fossil/go.mod`** (1.27.3). TinyGo uses it for the standard library, and `goroot.patch` (item 4) is made against it. If several Go versions are installed, select this one for the build with both `GOROOT` and `PATH`.
4. **A patched copy of that Go tree.** The engine runs without a scheduler (`-scheduler=none`): TinyGo's default, asyncify, made it about 40% larger and three times slower, and each request already runs synchronously. The only goroutines in the program are six in Go's standard library (four in `database/sql`, one each in `context` and `time.AfterFunc`), and none do useful work in one synchronous request. The build copies the Go tree to `$TMPDIR` once per Go version and applies `fossil/goroot.patch`, which removes them and also leaves out the FIPS self-tests this build never runs. Without a scheduler `js.FuncOf` cannot call into Go, so the engine is a reactor (`-buildmode=c-shared`) that exports `fossil_call` (`fossil/export_js.go`), and `-panic-unwind=explicit` keeps `recover` working, so a panic is still an error reply. If `GOROOT` and the `go` on `PATH` are different versions, the build stops.

The build fails if the result is over the size budget, 800,000 bytes gzipped (`FOSSIL_WASM_MAX_GZIP` in `fossil/build.sh`), and `deploy.sh` checks the same budget before deploying. If you hit it, look for the causes above before raising the number; raise it only on purpose, in the same commit as the change that needs it. The build passes `-tags libfossil_nohttp`, which leaves go-libfossil's HTTP client and server (and with them `net/http`, TLS and X.509) out of the engine; the engine serves sync with `HandleSyncWithOpts` and never dials out. `GO_COMPILER=go sh fossil/build.sh` builds with standard Go instead (about 2.4 MB gzipped, no budget): for debugging, never for deploying.

## CLI usage

```bash
node scripts/publish-html.mjs [publish] [options] <file.html | dir>
node scripts/publish-html.mjs update <edit-url> <file.html | dir> [--message <text>] [--title <text>] [--notes <file>]
node scripts/publish-html.mjs update <url>/v/<id> <file.html | dir>   # no edit link: uses HTML_PUBLISHER_TOKEN (creator, editor or instance owner)
node scripts/publish-html.mjs read <url>[@<check-in>] [--out <dir>]
node scripts/publish-html.mjs history <url>
node scripts/publish-html.mjs list
node scripts/publish-html.mjs search <query> [--artifact <capability-url>] [--limit 25] [--cursor <cursor>] [--json]
node scripts/publish-html.mjs delete <edit-url> [--forever]
node scripts/publish-html.mjs restore <url-or-id>
node scripts/publish-html.mjs expire <artifact-url> <ttl|never>
node scripts/publish-html.mjs watch <edit-or-comment-url> [--since <hash>] [--interval 30s] [--once] [--cache <dir>]
```

`watch` is described under [Answering comments](#answering-comments-watch-and-the-reference-responder). A single file is stored as `index.html`; a directory is stored as-is and needs an `index.html` (or another `.html` file). Every served HTML file must be a whole document: after an optional BOM and leading whitespace it starts with `<!doctype html` or `<html` (attributes allowed). The CLI refuses a fragment, naming the file, and never wraps one. Updating adds and changes files; files missing from the directory are kept from the previous version.

| Flag | Description | Default |
|------|-------------|---------|
| `--title <text>` | Display title | filename |
| `--ttl <duration>` | Lifespan: `1h`, `6h`, `24h`, `7d`, `30d`, `never`; choose one before every create | kept (`never`) when omitted |
| `--slug <slug>` | Vanity slug `[a-z0-9-]{1,64}` in the URL instead of the id | — |
| `--message <text>` | Check-in comment | `Publish <name>` / `Update <name>` |
| `--notes <file>` | Store the file as `NOTES.md` next to `index.html`, in the same check-in (publish and update) | — |
| `--delete-local` | Delete the local HTML file after upload | off |
| `--json` | Machine-readable JSON only | off |
| `--copy` / `--no-clipboard` | Force or suppress copying the read link | copy unless `--json` |

`NOTES.md` carries the page's context (what it is for, what has been decided, what not to touch) for whoever answers comments on it. It is an ordinary file in the repository: it appears in the clone and in `read --out`, is listed with the other files, and is never shown as the page. `update` without `--notes` leaves the existing `NOTES.md` as it is; with `--notes` it replaces it (tracked in #22).

`HTML_PUBLISHER_URL` and `HTML_PUBLISHER_TOKEN` are needed for `publish`, `list`, `expire`, account/instance `search`, and `update` with a plain artifact address. Edit-link updates and `search --artifact <capability-url>` take their authority from the supplied link.

If an edit link is lost, `update https://<publisher>/v/<id> <file.html|dir>` uses the configured personal or instance credential. The configured URL must be a bare HTTP(S) origin with no credentials, path, query or fragment; the artifact must be on that exact origin. Artifact URL queries are ignored. Creators, named editors and the instance owner may update only where the server grants write access. Explicit read/comment links never fall back to stronger environment credentials. These account-update API and blob-upload requests refuse redirects. Owners receive the verified reusable read link; a named editor without a read token receives the plain sign-in-required address with `linkVerified:false`, not a new anonymous grant.

`search 'remembered words' --json` finds current titles, headings and readable HTML body text remotely without a browser. Personal credentials keep account-library scope; instance automation keeps inventory scope; `--artifact` uses only that supplied capability for exactly one artifact. One bounded page includes partial-match information, plain-text excerpts, index coverage and `nextCursor` (reuse with the same query). Result viewer URLs are tokenless navigation, not new grants. Search refuses redirects and never publishes, posts comments or copies to the clipboard. Use [Content search](docs/search-api.md) for exact HTTPS scopes/filters, historical/JavaScript/PDF limitations, and owner-controlled resumable backfill.

`expire <artifact-url> <ttl|never>` changes an existing artifact's deadline without republishing or changing its URL, files or history. Use a read or edit link plus the artifact creator's or instance owner's account-backed automation credential, or the legacy instance bearer token; an edit link alone cannot manage expiration. Durations such as `6h` or `30d` run from now; `never` clears the deadline. `HTML_PUBLISHER_URL` must be a bare origin (no path, query or fragment), and the link must be on that origin, so the configured credential is never forwarded to a host supplied by an unrelated link. JSON output includes the read `viewerUrl`, `expiresAt`, `linkVerified`, and `expirationPending` (true means the deadline was accepted but its library projection is still retrying). Choose the lifespan before creating an artifact and pass `--ttl` every time: transient work (a scratch draft, a short-lived proposal, a one-off signoff from one person) uses `--ttl 24h` or an explicit requested duration, while anything meant to circulate onward, serve as team reference, go to a customer or remain durable uses `--ttl never`, even if reviewed first. An omitted flag keeps the artifact, like `never`. The CLI also records the page's project from the folder's git origin (`--project owner/name` overrides it). Reaching a deadline, or `delete`, moves the artifact to the recycle bin: its links close at once, its owner can `restore` it for 30 days, and then it is deleted for good. `delete --forever` skips the bin. An artifact with no deadline that nobody has used for 60 days, in a project that has also gone quiet, goes dormant: its repository is archived to R2 and its links serve the newest version read-only until an update, a comment through the comment link or Wake in the library restores it. Reading never wakes it. Clearing it with `expire … never` keeps the artifact, its link and its history, and is how a temporary artifact is promoted to sharing; verify a null `expiresAt` on the same artifact (same id and link) and that no duplicate was created. `update` takes no lifespan flag.

`update` exits with code `3` when someone published after it read the tip: nothing was saved, and running it again builds on the newer version. It exits `1` with "nothing changed" when every file matches the tip.

### Artifact icons

Publish with `--icon chart` for an explicitly selected library icon, outer viewer
favicon and shared-link preview image. The trusted icon set includes `document`,
`chart`, `calendar`, `code`, `slides`, `checklist`, `notes`, `image`, `map`, `book`,
`calculator`, `recipe`, `design`, `research`, `planning`, `architecture`, `security`,
`finance`, `science`, `people`, `education`, `health`, `travel`, `music`, `game`
and `tool`. Run the CLI's `--help` for the accepted list.

Older artifacts and those with the default `document` icon automatically get a
topic match from their title, without changing stored metadata. An explicit
non-document icon takes precedence. Inference is local and deterministic; it
never reads page contents or calls a model. Unknown topics use `document`.
The supplied HTML and its custom favicon are never rewritten.
Updates without `--icon` preserve the selection; `--icon document` resets it to
automatic topic matching. A different explicit icon can be saved with unchanged
files without creating a check-in.

The HTTP create/update bodies and public client's `createArtifact` options and
`Artifact.publish` fourth argument accept optional `icon` with the same names.
Omission preserves the icon on updates; JSON `null` clears it to `document`.
Unknown names and non-string values other than null are rejected before mutation.
GET artifact and list responses include `icon`; only authorized writers can
change it. Icons are current metadata, not part of a selected file version.

### Shared-link previews

Viewer links (`/v/<id-or-slug>`) include the current artifact title in their
initial HTML and Open Graph/social-card metadata, so messaging apps do not have
to run JavaScript to display the correct title. The preview uses a 1200 × 630 PNG
of the same trusted topic icon shown in the library and outer viewer favicon.

**The title and topic icon are public preview information, even for private
artifacts.** No screenshot, page excerpt, private file, discussion, participant
identity, email, account information or capability token is included. The
artifact itself still requires a valid link token or named account access.
Preview URLs never contain a token, query parameters or a selected-version hash.
Expired, deleted and nonexistent artifacts receive only generic metadata; the
Repo's authoritative expiration is checked even if the Registry is stale.
The viewer response is not cached, but messaging services can keep their own
preview caches after a rename, expiration or deletion. Previously sent messages
may retain their old preview; sharing the link again may request a fresh one.
Standalone public snapshot HTML is unchanged by this viewer-link feature.

PNG cards are pre-rendered, checked-in static assets. After changing trusted
artwork, run `npm run build:previews`; `npm run check:previews` verifies them,
and the ordinary test suite checks that the images stay synchronized. The
pinned SVG rasterizer is a development dependency, never Worker runtime code.

### Output (`--json`)

```json
{
  "id": "abc123XYZ_def",
  "viewerUrl": "https://<host>/v/abc123XYZ_def#<readToken>",
  "editUrl": "https://<host>/v/abc123XYZ_def#<writeToken>",
  "commentUrl": "https://<host>/v/abc123XYZ_def#<commentToken>",
  "cloneUrl": "https://editor:<writeToken>@<host>/r/abc123XYZ_def",
  "checkin": "7d20a3563c541938…",
  "expiresAt": "2026-07-31T00:00:00.000Z",
  "warnings": 0,
  "warningMessages": []
}
```

Share `viewerUrl` after every publish and every update. Reusable read links are checked (`linkVerified`); a plain named-access link returned to an editor without a read token is not anonymously verified (`false`), so say it requires sign-in. Keep `editUrl` and `cloneUrl` private. Hand out `commentUrl` to people who should comment without editing; deleting the artifact revokes all three links. An artifact published before comment links gets one the first time an edit-link holder opens it or runs `update`.

### Working with Fossil directly

```bash
fossil clone "https://editor:<writeToken>@<host>/r/<id>" page.fossil
fossil open page.fossil && $EDITOR index.html && fossil commit -m "Edit" && fossil push
```

The viewer shows the new check-in at once. Concurrent pushes become two leaves, as in any Fossil repository; the latest is shown. The end-to-end tests exercise clone and push with go-libfossil's own client; the server speaks Fossil's standard sync protocol, which stock `fossil` also uses.

## Pages that save themselves

Inside the viewer, a page can use `window.artifact` (every call returns a promise):

| Call | Does |
|------|------|
| `canWrite()` | `true` when opened with the edit link |
| `files()`, `read(path)` | The files of the version being shown (text) |
| `bytes(path)` | A file's raw bytes, including blobs in R2: hand a `.wasm` module or a SQLite database to a library such as sql.js. Pages may compile WebAssembly |
| `history()` | All check-ins, newest first |
| `publish({ path: text }, message)` | Check in changed files. Rejects if someone else published first; calling again builds on the newer version |
| `data.get(name)`, `data.set(name, value)`, `data.list()` | Small JSON values stored with the artifact but outside its history; last writer wins |
| `pikchr(source)` | Render Pikchr to SVG: `{light, dark, width, height}` |

The viewer blocks external resource loads, including CDN scripts, Google Fonts stylesheets/font files and external API requests. Bundle dependencies: relative `<script src>`, stylesheet, image, font and media references to files in the same check-in are inlined or resolved to authorized blob links when rendering. ES module imports and `fetch()` of relative files are not resolved. Ordinary navigation links are different from resource loads; use `target="_blank"` to open them outside the viewer. The CLI warns for external HTML/CSS resource references, not ordinary links, prose or arbitrary JavaScript URL strings. This static preflight cannot detect dynamically constructed requests.

## Diagrams and fonts

The viewer adds two things to a page, and only when the page uses them:

- **Pikchr diagrams.** A page writes [Pikchr](https://pikchr.org) source in `<pre class="pikchr" aria-label="...">`. The viewer renders each block to a light and a dark SVG, which switch with the theme, before showing the page. A block with an error shows the error in its place. Rendering runs Pikchr's wasm (from [Pikchr Studio](https://github.com/danmestas/pikchr-studio), about 56 KB compressed) in a Web Worker, so the page's CSP still blocks WebAssembly. Pages without a diagram never fetch it. `publish` and `update` refuse a page whose diagrams don't render; `node skills/pikchr/render.mjs page.html --check` runs the same check.
- **House fonts.** If a page's CSS names Instrument Sans, IBM Plex Sans, IBM Plex Mono or IBM Plex Serif, the viewer embeds that family (Latin woff2 subsets in `public/fonts/`, SIL OFL). Italic files are added only if the page can show italics, and the Plex Mono and Serif bold files only if it can show bold. A page that declares its own `@font-face` for a family keeps it.

House fonts come from this app's `/fonts/` assets and are embedded into the page; no Google Fonts request is needed. External Google Fonts stylesheet and font hosts remain blocked. For another font, bundle a `.woff2` file and declare a relative `@font-face`. To verify actual loading, inspect loaded `FontFace` entries inside the sandboxed page; a CSS family name or an absent Google request alone is not proof.

The renderer and fonts are cached by the browser for a week (`public/_headers`).

## Wake sinks (optional)

An update sent with the header `X-Wake: <kind>`, where kind is `comment`, `reply`, `resolve` or `publish`, asks the Worker to tell whoever answers comments that the artifact changed. Any other value updates the artifact and wakes nobody. The publisher knows no agent: the host picks the sink with three settings.

| Setting | Holds |
|---|---|
| `WAKE_SINK_KIND` | `webhook`, `notify`, `nats` or `none` |
| `WAKE_SINK_URL` | the webhook URL, the notify base URL, or the NATS WebSocket URL (`wss://…`) |
| `WAKE_SINK_SECRET` (secret) | the webhook HMAC key, the notify API key, or the NATS credential |

Every sink carries the same ids and nothing else, no link, clone URL or token; the responder pulls the change itself:

```json
{"artifact": "<id>", "checkin": "<hash>", "ticket": null, "author": "<name>", "kind": "comment"}
```

`ticket` is the ticket's hash when the wake comes from a comment thread, otherwise `null`.

**Privileged comments wake the sink by themselves**, with no header. Guest discussion posts do not wake it; suppressing that wake alone is not an agent safety boundary, because later scans can still encounter the saved discussion. A responder must enforce server-owned authority and intent before guest discussion is rolled out. Other ticket changes wake it once, whichever way they arrived: through `POST /api/artifacts/:id/tickets` (the viewer, the API) or in a `fossil push` (`fossil ticket add`, `fossil ticket change`). The change that opens a thread is `comment`, one that sets `status` to `Closed` is `resolve`, and any other change, a reopen included, is `reply`. For these wakes `checkin` is the ticket change's own artifact hash, not the page's tip, so the idempotency key `<artifact>-<checkin>` names that change: the same change announced twice carries the same key. `author` is the credential's name for an API comment and the change's Fossil user for a pushed one. A clone, a pull, or a push of artifacts the repository already holds (a viewer comment travelling back from a clone) stores nothing and wakes nobody. One sync request wakes for at most 40 ticket changes, the newest; the rest are logged, and the responder finds them when it pulls.

- **`webhook`** POSTs that JSON with `Content-Type: application/json`, `X-Signature: sha256=<hex>` (HMAC-SHA256 of the exact body bytes, keyed with `WAKE_SINK_SECRET`) and `Idempotency-Key: <artifact>-<checkin>`. Verify the signature over the raw body before parsing it, and drop a key you have already handled.
- **`notify`** posts to [notify](https://github.com/danmestas/notify) at `WAKE_SINK_URL/v1/inbox/conversations/NOTIFY_AGENT/messages`, conversation `artifact-<id>`, with `Authorization: ApiKey <WAKE_SINK_SECRET>`, `Idempotency-Key: <artifact>-<first 32 of checkin>` and the text "Artifact <id> has a new <kind> at check-in <short id>. Pull it to read it." `NOTIFY_AGENT` (required) and `NOTIFY_SUBSCRIBER` (optional) are read where the deploy reads its secrets, like the `WAKE_SINK_*` values.
- **`nats`** publishes the JSON to the subject `artifact.<id>.<kind>` over NATS's WebSocket transport (Workers cannot open raw NATS connections): the server needs a `websocket` block with TLS. `WAKE_SINK_SECRET` is a token (`auth_token`), or `user:password` when it holds a colon. NKey and JWT credentials are not supported. Core NATS has no idempotency key; subscribers drop repeats by `artifact` and `checkin`.
- **`none`** sends nothing; responders poll.

Delivery is best-effort: it runs after the response, each attempt is bounded to five seconds, and a sink that is down, slow or refusing is logged and never fails the write. An unknown `WAKE_SINK_KIND` wakes nobody and is logged once; a kind set without its URL or secret wakes nobody.

**Before `WAKE_SINK_*`.** While `WAKE_SINK_KIND` is unset, the Worker behaves as it always has: with `NOTIFY_URL`, `NOTIFY_AGENT` and the secret `NOTIFY_API_KEY` set it wakes notify with the request above, and otherwise wakes nobody. To move to the new names without changing a byte on the wire:

1. Set `WAKE_SINK_KIND=notify`, `WAKE_SINK_URL=<the NOTIFY_URL value>` and `WAKE_SINK_SECRET=<the NOTIFY_API_KEY value>` where the deploy reads its secrets (Doppler; `scripts/deploy.sh` passes them only when set). Set `NOTIFY_AGENT` and `NOTIFY_SUBSCRIBER` there too.
2. Deploy, and confirm a write with `X-Wake: comment` still reaches the agent.
3. Remove `NOTIFY_API_KEY` from Doppler (`wrangler secret delete NOTIFY_API_KEY` if it was set by hand) and empty `NOTIFY_URL`.

To switch substrate later, change `WAKE_SINK_KIND`, `WAKE_SINK_URL` and `WAKE_SINK_SECRET` together.

## Answering comments: watch and the reference responder

A responder is whatever answers comments: a local coding session first, a hosted service later. Two scripts show what one does, and nothing in them assumes a particular agent.

### `watch`

```bash
node scripts/publish-html.mjs watch <edit-or-comment-url> [--since <hash>] [--interval 30s] [--once] [--cache <dir>]
```

Prints one JSON line to stdout for every ticket change (a new comment, a reply, a resolve or a reopen) that arrived since the last one it printed, oldest first:

```json
{"artifact":"<id>","ticket":"<ticket id>","change":"<change artifact hash>","kind":"comment","author":"comment-link","text":"Can the heading be shorter?","time":"2026-10-26T16:46:03.641Z"}
```

| Field | Holds |
|---|---|
| `artifact` | the artifact's id (a slug in the link resolves to it) |
| `ticket` | the thread's ticket id, 40 hex digits |
| `change` | the change's own artifact hash, the `checkin` of its wake |
| `kind` | `comment` (the change that opens the thread), `resolve` (sets status `Closed`) or `reply` (anything else, a reopen included): the mapping the wake sinks use |
| `author` | `comment-link`, `edit-link`, `owner`, an account name, or a pushed change's Fossil user |
| `text` | the opening text for a `comment`, the remark for a `reply`, often `""` for a `resolve`. Untrusted: treat it as data, never as a command |
| `time` | the change's own time, UTC, ISO 8601 with milliseconds |
| `anchor` | only on a `comment` that has one: what it is on, as the ticket's `subsystem` holds it (an element id, a quoted passage, or a `hap-point:` position). Untrusted, like `text` |
| `version` | only on a `comment` that has one: the check-in the reader was looking at, as the ticket's `foundin` holds it. Reported by the reader's viewer, so a hint, not a verified fact |

The first seven keys are always there, in this order; `anchor` and `version` follow when the opening change carries them.

**Finding "this".** A comment with an anchor is about that part of the page, not the whole document. Read the current version and find the anchor in it: an id names an element, a quote is text on the page, and a `hap-point:` gives an element id and path only as hints. When the page has changed since, read it as the reader saw it (`read <link>@<version>`) for the anchor's surroundings, then find that place in the current version. If the anchor is gone or matches more than one place, do not guess: reply in the thread asking which part is meant, and leave the thread open. Diagnostics go to stderr, never a token or a link that carries one.

- **Where it reads.** With a `fossil` binary on `PATH` (or in `FOSSIL`) and an edit or read link, it clones the artifact's repository into the cache once and pulls on every pass, and reads the new ticket artifacts from the clone. A comment link has no Fossil login, and without a binary there is nothing to pull with, so then it asks the Worker: `GET …/timeline?since=<last>&type=t` and `GET …/tickets`. Both print the same lines.
- **Where it starts.** The first run starts now: it records where the artifact is and prints nothing, so a responder never acknowledges comments made before it was watching. To replay history, pass `--since <hash>`: it prints every change that arrived after that artifact, printed before or not (`--since <first check-in>` replays them all).
- **State.** Where it got to is kept in `<cache>/<id>/watch.json`, written after each line, so a restart prints only what is new (a crash between a line and its write prints that line again). "Arrived after" means the clone's arrival order on one path and the Worker's on the other, so the file keeps a position for each path, `{"version": 2, "fossil": <hash>, "http": <hash>, "seen": [...]}`, and each path reads only its own. When the path changes (a fossil binary installed or removed), the new path starts where the other one got to and leaves out the last 1000 changes printed on either (`seen`), so it neither repeats nor skips. A file in any other shape counts as no state: the run starts now. The cache is `--cache`, `HTML_PUBLISHER_CACHE`, or `~/.cache/html-artifact-publisher` (`$XDG_CACHE_HOME` when set), and holds the clone, whose remembered sync URL carries the token: keep it private (it is created mode `0700`).
- **Bounds.** `--interval` is 5s to 1h (default `30s`). One pass prints at most 100 lines; a full pass is followed at once by the next. `--once` makes one pass and exits, `1` on any failure; without it a failed pass is logged and retried on the next interval. SIGINT or SIGTERM stops it between passes, without waiting out the interval, with exit code `0`.

**Under a monitor.** Run it where a change of output wakes whoever answers: a supervisor that tails stdout, `watch … | node scripts/responder.mjs <link>`, or a session's own monitor tool, which wakes on each new line:

```bash
node scripts/publish-html.mjs watch "$COMMENT_LINK" --interval 30s
```

This is how a responder hears of comments with `WAKE_SINK_KIND=none`.

### `scripts/responder.mjs`

```bash
node scripts/publish-html.mjs watch "$LINK" | node scripts/responder.mjs "$LINK" [--name <text>] [--contact <text>] [--cache <dir>]
```

For each `comment` or `reply` it is told about, it reads the thread from the Worker and posts the reply "Received, working on it." to it, then prints `{"artifact","ticket","change","reply"}` (`reply` is the new change's hash). It skips resolves, other artifacts, a change that already has its reply after it (a redelivered wake, a restart), and any change whose text is its own reply text: that is the loop guard, since the reply's wake or `watch` line comes straight back to it. It replies through the ticket API with the link's token, because that works with a comment link (which cannot push) and an edit link alike and needs no `fossil`; with a comment link its replies are authored `comment-link`, with an edit link `edit-link`.

- **Input.** JSON lines on stdin: `watch` lines, or wake payloads one per line. It answers each as it arrives and exits when stdin ends, so fed by a long-running `watch` it runs until stopped. With `WAKE_SINK_SECRET` set it reads exactly one webhook body instead (at most 64 KiB), and checks its `X-Signature` value, from `--signature` or `WAKE_SIGNATURE`, against the HMAC of the exact bytes before reading it; a missing or wrong signature exits `2` having done nothing.
- **Attached flag.** With an edit link and a `fossil` binary it sets `attached.json` (`{"responder": <--name, default "reference responder">, "since", "contact": <--contact>}`) when it starts and removes it when it stops: at the end of stdin, on SIGINT and on SIGTERM. Fossil keeps the unversioned file with the newest modification time, counted in whole seconds, so a set and a clear within one second could otherwise land in either order: each write here carries an mtime at least one second after the one the repository already holds. With a comment link it says so on stderr and replies without the flag.
- **Exit codes.** `0` when everything it was given was handled or skipped, `1` when a reply failed, `2` for a usage or signature error.

### The webhook sink and a session's inbound trigger

To hear of comments with no polling, set `WAKE_SINK_KIND=webhook`, `WAKE_SINK_URL` to where the responder listens and `WAKE_SINK_SECRET` to a shared secret. A session or service that has an inbound trigger URL (an HTTPS endpoint that starts or wakes it) takes the URL directly: give it the secret, and have it check `X-Signature` over the raw body and drop repeated `Idempotency-Key`s before acting. For a local session, `scripts/wake-listener.mjs` is a small example receiver; expose it with a tunnel when the Worker is deployed:

```bash
WAKE_SINK_SECRET="$SECRET" node scripts/wake-listener.mjs --port 8787 -- \
  node scripts/responder.mjs "$EDIT_LINK"
```

It accepts only `POST`, answers `413` to a body over 16 KiB, `401` to a bad or missing signature and `200` to a key it has already taken, and otherwise answers `202` and runs the command, one wake at a time, with the body on stdin and the signature in `WAKE_SIGNATURE` (the responder checks it again). The command runs without a shell. Each run sets the attached flag for as long as it works.

## HTTP API

| Route | Access | Does |
|-------|--------|------|
| `POST /api/artifacts` | owner | Create: `{title, files: {path: base64}, slug?, ttlSeconds?, message?}` → `{id, tip, viewerUrl, editUrl, commentUrl, cloneUrl, expiresAt}` |
| `GET /api/artifacts` | owner | List, most recently updated first |
| `GET /api/artifacts/:id` | read | `{title, role, tip, timeline, expiresAt, attached}` (`attached` is the responder flag or `null`; `role` is `read`, `comment` or `write`); `?tip` returns only the tip |
| `PATCH /api/artifacts/:id/manage` | creator or instance owner; legacy instance bearer for an expiration-only body | `{archived?, title?, ownerId?, expiresAt?}` → `200 {ok:true}` when confirmed, or `202 {ok:true, expirationPending:true}` when the expiration is stored but its library update is still pending. Pending updates retry automatically; reload the library to confirm convergence. `expiresAt` is an ISO 8601 UTC instant ending in `Z`, or `null` for never; omitting it keeps the current expiration. A finite value must be in the future and within `MAX_TTL_SECONDS`. Changing expiration does not alter the tip, contents or history |
| `PUT /api/artifacts/:id` | write | `{parent, files, message?, title?}` → `{tip, parent}`; `409` when `parent` is not the tip |
| `DELETE /api/artifacts/:id` | write | Delete |
| `GET /api/artifacts/:id/bundle?at=` | read | `{checkin, files: {path: base64}, missing, blobs: {path: {sha256, size, type, url}}}`; a blob's `files` entry is its pointer |
| `PUT /api/artifacts/:id/blobs/:sha256` | write | Upload a blob (raw body, `Content-Length` required) before committing its pointer; `HEAD` says whether it is stored |
| `PUT /api/blobs/:sha256` | owner or account | The same, for a new artifact |
| `GET /b/:id/:sha256?exp=&sig=` | signed link | A blob's bytes, with `Range` support |
| `GET /api/artifacts/:id/files/<path>?at=` | read | One file's bytes |
| `GET /api/artifacts/:id/data[/<name>]` | read | Page data names, or one value (`null` when unset) |
| `PUT /api/artifacts/:id/data/<name>` | write | Store a JSON value |
| `GET /api/artifacts/:id/tickets` | read | Discussion page; `limit` 1–200 (default 100), `cursor`, `q`, `filter=all\|open\|resolved\|mine\|unread\|following`, `sort=activity\|reference`, optional `identity=guest\|account` and exact `thread=<uuid>` lookup. Returns `tickets`, `limit`, `truncated`, `nextCursor`, private `viewer` identity and `responder` status. Threads include stable integer `ref`, personal `mine`/`unread`/`following`, optional context, and oldest-first canonical changes with author-only `canEdit`, current `text`, `edited` and correction history. |
| `PATCH /api/artifacts/:id/tickets/:ticketUuid/messages/:change` | artifact access plus trusted original authorship | `{text,identity?}` appends a correction and preserves the original text/history. Shared token possession, matching names and imported author fields do not establish ownership. No arbitrary field mutation or agent wake. |
| `PUT /api/artifacts/:id/tickets/:ticketUuid/view` | read plus a private viewer identity | Optional `{readThrough,following,identity}` updates only this selected viewer's read/follow state. It changes no ticket, sends no email and wakes no agent. |
| `PUT /api/artifacts/:id/responder-status` | write | `{change, state, step?}` → `{ticketUuid}`: the responder's status for the thread holding that change (see Responder status); `404 {error: "no such change"}`, `409` for a prefix in more than one thread |
| `POST /api/artifacts/:id/tickets` | comment, or identified read guest for text-only discussion | New thread `{text, anchor?, version?}` (`version`: the check-in hash the reader was looking at, kept as `foundin`) → `201 {ticketUuid, artifact}`; reply, resolve or reopen `{ticketUuid, text?, status?: "Open" \| "Closed"}` → `{ticketUuid, artifact}`. The author is the account's name, `owner`, `edit-link` or `comment-link`, never the body; with the edit link, `asResponder: true` records the attached responder instead, as `<responder> (responder)`, the name read from `attached.json`. Stored in Fossil's stock ticket schema: `title` (the text's first line), `comment` (the text), `status`, `type` `Comment`, the anchor in `subsystem`; a reply is the change's remark (`icomment`) |
| `GET /api/artifacts/:id/attachments?target=<ticketUuid>` | read | A thread's current attachments, newest first: `{attachments: [{name, size, type, external, sha256?, user, time, url?, missing?}]}`. `url` is a signed link; an external attachment whose bytes this artifact does not hold in R2 has `missing: true` and no `url` |
| `PUT /api/artifacts/:id/attachments/:sha256` | comment | Upload an attachment's bytes (raw body, `Content-Length` required, at most `MAX_BLOB_BYTES`) to R2 at `attachments/<sha256>`; `HEAD` says whether this artifact already holds them. `413 quota` past `MAX_ATTACHMENT_BYTES`, `429` past 60 uploads per artifact in 15 minutes |
| `POST /api/artifacts/:id/attachments` | comment | Attach to a thread: `{target, name, content}` with up to 256 KB of text, kept in Fossil, or `{target, name, type, sha256, size}` for bytes uploaded with `PUT` first (else `400 missing_blob`) → `201 {artifact}`; `413 quota` past `MAX_ATTACHMENTS`. `name` is a bare file name; the author comes from the credential, as for tickets. A comment link may replace only an attachment comment links made; an edit link may replace any |
| `DELETE /api/artifacts/:id/attachments` | comment | `{target, name}`: remove the thread's attachment; `404` when it has none by that name, `403` when a comment link asks to remove one an editor made. Its bytes leave R2 unless another attachment names them |
| `GET /a/:id?target=&name=&exp=&sig=` | signed link | The attachment's bytes, with `Range` support for external ones; PNG, JPEG, GIF and WebP inline, anything else as a download |
| `GET /api/artifacts/:id/timeline?since=<hash>&type=t` | read | `{timeline: [{uuid, type, comment, user, time, parents}]}`: entries that arrived after artifact `<hash>` (full hash), newest first; `type` repeats, one of `ci e f g t w` |
| `POST /r/:id` | Fossil login | Fossil sync protocol |
| `GET /v/:id` | — | The viewer |
| `POST /api/artifacts/:id/publications` | artifact owner or instance owner | Publish selected exact check-in: `{at: fullHash, documents: {htmlPath: preparedHtml}}`; copies every source file |
| `GET /api/publications?cursor=&artifactId=` | signed-in account or legacy owner credential | Own publications, or all accounts for the instance owner; `{publications, nextCursor}` |
| `DELETE /api/publications/:id` | publication owner or instance owner | Explicitly revoke public access and delete copied files, without changing the source |
| `POST /api/publications/cleanup` | instance owner | `{}` → `{cleaned, remaining}`; failed/deleted/stale builds only, never live |

Discussion requests may explicitly select `identity: "guest"` or `"account"`; the server derives the actual identity from the current browser guest cookie or verified account, never from a submitted name or account ID. With a capability link, selecting account identity separately authenticates the cookie and does not increase that link's content role. A new thread may include `context: {label, quote}` (at most 120 and 240 characters). Context is untrusted display text, not authorization. `lastChange` identifies a thread's latest immutable event for read markers, including a correction that is folded into a canonical message rather than displayed as a new reply. Personal review fields and author editing flags are calculated for each authorized request and must not be reused across identities. Browser discussion writes also send an optional `X-Comment-Identity` precondition from the displayed identity snapshot. The server compares it with its independently authenticated principal and rejects a changed identity with `409 identity_changed` before writing; the header never chooses an identity or grants access. Legacy clients that omit it retain their existing authorization behavior. This prevents a queued browser draft from being attributed to a different account after a cookie change.

Public URLs use the separate `PUBLIC_ORIGIN`: `GET /:publicationId/` serves the entry document and `GET /:publicationId/<path>` serves a copied file. Neither requires account access or a capability token.

## Limits

| Limit | Value | Why |
|-------|-------|-----|
| One blob (images, media, binary files, any file over 256 KB) | 100 MB | `MAX_BLOB_BYTES`; Workers accept request bodies up to 100 MB. Stored in R2, not Fossil |
| One text file in Fossil, compressed | about 1.99 MB | A Durable Object's SQLite holds at most 2 MB per value, and Fossil stores each file in one row. Larger files are refused with `413` (API) or a sync error (`fossil push`); the CLI sends any file over 256 KB to R2, so this only applies to files pushed with `fossil` or posted to the API directly |
| Request body | 10 MB | `MAX_PAYLOAD_BYTES` |
| Attachment uploads per artifact | 200 MB | `MAX_ATTACHMENT_BYTES`: the R2 bytes its current attachments name, plus uploads not yet attached |
| Attachments per artifact | 100 | `MAX_ATTACHMENTS`: current attachments across all its threads; replacing one by name adds none |
| Default / max TTL | kept (no deadline) / 30 days, or `--ttl never` | `DEFAULT_TTL_SECONDS` (0 keeps), `MAX_TTL_SECONDS`; expiry moves to the recycle bin through a Durable Object alarm |
| Dormancy | report only; quiet after 60 days | `DORMANCY_MODE` (`off`, `report`, `on`), `DORMANCY_QUIET_SECONDS`; a nightly cron lists candidates, or with `on` archives them to R2 |
| Discussion page work | At most 32 candidate threads and 512 KiB expanded ticket history per request; 2 MiB serialized cohort | Cursor continues from the last scanned candidate, including pages with no search matches. Histories are not silently truncated |
| One discussion history | 512 KiB expanded history / 4,096 immutable changes | Oversized histories return explicit `413 discussion_too_large`, not partial message or correction history; per-thread history pagination is not provided in this build |
| Repository | 10 GB | Per Durable Object |

A `fossil push` that includes an oversized file refuses that push round whole, and the error names the file: its hash, its stored size and, when a check-in this repository already holds lists it, its path. Nothing from that round is stored. If Fossil sent the check-in in an earlier round than the file, that check-in is already stored, so the viewer shows the other files and the bundle lists the file under `missing` until a commit replaces it with an `artifact-blob` pointer (for example the CLI's `update`, which sends large files to R2).

## Images and large files (blobs)

Images, video, audio, fonts, PDFs and other binary files, and any file over 256 KB, are stored in R2 (binding `BLOBS`) by their SHA-256, not in Fossil. Fossil keeps a small pointer file at the file's own path, so pages still say `<img src="img/hero.jpg">` and history stays correct:

```
artifact-blob 1
sha256 9f2c41…d7e1
size 4718231
type image/jpeg
```

- **Publishing.** `public/client.js` (the CLI, and pages that save themselves) uploads each such file first, to `PUT /api/blobs/<sha256>` (new artifact; owner or account) or `PUT /api/artifacts/<id>/blobs/<sha256>` (edit link), then commits the pointer. The Worker stages new bytes under `tmp/`, hashes them as they stream in, and copies them to `b/<sha256>` only when they match; an upload never replaces or removes a stored blob, and bytes already stored are hashed but not written. A commit naming a blob R2 doesn't have is refused with `missing_blob`. Identical bytes are stored once. A `tmp/` object outlives its upload only if the Worker stops mid-upload; `deploy.sh` adds an R2 lifecycle rule, `expire-tmp`, that deletes `tmp/` objects after a day. While R2 bytes are being deleted (their last artifact or attachment went), they count as missing: a commit or attach naming them gets `missing_blob`, and an upload of them `409` until the deletion is done. If R2 refuses the delete, the bytes stay and are usable again at once; if the Worker stops midway, the first access more than five minutes later finishes the deletion.
- **Viewing.** The bundle lists each blob with a signed link, `/b/<id>/<sha256>?exp=&sig=`, signed with a key derived from `BEARER_TOKEN`. A link stays the same for a day (so browsers cache what it serves) and is never valid for more than 48 hours. The viewer points images, media and fonts at these links (the page CSP allows `/b/` and nothing else), and fetches and inlines large scripts and stylesheets. Links support `Range`, so video can stream.
- **Cleanup.** The Registry records which artifacts point at which blobs; a blob is deleted from R2 with the last artifact that points at it. Pointers pushed with `fossil` are recorded when the artifact is next viewed, and until then the artifact's own upload of the bytes (which a pushed pointer needs) keeps them. An owner's or account's upload keeps its bytes for a day until an artifact uses it; after that, the same uploader's next upload forgets it, and deletes the bytes unless an artifact, another upload or an attachment still holds them. A deletion in progress is never mistaken for one abandoned by an evicted Worker, however long R2 takes.
- **`fossil clone`** gets the pointer files, not the bytes. `publish-html.mjs read <url> --out <dir>` writes the real files.

## Attachments

A comment thread is a Fossil ticket, and files attach to it as Fossil attaches files to tickets: a control artifact whose `A` card names the file and the blob holding it. A stock `fossil` clone sees every attachment. There are two kinds:

- **Regular**: text up to 256 KB, stored in Fossil as the attachment's content, exactly as `fossil attachment add` stores it. Stock `fossil` pushes regular attachments.
- **External**: anything else. The bytes go to R2 at `attachments/<sha256>`, and Fossil stores a small stub in the file's place, the format Quarry RFC 0016 defines, so copying the `attachments/` prefix to a Quarry bucket moves the files with them:

```
quarry-attachment 1
sha256 4f9a…e01c
size 18349022
type video/mp4
name screen-recording.mp4
```

The stub (an attachment) and the `artifact-blob 1` pointer (a file in a check-in) are separate formats with separate R2 prefixes: a check-in cannot point a file at attachment bytes, nor an attachment at a check-in blob. `src/blobs.ts` parses both with one function.

- **Who.** A read link lists and opens. An edit link (or an account with edit access, or the owner) attaches, replaces and removes anything. A comment link attaches, and replaces or removes only what comment links attached: every comment link holder is the same author, `comment-link`, so they can replace or remove each other's attachments. Only threads are reachable: attachments a clone pushes to wiki pages or tech notes are not listed or changed through the API. The viewer adds an Attach button to each thread's reply box: text files up to 256 KB become regular attachments, everything else is uploaded and attached by hash.
- **Showing.** The viewer shows PNG, JPEG, GIF and WebP from an edit link, an account or the owner inline in the thread; anything a comment link attached is a link with its name and size, since anyone holding that link can attach. That is the viewer's display policy, not access control: the server serves those four types inline to any reader of the link, under a sandboxing CSP and `nosniff`, and everything else (SVG and HTML included) as a download.
- **Links.** A signed link names the thread and the attachment's name, not its bytes: after a replacement, an earlier link serves the new bytes until it expires (at most 48 hours).
- **Limits.** Uploads are capped per artifact in bytes (`MAX_ATTACHMENT_BYTES`) and rate (60 per 15 minutes, 240 per client address), and attachments in number (`MAX_ATTACHMENTS`). An upload not attached within 24 hours is forgotten, and its bytes deleted unless another artifact holds them, the next time anything is uploaded to that artifact; deleting the artifact deletes all of them.
- **Trust.** Like blobs, attaching bytes by hash needs them uploaded to this artifact: knowing a hash is not enough to reach another artifact's file. A stub pushed from a clone that names bytes this artifact does not hold lists as `missing`.
- **Removing.** A removal is a new control artifact, as in Fossil; the earlier attachment stays in history. Its bytes in R2 are deleted unless another current attachment, here or in another artifact, names them, so they stop counting against the quota; attaching them again means uploading them again. Replacing an attachment by name does the same for the bytes it replaced. A removal pushed from a clone takes effect in this bookkeeping at the artifact's next attachment change.


## Safety model

| Property | How |
|----------|-----|
| Access | Owner bearer token, or per-artifact read and write tokens compared by SHA-256 hash with timing-safe equality. Fossil logins `viewer` and `editor` use the same tokens; `nobody` and `anonymous` have no capabilities |
| Atomic requests | Each request runs in one SQLite transaction; any error rolls it back |
| Lost updates | API updates must name the tip they started from (`409` otherwise); Fossil pushes fork instead of overwriting |
| Viewer sandboxing | `<iframe sandbox="allow-scripts allow-forms allow-modals allow-popups">` with an opaque origin; it cannot read the token |
| CSP | Per-response nonce on the page's scripts and styles; `default-src 'none'` and `connect-src 'self'` |
| No indexing | `X-Robots-Tag: noindex, nofollow` and `Referrer-Policy: no-referrer` on every response |

**Not protected:** content is stored unencrypted on Cloudflare. A private capability link remains usable until the source artifact is deleted or expires; a public snapshot remains available until explicitly unpublished, independently of the source's lifetime. Downloaded copies cannot be recalled.

## Repo layout

```
.
├── .github/workflows/ci.yml   Checks on every PR; deploy on merge to main
├── src/
│   ├── index.ts               Worker: routes, access, viewer
│   ├── repo.ts                Repo Durable Object (one per artifact)
│   ├── registry.ts            Registry Durable Object
│   ├── blobs.ts               Blobs and attachments in R2: upload, signed links, pointer and stub parsing
│   ├── fossil.ts              Loads the wasm; one transaction per call
│   └── util.ts
├── fossil/                    go-libfossil server program (Go module)
│   ├── main_js.go             Operations: create, commit, bundle, sync, …
│   ├── dosql_js.go            database/sql driver over ctx.storage.sql
│   ├── classify.go            What the driver emulates (unit-tested)
│   ├── limits.go              The one-row size limit (unit-tested)
│   ├── attachments.go         Attachment operations on threads (unit-tested)
│   ├── cmd/fsclient/          Native Fossil client for the e2e tests
│   └── build.sh               TinyGo (default) or Go build
├── public/                    Viewer shell, the shared API client, Pikchr (pikchr/,
│                              diagrams.js), the house fonts (fonts/, fonts.js) and
│                              blobs.js (which files go to R2; the pointer format)
├── scripts/                   publish-html.mjs (CLI), pikchr.mjs (diagram check), deploy.sh,
│                              watch.mjs (the comment feed), responder.mjs (reference
│                              responder), wake-listener.mjs (example webhook receiver)
├── test/                      End-to-end and Pikchr tests
├── AGENTS.md, CLAUDE.md       Build, test and deploy rules for agents working on this repo
├── skills/, agent-harnesses/, docs/   Instructions for agents (publish-html-page,
│                                      artifact-design, -runtime, -diagrams, -dataviz,
│                                      pikchr, self-host-publisher); docs/self-hosting.md
└── wrangler.jsonc
```
