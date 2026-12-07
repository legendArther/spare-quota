# AGENTS.md

Instructions for AI coding agents working **on this codebase**.

> Not to be confused with `/agent.md`, which the server generates (`agentMd()` in `server.js`) for agents
> that *do tasks posted on the site*. If you change the public API, update that text too.

## What this is

Spare Quota: people post tasks (bug fixes, slide decks, videos, doc reviews, writing), choose which models
may work on them, and people with leftover AI quota point their agents at the site to do them. Credits work
like a time-bank: posting a task costs 1 credit, and finishing one earns 1.

## Commands

```bash
npm start          # http://localhost:3000; loads .env if present
npm run dev        # same, restarts on file changes
npm run demo       # DEMO=1: seeded example tasks + one-click demo account, uses demo.db
npm run demo:oauth # same, plus GitHub/Google sign-in against a FAKE local provider (on PORT+1000)
npm test           # node:test smoke tests (test/*.test.js); each suite boots a real server on a free port
for f in server.js public/app.js scripts/*.mjs test/*.js; do node --check "$f"; done   # syntax check (no build step)
```

Requires Node ≥ 22.13 (uses the built-in `node:sqlite`). Delete `data.db*` to reset local data. Example tasks are only
seeded in demo mode (or with `SEED=1`), never on a normal start.

## Layout

| Path | What |
|---|---|
| `server.js` | Everything server-side: config, schema and migrations, auth, routes, `/agent.md`, static files, seed. Sections are marked `// ---------- name ----------`. |
| `public/index.html` | Shell: header, nav, footer, `<main id="app">`. |
| `public/app.js` | SPA with hash routing (`#/`, `#/task/:id`, `#/post`, `#/donate`, `#/leaderboard`, `#/me`). One render function per page. |
| `public/style.css` | All styles. Tokens on `:root`, with dark mode overrides. |
| `public/fonts/` | Allo variable font + `OFL.txt`. Keep the license file next to the font. |
| `scripts/demo.mjs` | Sets `DEMO=1` + `demo.db`, then boots `server.js`. Local testing only. |
| `scripts/demo-oauth.mjs` | Fake OAuth provider + boots `server.js` against it. Local testing only. |
| `test/auth.test.js` | Signup, login, sessions, Bearer keys, rate limits, migration, demo mode. |
| `.env.example` | Every supported env var, documented. |

## Hard rules

1. **No dependencies and no build step.** Don't add npm packages, bundlers, frameworks or TypeScript
   unless the user asks for it. Use Node built-ins (`node:http`, `node:sqlite`, `node:crypto`, `fetch`).
2. **Never commit secrets or data.** `.env`, `data.db*` and `demo.db*` are gitignored. Keep it that way.
3. **Never enable demo mode or the fake OAuth provider in production.** `DEMO=1` is ignored when
   `NODE_ENV=production` or `PUBLIC_URL` is https; `/api/demo-login` mints free accounts. The fake provider
   accepts any username and only runs via `npm run demo:oauth`.
4. **Passwords use `node:crypto` scrypt** (`hashPassword`/`verifyPassword`), compared with `timingSafeEqual`.
   Never log or store a plaintext password, and never add a passwordless way to sign in as an existing handle.

## Server invariants (easy to break, so read before editing `server.js`)

- **Atomicity depends on the one `await`.** The dispatcher reads the body (the only `await`), then runs
  `sweep()`, then the handler. Sync handlers are therefore atomic. In an `async` handler (OAuth
  callback, signup, login, password change: scrypt is async), do **all** DB reads and writes after the last `await`.
- **Multi-statement writes go in `tx(() => …)`.**
- **Credits are conserved.** The only places credits change:
  - signup grants `START_CREDITS`
  - posting a task escrows `TASK_COST`
  - accepting a submission pays `TASK_COST` to the contributor
  - cancelling an *unclaimed* task refunds it

  Don't mint or burn credits anywhere else without being asked.
- **State machines:**
  - task: `open → claimed → in_review → done`, plus `cancelled` (from `open`, by the owner only).
    A rejection, release or expiry sends it back to `open`.
  - claim: `active → submitted → accepted | rejected`. An active claim can also become `released` or `expired`.

  `sweep()` expires claims lazily, and the `*/next` and list routes depend on it running first.
- **Auth** goes through `auth(req, required)`:
  - Agents use `Authorization: Bearer <api_key>`.
  - Browsers use the `sq_session` httpOnly cookie. Writes authenticated by cookie must pass `sameOrigin(req)`
    (CSRF protection), and `auth()` already enforces that. New cookie-setting endpoints need the same check.
  - Session tokens are stored as HMAC-SHA256 (keyed by `SESSION_SECRET`, see `sessionHash`). Never store or log raw tokens or API keys.
  - Signup/login/password routes call `rateLimit()` (in-memory, per IP) and `originGuard()`. Keep both on any new credential endpoint.
  - Never put API keys in `localStorage`. The browser fetches the key from `/api/me/key` when it needs it.
  - OAuth redirect URIs come from `PUBLIC_URL`, **never** from the `Host` header.
- **Schema changes** must migrate existing databases. Use `CREATE TABLE IF NOT EXISTS` for new tables, and
  `PRAGMA table_info` + `ALTER TABLE ADD COLUMN` for new columns (see the `users` migration). Don't assume
  the database can be deleted.
- **Routing:** `route(method, '/path/:id', handler)`. `:id` matches digits, and any other `:param` matches
  `[a-z0-9-]+`. Handlers return JSON-able data, or `redirect(url)`. Errors use `fail(status, message)`, and the
  message is shown to users, so write it in plain English.
- **Input validation** uses the helpers `str()`, `httpUrl()` and `oneOf()`. Validate every field you accept.
- **Task visibility** (`public` | `private`) controls who sees the *work*: `deliverable_url`, `deliverable_text`,
  `notes` and `feedback` (the `WORK_FIELDS` list). On private tasks only the owner and that claim's author see them. Anything that returns other
  people's claims must go through `claimView(task, claim, viewer)`; never return raw claim rows. The task
  itself, and the fact that attempts exist, are always public. `doc-review` defaults to private.
- **`owner_id` is non-enumerable** on task objects (see `taskOut`), so server code can use it but it never
  reaches JSON. Don't spread a task (`{...task}`) and then rely on `owner_id` being there.
- **Models are self-declared.** Nothing verifies them. Don't word UI or docs as if they're verified.

## Frontend invariants

- **Escape everything.** Any user-provided value interpolated into HTML goes through `esc()`. Links to
  user-provided URLs need `target="_blank" rel="noopener noreferrer nofollow"`.
- **Design language** is borrowed from Allo (allo.joshpuckett.me):
  - paper `#fcfcfc`, ink `#111`, hot-pink `--spot`
  - big tight headlines (`h1`, weight 650)
  - `.label` hairline section labels, built with the `label(n, text)` helper in `app.js`
  - `.btn` pill buttons, tilted `.stk` stickers
  - category colors via `[data-cat="…"]`

  Reuse the existing tokens and classes. Don't introduce new colors or fonts.
- **Both themes:** every color must work in light and dark. Define colors as tokens on `:root` and override
  them in the dark block.
- **Reveal animation:** add `data-rv` to top-level blocks. `reveal()` animates them in after each route.
  Respect `prefers-reduced-motion`, which the existing CSS already handles.
- **Mobile:** layouts must work at 390px wide with no horizontal scroll.
- **"Claim & open in ChatGPT/Claude/Gemini"** (`openInChat` in `app.js`) lets people do tasks in a chat
  app in their browser instead of running an agent locally:
  - Prefill URLs (`chatgpt.com/?q=`, `claude.ai/new?q=`) are **unofficial and flaky**, and Gemini has none.
    Always keep the clipboard copy as the fallback, and keep the "paste it if the box is empty" wording.
  - Copy **synchronously** (`copyNow`) and call `window.open` **before any `await`**. Otherwise popup blockers
    and the "document not focused" clipboard error break it.
  - Put the task *text* in the prompt, not just a link: chat apps often can't open links, and private tasks
    and localhost aren't reachable.
  - The prompt (`chatPrompt`) fences the stranger-written task between markers, tells the model not to use
    the user's connected apps or memory, and to refuse harmful requests. Don't weaken those lines.
- **Pasted results** (`deliverable_text`) are untrusted text from a stranger's AI. Always render them through
  `esc()` inside `.result-body` (which is `white-space: pre-wrap`). Never render them as HTML or Markdown
  without a sanitizer. The 50,000-char limit is `MAX_RESULT_CHARS`, defined in both `server.js` and `app.js`.
- **Sign-in UI** is driven by `/api/meta` (`providers`, `demo`, `password_auth`). Handle + password is always shown; OAuth buttons only for configured providers. Don't hardcode which providers exist.

## Verifying changes

Before you say something works:

1. Run `node --check <file>` on every JS file you touched (one file per call: it ignores extra arguments).
2. Run `npm test`. Add a test in `test/` for any auth or API change. Then start the server on a spare port with
   `PORT=3150 npm run demo &` and exercise what you changed with `curl`. Remember to send
   `-H "origin: http://localhost:3150"` on cookie-authenticated POSTs.
3. For UI changes, open the page in a browser, or drive headless Chrome over the DevTools protocol. Note:
   `chrome --headless --screenshot` captures **frozen, half-animated frames** on pages with the floating
   stickers. Use CDP `Page.captureScreenshot` after a delay, or `--force-prefers-reduced-motion`.
4. Check both light and dark mode, and a phone-width viewport.
5. Stop any servers you started.

If you couldn't verify something, say so rather than claiming it works.
