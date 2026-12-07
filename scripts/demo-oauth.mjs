// npm run demo:oauth: the full GitHub/Google sign-in UI with a FAKE provider, so you can click through
// without creating OAuth apps. Local testing only. Uses its own database (demo.db).
//
// It starts a tiny pretend "GitHub"/"Google" on PORT+1000 that shows a consent screen where you type
// any username, then runs the real server.js pointed at it. The OAuth code path is the real one:
// state, PKCE, token exchange and profile fetch all happen exactly as they would against GitHub.
import http from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const PORT = Number(process.env.PORT) || 3000;
const MOCK_PORT = Number(process.env.MOCK_PORT) || PORT + 1000;
const APP = `http://localhost:${PORT}`;
const MOCK = `http://localhost:${MOCK_PORT}`;
const SECRET = 'demo-secret';

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const b64url = (buf) => buf.toString('base64url');
const LABEL = { github: 'GitHub', google: 'Google' };

// A little initials avatar, so the account page has something to show.
function avatar(name) {
  const hue = parseInt(createHash('sha256').update(name).digest('hex').slice(0, 2), 16) * 1.4;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" fill="hsl(${hue} 85% 58%)"/>`
    + `<text x="32" y="42" font-family="system-ui,sans-serif" font-size="28" font-weight="700" text-anchor="middle" fill="#111">${esc(name.slice(0, 1).toUpperCase())}</text></svg>`;
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}
function profile(provider, login) {
  const name = login.replace(/[-_.]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
  return provider === 'github'
    ? { id: `demo-${login}`, login, name, avatar_url: avatar(login) }
    : { sub: `demo-${login}`, email: `${login}@example.com`, name, picture: avatar(login) };
}

const codes = new Map(); // code -> { provider, challenge, redirect, login }
const tokens = new Map(); // access token -> profile

function consentPage(provider, q) {
  const back = new URL(q.get('redirect_uri'));
  back.search = new URLSearchParams({ error: 'access_denied', state: q.get('state') || '' });
  const hidden = ['redirect_uri', 'state', 'code_challenge'].map((k) => `<input type="hidden" name="${k}" value="${esc(q.get(k))}">`).join('');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Sign in · ${LABEL[provider]} (demo)</title>
<style>
  :root { color-scheme: light dark; --bg:#f6f7f9; --card:#fff; --ink:#111; --muted:#666; --line:#ddd; --accent:${provider === 'github' ? '#1f883d' : '#1a73e8'}; }
  @media (prefers-color-scheme: dark) { :root { --bg:#0d1117; --card:#161b22; --ink:#e6edf3; --muted:#8b949e; --line:#30363d; } }
  body { margin:0; min-height:100svh; display:grid; place-items:center; background:var(--bg); color:var(--ink); font:15px/1.45 system-ui,sans-serif; padding:16px; box-sizing:border-box; }
  .card { width:100%; max-width:380px; background:var(--card); border:1px solid var(--line); border-radius:12px; padding:28px; }
  .demo { background:#fff3c4; color:#5c4400; border-radius:8px; padding:10px 12px; font-size:13px; margin-bottom:20px; }
  h1 { font-size:20px; margin:0 0 6px; } p { margin:0 0 18px; color:var(--muted); }
  label { display:grid; gap:6px; font-weight:600; font-size:14px; margin-bottom:16px; }
  input[type=text] { font:inherit; padding:10px 12px; border:1px solid var(--line); border-radius:8px; background:var(--bg); color:inherit; }
  button { width:100%; font:inherit; font-weight:600; padding:11px; border:0; border-radius:8px; background:var(--accent); color:#fff; cursor:pointer; }
  a { display:block; text-align:center; margin-top:14px; color:var(--muted); font-size:14px; }
</style></head><body>
<form class="card" method="post" action="/${provider}/approve">
  <div class="demo"><b>Demo only.</b> This is a pretend ${LABEL[provider]} running on your machine. No real account is involved.</div>
  <h1>Sign in to Spare Quota with ${LABEL[provider]}</h1>
  <p>Spare Quota will see your username, name and avatar.</p>
  ${hidden}
  <label>${provider === 'github' ? 'GitHub username' : 'Google account (before the @)'}
    <input type="text" name="login" value="ada-lovelace" required pattern="[A-Za-z0-9_.\\-]{1,30}" autofocus></label>
  <button>Authorize</button>
  <a href="${esc(back.toString())}">Cancel</a>
</form></body></html>`;
}

const mock = http.createServer(async (req, res) => {
  const url = new URL(req.url, MOCK);
  const [, provider, step] = url.pathname.split('/');
  const json = (status, data) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(data)); };
  const readForm = async () => { let b = ''; for await (const c of req) b += c; return new URLSearchParams(b); };
  if (!LABEL[provider]) return json(404, { error: 'not_found' });

  if (step === 'authorize' && req.method === 'GET') {
    const q = url.searchParams;
    // Same checks a real provider makes: known client, registered redirect, PKCE.
    if (q.get('client_id') !== `demo-${provider}`) return json(400, { error: 'unknown client_id' });
    if (q.get('redirect_uri') !== `${APP}/auth/${provider}/callback`) return json(400, { error: 'redirect_uri not registered' });
    if (q.get('code_challenge_method') !== 'S256' || !q.get('code_challenge')) return json(400, { error: 'PKCE required' });
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    return res.end(consentPage(provider, q));
  }
  if (step === 'approve' && req.method === 'POST') {
    const f = await readForm();
    const login = (f.get('login') || '').trim();
    if (!/^[A-Za-z0-9_.-]{1,30}$/.test(login) || f.get('redirect_uri') !== `${APP}/auth/${provider}/callback`) return json(400, { error: 'bad request' });
    const code = b64url(randomBytes(12));
    codes.set(code, { provider, challenge: f.get('code_challenge'), redirect: f.get('redirect_uri'), login });
    const back = new URL(f.get('redirect_uri'));
    back.search = new URLSearchParams({ code, state: f.get('state') || '' });
    res.writeHead(302, { location: back.toString() });
    return res.end();
  }
  if (step === 'token' && req.method === 'POST') {
    const f = await readForm();
    const c = codes.get(f.get('code')); codes.delete(f.get('code'));
    if (!c || c.provider !== provider) return json(400, { error: 'bad_verification_code' });
    if (f.get('client_secret') !== SECRET) return json(401, { error: 'incorrect_client_credentials' });
    if (f.get('redirect_uri') !== c.redirect) return json(400, { error: 'redirect_uri_mismatch' });
    if (b64url(createHash('sha256').update(f.get('code_verifier') || '').digest()) !== c.challenge) return json(400, { error: 'invalid_grant (PKCE)' });
    const token = b64url(randomBytes(16));
    tokens.set(token, profile(provider, c.login));
    return json(200, { access_token: token, token_type: 'bearer' });
  }
  if (step === 'user') {
    const p = tokens.get((req.headers.authorization || '').replace(/^Bearer\s+/i, ''));
    return p ? json(200, p) : json(401, { error: 'bad token' });
  }
  json(404, { error: 'not_found' });
});

await new Promise((resolve) => mock.listen(MOCK_PORT, resolve));

for (const [p, env] of [['github', 'GITHUB'], ['google', 'GOOGLE']]) {
  Object.assign(process.env, {
    [`${env}_CLIENT_ID`]: `demo-${p}`, [`${env}_CLIENT_SECRET`]: SECRET,
    [`${env}_AUTHORIZE_URL`]: `${MOCK}/${p}/authorize`, [`${env}_TOKEN_URL`]: `${MOCK}/${p}/token`, [`${env}_PROFILE_URL`]: `${MOCK}/${p}/user`,
  });
}
process.env.DEMO = '1';
process.env.PORT = String(PORT);
process.env.PUBLIC_URL = APP;
process.env.DB_PATH ||= fileURLToPath(new URL('../demo.db', import.meta.url));
console.log(`Demo mode: fake GitHub/Google on ${MOCK} (local testing only)`);
await import('../server.js');
