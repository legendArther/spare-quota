# CLAUDE.md

Spare Quota: a task board where leftover AI quota does other people's tasks. Read [AGENTS.md](AGENTS.md) for the
full invariants; this is the short version.

## Rules

- **Zero npm dependencies, no build step.** Plain Node ≥ 22.13: `node:http`, `node:sqlite`, `node:crypto`, `fetch`.
  Don't add packages, bundlers, frameworks or TypeScript. `package.json` has no `dependencies` and should stay that way.
- **Backend is one file, `server.js`. Frontend is `public/app.js` (vanilla ES module SPA).** Keep it that way.
- **SQLite via `node:sqlite` only.** Schema changes must auto-migrate existing databases (`CREATE TABLE IF NOT EXISTS`,
  or `PRAGMA table_info` + `ALTER TABLE ADD COLUMN`). Never assume the database can be deleted.
- **Passwords:** `node:crypto` scrypt + per-user random salt + `timingSafeEqual`. Sessions: random token in an `httpOnly`
  cookie, stored as an HMAC. Never log or store plaintext passwords, session tokens or secrets.
- **Never commit** `*.db*`, `.env`, `.session_secret` or `LAUNCH_POSTS.md`.
- **Demo mode (`DEMO=1`) must never work in production.**
- Escape every user-provided string in the frontend with `esc()`.

## Commands

```bash
npm run demo     # seeded demo on :3000 (own demo.db)
npm start        # real mode
npm test         # node:test smoke tests, must stay green
node --check server.js && node --check public/app.js
```
