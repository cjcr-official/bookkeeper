// Bookkeeper Worker.
//   /run?key=... — push reminder cron trigger (per-job + recurring, every minute)
//   /plaid/* — bank reconciliation via Plaid: status (GET), link-token, exchange,
//              transactions, disconnect (all POST, auth'd by Supabase token;
//              everything that reaches bank data also needs an aal2 session —
//              see plaidAuth). The Plaid access_token is stored server-side only
//              (plaid_items) and is forgotten only once Plaid confirms the revoke.
//   /signup, /signup-status — the invite-only sign-up gate. This app is private;
//              the client no longer calls Supabase's public signup endpoint at
//              all. See the SIGN-UP GATE section below.
//   anything else → static assets (index.html, sw.js, manifest.json, version.json, icons)
//
// Required Worker secrets: SUPABASE_URL, SUPABASE_SERVICE_KEY,
// VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY, VAPID_SUBJECT, MANUAL_KEY.
// Bank reconciliation (Plaid): PLAID_CLIENT_ID, PLAID_SECRET secrets + PLAID_ENV var
// ('sandbox' | 'production', defaults to sandbox).
// Sign-ups: SIGNUP_CODE (optional secret — UNSET MEANS NOBODY CAN REGISTER) and
// SIGNUP_ALLOWED_EMAILS (optional secret, comma-separated allowlist).

const TZ = 'America/Denver';
const FIRE_WINDOW_MS = 30 * 60 * 1000;

export default {
  async scheduled(event, env, ctx) { ctx.waitUntil(Promise.all([runReminders(env), runRecurringReminders(env)])); },
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname === '/run') {
      // Gated by MANUAL_KEY. Refuse if the secret is unset (never leave the
      // endpoint open) and compare in constant time so the key can't be
      // recovered by timing the response.
      if (!env.MANUAL_KEY || !timingSafeEqual(url.searchParams.get('key') || '', env.MANUAL_KEY)) {
        return new Response('Not found', { status: 404 });
      }
      const summary = { jobs: await runReminders(env), recurring: await runRecurringReminders(env) };
      return new Response(JSON.stringify(summary, null, 2), { headers: { 'content-type': 'application/json' } });
    }
    if (url.pathname === '/plaid/status' && req.method === 'GET') return plaidStatus(req, env);
    if (url.pathname === '/plaid/link-token' && req.method === 'POST') return plaidLinkToken(req, env);
    if (url.pathname === '/plaid/exchange' && req.method === 'POST') return plaidExchange(req, env);
    if (url.pathname === '/plaid/transactions' && req.method === 'POST') return plaidTransactions(req, env);
    if (url.pathname === '/plaid/refresh' && req.method === 'POST') return plaidRefresh(req, env);
    if (url.pathname === '/plaid/disconnect' && req.method === 'POST') return plaidDisconnect(req, env);
    if (url.pathname === '/signup-status' && req.method === 'GET') return signupStatus(req, env);
    if (url.pathname === '/signup' && req.method === 'POST') return signupCreate(req, env);
    if (url.pathname === '/tax-estimate' && req.method === 'POST') return taxEstimate(req, env);
    if (url.pathname === '/delete-account' && req.method === 'POST') return deleteAccount(req, env);
    if (env.ASSETS) return withSecurityHeaders(await env.ASSETS.fetch(req), env);
    return new Response('Bookkeeper. Static assets binding missing.', { status: 500 });
  }
};

// Security headers on served assets. The CSP allowlists exactly what the app
// loads — Supabase (REST/auth/storage), jsdelivr + cdnjs (pinned, SRI'd libs),
// Plaid Link, Google Fonts — so injected script can't pull code from or
// exfiltrate data to anywhere else. 'unsafe-inline' is required: the whole app
// is one inline <script>.
function withSecurityHeaders(res, env) {
  const h = new Headers(res.headers);
  h.set('X-Content-Type-Options', 'nosniff');
  // Cross-origin isolation + clickjacking defense apply to every asset, not just
  // the HTML doc. COOP severs the opener relationship (no window.opener leaks);
  // X-Frame-Options backs up CSP frame-ancestors for pre-CSP2 browsers.
  h.set('Cross-Origin-Opener-Policy', 'same-origin');
  h.set('X-Frame-Options', 'DENY');
  if ((h.get('content-type') || '').includes('text/html')) {
    const supa = env.SUPABASE_URL || '';
    h.set('Content-Security-Policy', [
      "default-src 'self'",
      `connect-src 'self' ${supa} https://*.plaid.com`,
      "script-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net https://cdnjs.cloudflare.com https://cdn.plaid.com",
      "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com https://cdn.jsdelivr.net",
      "font-src https://fonts.gstatic.com https://cdn.jsdelivr.net",
      `img-src 'self' data: blob: ${supa}`,
      "frame-src 'self' blob: https://cdn.plaid.com https://*.plaid.com",
      "worker-src 'self'",
      "manifest-src 'self'",
      "base-uri 'self'",
      "form-action 'self'",
      "object-src 'none'",
      "frame-ancestors 'none'",
      "upgrade-insecure-requests"
    ].join('; '));
    h.set('Referrer-Policy', 'no-referrer');
    h.set('Permissions-Policy', 'geolocation=(self), camera=(), microphone=(), payment=(), usb=(), bluetooth=(), accelerometer=(), gyroscope=(), magnetometer=(), interest-cohort=()');
    h.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains; preload');
  }
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
}

// Constant-time string comparison (avoids leaking secret length/prefix via timing).
function timingSafeEqual(a, b) {
  a = String(a); b = String(b);
  let diff = a.length ^ b.length;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i % b.length);
  return diff === 0;
}

// Verify the caller's Supabase access token → user object or null.
async function authUser(req, env) {
  const auth = req.headers.get('Authorization') || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  if (!token) return null;
  const r = await fetch(`${env.SUPABASE_URL}/auth/v1/user`, {
    headers: { apikey: env.SUPABASE_SERVICE_KEY, Authorization: `Bearer ${token}` }
  });
  if (!r.ok) return null;
  const u = await r.json();
  return u && u.id ? u : null;
}

// Claims of a bearer token GoTrue has ALREADY accepted (authUser above). Only read
// after that check passes — decoding alone proves nothing, the signature check is
// GoTrue's. Returns {} for anything that isn't a readable JWT.
function jwtClaims(req) {
  try {
    const auth = req.headers.get('Authorization') || '';
    const part = (auth.startsWith('Bearer ') ? auth.slice(7) : '').split('.')[1] || '';
    const b64 = part.replace(/-/g, '+').replace(/_/g, '/');
    return JSON.parse(atob(b64 + '='.repeat((4 - b64.length % 4) % 4)));
  } catch (e) { return {}; }
}

// Bank data needs a session that passed 2FA. The client asks for a TOTP factor
// before it opens Plaid Link, but a check in the browser is a suggestion: the anon
// key is public, so a stolen PASSWORD alone mints a perfectly valid aal1 token that
// can call these endpoints straight from curl. And the "remember this device"
// option deliberately leaves sessions at aal1. So the Worker decides: a session
// must be aal2 — i.e. the user typed an authenticator code in THIS session — to
// open Link, exchange a token, pull transactions or force a bank refresh.
// `mfa_required` tells the client what to do about it: 'verify' (step up with a
// code) or 'enroll' (2FA isn't on, so bank sync can't be either). /plaid/status
// (bank names only) and /plaid/disconnect (REMOVING access must never be harder
// than granting it) stay at plain sign-in.
async function plaidAuth(req, env) {
  const user = await authUser(req, env);
  if (!user) return { res: jsonResp({ error: 'Session expired — sign in again.' }, 401) };
  if (jwtClaims(req).aal === 'aal2') return { user };
  const hasFactor = (user.factors || []).some(f => f && f.status === 'verified');
  return hasFactor
    ? { res: jsonResp({ error: 'Enter your two-factor code to use bank sync.', mfa_required: 'verify' }, 403) }
    : { res: jsonResp({ error: 'Turn on two-factor authentication (Settings › Security) to use bank sync.', mfa_required: 'enroll' }, 403) };
}

// ──────────────────────────────────────────────────────────────────────
// Live tax estimate via PolicyEngine — a free, open-source engine that computes
// federal + every state's income tax (with each state's own deductions/credits,
// which hand-coded brackets can't capture). The browser can't call it directly
// (not in the CSP connect-src), so the Worker proxies: it builds an OpenFisca-US
// household from {profit, filing, state, other}, asks for federal income tax
// (tax unit), self-employment tax (person), and state income tax (tax unit), and
// returns them. This is the client's only source — there is no offline fallback.
const PE_API = 'https://api.policyengine.org/us/calculate';
const PE_FILING = { single: 'SINGLE', mfj: 'JOINT', mfs: 'SEPARATE', hoh: 'HEAD_OF_HOUSEHOLD' };
async function taxEstimate(req, env) {
  const user = await authUser(req, env);
  if (!user) return jsonResp({ error: 'Please sign in again.' }, 401);
  let body = {};
  try { body = await req.json(); } catch (e) { body = {}; }
  const profit = Math.max(0, Math.round(Number(body.profit) || 0));
  const other  = Math.max(0, Math.round(Number(body.other)  || 0));
  const filing = PE_FILING[body.filing] || 'SINGLE';
  const state  = String(body.state || 'MT').toUpperCase().slice(0, 2);
  const joint  = filing === 'JOINT' || filing === 'SEPARATE';

  // Try the current tax year first, then fall back to 2025 if PolicyEngine
  // doesn't yet model it. First success wins.
  const curYear = String(new Date().getUTCFullYear());
  // The app can ask about a past year. Never a future one: a bad value means "now".
  const asked = Number(body.year);
  const want = Number.isInteger(asked) && asked >= 2020 && asked < Number(curYear) ? String(asked) : curYear;
  const years = [...new Set([want, '2025'])];
  for (const year of years) {
    // Business net profit → self-employment income (drives SE tax + QBI). Other
    // household income → wages. self_employment_tax is a PERSON-level variable
    // (per PolicyEngine); income_tax and state_income_tax live on the tax unit.
    // A zero-income spouse is added for joint/separate so the engine applies the
    // right standard deduction and brackets.
    const people = { you: { age: { [year]: 40 }, self_employment_income: { [year]: profit }, employment_income: { [year]: other }, self_employment_tax: { [year]: null } } };
    const members = ['you'];
    if (joint) { people.spouse = { age: { [year]: 40 }, self_employment_income: { [year]: 0 }, employment_income: { [year]: 0 } }; members.push('spouse'); }
    const household = {
      people,
      tax_units:     { unit: { members, filing_status: { [year]: filing }, income_tax: { [year]: null }, state_income_tax: { [year]: null } } },
      families:      { fam:  { members } },
      marital_units: { mu:   { members: joint ? ['you', 'spouse'] : ['you'] } },
      spm_units:     { spm:  { members } },
      households:    { hh:   { members, state_name: { [year]: state } } },
    };

    // One transient retry (PolicyEngine occasionally 503s "no healthy upstream").
    let r = null, raw = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        r = await fetch(PE_API, { method: 'POST', headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' }, body: JSON.stringify({ household }) });
        const text = await r.text();
        try { raw = JSON.parse(text); } catch (e) { raw = null; }
        if (r.status < 500) break;         // 2xx/4xx are final; only retry 5xx
      } catch (e) { r = null; }
    }

    if (!r) continue;
    // PolicyEngine echoes the household with the requested nulls filled in
    // (under `result` on newer deployments, or at the root on older ones).
    const root = (raw && raw.result) ? raw.result : raw;
    const tu  = root && root.tax_units && root.tax_units.unit;
    const per = root && root.people && root.people.you;
    const numAt = (obj, v) => { const x = obj && obj[v] && obj[v][year]; return typeof x === 'number' ? x : null; };
    let fed = numAt(tu, 'income_tax'), st = numAt(tu, 'state_income_tax'), se = numAt(per, 'self_employment_tax');
    if (fed != null && se != null && st != null) {
      // Refundable credits (e.g. EITC) can push income tax below zero — that's a
      // net refund, not something to "set aside". Floor each component at 0 so the
      // set-aside is conservative and never shows a negative line.
      se = Math.max(0, se); fed = Math.max(0, fed); st = Math.max(0, st);
      const total = fed + se + st;
      return jsonResp({ ok: true, engine: 'policyengine', year: Number(year), se, fed, state: st, total, rate: profit > 0 ? total / profit : 0 });
    }
  }
  return jsonResp({ error: 'The tax engine returned an unexpected response.' }, 502);
}

// ──────────────────────────────────────────────────────────────────────
// Plaid bank reconciliation. The user links a
// bank via Plaid Link; the Worker exchanges the public_token for a long-lived
// access_token (stored server-side ONLY in the plaid_items table via the service
// key — never handed to the browser) and, on demand, pulls a month's cleared
// transactions. Those are mapped into the SAME statement shape the reconcile view
// already consumes (sign flipped: Plaid amounts are +out/−in), so all downstream
// matching, buckets, and the audit grid work unchanged.
const PLAID_HOSTS = { sandbox: 'https://sandbox.plaid.com', production: 'https://production.plaid.com' };
function plaidHost(env) { return PLAID_HOSTS[(env.PLAID_ENV || 'sandbox').toLowerCase()] || PLAID_HOSTS.sandbox; }
function plaidConfigured(env) { return !!(env.PLAID_CLIENT_ID && env.PLAID_SECRET); }
const jsonResp = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { 'content-type': 'application/json' } });

// Call a Plaid endpoint with the app credentials merged in. Throws on non-2xx,
// attaching Plaid's structured error (error_code/error_message) to the Error.
async function plaidApi(env, path, body) {
  const r = await fetch(plaidHost(env) + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ client_id: env.PLAID_CLIENT_ID, secret: env.PLAID_SECRET, ...body })
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) { const e = new Error(data.error_message || `Plaid ${r.status}`); e.plaid = data; e.status = r.status; throw e; }
  return data;
}

// Persist / read the user's Plaid items (access_token, item_id, institution).
// plaid_items has RLS enabled with NO authenticated policy, so only the Worker's
// service key can touch it — the browser can never read the access_token. A user
// can link several banks, so there may be MANY rows per user; the primary key is
// item_id (unique per Plaid item), so upserting on item_id adds a new bank and a
// re-link of the same bank just refreshes its row.
// Throws when the write doesn't land: the caller has just been handed a LIVE bank
// connection, and a token we failed to store is one we can never revoke.
async function plaidStore(env, userId, row) {
  const r = await fetch(`${env.SUPABASE_URL}/rest/v1/plaid_items?on_conflict=item_id`, {
    method: 'POST',
    headers: { apikey: env.SUPABASE_SERVICE_KEY, Authorization: `Bearer ${env.SUPABASE_SERVICE_KEY}`, 'Content-Type': 'application/json', Prefer: 'resolution=merge-duplicates,return=minimal' },
    body: JSON.stringify({ user_id: userId, ...row, updated_at: new Date().toISOString() })
  });
  if (!r.ok) throw new Error(`plaid_items store ${r.status} ${await r.text().catch(() => '')}`);
}
// Revoke an item at Plaid. True when Plaid confirms it — or says the item/token is
// already gone, which is the same end state. False means the bank connection may
// still be LIVE, so the caller must keep the token: deleting our copy of a token
// Plaid still honours turns "disconnected" into "connected and unrevokable".
const PLAID_GONE = ['ITEM_NOT_FOUND', 'INVALID_ACCESS_TOKEN'];
async function plaidRemoveItem(env, accessToken) {
  try { await plaidApi(env, '/item/remove', { access_token: accessToken }); return true; }
  catch (e) {
    if (e.plaid && PLAID_GONE.includes(e.plaid.error_code)) return true;
    console.error('plaid item/remove', e.plaid || String(e && e.message || e));
    return false;
  }
}
async function plaidLoadAll(env, userId) {
  const rows = await supaGet(env, `plaid_items?user_id=eq.${userId}&select=access_token,item_id,institution&order=updated_at.asc`);
  return Array.isArray(rows) ? rows : [];
}
// Keep the legacy (non-sensitive) profiles.plaid_institution mirror roughly
// accurate for the UI: a comma-joined list of the linked bank names (or null).
async function plaidRefreshMirror(env, userId) {
  const items = await plaidLoadAll(env, userId).catch(() => []);
  const names = items.map(i => i.institution).filter(Boolean);
  await supaPatch(env, `profiles?id=eq.${userId}`, { plaid_institution: names.length ? names.join(', ') : null });
  return items;
}

// Is Plaid set up, and which banks has this user linked? (Non-sensitive — drives UI.)
async function plaidStatus(req, env) {
  const user = await authUser(req, env);
  if (!user) return jsonResp({ error: 'Session expired — sign in again.' }, 401);
  let items = [];
  if (plaidConfigured(env)) { try { items = await plaidLoadAll(env, user.id); } catch (e) { console.error('plaid status load', e); } }
  const banks = items.filter(i => i.access_token).map(i => ({ item_id: i.item_id, institution: i.institution || null }));
  // `connected`/`institution` kept for backward-compat; `banks` is the source of truth.
  return jsonResp({ ok: true, configured: plaidConfigured(env), connected: banks.length > 0, banks, institution: banks[0] ? banks[0].institution : null });
}

// Mint a short-lived Link token so the browser can open Plaid Link. With an
// `item_id`, mint an UPDATE-mode token (re-auth an existing bank in place)
// instead of adding a new one.
async function plaidLinkToken(req, env) {
  if (!plaidConfigured(env)) return jsonResp({ error: 'Bank sync isn’t configured (missing PLAID_CLIENT_ID / PLAID_SECRET).' }, 500);
  const { user, res: denied } = await plaidAuth(req, env);
  if (denied) return denied;
  let b; try { b = await req.json(); } catch { b = {}; }
  try {
    const cfg = { user: { client_user_id: user.id }, client_name: 'Bookkeeper', country_codes: ['US'], language: 'en' };
    if (b && b.item_id) {
      // Update mode: pass the existing item's access_token, no products.
      const items = await plaidLoadAll(env, user.id);
      const it = items.find(i => i.item_id === b.item_id);
      if (!it || !it.access_token) return jsonResp({ error: 'That bank isn’t connected.' }, 400);
      cfg.access_token = it.access_token;
    } else {
      cfg.products = ['transactions'];
      // Ask for the maximum history (24 months) instead of Plaid's 90-day default,
      // so older months can be reconciled. Fixed at link time — an already-linked
      // bank must be reconnected for the longer window to take effect.
      cfg.transactions = { days_requested: 730 };
    }
    const data = await plaidApi(env, '/link/token/create', cfg);
    return jsonResp({ ok: true, link_token: data.link_token });
  } catch (e) { console.error('plaid link-token', e.plaid || e); return jsonResp({ error: e.message || 'Plaid error' }, 502); }
}

// Swap the browser's public_token for a stored access_token; record the bank name.
// Upserts on item_id, so this ADDS a bank (or refreshes one relinked with the same
// login) without disturbing the user's other connected banks.
async function plaidExchange(req, env) {
  if (!plaidConfigured(env)) return jsonResp({ error: 'Bank sync isn’t configured.' }, 500);
  const { user, res: denied } = await plaidAuth(req, env);
  if (denied) return denied;
  let b; try { b = await req.json(); } catch { return jsonResp({ error: 'Bad request.' }, 400); }
  if (!b.public_token) return jsonResp({ error: 'Missing public_token.' }, 400);
  try {
    const ex = await plaidApi(env, '/item/public_token/exchange', { public_token: b.public_token });
    let institution = null;
    try {
      const item = await plaidApi(env, '/item/get', { access_token: ex.access_token });
      const instId = item.item && item.item.institution_id;
      if (instId) {
        const inst = await plaidApi(env, '/institutions/get_by_id', { institution_id: instId, country_codes: ['US'] });
        institution = inst.institution && inst.institution.name;
      }
    } catch (e) { /* institution name is best-effort */ }
    try { await plaidStore(env, user.id, { access_token: ex.access_token, item_id: ex.item_id, institution }); }
    catch (e) {
      // Couldn't keep the token → don't leave the bank linked at Plaid with no way
      // for anyone to ever revoke it. Undo the link and say so.
      console.error('plaid exchange store', String(e && e.message || e));
      await plaidRemoveItem(env, ex.access_token);
      return jsonResp({ error: 'Couldn’t save the bank connection — nothing was linked. Try again.' }, 502);
    }
    await plaidRefreshMirror(env, user.id);
    return jsonResp({ ok: true, institution });
  } catch (e) { console.error('plaid exchange', e.plaid || e); return jsonResp({ error: e.message || 'Plaid error' }, 502); }
}

// Pull one bank's date range of cleared + pending transactions, mapped into the
// statement shape the reconcile view consumes. Sign is flipped: Plaid uses
// +money-out / −money-in, but the app's convention (matching the ledger) is −out/+in.
async function plaidPullItemRange(env, item, start, end) {
  let all = [], offset = 0, total = Infinity, accounts = [];
  while (offset < total) {
    const data = await plaidApi(env, '/transactions/get', {
      access_token: item.access_token, start_date: start, end_date: end, options: { count: 500, offset }
    });
    total = data.total_transactions || 0;
    if (data.accounts) accounts = data.accounts;
    const batch = data.transactions || [];
    all = all.concat(batch);
    offset += batch.length;
    if (!batch.length) break;
  }
  const bank = item.institution || null;
  const mapT = t => ({ date: t.date, description: t.merchant_name || t.name || 'Transaction', amount: -(Number(t.amount) || 0), balance: null, bank });
  return {
    transactions: all.filter(t => !t.pending).map(mapT),
    pending: all.filter(t => t.pending).map(mapT),
    accounts: accounts.map(a => ({ name: a.name, mask: a.mask, subtype: a.subtype, bank }))
  };
}

// Pull a month across ALL of the user's linked banks and merge the results into a
// single statement. One bank failing (e.g. needs re-auth) doesn't sink the rest —
// its error is reported in `itemErrors`; only when EVERY bank fails do we return an
// error status so the client can react (re-auth, retry).
async function plaidTransactions(req, env) {
  if (!plaidConfigured(env)) return jsonResp({ error: 'Bank sync isn’t configured.' }, 500);
  const { user, res: denied } = await plaidAuth(req, env);
  if (denied) return denied;
  const allItems = (await plaidLoadAll(env, user.id).catch(() => [])).filter(i => i.access_token);
  if (!allItems.length) return jsonResp({ error: 'No bank connected yet.' }, 400);
  let b; try { b = await req.json(); } catch { b = {}; }
  // With an item_id, pull just that ONE bank (per-bank reconciliation); without,
  // pull and merge every linked bank (legacy behavior).
  const items = (b && b.item_id) ? allItems.filter(i => i.item_id === b.item_id) : allItems;
  if (!items.length) return jsonResp({ error: 'That bank isn’t connected.' }, 400);
  const start = (b.start_date || '').slice(0, 10), end = (b.end_date || '').slice(0, 10);
  const isDate = s => /^\d{4}-\d{2}-\d{2}$/.test(s);
  if (!isDate(start) || !isDate(end)) return jsonResp({ error: 'Bad date range.' }, 400);
  let transactions = [], pending = [], accounts = [];
  const itemErrors = [];
  for (const item of items) {
    try {
      const r = await plaidPullItemRange(env, item, start, end);
      transactions = transactions.concat(r.transactions);
      pending = pending.concat(r.pending);
      accounts = accounts.concat(r.accounts);
    } catch (e) {
      console.error('plaid transactions', item.item_id, e.plaid || e);
      const code = e.plaid && e.plaid.error_code;
      itemErrors.push({ item_id: item.item_id, institution: item.institution || null, code: code || null, message: e.message || 'Plaid error', reconnect: code === 'ITEM_LOGIN_REQUIRED' });
    }
  }
  if (itemErrors.length === items.length) {
    const first = itemErrors[0];
    if (first.code === 'PRODUCT_NOT_READY') return jsonResp({ error: 'Plaid is still preparing your transactions — try again in a minute.', itemErrors }, 503);
    if (first.reconnect) return jsonResp({ error: 'Your bank needs re-authentication — reconnect the account.', reconnect: true, itemErrors }, 409);
    return jsonResp({ error: first.message, itemErrors }, 502);
  }
  return jsonResp({ ok: true, institution: items[0].institution || null, transactions, pending, accounts, itemErrors });
}

// Repair a stale bank link in place — no re-linking, so the item_id (and all the
// reconciliation history keyed to it) is preserved. Checks each item's health,
// then asks Plaid to re-pull from the bank (`/transactions/refresh`) when the login
// is still good. If the item needs a fresh sign-in (ITEM_LOGIN_REQUIRED) it can't
// be refreshed silently — we report `needs_reauth` so the client opens update-mode
// Plaid Link instead. With an `item_id`, repair just that bank; without, all of them.
async function plaidRefresh(req, env) {
  if (!plaidConfigured(env)) return jsonResp({ error: 'Bank sync isn’t configured.' }, 500);
  const { user, res: denied } = await plaidAuth(req, env);
  if (denied) return denied;
  let b; try { b = await req.json(); } catch { b = {}; }
  const allItems = (await plaidLoadAll(env, user.id).catch(() => [])).filter(i => i.access_token);
  const items = (b && b.item_id) ? allItems.filter(i => i.item_id === b.item_id) : allItems;
  if (!items.length) return jsonResp({ error: 'That bank isn’t connected.' }, 400);
  const results = [];
  for (const item of items) {
    let needs_reauth = false, refreshed = false, error = null;
    // Is the login still valid? A pre-existing item error (esp. ITEM_LOGIN_REQUIRED)
    // means a silent refresh will just fail — go straight to re-auth.
    try {
      const info = await plaidApi(env, '/item/get', { access_token: item.access_token });
      const ie = info.item && info.item.error;
      if (ie) { if (ie.error_code === 'ITEM_LOGIN_REQUIRED') needs_reauth = true; else error = ie.error_message || ie.error_code; }
    } catch (e) {
      if (e.plaid && e.plaid.error_code === 'ITEM_LOGIN_REQUIRED') needs_reauth = true; else error = (e.plaid && e.plaid.error_message) || e.message;
    }
    if (!needs_reauth) {
      try { await plaidApi(env, '/transactions/refresh', { access_token: item.access_token }); refreshed = true; }
      catch (e) {
        if (e.plaid && e.plaid.error_code === 'ITEM_LOGIN_REQUIRED') needs_reauth = true;
        else error = error || (e.plaid && e.plaid.error_message) || e.message;
      }
    }
    results.push({ item_id: item.item_id, needs_reauth, refreshed, error });
  }
  return jsonResp({ ok: true, needs_reauth: results.some(r => r.needs_reauth), results });
}

// Unlink: invalidate the item(s) at Plaid, then drop the stored token(s). With an
// `item_id`, disconnect just that one bank; without, disconnect them all (legacy).
async function plaidDisconnect(req, env) {
  const user = await authUser(req, env);
  if (!user) return jsonResp({ error: 'Session expired — sign in again.' }, 401);
  let b; try { b = await req.json(); } catch { b = {}; }
  const items = await plaidLoadAll(env, user.id).catch(() => []);
  const targets = (b && b.item_id) ? items.filter(i => i.item_id === b.item_id) : items;
  const stillLinked = [];
  for (const item of targets) {
    // Only forget the token once Plaid has let go of the item. If the revoke fails
    // the bank is still connected, and keeping the row is what lets the user retry.
    // (With Plaid unconfigured there is nothing that COULD revoke it; dropping the
    // row is the most that can be done, as before.)
    if (item.access_token && plaidConfigured(env) && !(await plaidRemoveItem(env, item.access_token))) {
      stillLinked.push(item.institution || 'your bank');
      continue;
    }
    try {
      // Scope the DELETE to the caller as well as the item. `targets` is already
      // derived from this user's own rows, so today item_id alone is sound — but
      // this runs on the SERVICE KEY, which bypasses RLS, so the only thing standing
      // between it and another account's row is an in-memory filter several lines
      // up. Make the query itself self-scoping instead of trusting that.
      await fetch(`${env.SUPABASE_URL}/rest/v1/plaid_items?item_id=eq.${encodeURIComponent(item.item_id)}&user_id=eq.${encodeURIComponent(user.id)}`, {
        method: 'DELETE', headers: { apikey: env.SUPABASE_SERVICE_KEY, Authorization: `Bearer ${env.SUPABASE_SERVICE_KEY}`, Prefer: 'return=minimal' }
      });
    } catch (e) { console.error('plaid_items delete', e); }
  }
  await plaidRefreshMirror(env, user.id);
  if (stillLinked.length) return jsonResp({ error: `Couldn’t disconnect ${stillLinked.join(', ')} at Plaid — it’s still linked. Try again in a moment.` }, 502);
  return jsonResp({ ok: true });
}

// ──────────────────────────────────────────────────────────────────────
// SIGN-UP GATE. This is a personal app: nobody gets an account without the
// owner's say-so. The client no longer calls Supabase's public signup endpoint
// at all — it posts here, and this is the ONLY route that can create a login.
//
// It FAILS CLOSED. With no SIGNUP_CODE secret set, /signup refuses everything
// and /signup-status reports closed, which hides the Create Account tab. That is
// the resting state: to let someone in, set the secret, hand them the code, then
// unset it again. An unset secret can never mean "open" — that is the mistake
// that leaves a door propped for months without anyone noticing.
//
// THE OTHER DOOR — and it is the important one. Supabase's own
// POST /auth/v1/signup accepts the anon key, which is hard-coded in index.html
// and therefore public. Everything here is decoration until public sign-ups are
// turned OFF in the Supabase dashboard (Authentication → Sign In / Providers →
// "Allow new users to sign up"). Doing that does NOT lock the owner out of this
// route: the admin API below runs on the SERVICE key, which bypasses that
// setting — which is the whole reason signup moved server-side. signupStatus()
// reads GoTrue's public settings endpoint and reports whether that toggle is
// still open, so Settings → Security can say so plainly instead of the owner
// having to take it on trust.
const SIGNUP_SLOW_MS = 1000;   // deliberate delay on a wrong code — see below

// Whether a code was configured at all. Anything falsy or blank is "closed".
function signupOpen(env) { return !!(env.SIGNUP_CODE && String(env.SIGNUP_CODE).trim()); }

// Optional second gate: SIGNUP_ALLOWED_EMAILS, a comma-separated allowlist. Unset
// means "any address, as long as the code is right". Set, it means a leaked code
// still can't mint an account for a stranger.
function signupEmailAllowed(env, email) {
  const raw = String(env.SIGNUP_ALLOWED_EMAILS || '').trim();
  if (!raw) return true;
  const want = email.trim().toLowerCase();
  return raw.split(',').map(s => s.trim().toLowerCase()).filter(Boolean).includes(want);
}

// GET /signup-status — public (the sign-in screen has to ask it before anyone is
// signed in). It reveals only whether the door is open, never the code itself.
async function signupStatus(req, env) {
  let direct = 'unknown';
  try {
    const r = await fetch(`${env.SUPABASE_URL}/auth/v1/settings`, {
      headers: { apikey: env.SUPABASE_SERVICE_KEY }
    });
    if (r.ok) {
      const s = await r.json();
      if (typeof s.disable_signup === 'boolean') direct = s.disable_signup ? 'closed' : 'open';
    }
  } catch (e) { /* unknown is the honest answer — don't claim it's locked */ }
  return jsonResp({ open: signupOpen(env), direct });
}

// POST /signup {email, password, company, code} — the only way to a new login.
// Creates the user through the GoTrue ADMIN API on the service key, pre-confirmed
// (the owner already vouched for them by handing over the code, so bouncing them
// through a confirmation email buys nothing).
async function signupCreate(req, env) {
  if (!signupOpen(env)) {
    return jsonResp({ error: 'Sign-ups are closed. This app is private — ask the owner for an invitation.' }, 403);
  }
  let b; try { b = await req.json(); } catch { b = {}; }
  const email = String(b.email || '').trim();
  const password = String(b.password || '');
  const company = String(b.company || '').trim().slice(0, 200);
  // Trim both sides: a code that arrives from a text message or a notes app
  // routinely carries a leading space, and "the code is right but the app says
  // no" is indistinguishable from a real refusal.
  const code = String(b.code || '').trim();
  if (!email || !password) return jsonResp({ error: 'Enter your email and a password.' }, 400);
  if (password.length < 8) return jsonResp({ error: 'Password must be at least 8 characters.' }, 400);

  // A wrong code (or an address that isn't invited) answers slowly and with ONE
  // message, so the response can't be used to tell "bad code" from "not on the
  // list" — and so an online guessing run is measured in years, not minutes. The
  // comparison itself is constant-time, so the code can't be recovered a
  // character at a time either.
  if (!timingSafeEqual(code, String(env.SIGNUP_CODE).trim()) || !signupEmailAllowed(env, email)) {
    await new Promise(r => setTimeout(r, SIGNUP_SLOW_MS));
    return jsonResp({ error: 'That invite code isn\'t valid for this address.' }, 403);
  }

  const r = await fetch(`${env.SUPABASE_URL}/auth/v1/admin/users`, {
    method: 'POST',
    headers: { apikey: env.SUPABASE_SERVICE_KEY, Authorization: `Bearer ${env.SUPABASE_SERVICE_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password, email_confirm: true, user_metadata: company ? { company } : {} })
  });
  const out = await r.json().catch(() => ({}));
  if (!r.ok || !out.id) {
    const msg = out.msg || out.message || out.error_description || out.error || ('Could not create the account (' + r.status + ').');
    return jsonResp({ error: String(msg) }, r.status === 422 ? 400 : 500);
  }
  // The profile row has to be written HERE. The client isn't signed in yet, so its
  // own upsert would be refused by RLS — the company name would silently vanish.
  if (company) {
    try {
      await fetch(`${env.SUPABASE_URL}/rest/v1/profiles`, {
        method: 'POST', headers: svcHeaders(env, 'resolution=merge-duplicates,return=minimal'),
        body: JSON.stringify({ id: out.id, company })
      });
    } catch (e) { console.error('signup profile', e); }
  }
  return jsonResp({ ok: true });
}

// ──────────────────────────────────────────────────────────────────────
// Account deletion. Verifies the caller's own session, then (service key)
// unlinks banks at Plaid, drops the service-key-only plaid_items rows, deletes
// the user's Storage files and every data row, and finally removes the auth
// login itself via the GoTrue admin API. Irreversible; the client requires the
// user to type DELETE before calling this.
function svcHeaders(env, prefer) {
  const h = { apikey: env.SUPABASE_SERVICE_KEY, Authorization: `Bearer ${env.SUPABASE_SERVICE_KEY}`, 'Content-Type': 'application/json' };
  if (prefer) h.Prefer = prefer;
  return h;
}
// Best-effort wipe of a private bucket's <uid>/ folder.
// PAGED: the list endpoint caps at 1000 objects and reports no more than it
// returns, so a single call silently left every receipt past the first 1000 in the
// bucket — years of a working business, and the same silent-truncation trap as the
// 1000-row PostgREST cap the client pages around (CLAUDE.md data-safety rule 1).
// Always list from offset 0: each pass deletes what it just listed, so the next
// batch takes its place. The iteration cap is a safety net — if a delete ever fails
// the same page would come back forever — not an expected limit.
async function deleteUserStorage(env, bucket, uid) {
  for (let pass = 0; pass < 100; pass++) {
    const listRes = await fetch(`${env.SUPABASE_URL}/storage/v1/object/list/${bucket}`, {
      method: 'POST', headers: svcHeaders(env), body: JSON.stringify({ prefix: uid + '/', limit: 1000 })
    });
    if (!listRes.ok) return;
    const files = await listRes.json().catch(() => []);
    const names = (Array.isArray(files) ? files : []).map(f => `${uid}/${f.name}`);
    if (!names.length) return;
    const del = await fetch(`${env.SUPABASE_URL}/storage/v1/object/${bucket}`, {
      method: 'DELETE', headers: svcHeaders(env), body: JSON.stringify({ prefixes: names })
    });
    if (!del.ok) return;             // don't spin on a bucket we can't delete from
    if (names.length < 1000) return; // short page — that was the last of them
  }
}
async function deleteAccount(req, env) {
  const user = await authUser(req, env);
  if (!user) return jsonResp({ error: 'Session expired — sign in again.' }, 401);
  const uid = user.id;
  // 1. Unlink banks at Plaid, then drop the stored tokens. This step goes FIRST and
  // can stop the whole deletion: if Plaid won't confirm a revoke, the bank is still
  // connected, and deleting the token (and the login) now would leave a live bank
  // connection that nobody — not the user, not us — could ever revoke. Nothing has
  // been deleted yet at that point, so "try again" is an honest answer.
  let items;
  try { items = await plaidLoadAll(env, uid); }
  catch (e) {
    // No plaid_items table at all (bank sync never set up) means no tokens — not a
    // reason to refuse the deletion. Any other failure is: we can't see what's linked.
    if (/supabase 404|PGRST205|42P01/.test(String(e && e.message))) items = [];
    else { console.error('del plaid load', e); return jsonResp({ error: 'Couldn’t check your bank connections — nothing was deleted. Try again.' }, 502); }
  }
  for (const item of items) {
    if (item.access_token && plaidConfigured(env) && !(await plaidRemoveItem(env, item.access_token))) {
      return jsonResp({ error: `Couldn’t disconnect ${item.institution || 'your bank'} at Plaid — nothing was deleted. Try again in a moment.` }, 502);
    }
  }
  try { await fetch(`${env.SUPABASE_URL}/rest/v1/plaid_items?user_id=eq.${uid}`, { method: 'DELETE', headers: svcHeaders(env, 'return=minimal') }); }
  catch (e) { console.error('del plaid', e); }
  // 2. Storage files (best-effort).
  for (const bucket of ['receipts', 'statements']) {
    try { await deleteUserStorage(env, bucket, uid); } catch (e) { console.error('del storage ' + bucket, e); }
  }
  // 3. Data rows — children before parents so FKs don't block.
  // EVERY user-owned table has to be listed. time_entries and loans were missing:
  // deleting the account removed the login, so those rows became unreachable (RLS
  // keys on auth.uid()) but were never actually deleted — the user's punch history
  // and their loans, with balances and payment history, stayed in the database
  // indefinitely. data-retention-policy.html promises "financial records entered by
  // the user … deleted on account closure", so this was also a broken commitment.
  // test/retention.test.mjs now fails if a table the client loads isn't listed here.
  for (const t of ['store_credits', 'owner_transactions', 'time_entries', 'loans', 'trips', 'jobs', 'recurring', 'expenses', 'invoices', 'customers', 'accounts']) {
    try { await fetch(`${env.SUPABASE_URL}/rest/v1/${t}?user_id=eq.${uid}`, { method: 'DELETE', headers: svcHeaders(env, 'return=minimal') }); } catch (e) { console.error('del ' + t, e); }
  }
  try { await fetch(`${env.SUPABASE_URL}/rest/v1/profiles?id=eq.${uid}`, { method: 'DELETE', headers: svcHeaders(env, 'return=minimal') }); } catch (e) { console.error('del profiles', e); }
  // 4. The login itself (GoTrue admin) — last, since it invalidates the session.
  const r = await fetch(`${env.SUPABASE_URL}/auth/v1/admin/users/${uid}`, {
    method: 'DELETE', headers: { apikey: env.SUPABASE_SERVICE_KEY, Authorization: `Bearer ${env.SUPABASE_SERVICE_KEY}` }
  });
  if (!r.ok) return jsonResp({ ok: false, error: 'Data removed, but the login could not be deleted (' + r.status + '). Contact support.' }, 500);
  return jsonResp({ ok: true });
}

// ──────────────────────────────────────────────────────────────────────
// Sections (profiles.hidden_modules) — a push for a section the user switched off
// is a notification they can't act on: tapping it opens an app with no such tab.
// So the cron has to know the same hidden set the client does. Best-effort: a
// missing column (migration not run) or any read failure means "nothing hidden",
// which is exactly the behavior before this existed.
async function hiddenModulesFor(env, userIds) {
  const out = {};
  if (!userIds.length) return out;
  try {
    const rows = await supaGet(env, `profiles?id=in.(${userIds.join(',')})&select=id,hidden_modules`);
    for (const p of rows) if (Array.isArray(p.hidden_modules)) out[p.id] = new Set(p.hidden_modules);
  } catch (e) { /* hidden_modules column not added yet — nobody has anything hidden */ }
  return out;
}
function moduleOff(hiddenBy, userId, id) {
  const s = hiddenBy[userId];
  return !!(s && s.has(id));
}

// ──────────────────────────────────────────────────────────────────────
// Push reminders cron — fires per-job at the user-configured offset.
async function runReminders(env) {
  const jobs = await supaGet(env, 'jobs?done=eq.false&remind_minutes=not.is.null&reminded_at=is.null&select=id,user_id,title,date,time,remind_minutes');
  if (!jobs.length) return { checked: 0, fired: 0 };
  const now = Date.now();
  let fired = 0, missed = 0, failed = 0;
  const userIds = [...new Set(jobs.map(j => j.user_id))];
  const profs = userIds.length
    ? await supaGet(env, `profiles?id=in.(${userIds.join(',')})&push_subscription=not.is.null&select=id,push_subscription`)
    : [];
  const subByUser = {};
  for (const p of profs) subByUser[p.id] = p.push_subscription;
  const hiddenBy = await hiddenModulesFor(env, userIds);

  for (const j of jobs) {
    if (!j.date) continue;
    const jobUtcMs = wallToUtc(j.date, j.time || '00:00');
    const reminderAt = jobUtcMs - parseInt(j.remind_minutes) * 60000;
    if (reminderAt > now) continue;
    if (now > reminderAt + FIRE_WINDOW_MS) {
      await supaPatch(env, `jobs?id=eq.${j.id}`, { reminded_at: new Date(reminderAt).toISOString() });
      missed++;
      continue;
    }
    // Jobs & Calendar switched off → don't ping. Left unstamped on purpose: the
    // window-expiry branch above clears the row 30 min later, and until then
    // turning the section back on still lets the reminder land.
    if (moduleOff(hiddenBy, j.user_id, 'jobs')) continue;
    const sub = subByUser[j.user_id];
    if (!sub || !sub.endpoint) continue;
    try {
      const when = fmtClock(j.time);
      await sendWebPush(sub, env, {
        title: 'Upcoming event',
        body: (j.title || 'Event') + (when ? ' · ' + when : ''),
        url: '/', tag: 'job-' + j.id
      });
      await supaPatch(env, `jobs?id=eq.${j.id}`, { reminded_at: new Date().toISOString() });
      fired++;
    } catch (e) {
      const msg = String(e && e.message || e);
      console.error('reminder push failed', j.id, msg);
      failed++;
      if (/\b(404|410)\b/.test(msg)) await supaPatch(env, `profiles?id=eq.${j.user_id}`, { push_subscription: null });
    }
  }
  return { checked: jobs.length, fired, missed, failed };
}

// ──────────────────────────────────────────────────────────────────────
// Which Section owns each recurring kind. The client's own copy is RECUR_KINDS in
// index.html — the Worker can't import it, so this is the deliberate second copy;
// keep them in step. It matters because the shape it replaced was a two-way ternary
// that filed anything unfamiliar under Expenses: a recurring TRIP would have gone on
// pushing "Payment due today" for a drive, with Mileage switched off.
function recurModuleId(kind) {
  return kind === 'invoice' ? 'invoicing' : kind === 'trip' ? 'mileage' : 'expenses';
}

// Recurring reminders — one morning push (>= 8am Denver) on the day a recurring
// invoice/expense/trip comes due, deduped per occurrence via recurring.reminded_date.
async function runRecurringReminders(env) {
  const { dateStr: todayDen, hour } = denverParts();
  if (hour < 6) return { checked: 0, fired: 0 };          // earliest selectable ping hour
  const rows = await supaGet(env, 'recurring?active=eq.true&notify=eq.true&select=id,user_id,next_date,reminded_date,label,data,kind');
  const due = rows.filter(r => r.next_date && r.next_date <= todayDen && r.reminded_date !== r.next_date);
  if (!due.length) return { checked: rows.length, fired: 0 };
  const userIds = [...new Set(due.map(r => r.user_id))];
  const profs = await supaGet(env, `profiles?id=in.(${userIds.join(',')})&push_subscription=not.is.null&select=id,push_subscription`);
  const subByUser = {};
  for (const p of profs) subByUser[p.id] = p.push_subscription;
  // Per-user morning-ping hour (best-effort; column may not exist yet → default 8).
  const hourByUser = {};
  try {
    const hrs = await supaGet(env, `profiles?id=in.(${userIds.join(',')})&select=id,notify_hour`);
    for (const p of hrs) if (p.notify_hour != null) hourByUser[p.id] = p.notify_hour;
  } catch (e) { /* notify_hour column not added yet — everyone defaults to 8 */ }
  const hiddenBy = await hiddenModulesFor(env, userIds);
  let fired = 0, failed = 0;
  for (const r of due) {
    if (hour < (hourByUser[r.user_id] ?? 8)) continue;    // before this user's chosen time
    // A recurring invoice belongs to Invoices, an expense to Expenses, a trip to
    // Mileage — with that section off the client isn't generating them either (see
    // processRecurring), so a "due today" ping would be about nothing.
    if (moduleOff(hiddenBy, r.user_id, recurModuleId(r.kind))) continue;
    const sub = subByUser[r.user_id];
    if (!sub || !sub.endpoint) continue;                  // no device yet — try again next run
    try {
      const d = r.data || {};
      const isTrip = r.kind === 'trip';
      const label = r.label || (r.kind === 'invoice' ? 'Invoice' : isTrip ? 'Trip' : 'Expense');
      // A trip is worth MILES, not money — reaching for d.amount would push "($0.00)"
      // for a drive.
      const detail = isTrip ? fmtMiles((Number(d.miles) || 0) * (parseInt(d.trips, 10) || 1))
                            : fmtMoney(d.amount != null ? d.amount : d.total);
      await sendWebPush(sub, env, {
        title: r.kind === 'invoice' ? 'Invoice due today' : isTrip ? 'Trip today' : 'Payment due today',
        body: label + (detail ? ' (' + detail + ')' : '') + (isTrip ? ' is on today\u2019s schedule' : ' is due today'),
        url: '/', tag: 'recur-' + r.id
      });
      await supaPatch(env, `recurring?id=eq.${r.id}`, { reminded_date: r.next_date });
      fired++;
    } catch (e) {
      const msg = String(e && e.message || e);
      console.error('recurring push failed', r.id, msg);
      failed++;
      if (/\b(404|410)\b/.test(msg)) await supaPatch(env, `profiles?id=eq.${r.user_id}`, { push_subscription: null });
    }
  }
  return { checked: rows.length, fired, failed };
}

// Current date ('YYYY-MM-DD') and hour (0–23) in the America/Denver wall clock.
function denverParts() {
  const now = new Date();
  const dateStr = now.toLocaleDateString('en-CA', { timeZone: TZ });   // en-CA → ISO yyyy-mm-dd
  let hour = parseInt(now.toLocaleString('en-US', { timeZone: TZ, hour12: false, hour: 'numeric' }), 10);
  if (hour === 24 || isNaN(hour)) hour = 0;
  return { dateStr, hour };
}

// A Denver wall-clock date+time → the UTC instant it happens at.
//
// TWO PASSES, and the second one is not optional. The offset has to be sampled at
// the instant the event ACTUALLY occurs, but that instant is what we're solving
// for — so pass 1 samples it at the wall time read as UTC (6–7 hours early) and
// pass 2 re-samples at the answer pass 1 gave. One pass is right all year except
// where those two samples straddle a DST transition, which is a 2:00–8:30am band
// on the two switch days: an hour early on the November fall-back, an hour late on
// the March spring-forward. A 6am job reminder firing at 5am is exactly the kind of
// thing that reads as "the app is broken" and can't be reproduced afterwards.
// Times that don't exist (the skipped 2–3am hour in March) resolve to a real
// instant either way; there is no right answer there.
function wallToUtc(dateStr, timeStr) {
  const naive = new Date(dateStr + 'T' + (timeStr.length === 5 ? timeStr + ':00' : timeStr) + 'Z');
  const firstPass = naive.getTime() - tzOffsetMin(naive) * 60000;
  return naive.getTime() - tzOffsetMin(new Date(firstPass)) * 60000;
}
function tzOffsetMin(date) {
  const inv = new Date(date.toLocaleString('en-US', { timeZone: 'UTC' }));
  const tzv = new Date(date.toLocaleString('en-US', { timeZone: TZ }));
  return Math.round((tzv - inv) / 60000);
}

async function supaGet(env, path) {
  const r = await fetch(`${env.SUPABASE_URL}/rest/v1/${path}`, {
    headers: { apikey: env.SUPABASE_SERVICE_KEY, Authorization: `Bearer ${env.SUPABASE_SERVICE_KEY}` }
  });
  if (!r.ok) throw new Error(`supabase ${r.status} ${await r.text().catch(()=>'')}`);
  return r.json();
}
// supaGet throws on a bad status; this one deliberately does NOT, because the
// reminder loops call it mid-iteration and one bad row must not abort the rest.
// But it used to ignore the response entirely, which made the failure invisible in
// two directions at once. These PATCHes are the loops' only dedupe: a job stamps
// reminded_at after its push, a recurring item stamps reminded_date. If the write
// fails, the row still matches the query on the next tick — so the SAME reminder
// goes out again every minute (up to 30 times before the window-expiry branch, and
// that branch is a PATCH too, so it can fail the same way). The owner gets a wall
// of duplicate notifications and there is nothing in the logs to explain it.
// Returns success so a caller can react; every caller at least gets the log line.
async function supaPatch(env, path, body) {
  try {
    const r = await fetch(`${env.SUPABASE_URL}/rest/v1/${path}`, {
      method: 'PATCH',
      headers: { apikey: env.SUPABASE_SERVICE_KEY, Authorization: `Bearer ${env.SUPABASE_SERVICE_KEY}`, 'Content-Type': 'application/json', Prefer: 'return=minimal' },
      body: JSON.stringify(body)
    });
    if (!r.ok) {
      console.error('supabase PATCH failed', r.status, path, await r.text().catch(() => ''));
      return false;
    }
    return true;
  } catch (e) {
    console.error('supabase PATCH threw', path, String(e && e.message || e));
    return false;
  }
}

// Send a Web Push. When `message` is given (and the subscription carries the
// p256dh/auth keys), the JSON is encrypted per RFC 8291 (aes128gcm) so the
// service worker can render a detailed notification. Any failure to encrypt —
// or a push service that rejects the encrypted body — falls back to a plain
// payload-less push, so a reminder always lands (with the SW's generic text).
async function sendWebPush(sub, env, message) {
  const url = new URL(sub.endpoint);
  const audience = `${url.protocol}//${url.host}`;
  const jwt = await makeVapidJwt(audience, env.VAPID_SUBJECT, env.VAPID_PUBLIC_KEY, env.VAPID_PRIVATE_KEY);
  const auth = { TTL: '3600', Authorization: `vapid t=${jwt}, k=${env.VAPID_PUBLIC_KEY}` };
  let body;
  if (message && sub.keys && sub.keys.p256dh && sub.keys.auth) {
    try {
      body = await encryptPayload(sub, JSON.stringify(message));
    } catch (e) {
      console.error('push encrypt failed, sending plain', String(e && e.message || e));
      body = undefined;
    }
  }
  const headers = body ? { ...auth, 'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream' } : auth;
  const r = await fetch(sub.endpoint, { method: 'POST', headers, body });
  if (!r.ok) {
    // A rejected detailed payload shouldn't cost the reminder — retry payload-less.
    if (body && !/\b(404|410)\b/.test(String(r.status))) {
      const r2 = await fetch(sub.endpoint, { method: 'POST', headers: auth });
      if (r2.ok) return;
    }
    throw new Error(`push status ${r.status} ${await r.text().catch(()=>'')}`);
  }
}

// RFC 8291 aes128gcm Web Push encryption. The 16-byte salt and the ephemeral
// public key are embedded in the aes128gcm header, so no extra request headers
// are needed beyond Content-Encoding: aes128gcm.
async function encryptPayload(sub, plaintext) {
  const uaPublic = urlB64ToBytes(sub.keys.p256dh);   // subscriber key, 65 bytes
  const authSecret = urlB64ToBytes(sub.keys.auth);   // auth secret, 16 bytes
  if (uaPublic.length !== 65 || uaPublic[0] !== 0x04) throw new Error('bad p256dh');
  const enc = new TextEncoder();

  // Ephemeral application-server ECDH key pair + shared secret with the browser.
  const asKeys = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const asPublic = new Uint8Array(await crypto.subtle.exportKey('raw', asKeys.publicKey)); // 65 bytes
  const uaKey = await crypto.subtle.importKey('raw', uaPublic, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const ecdh = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: uaKey }, asKeys.privateKey, 256));

  // Combine step: IKM = HKDF(salt=auth, ikm=ecdh, info="WebPush: info\0"||ua||as).
  const ecdhKey = await crypto.subtle.importKey('raw', ecdh, 'HKDF', false, ['deriveBits']);
  const keyInfo = concatBytes(enc.encode('WebPush: info\0'), uaPublic, asPublic);
  const ikm = new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: authSecret, info: keyInfo }, ecdhKey, 256));

  // Content encryption key + nonce (RFC 8188), keyed off a random salt.
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const ikmKey = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  const cek = new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info: enc.encode('Content-Encoding: aes128gcm\0') }, ikmKey, 128));
  const nonce = new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info: enc.encode('Content-Encoding: nonce\0') }, ikmKey, 96));

  // Single record: plaintext + 0x02 delimiter, AES-128-GCM (16-byte tag appended).
  const aesKey = await crypto.subtle.importKey('raw', cek, { name: 'AES-GCM' }, false, ['encrypt']);
  const record = concatBytes(enc.encode(plaintext), new Uint8Array([0x02]));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce, tagLength: 128 }, aesKey, record));

  // aes128gcm header: salt(16) || record_size(4 BE) || idlen(1) || keyid(as pub).
  const header = new Uint8Array(21 + asPublic.length);
  header.set(salt, 0);
  new DataView(header.buffer).setUint32(16, 4096, false);
  header[20] = asPublic.length;
  header.set(asPublic, 21);
  return concatBytes(header, ct);
}
function concatBytes(...arrs) {
  const out = new Uint8Array(arrs.reduce((n, a) => n + a.length, 0));
  let o = 0;
  for (const a of arrs) { out.set(a, o); o += a.length; }
  return out;
}
// "HH:MM[:SS]" (24h) → "h:MM AM/PM"; empty for anything unparseable.
function fmtClock(t) {
  const m = /^(\d{1,2}):(\d{2})/.exec(t || '');
  if (!m) return '';
  let h = +m[1]; const ap = h >= 12 ? 'PM' : 'AM'; h = h % 12 || 12;
  return `${h}:${m[2]} ${ap}`;
}
function fmtMoney(n) {
  const v = Number(n);
  if (!isFinite(v)) return '';
  return '$' + v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}
function fmtMiles(n) {
  const v = Number(n);
  if (!isFinite(v) || !v) return '';
  return v.toLocaleString('en-US', { maximumFractionDigits: 2 }) + ' mi';
}
async function makeVapidJwt(audience, subject, pubB64, privB64) {
  const header = { alg: 'ES256', typ: 'JWT' };
  const payload = { aud: audience, exp: Math.floor(Date.now()/1000) + 12 * 3600, sub: subject };
  const b64url = s => btoa(s).replace(/=/g,'').replace(/\+/g,'-').replace(/\//g,'_');
  const signingInput = b64url(JSON.stringify(header)) + '.' + b64url(JSON.stringify(payload));
  const pub = urlB64ToBytes(pubB64);
  if (pub.length !== 65 || pub[0] !== 0x04) throw new Error('VAPID_PUBLIC_KEY must be 65-byte uncompressed P-256');
  const jwk = { kty: 'EC', crv: 'P-256', d: privB64, x: bytesToUrlB64(pub.slice(1,33)), y: bytesToUrlB64(pub.slice(33,65)) };
  const key = await crypto.subtle.importKey('jwk', jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, new TextEncoder().encode(signingInput));
  return signingInput + '.' + bytesToUrlB64(new Uint8Array(sig));
}
function urlB64ToBytes(b) {
  const pad = '='.repeat((4 - b.length % 4) % 4);
  const std = (b + pad).replace(/-/g,'+').replace(/_/g,'/');
  const raw = atob(std);
  const arr = new Uint8Array(raw.length);
  for (let i=0;i<raw.length;i++) arr[i] = raw.charCodeAt(i);
  return arr;
}
function bytesToUrlB64(bytes) {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/=/g,'').replace(/\+/g,'-').replace(/\//g,'_');
}
