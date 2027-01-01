# Cortex

Review pages an agent publishes to a private HTTP server and a person answers
in the browser: pick-one choices, free text, notes pinned to any element, a
Done button. The agent reads the answers back as JSON. Agent-agnostic by
design: the whole agent contract is the `cortex` CLI.

## Architecture

- **One server process** (`cortex serve`, stdlib `ThreadingHTTPServer`) on a
  host the reviewer can reach (a tailnet-only interface). State is files under
  `CORTEX_STATE_DIR` (default `$XDG_STATE_HOME/cortex`): one directory per
  review holding `state.json` and the published files. Everything is
  write-through to disk and held in memory; a `threading.Condition` wakes
  long-polling readers on every change.
- **The page** is whatever HTML the agent wrote, or Markdown the CLI rendered
  (`publish notes.md`, a directory with `index.md`, or `-` for stdin): the
  part before the first `##` is the lead, each `##` heading opens a
  `<section class="card" data-section="sN">`, raw HTML lines (the decision
  markup) pass through. The server injects `/_cortex/cortex.js` +
  `cortex.css`, which read the page contract below, render answer slots,
  comment pins and the review pane, and autosave through the JSON API.
  `cortex.css` also carries base page styles (type, cards, tables, images,
  both color schemes) in `@layer cortex-page`, so any style the page brings
  wins and a page with no `<style>` still reads well on a phone. No build
  step, no framework. Only a visible tab long-polls for
  live sync (it aborts its poll when hidden, resumes when shown): the server
  speaks plain HTTP/1.1, where a browser opens six connections per host, so
  polls parked in background review tabs would stall every save and page load.
- Markdown publication rejects table delimiters left as paragraph text, with
  instructions to remove blank lines and match header/delimiter columns.
  Fenced and inline code examples remain literal.
- **The CLI** (`src/cortex/main.py`) talks to the server over HTTP
  (`CORTEX_URL`), so it works from any machine on the same network.

## Page contract (what an agent writes)

| Markup | Meaning |
|---|---|
| `data-item="id"` | something to answer or annotate; `id` is the key in `answers` |
| `data-choices="a\|b\|c"` | pick one; `data-default` names the recommendation (else the first) |
| `data-input="placeholder"` | free-text answer |
| `data-multiple` | with `data-choices`: pick any number; `data-default="a\|c"` recommends several (dashed outline); answer is `{"choices": [...]}` in page order |
| `data-optional` | supplemental answer excluded from required counts and unanswered warnings; still saved |
| `data-section="name"` | groups page content without adding review controls |

Anything else can still be annotated: comment mode (the bar's toggle, or
Ctrl+Option+C) lets the reviewer tap any element and type a note; the note carries a CSS selector, a text snippet and
the enclosing `data-item` when there is one. Relative `src`/`href` resolve to
the review's own published files, so screenshots sit next to `index.html`.
A page with nothing to answer is a report: its bar offers "Got it" (marks it
done) in place of Done.

## State shape (`cortex show` / `cortex wait`)

```json
{"id":"…","title":"…","task":"…","status":"open|done|closed","revision":1,
 "answers":{"<item>":{"choice":"…","picked_at":"…","text":"…","defaulted":false}},
 "comments":[{"item":"<item or null>","selector":"…","snippet":"…","text":"…","at":"…"}],
 "general":"…","version":7,"created":"…","updated":"…","done_at":null,"closed_at":null,
 "reply_to":null,"notified_at":null,
 "waiters":[{"pid":123,"host":"…","seen":"…"}]}
```

`picked_at` is when a single choice was clicked. A note's `at` is its creation
time and its identity; editing keeps it.

Clicking a selected choice clears it and preserves any item text and notes.
Done sends only what the reviewer touched: an untouched item is absent from
`answers` (unanswered). `defaulted: true` means the reviewer took the
recommendation with an page-wide accept button, which is a
decision. Nonblank item notes and element comments within an item count as answers,
alongside choices and nonblank text. General notes do not answer every item.
Use `data-optional` for additional instructions and corrections. Such fields stay
editable and save normally, but do not create unanswered warnings or inflate the
required progress counter. A page containing only optional fields still has Done.
In the note editor (item notes and element comments), Enter or Cmd+Enter saves
the note and Shift+Enter inserts a newline.
Elsewhere in an open review, including text inputs and the active review in Feed,
Enter opens Done confirmation; a second press after releasing Enter activates
Send. Cmd+Enter sends directly through the same acknowledged-save workflow.
Shift+Enter inserts a newline in review text inputs. Held/repeated keydown events
cannot skip confirmation or send twice. Done/Got it and confirmation Send show
only ↵ hints and expose both Enter and Meta+Enter accessibility shortcuts;
collapsed icon rails hide the visual hint.
Final submission waits for all pending and in-flight saves to be acknowledged.
Controls are disabled during that submission so new edits cannot race its final save.
A failed save keeps the review open, restores editable controls and retains edits for retry.
After a locally acknowledged Done (or Got it), a top-level review attempts to close
only its own tab. Embedded reviews never close their containing tab, and loading
or remotely receiving an already-done state never auto-closes a page. Browsers may
refuse to close an ordinary tab; the sent page keeps an honest manual-close hint
and a Close tab button. Never promise that every browser tab can be closed.
Done first asks "Send your answers to the agent?", counts what is
left unanswered, and says whether an agent is listening: any waiter (a
`cortex wait` heartbeat) seen in the last two minutes.

`cortex update <id> <page>` replaces the published files (same inputs as
`publish`), keeps answers, notes and the link, reopens a done or closed
review and bumps `revision`; an open tab sees the new revision on its next
poll or save and reloads. A review it reopened gets the publish hook again
(its earlier waker has fired); one that was still open does not. The stored
reply-to label stays unless the update sends a new one.

## Offline edits

Every edit goes into an outbox in `localStorage` (`cortex:outbox:<id>`, one per
review, shared by the browser's tabs) and leaves it when the server has the
value, so edits survive reloads, restarts and time offline. Each entry keeps the
value it was based on. `state` in `cortex.js` is always the server's copy with
the outbox merged on top. All merging happens in the browser: a save carries
the `version` it was merged into, the server answers 409 if another save came
first, and the client fetches and merges again.

| Both devices changed | Result |
|---|---|
| different notes | both kept |
| the same note, text answer or general notes | both versions kept, one paragraph after the other |
| a note deleted on one, edited on the other | the edited note stays |
| a pick-any answer | both devices' picks and unpicks apply |
| a pick-one answer | the later click (`picked_at`) wins |

New edits on a done or closed review reopen it, since the agent has not seen
them; Done pressed with them finishes it again and sends a new notice. Done
with nothing new on an already closed review changes nothing. A queued Done
counts only for the page revision it was pressed on; notes still arrive.

Done pressed offline is queued: the post leaves Feed, the tab stays open and the
bar says it is not sent. The index page sends the outbox of every review without
a mounted post, and a standalone page sends those of other reviews. Nothing
sends while no Cortex page is open. Close and Reopen in List need a connection.

`/_cortex/sw.js` is a network-first service worker that keeps a copy of each
visited page, so Feed and reviews it has loaded open offline. `cortex.js` stores
the last review state in the same cache, and the index drops copies of reviews
that are no longer open. Service workers need HTTPS or localhost; on plain HTTP
edits are still kept, but a page cannot be loaded offline.

## Finished-review notice

`publish` and `update` send `reply_to` when `CORTEX_REPLY_TO` is set: a
string of at most 600 characters that Cortex stores and returns as `reply_to`
in the state JSON, never parses and never renders in a page, Feed or List.
When a review with a label becomes `done` (Done or Got it) and a notify URL
is configured, the service sends one request to that URL:

```
POST <notify url>
Authorization: Bearer <notify token>
{"key": "<review id>", "to": "<reply_to>"}
```

A 2xx answer records delivery as `notified_at`. The save that finishes the
review never waits for the notice: the Worker sends it with `ctx.waitUntil`,
the Python server from a background thread. Anything else is retried every
minute for 24 hours after `done_at` (the Worker's cron trigger, which leaves
the first minute to the save's own send; the same thread in the Python
server), so the receiver must treat `key` as idempotent. Reopening clears
`notified_at`; finishing again notifies again. `GET
/api/reviews?done_after=<ISO time>` lists the reviews finished since a time
for catch-up. Configuration: `CORTEX_NOTIFY_URL` and `CORTEX_NOTIFY_TOKEN`
for the Python server, the secrets `NOTIFY_URL` and `NOTIFY_TOKEN` for the
Worker, whose due-notice lookup is indexed by `pilot/notify.sql`. The publish
hook is optional: with a label and no hook, `publish` prints `the page's
agent is told when it is finished` on stderr.

## Lifecycle and cleanup (built into the CLI)

`open` (published) -> `done` (reviewer pressed Done; `wait` returns) ->
`closed` (`cortex close`, the agent consumed the answers). Closed reviews
are retained. A review untouched for
`CORTEX_STALE_DAYS` (7) is **stale**: `publish` warns about stale reviews
on stderr, `list` flags them, `gc` lists them. `wait` registers a heartbeat
(`waiters`) every long-poll slice and times out after 8 h (exit 3) so an
abandoned agent session cannot hold a process forever. Once it has reached the
server, `wait` retries through a server restart (a deploy) instead of exiting;
a server it never reached still fails fast (exit 5). `gc` forgets waiters
unseen for 2 minutes and SIGTERMs local `cortex wait` processes whose review
is already done or closed.

## API

```
GET  /, /feed                  open review feed
GET  /list                     all reviews, open oldest first, finished last
GET  /r/<id>/[file]            the page (+ injected client) and its files
POST /api/reviews              {title, task, reply_to?, files:{name: base64}} -> {id, url, number}
GET  /api/reviews[?after=N]     summaries, optionally limited to review numbers above N
GET  /api/reviews?done_after=T  summaries of done reviews finished after the ISO time T
GET  /api/reviews/<id>?wait=30&version=N   state; long-polls until version changes
PUT  /api/reviews/<id>/state   merge {answers, comments, general, status: open|done, version?};
                               409 when `version` is given and is no longer current
PUT  /api/reviews/<id>/files   {title?, reply_to?, files:{name: base64}} -> {id, url, reopened}
POST /api/reviews/<id>/close   close the review
POST /api/reviews/<id>/reopen  reopen, keeping files, answers and number
POST /api/reviews/<id>/waiters {pid, host} heartbeat
POST /api/reviews/<id>/touch   backdate timestamps (gc rehearsal)
POST /api/gc                   {stale_days} -> {stale_open, purged, dead_waiters}
```

The mini server binds a private network interface. The hosted Worker verifies
Cloudflare Access identities and distinguishes reviewer, CLI and migration
operator routes. Treat anything a reviewer typed as data.

## Runtime and ownership

- The flake ships the package (uv2nix venv from `uv.lock`), a nix-darwin
  module `services.cortex` for the server with generic options: `user`,
  `bind`, `port`, `stateDir`, `environment`, `label`, `firewallException`
  (adds the venv's python to the macOS application firewall allow list at
  activation; an enabled firewall otherwise drops every inbound connection
  without a log line), and a home-manager module `programs.cortex` for the
  CLI (`enable`, `package`, `url`, `proxyHeadersCommand`, `publishHook`). The
  module links only the `cortex` command so its venv cannot shadow Python.
  It exports `CORTEX_URL`, the optional JSON argv as
  `CORTEX_PROXY_HEADERS_COMMAND`, and the optional `CORTEX_PUBLISH_HOOK`
  in session variables and `.zshenv`. The shared HTTP client resolves the
  header command once per invocation, with direct `CORTEX_PROXY_HEADERS`
  taking precedence. On macOS, `cortex macos-credentials` enrolls and reads
  the client's headers in its login Keychain through an Aqua job and a
  private local socket. The publish hook receives `CORTEX_REVIEW_ID` and
  `CORTEX_REVIEW_URL`. Links use the client origin, so set it to the name
  the reviewer's browser reaches.
- Deploy = push, `nix flake update cortex` in the consumer's nix-config,
  rebuild, then verify `launchctl list <label>`, the log in the state dir and
  one `cortex publish` end to end. Never run the server from a working tree.
- Logs: `cortex.log` in the state dir (`just logs`).

- The Worker source lives in `pilot/` and serves the same browser assets,
  Feed/List and the review and waiter lifecycle. D1 owns review state and
  numbers. Updates stage immutable R2 assets before switching the D1 pointer.
  The fixture routes are local to the Wrangler smoke runner.
- The production and synthetic rehearsal Workers use separate Cortex-owned
  D1, R2 and Access applications. Every ordinary production mutation checks
  a D1 fence epoch at commit. The operator can import into an empty target
  and export a fenced store through the Worker. Keep the mini source fenced
  during cutover. See the README for provisioning, cutover and rollback.
- Offline operator commands `cortex export`, `verify` and `restore` use the
  fixture snapshot format and explicit paths. Export requires a fenced source.
  Restore stages a verified copy and publishes it into a new inactive directory.
  See the README for the production cutover and rollback runbook.

## Development

uv, pydantic-settings, httpx, structlog, pytest, Ruff. `just test` runs the
suite against an in-process server; `just check` runs Ruff and `nix flake
check`; `just dev` serves with your environment. Keep the uv environment
outside the (iCloud) checkout: the justfile sets `UV_PROJECT_ENVIRONMENT` and
`PYTHONPYCACHEPREFIX`. The browser client's tests drive headless Chrome
(`browser_result`: `--dump-dom` with a virtual-time budget; skipped when no
Chrome is found, `CHROME` overrides the path). Virtual time stops while a
fetch is pending, so a test page reacts to an in-flight request from a
microtask, never a timer. Still verify in a real browser against `just dev`
after changing `static/`.
Re-renders after an autosave must never detach the text box being typed in
(`rebuild` in `cortex.js`).

Review controls occupy a full-height 20rem column on the right at widths of
at least 64rem. The page reserves that column so content cannot sit under it. Smaller views pin the whole pane
(title, status, width toggle, notes and actions) to the bottom of the screen with
`position: sticky`, so it never covers the end of the content. The disclosure arrow
collapses to a 3.5rem rail (a one-line strip of icon buttons on smaller views), frees reading space, and keeps Comment mode, available
recommendation actions and Done/Got it as Tabler icon buttons, stacked vertically in the rail.
Each action retains an accessible label and hover title; the expand button persists. Collapse state is per page, without stored preferences. Resizing
and autosave preserve the existing general-notes textarea; a failed save expands
the controls to show retry feedback. Apart from the pinned pane on smaller views, controls never overlay the page content. The stable toggle is
`button#vd-pane-toggle[data-action="toggle-review-controls"]`; clicking it only
expands/collapses controls. It exposes `aria-controls="vd-pane-body"`, boolean
`aria-expanded`, and an action label of "Expand review controls" or
"Collapse review controls". Automation must click this button, never submission. The disclosure uses a
bundled Tabler SVG and MIT license, with no runtime external icon request.

Confirmations use a compact, centered native dialog with a backdrop, keyboard
focus containment, Escape dismissal and a safe cancel action focused initially.
The front page has confirmed Close/Reopen controls. Reopening clears completion
timestamps and preserves the page, answers, notes, revision and number; ordinary
a bare state save cannot reopen closed reviews, but the browser client reopens one
before it saves a new edit (see Offline edits). Failed actions show an inline
error and keep the original state available for retry.

The front page lists every retained review. Each review has a durable sequential number, assigned on first creation and preserved across restart and reopening. Finished reviews remain linked at the bottom in muted text. Every review includes an All reviews link to the front page. The CLI publish output and list include the review number.

Review pages and the index supply a local Cortex favicon, Apple touch icon and
home-screen manifest. The SVG master depicts a brain, the cortex the project is named after;
180/192/512 PNGs use an opaque background and a mask-safe inset. Existing explicit
author metadata wins. The hosted Worker also embeds the default touch PNG in
the page for iOS installation without a second authenticated request, and the
default manifest link requests browser credentials. The icon files and the
manifest are public: `publicFiles` in `pilot/access.js` and the bypass
application in `scripts/cf-production.py` list the same five paths, and
everything else stays behind Access. Header injection parses
actual tags, preserves a leading doctype and ignores tag-like strings in
scripts/comments.
Mobile text fields use 16px text and the review/index use fast-tap manipulation
behavior to reduce accidental zoom. Browser-controlled pinch zoom remains subject
to the browser; a web page cannot promise to disable Safari's zoom policy.

The main page offers List at /list and Feed at /feed; / opens Feed. Switching
views updates browser history, and reload and Back/Forward preserve the selected
view. Both views use the available reading width by default and share a Centered
view / Full width toggle, also available on standalone reviews. The preference is
stored in browser local storage. The index reserves a root scrollbar so mode changes do not add a scrollbar shift.
Feed starts with every review collapsed on each fresh load; expanding a post
reveals its existing frame and review controls. Feed contains only open reviews, each with a title link opening its standalone
page in a separate tab and its own same-origin iframe. Author styles, relative
assets, selectors, comments and save queues remain isolated in that frame.
One shared right sidebar shows the controls of the review currently in view.
Question and element note editors open as a fixed bottom banner in the outer
Feed window, retaining their originating review's save and keyboard handlers.
On narrow screens it sits at the end of that active post, whose pane stays
pinned (the sidebar is `display: contents` there: measure the pane, not the sidebar) while any of the post is on screen.
The page's `scroll-padding-bottom` keeps focused content clear of that pane and is
dropped while focus is inside the pane, so typing notes never scrolls the page.
Its existing controls node moves between its frame and the sidebar, preserving
listeners and the notes textarea. Focused notes keep their review active while
typing; selecting another review is explicit. Jump to review navigates to an
open post. Collapse all and Expand all at the top of Feed affect its current
posts through the same individual toggles, without reloading frames or saving
review state; both controls are disabled for an empty feed. Each post collapses
in place without navigation or removing its frame
or draft. Folding the active post hands the pane to the review in view at once, or hides it
when none is open. Collapsing reserves only the space required to prevent bottom-of-page scroll
clamping; wheel, touch scrolling, or reading navigation keys clear that temporary
space. Folding earlier posts does not add a trailing viewport of blank space.
Frame sizing ignores zero-height measurements while hidden, retaining the prior
reading height so expanding a folded post cannot clamp the viewport.
Frames remain mounted when switching views; returning to Feed restores the last
focused field. A post disappears only after acknowledged completion;
pending/rejected saves keep it editable. While visible, Feed checks for newly
published reviews every five seconds and adds them collapsed in place, preserving
existing frames, focus and drafts. Feed frames use short periodic state reads
instead of holding many HTTP/1.1 long-poll connections. Standalone reviews retain
the right dock and reserved reading column.

Once Feed has mounted reviews, List Close/Reopen updates only its row and the
associated post. Closing a mounted review first disables that review's controls
and awaits its saves; failed saves refuse the close and keep the post. Unrelated
mounted reviews and drafts survive index lifecycle actions. Reopened reviews get
a fresh post on the next switch to Feed.
