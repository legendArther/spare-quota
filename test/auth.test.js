// Smoke tests for handle + password auth. Each suite boots a real server.js on a free port with a temp database.
// Run: npm test
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const SERVER = fileURLToPath(new URL('../server.js', import.meta.url));

const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer();
  s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
  s.on('error', reject);
});

async function startServer(extraEnv = {}, { prepare } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'sq-test-'));
  const dbPath = path.join(dir, 'test.db');
  prepare?.(dbPath);
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', SERVER], {
    env: { PATH: process.env.PATH, PORT: String(port), PUBLIC_URL: base, DB_PATH: dbPath, ...extraEnv },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('server did not start:\n' + log)), 10_000);
    const onData = (d) => { log += d; if (log.includes('running on')) { clearTimeout(t); resolve(); } };
    child.stdout.on('data', onData); child.stderr.on('data', (d) => { log += d; });
    child.on('exit', (code) => { clearTimeout(t); reject(new Error(`server exited (${code}):\n${log}`)); });
  });
  child.removeAllListeners('exit');
  return {
    base, dbPath, dir, log: () => log,
    stop: () => new Promise((resolve) => { child.once('exit', () => { rmSync(dir, { recursive: true, force: true }); resolve(); }); child.kill(); }),
  };
}

// Minimal cookie-aware client. Sends an Origin header like a browser does.
function client(base) {
  let cookie = '';
  return {
    get cookie() { return cookie; },
    async req(method, url, body, headers = {}) {
      const res = await fetch(base + url, {
        method,
        headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}), ...headers },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const set = res.headers.getSetCookie().find((c) => c.startsWith('sq_session='));
      if (set) cookie = set.split(';')[0].endsWith('=') ? '' : set.split(';')[0];
      return { status: res.status, headers: res.headers, setCookie: set, json: await res.json().catch(() => null) };
    },
    post(url, body, headers) { return this.req('POST', url, body ?? {}, { origin: base, ...headers }); },
    get_(url, headers) { return this.req('GET', url, undefined, headers); },
  };
}

// ---------- main suite ----------
let srv;
before(async () => { srv = await startServer({ SIGNUP_LIMIT: '100', LOGIN_LIMIT: '100' }); });
after(async () => { await srv.stop(); });

test('meta advertises password auth, no OAuth providers, no demo mode', async () => {
  const { json } = await client(srv.base).get_('/api/meta');
  assert.equal(json.password_auth, true);
  assert.deepEqual(json.providers, []);
  assert.equal(json.demo, false);
});

test('production-style server starts empty (no seeded fake tasks)', async () => {
  const { json } = await client(srv.base).get_('/api/tasks');
  assert.equal((json.tasks ?? json).length, 0);
});

test('signup creates an account, sets an httpOnly session cookie and grants credits', async () => {
  const c = client(srv.base);
  const r = await c.post('/api/signup', { handle: 'alice', password: 'correct horse battery' });
  assert.equal(r.status, 200);
  assert.equal(r.json.handle, 'alice');
  assert.equal(r.json.credits, 3);
  assert.match(r.setCookie, /^sq_session=[0-9a-f]{64}/);
  assert.match(r.setCookie, /HttpOnly/);
  assert.match(r.setCookie, /SameSite=Lax/);
});

test('password is stored as scrypt with a random 16-byte salt, never in plaintext', async () => {
  const c = client(srv.base);
  await c.post('/api/signup', { handle: 'salty1', password: 'same password 123' });
  await c.post('/api/signup', { handle: 'salty2', password: 'same password 123' });
  const db = new DatabaseSync(srv.dbPath, { readOnly: true });
  const rows = db.prepare("SELECT handle, password_hash FROM users WHERE handle IN ('salty1','salty2') ORDER BY handle").all();
  db.close();
  const parts = rows.map((r) => r.password_hash.split('$'));
  for (const p of parts) {
    assert.equal(p[0], 'scrypt');
    assert.equal(p[4].length, 32, 'salt is 16 bytes (32 hex chars)');
    assert.equal(p[5].length, 128, 'derived key is 64 bytes');
  }
  assert.notEqual(parts[0][4], parts[1][4], 'salts differ per user');
  assert.notEqual(parts[0][5], parts[1][5], 'same password -> different hashes');
  assert.ok(!rows.some((r) => r.password_hash.includes('same password')));
});

test('invalid handles and short passwords are rejected', async () => {
  const c = client(srv.base);
  for (const handle of ['ab', 'x'.repeat(25), 'has space', 'bad!chars', 'dots.not.ok', '']) {
    const r = await c.post('/api/signup', { handle, password: 'longenough1' });
    assert.equal(r.status, 400, `handle ${JSON.stringify(handle)}`);
  }
  const short = await c.post('/api/signup', { handle: 'shortpw', password: '1234567' });
  assert.equal(short.status, 400);
  assert.match(short.json.error, /at least 8/);
  const missing = await c.post('/api/signup', { handle: 'nopw' });
  assert.equal(missing.status, 400);
});

test('handles are case-insensitive; duplicates are rejected with 409', async () => {
  const c = client(srv.base);
  assert.equal((await c.post('/api/signup', { handle: 'dupe-user', password: 'password one' })).status, 200);
  assert.equal((await c.post('/api/signup', { handle: 'dupe-user', password: 'password two' })).status, 409);
  assert.equal((await c.post('/api/signup', { handle: 'DUPE-USER', password: 'password two' })).status, 409);
});

test('wrong password and unknown handle are both rejected with the same 401', async () => {
  const c = client(srv.base);
  await c.post('/api/signup', { handle: 'bob_1', password: 'bobs password' });
  const bad = await client(srv.base).post('/api/login', { handle: 'bob_1', password: 'not his password' });
  const ghost = await client(srv.base).post('/api/login', { handle: 'nobody-here', password: 'whatever123' });
  assert.equal(bad.status, 401);
  assert.equal(ghost.status, 401);
  assert.equal(bad.json.error, ghost.json.error);
  assert.equal(bad.setCookie, undefined);
});

test('login works (handle is case-insensitive) and the cookie session persists across requests', async () => {
  const signup = client(srv.base);
  await signup.post('/api/signup', { handle: 'carol', password: 'carols password' });

  const c = client(srv.base);
  assert.equal((await c.get_('/api/me')).status, 401, 'no session yet');
  const login = await c.post('/api/login', { handle: 'CAROL', password: 'carols password' });
  assert.equal(login.status, 200);
  assert.match(login.setCookie, /HttpOnly/);

  const me1 = await c.get_('/api/me');
  const me2 = await c.get_('/api/me');
  assert.equal(me1.status, 200);
  assert.equal(me1.json.user.handle, 'carol');
  assert.equal(me1.json.user.has_password, true);
  assert.equal(me2.json.user.handle, 'carol');

  // Cookie-authenticated writes must come from our own origin (CSRF guard).
  const cross = await c.req('POST', '/api/me/key/rotate', {}, { origin: 'https://evil.example' });
  assert.equal(cross.status, 403);
  const same = await c.post('/api/me/key/rotate');
  assert.equal(same.status, 200);

  // Logging out kills the session server-side, not just the cookie.
  const stale = c.cookie;
  assert.equal((await c.post('/auth/logout')).status, 200);
  const replay = await client(srv.base).get_('/api/me', { cookie: stale });
  assert.equal(replay.status, 401);
});

test('Bearer API key: view and rotate it with a cookie session, then authenticate with it', async () => {
  const c = client(srv.base);
  await c.post('/api/signup', { handle: 'dave', password: 'daves password' });
  const key1 = (await c.get_('/api/me/key')).json.api_key;
  assert.match(key1, /^sq_[0-9a-f]{48}$/);

  const agent = client(srv.base);
  const viaKey = await agent.get_('/api/me', { authorization: `Bearer ${key1}` });
  assert.equal(viaKey.status, 200);
  assert.equal(viaKey.json.user.handle, 'dave');
  assert.equal(agent.cookie, '', 'Bearer requests do not mint cookies');

  const key2 = (await c.post('/api/me/key/rotate')).json.api_key;
  assert.notEqual(key1, key2);
  assert.equal((await agent.get_('/api/me', { authorization: `Bearer ${key1}` })).status, 401, 'old key stops working');
  assert.equal((await agent.get_('/api/me', { authorization: `Bearer ${key2}` })).status, 200);
  assert.equal((await agent.get_('/api/me', { authorization: 'Bearer sq_nope' })).status, 401);

  // A key can also be traded for a browser session.
  const browser = client(srv.base);
  assert.equal((await browser.post('/auth/key', { api_key: key2 })).status, 200);
  assert.equal((await browser.get_('/api/me')).json.user.handle, 'dave');
});

test('an agent can post a task with Bearer auth after signing up (end to end)', async () => {
  const c = client(srv.base);
  await c.post('/api/signup', { handle: 'erin', password: 'erins password' });
  const key = (await c.get_('/api/me/key')).json.api_key;
  const r = await client(srv.base).req('POST', '/api/tasks', {
    category: 'code', title: 'Fix the thing', body: 'It is broken in a specific way.', done_when: 'A PR with a passing test.',
    models: [], difficulty: 'easy',
  }, { authorization: `Bearer ${key}` });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal((await c.get_('/api/me')).json.user.credits, 2, 'posting escrows one credit');
});

test('cross-site signup/login from a browser is refused', async () => {
  const c = client(srv.base);
  const r = await c.req('POST', '/api/signup', { handle: 'csrf-user', password: 'password123' }, { origin: 'https://evil.example' });
  assert.equal(r.status, 403);
});

test('passwordless handle signup is gone; demo-login is disabled outside demo mode', async () => {
  const c = client(srv.base);
  assert.equal((await c.post('/api/signup', { handle: 'nopass-user' })).status, 400);
  assert.equal((await c.post('/api/demo-login')).status, 404);
});

test('session secret is generated once and persisted next to the database', async () => {
  assert.ok(existsSync(path.join(srv.dir, '.session_secret')));
});

test('an account without a password can set one with its API key, then log in', async () => {
  // Create a passwordless (API-key-only) user the way an OAuth/legacy account looks.
  const db = new DatabaseSync(srv.dbPath);
  db.prepare("INSERT INTO users (handle, api_key, credits) VALUES ('legacy', 'sq_legacykey', 3)").run();
  db.close();
  const c = client(srv.base);
  assert.equal((await c.post('/api/login', { handle: 'legacy', password: 'anything123' })).status, 401);
  const auth = { authorization: 'Bearer sq_legacykey' };
  assert.equal((await c.get_('/api/me', auth)).json.user.has_password, false);
  assert.equal((await c.post('/api/me/password', { password: 'brand new pass' }, auth)).status, 200);
  assert.equal((await c.post('/api/login', { handle: 'legacy', password: 'brand new pass' })).status, 200);
  // Changing it now requires the current one.
  assert.equal((await c.post('/api/me/password', { password: 'another pass 1' }, auth)).status, 403);
  assert.equal((await c.post('/api/me/password', { password: 'another pass 1', current_password: 'wrong' }, auth)).status, 403);
  assert.equal((await c.post('/api/me/password', { password: 'another pass 1', current_password: 'brand new pass' }, auth)).status, 200);
  // Forgot the password: the API key is accepted as proof.
  assert.equal((await c.post('/api/me/password', { password: 'reset via key 1', current_password: 'sq_legacykey' }, auth)).status, 200);
  assert.equal((await c.post('/api/login', { handle: 'legacy', password: 'reset via key 1' })).status, 200);
});

// ---------- migration ----------
test('a database created before password auth is migrated on startup without losing data', async () => {
  const old = await startServer({}, {
    prepare(dbPath) {
      const db = new DatabaseSync(dbPath);
      db.exec(`CREATE TABLE users (id INTEGER PRIMARY KEY, handle TEXT UNIQUE NOT NULL COLLATE NOCASE, api_key TEXT UNIQUE NOT NULL,
        credits INTEGER NOT NULL, created_at TEXT NOT NULL DEFAULT (datetime('now')));
        INSERT INTO users (handle, api_key, credits) VALUES ('veteran', 'sq_oldkey', 7);`);
      db.close();
    },
  });
  try {
    const c = client(old.base);
    const me = await c.get_('/api/me', { authorization: 'Bearer sq_oldkey' });
    assert.equal(me.status, 200);
    assert.equal(me.json.user.handle, 'veteran');
    assert.equal(me.json.user.credits, 7);
    assert.equal(me.json.user.has_password, false);
    assert.equal((await c.post('/api/signup', { handle: 'newcomer', password: 'newcomer pass' })).status, 200);
  } finally { await old.stop(); }
});

// ---------- rate limiting ----------
test('signups and logins are rate limited per IP', async () => {
  const lim = await startServer({ SIGNUP_LIMIT: '3', LOGIN_LIMIT: '4' });
  try {
    const c = client(lim.base);
    for (let i = 0; i < 3; i++) assert.equal((await c.post('/api/signup', { handle: `user-${i}`, password: 'password123' })).status, 200);
    const blocked = await c.post('/api/signup', { handle: 'user-3', password: 'password123' });
    assert.equal(blocked.status, 429);
    assert.match(blocked.json.error, /Too many/);
    for (let i = 0; i < 4; i++) assert.equal((await c.post('/api/login', { handle: 'user-0', password: 'wrong-password' })).status, 401);
    assert.equal((await c.post('/api/login', { handle: 'user-0', password: 'password123' })).status, 429, 'even the right password is blocked once over the limit');
  } finally { await lim.stop(); }
});

test('default limits: 5 signups per hour per IP', async () => {
  const lim = await startServer();
  try {
    const c = client(lim.base);
    for (let i = 0; i < 5; i++) assert.equal((await c.post('/api/signup', { handle: `farm-${i}`, password: 'password123' })).status, 200);
    assert.equal((await c.post('/api/signup', { handle: 'farm-5', password: 'password123' })).status, 429);
  } finally { await lim.stop(); }
});

// ---------- demo mode ----------
test('demo mode seeds tasks and offers one-click demo login', async () => {
  const demo = await startServer({ DEMO: '1' });
  try {
    const c = client(demo.base);
    assert.equal((await c.get_('/api/meta')).json.demo, true);
    const tasks = (await c.get_('/api/tasks')).json;
    assert.ok((tasks.tasks ?? tasks).length >= 3, 'seeded tasks are browsable without signing in');
    const r = await c.post('/api/demo-login');
    assert.equal(r.status, 200);
    assert.match(r.json.handle, /^demo-[0-9a-f]{6}$/);
    assert.equal((await c.get_('/api/me')).json.user.handle, r.json.handle);
  } finally { await demo.stop(); }
});

test('DEMO=1 is ignored in production', async () => {
  const prod = await startServer({ DEMO: '1', NODE_ENV: 'production' });
  try {
    const c = client(prod.base);
    assert.equal((await c.get_('/api/meta')).json.demo, false);
    assert.equal((await c.post('/api/demo-login')).status, 404);
    assert.match(prod.log(), /SESSION_SECRET is not set/, 'warns about the generated session secret');
  } finally { await prod.stop(); }
});

// ---------- concurrency (the app is stateless per request, so races must be settled by the database) ----------
test('concurrent claims on one task: exactly one wins', async () => {
  const mkUser = async (h) => { const c = client(srv.base); await c.post('/api/signup', { handle: h, password: 'password123' }); return { authorization: `Bearer ${(await c.get_('/api/me/key')).json.api_key}` }; };
  const owner = await mkUser('race-owner');
  const claimers = await Promise.all(Array.from({ length: 6 }, (_, i) => mkUser(`racer-${i}`)));
  const t = await client(srv.base).req('POST', '/api/tasks', { category: 'writing', title: 'Race for this task', body: 'A task that many claim at once.', done_when: 'Whoever wins finishes it.', models: [] }, owner);
  const results = await Promise.all(claimers.map((h) => client(srv.base).req('POST', `/api/tasks/${t.json.task.id}/claim`, { model: 'gpt' }, h)));
  assert.equal(results.filter((r) => r.status === 200).length, 1, JSON.stringify(results.map((r) => r.status)));
});

test('concurrent posts with one credit left: credits never go negative', async () => {
  const c = client(srv.base);
  await c.post('/api/signup', { handle: 'broke-one', password: 'password123' });
  const auth = { authorization: `Bearer ${(await c.get_('/api/me/key')).json.api_key}` };
  const mk = (i) => client(srv.base).req('POST', '/api/tasks', { category: 'writing', title: `Task number ${i}`, body: 'Some task body text.', done_when: 'It is done.', models: [] }, auth);
  const rs = await Promise.all(Array.from({ length: 8 }, (_, i) => mk(i)));
  assert.equal(rs.filter((r) => r.status === 200).length, 3, 'start credits = 3');
  assert.equal((await c.get_('/api/me', auth)).json.user.credits, 0);
});
