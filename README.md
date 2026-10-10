# pi-search-tool

A [Pi](https://github.com/badgoodcompany/pi) extension exposing three web
tools backed by a Chrome/Chromium instance on the remote debugging port:

- **`google_ai_search`** — send a query to **Google AI mode** (Google Search AI) and
  get the synthesized answer plus a `### Sources` section.
- **`fetch_webpage`** — load a URL and return its main content as clean Markdown
  (JS-rendered pages handled, nav/footer/media stripped).
- **`extract_webpage_snippets`** — load a URL and return short context windows
  around each occurrence of a keyword/phrase (grep `-C` style).

The intended loop: `google_ai_search` produces an answer and source URLs; the
model then uses `fetch_webpage` for the full text or `extract_webpage_snippets`
for a specific passage.

All three tools reuse the same CDP engine and the same browser profile/port
(default `127.0.0.1:9233` — the profile the `~/Dev/chatbot` tool uses). If
the port is closed, the browser is auto-launched detached (minimized,
anti-throttling flags, same profile). The browser launcher retains its configured
display backend and feature flags. For example, `google-chrome-stable` reads
`~/.config/chrome-flags.conf`, so a configured X11/Xwayland backend is respected
even when the desktop session uses Wayland.

Browser launching and process ownership are imported from
`chatbot/lib/browser-launcher.js`, through the local dependency
`file:../chatbot`; they are not copied into this extension. The shared
launcher stops Chrome and its helpers on startup timeout, cancellation or caller
termination, including SIGKILL before startup completes. Ready persistent
browsers remain available across Pi sessions. Startup stderr is retained in
`<user-data-dir>/chatbot-launch.log`, capped at 64 KiB, without accumulating
temporary log directories. Run `/reload` in an existing Pi session after updating
the extension or shared launcher. The extension still owns its page and AI
interaction modules.

All three tools allow normal page resources, including JavaScript, stylesheets,
images, fonts and third-party API requests. Content is simplified only when
converting the rendered page to Markdown.

## Repository structure

```text
searchtool/
├── index.ts                 Canonical web tools
├── bin/ai-mode-search.ts    Standalone command-line entry point
├── lib/
│   ├── aimode.ts            CDP operations and owned Google conversations
│   ├── page-loading.ts      Page settling and distinct response-turn checks
│   ├── markdown.ts          Answer formatting and citation conversion
│   ├── webpage.ts           Main-content and bounded keyword extraction
│   ├── tool-contract.ts     Input validation and trusted Pi session ownership
│   └── output-files.ts      Private full-output files for truncated displays
├── test/                   Synthetic regression tests and requirement map
├── docs/                   Reconstructed-history provenance and source hashes
└── package.json            Dependencies and Pi extension registration
```

The CLI and Pi adapter call the same browser engine. `google_ai_search` returns
answer Markdown and source URLs; `fetch_webpage` returns a source page's main
Markdown content; `extract_webpage_snippets` returns keyword windows with offsets.
Long Pi results include a path to their full text. The Opsec VM relay and
deployment live in the separate Opsec repository; browser launching remains a
dependency of the chatbot project.

The first two commits reconstruct the engine and Pi integration from one
verified 13 September 2026 runtime archive. The next commit records the later
additions and current repairs. These commits were created on 9 October 2026;
they do not claim to recover original commit dates or separate historical
revisions. See [the history record](docs/HISTORY.md) and
[archived source hashes](docs/history-source.json).

## How each tool works

### `google_ai_search`

1. Connects to the browser (auto-launching if needed).
2. Opens a fresh tab and navigates to
   `https://www.google.com/search?udm=50&q=<query>`.
3. Dismisses consent banners and checks sign-in status (signed-out profiles can
   still answer). Reports persistent visible error UI or main-document network
   failures, including Google's plain-text initial-response failure message;
   hidden widgets, earlier failed turns and error phrases in the answer are not failures.
4. Waits for the response to stop changing (stable for 5–7 s), content requests
   to finish and visible generation/loading controls to clear. Answer progress
   extends the inactivity timeout. Short completed answers are accepted.
5. Extracts the response (LaTeX images → `$...$`, media stripped,
   "About this response" / "Share public link" boilerplate removed,
   `[object Object]` rendering bugs removed) and converts it to Markdown.
6. Turns inline citation links into `[n]` markers and appends a
   `### Sources` section (parsed from the "View related links" panel when
   available, otherwise from the citation buttons). Source URLs are resolved
   from Google `/goto` redirects to their real destinations, so they can be
   passed straight to `fetch_webpage`.
7. Returns the Markdown to the model (truncated to 50 KB / 2000 lines if
   larger, with the full text saved to a temp file).

Every Pi `google_ai_search` result includes a **`conversationId`** in its text
and details. Completed conversations retain their browser tab for later questions. Handles
belong to the Pi session that created them; another chat cannot continue them.

| Arguments | Operation |
| --- | --- |
| `query` | Start a new Google conversation |
| `query`, `followUp` | Start a new conversation and ask a second question within this call |
| `conversationId`, `followUp` | Ask a new question in that earlier conversation |
| `conversationId` | Resume its pending answer, or retrieve its latest completed answer |
| `conversationId`, `closeConversation: true` | Close that conversation |

Do not repeat `query` to resume: it starts a new conversation. Pending results
label partial text as incomplete; resume using the returned handle alone, without
resubmitting the follow-up. Missing, expired, closed and foreign handles produce
explicit errors. The tool never replaces a lost conversation with a fresh search.
Concurrent operations on one handle are rejected; different chats never share
pending searches by query text.

Conversations expire after 30 minutes of inactivity. The engine holds at most 32
conversations, including pending and active calls. Capacity eviction closes only
idle completed conversations; if none can be evicted, a new search fails explicitly.
Eviction also expires the handle. State lives
in the browser engine process, so an engine restart expires its handles. The
standalone CLI is one-shot and closes its conversation before exiting; use the Pi
tool or a long-running engine/API client for later follow-ups. Normal Pi quit or
reload closes that session's local conversations; remote VM conversations remain
subject to the service's retention limit and restart lifetime.

Follow-up submission selects a visible, explicitly identified conversation
composer and its own submit control. Completion requires a new visible response
turn after the previous turn, not a mutation of the previous answer. Extraction
uses that same turn and excludes hidden descendants. Each response's citations
are resolved within its own turn; unavailable source mappings are not borrowed
from another answer. Cancellation stops the owned browser operation and closes
its tab, including while waiting or extracting sources.

Queries are limited to 8,192 UTF-8 bytes, follow-ups to 4,096, and the full remote
request to 16,384. Unicode stays UTF-8 throughout the relay. The VM's 256 KiB
response limit returns an explicit error for oversized answers, with the handle,
rather than silently cutting the text and claiming completion. Pi's display
truncation is separately labelled and saves the full returned text in a private
random directory, with exclusive files that cannot follow existing symlinks.

When Google explicitly reports that the initial AI response was not generated,
`google_ai_search` retries once in a temporary, signed-out browser context.
This recovers profile/session-specific failures without changing the regular profile. The
temporary context retains its own follow-up conversation and pending-call
resumption, and is disposed when closed, cancelled, expired or its engine exits.
It does not use the regular profile's Google sign-in, personalization or paid
account features. Progress messages and the `browserSession` result detail
identify this recovery. A timeout, captcha, network error or failed follow-up
does not trigger it. Set `AI_MODE_FRESH_SESSION_FALLBACK=0` to disable recovery.

### `fetch_webpage`

1. Connects to the browser (auto-launching if needed).
2. Opens a fresh tab and navigates with normal resource loading.
3. Waits for page text to settle, pending document/script/stylesheet/XHR/fetch
   requests to finish and visible loading indicators to clear. Changing digits
   in clocks, counters and prices do not restart the text stability timer; new
   words and rows do. The extracted content retains the actual numeric values.
   This tolerance applies to `fetch_webpage` and `extract_webpage_snippets`;
   AI answers must still stop changing exactly. Static percentage meters, such as GitHub's language bars,
   are not loading indicators. Explicit busy states, loading-labelled bars and
   indeterminate progress still delay extraction. A slow image or iframe does not impose a
   separate 45-second window-load deadline. WebSockets, EventSource and media
   streams do not indefinitely block text extraction. A page that cannot settle
   within the configured wait reports a timeout instead of a finished article.
4. Extracts the main content with Readability. If nothing is found, or the result
   contains less than 20% of a page with over 2,000 characters of cleaned text,
   it uses broader content from the main region (or body), removing navigation,
   scripts and explicitly hidden markup. This prevents a small activity widget
   from replacing the actual sections of a landing page. Converts the result to
   Markdown with the shared turndown setup (media and marker elements removed).
5. Returns the title and Markdown to the model (truncated to 50 KB / 2000
   lines if larger, with the full text saved to a temp file).

### `extract_webpage_snippets`

1. Loads the URL the same way as `fetch_webpage`.
2. Converts the main content to text.
3. Finds every occurrence of the query (word-boundary match, with a plain
   substring fallback) and returns a context window of
   `±contextChars` characters around each, merging overlapping windows.
4. Returns the matches with their character offsets to the model.

`contextChars` must be an integer from 0 to 10,000 and `maxMatches` an integer
from 1 to 20. The conservative combined snippet budget must fit 50,000
characters; invalid combinations fail before loading the page. Unicode snippet
edges preserve surrogate pairs. Oversized rendered output is explicitly
truncated for Pi and the full result is saved securely, as for `fetch_webpage`.

## One-time setup

To use your Google account, log in to the dedicated profile once:

```bash
~/Dev/chatbot/chatbot-login
```

Signed-out profiles can also answer searches. `google_ai_search` works even if
the chatbot itself is not running. `fetch_webpage` and `extract_webpage_snippets`
visit destination sites directly and do not require a Google sign-in.

## Install for Pi

Use a Node version that supports direct TypeScript execution (validated with
Node 26.4.0). Dependency installation requires the existing chatbot project at
`../chatbot`, because `package.json` imports its shared browser launcher.
Run `npm ci` in this directory, then link the package into Pi's extensions directory:

```bash
ln -s /home/lewis/Dev/searchtool ~/.pi/agent/extensions/searchtool
```

If your pi instance uses a redirected agent dir (`PI_CODING_AGENT_DIR`),
link it there instead, or add the path to that dir's `settings.json`:

```json
{ "extensions": ["/home/lewis/Dev/searchtool"] }
```

Then start Pi (or `/reload` in an existing session). The extension enables
the `google_ai_search`, `fetch_webpage`, and `extract_webpage_snippets` tools for
every session automatically; they appear in the system prompt's `Available tools` section and are
callable by the model. Restored active selections using `search`, `fetch` or
`extract` are mapped to the canonical names without rewriting saved chats. The
old names are kept only in the internal name mapping, so they do not appear as
separate tools in `/tools`. New model calls use the canonical names. The CLI
still accepts these older subcommand names.

## Standalone CLI

Test the engine without Pi:

```bash
node bin/ai-mode-search.ts google_ai_search --query "What is the capital of France?"
node bin/ai-mode-search.ts google_ai_search --query "When is Astra released?" --follow-up "Now dig for leaks and prediction-market data."
node bin/ai-mode-search.ts fetch_webpage --url "https://example.com"
node bin/ai-mode-search.ts extract_webpage_snippets --url "https://example.com" --query "phrase" --context 80
```

Progress goes to stderr; the result goes to stdout.

## Configuration

Environment variables (all optional):

| Variable | Default | Meaning |
| --- | --- | --- |
| `CHROME_REMOTE_DEBUGGING_HOST` | `127.0.0.1` | Debug host |
| `CHROME_REMOTE_DEBUGGING_PORT` | `9233` | Debug port |
| `AI_MODE_URL` | `https://www.google.com/search?udm=50` | AI mode base URL |
| `AI_MODE_TIMEOUT_MS` | `180000` for `google_ai_search`; `120000` for `fetch_webpage`/`extract_webpage_snippets` | Search inactivity limit; navigation/page settling limit |
| `AI_MODE_MAX_WAIT_MS` | `600000` (at least the inactivity limit by default) | Maximum wait per AI response, including an actively growing answer |
| `AI_MODE_FRESH_SESSION_FALLBACK` | on | Retry one confirmed initial Google generation failure in an isolated signed-out context |
| `AI_MODE_SKIP_LOGIN_CHECK` | off | Skip the signed-in check |
| `AI_MODE_INCLUDE_SOURCES` | on | Toggle the Sources section |
| `CHROME_USER_DATA_DIR` | `~/.config/chromium-chatbot` | Profile dir for auto-launch |
| `CHROME_PATH` / `CHROMIUM_BIN` | auto-detected | Browser binary for auto-launch |

## Troubleshooting

- **"Not signed in to Google in the browser profile"** — run
  `~/Dev/chatbot/chatbot-login` once.
- **"Captcha detected"** — Google rate-limited the profile's traffic
  (common after many rapid `google_ai_search` queries). Wait a while, or open the
  profile interactively and clear the challenge.
- **"No Chrome found at 127.0.0.1:9233"** — the port is closed and
  auto-launch was disabled (`--no-launch`).
- **Browser startup failure** — an early exit reports the exit code or signal
  immediately, together with the last 8 KiB of browser stderr. If Chrome stays
  running but the port remains unavailable for 30 seconds, the timeout includes
  the same diagnostics. Startup stderr is retained in the browser profile's
  bounded `chatbot-launch.log`; failure messages include its path.
- **"Search pending"** — completion has not been confirmed within the wait limit.
  The tab is still open. In Pi, supply `conversationId` alone to continue waiting.
  Partial text must not be treated as a completed answer. One-shot CLI calls close
  their tab and cannot resume through another CLI process.

## Validation

Run `node --test test/*.test.ts` for startup, browser conversation, extraction,
ownership, CLI and secure-output regression tests. Browser cases require an
installed Chrome/Chromium binary (`CHROME_TEST_BINARY` overrides the default).
Browser integration tests use an isolated Chrome profile and local fixture pages;
they close the browser they create and do not use Google or your signed-in profile.
The Pi loader checks use `PI_TEST_SDK` or the local pinned Pi 0.84.2 SDK.
The Opsec packaging check uses `OPSEC_SEARCH_GUEST` or the local Opsec guest
source. Tests requiring an unavailable browser, SDK or Opsec source report a skip.

`test/requirements.json` maps the repaired behavior to its regression files.
The Opsec relay and service checks live in `~/tasks/opsec/tests/search/`: run
`node --test tests/search/test_service.mjs` and
`uv run python -m unittest discover -s tests/search -p 'test_*.py'` there.
These checks reproduce the audited failures with synthetic inputs, HTTP/socket
fixtures and local browser pages. They do not certify Google's changing DOM.
