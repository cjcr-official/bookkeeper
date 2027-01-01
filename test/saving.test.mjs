// Saving: what a save may and may not touch, and what happens when half of it fails.
//
// WHY THIS EXISTS: v520's audit ran every form against a database that could fail on
// purpose. Saving an invoice while one linked-expense update failed DELETED that expense
// and its receipt, then said "Invoice saved". Every bug below was silent in the same way.
//
//   run:  node test/saving.test.mjs
//
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import assert from 'node:assert/strict';

const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'index.html'), 'utf8');
// Every function in the big script starts at column 0 and closes with a column-0 brace.
function extract(name) {
  const m = src.match(new RegExp('^(?:async )?function ' + name + '\\((?:.*\\}$|[\\s\\S]*?\\n\\}$)', 'm'));
  if (!m) throw new Error('cannot find function ' + name);
  return m[0];
}
const clone = o => JSON.parse(JSON.stringify(o));

// A small in-memory Supabase: real rows, and `fail(table, op)` to drop a write.
function makeDb(tables) {
  const db = { rows: clone(tables), fail: () => false, n: 0 };
  db.sb = { from: t => {
    let op = 'select', pay, one = false; const f = [];
    const q = {
      select: () => q, single: () => (one = true, q),
      insert: x => (op = 'insert', pay = x, q), update: x => (op = 'update', pay = x, q), delete: () => (op = 'delete', q),
      eq: (k, v) => (f.push(r => r[k] === v), q),
      then: (res, rej) => {
        const hit = db.rows[t].filter(r => f.every(x => x(r)));
        let out = { data: clone(one ? hit[0] || null : hit), error: null };
        if (db.fail(t, op, hit)) out = { data: null, error: { message: 'network' } };
        else if (op === 'insert') { const r = { id: 'n' + (++db.n), ...clone(pay) }; db.rows[t].push(r); out.data = clone(r); }
        else if (op === 'update') hit.forEach(r => Object.assign(r, clone(pay)));
        else if (op === 'delete') db.rows[t] = db.rows[t].filter(r => !hit.includes(r));
        return Promise.resolve(out).then(res, rej);
      } };
    return q;
  } };
  return db;
}
function world(tables, names, extra = {}) {
  const db = makeDb(tables), cache = clone(tables), removed = [], toasts = [];
  const env = { sb: db.sb, cache, currentUser: { id: 'u' }, removeReceipts: r => removed.push(...r), showToast: (m, k) => toasts.push([m, k]), ...extra };
  const api = new Function(...Object.keys(env), names.map(extract).join('\n') + `\nreturn { ${names.join(', ')} };`)(...Object.values(env));
  return { db, cache, removed, toasts, ...api };
}

let pass = 0, fail = 0;
async function test(name, fn) {
  try { await fn(); console.log('• ' + name); pass++; } catch (e) { console.log('✗ ' + name + '\n    ' + e.message); fail++; }
}

const linked = { id: 'e1', invoice_id: 'i1', vendor: 'Cable', amount: 25, category: 'Parts', date: '2026-08-10', method: 'Debit Card', description: 'HDMI', reimbursed: false, receipt_path: 'u/r.jpg' };
const inv = { number: '2614', date: '2026-08-14' };
const expWorld = items => world({ expenses: [linked] }, ['syncInvoiceExpenses'], { editingInvExpenses: items });

await test('a failed expense update never deletes the expense or its receipt', async () => {
  const w = expWorld([{ id: 'e1', vendor: 'Cable', amount: 30 }]);
  w.db.fail = (t, op) => op === 'update';
  assert.equal(await w.syncInvoiceExpenses('i1', inv), 1, 'the failure has to be reported');
  assert.equal(w.db.rows.expenses.length, 1); assert.equal(w.cache.expenses.length, 1);
  assert.deepEqual(w.removed, []);
});
await test('a row taken off the invoice is still deleted, receipt included', async () => {
  const w = expWorld([]);
  assert.equal(await w.syncInvoiceExpenses('i1', inv), 0);
  assert.equal(w.db.rows.expenses.length, 0); assert.equal(w.removed[0].receipt_path, 'u/r.jpg');
});
await test('saving an invoice leaves an expense’s method, description and Reimbursed alone', async () => {
  const w = expWorld([{ id: 'e1', vendor: 'Cable', amount: 30, category: 'Parts' }]);
  await w.syncInvoiceExpenses('i1', inv);
  const e = w.db.rows.expenses[0];
  assert.deepEqual([e.amount, e.method, e.description, e.reimbursed], [30, 'Debit Card', 'HDMI', false]);
});
await test('a row added on the invoice is a reimbursed expense named for it', async () => {
  const w = expWorld([{ id: 'e1', vendor: 'Cable', amount: 25 }, { vendor: 'SSD', amount: 80 }]);
  await w.syncInvoiceExpenses('i1', inv);
  const e = w.db.rows.expenses.find(x => x.vendor === 'SSD');
  assert.ok(e.reimbursed); assert.match(e.description, /#2614$/); assert.equal(e.date, '2026-08-14');
});
await test('saving an invoice keeps the purpose typed on its trip', async () => {
  const w = world({ trips: [{ id: 't1', invoice_id: 'i1', purpose: 'Service call', miles: 24 }] }, ['syncInvoiceTrip']);
  assert.equal(await w.syncInvoiceTrip('i1', inv, 48, 24, 2, null), true);
  assert.deepEqual([w.db.rows.trips[0].purpose, w.db.rows.trips[0].total_miles], ['Service call', 48]);
});
await test('a deleted customer’s name survives; an ordinary unpick does not keep one', () => {
  const w = world({ customers: [{ id: 'c1', name: 'A' }] }, ['removedClientName']);
  assert.equal(w.removedClientName({ customer_id: 'gone', customer_name: 'Tom' }, 'customer_name'), 'Tom');
  assert.equal(w.removedClientName({ customer_id: 'c1', customer_name: 'A' }, 'customer_name'), '');
  assert.equal(w.removedClientName(null, 'customer_name'), '');
});

// saveJob reads the form, so it gets one.
function jobWorld(jobs, form, yes) {
  const els = {}, v = { 'job-id': '', 'job-remind': '', 'job-time': '', 'job-customer': '', 'job-notes': '', ...form };
  for (const k in v) els[k] = { value: v[k], checked: v[k] === true };
  for (const k of ['job-repeat', 'job-done']) els[k] = els[k] || { checked: false };
  return world({ jobs }, ['saveJob', 'generateMonthlyJobInstances', 'addMonths'],
    { document: { getElementById: id => els[id] }, confirm: () => yes, closeModal() {}, refreshHomeAfterJobWrite() {} });
}
const series = () => Array.from({ length: 12 }, (_, i) => ({ id: 'j' + i, title: 'Backup', date: `2026-${String(i + 1).padStart(2, '0')}-15`, customer_id: null, repeat_monthly: true, time: null, remind_minutes: null }));
const months = w => w.db.rows.jobs.map(j => j.date.slice(0, 7));

for (const yes of [true, false]) await test(`renaming a repeating event never doubles a month (${yes ? 'all later' : 'just this one'})`, async () => {
  const w = jobWorld(series(), { 'job-id': 'j2', 'job-title-input': 'Server backup', 'job-date': '2026-03-16', 'job-repeat': true }, yes);
  await w.saveJob();
  assert.equal(new Set(months(w)).size, months(w).length, 'a month has two events');
  const r = w.db.rows.jobs;
  assert.equal(r.find(j => j.id === 'j2').title, 'Server backup');
  assert.equal(r.find(j => j.id === 'j1').title, 'Backup', 'earlier events are history');
  const may = r.find(j => j.id === 'j4');
  assert.deepEqual([may.title, may.date], yes ? ['Server backup', '2026-05-16'] : ['Backup', '2026-05-15']);
});
await test('repeat copies start not-done', async () => {
  const w = jobWorld([], { 'job-title-input': 'X', 'job-date': '2026-01-31', 'job-repeat': true, 'job-done': true }, true);
  await w.saveJob();
  assert.equal(w.db.rows.jobs.length, 12); assert.equal(w.db.rows.jobs.filter(j => j.done).length, 1);
});
await test('editing a note does not re-arm a reminder that already went out; moving the time does', async () => {
  const j = { id: 'a', title: 'R', date: '2026-08-20', time: '09:10:00', remind_minutes: 15, reminded_at: 'sent', customer_id: null };
  const f = { 'job-id': 'a', 'job-title-input': 'R', 'job-date': '2026-08-20', 'job-remind': '15', 'job-notes': 'x' };
  let w = jobWorld([j], { ...f, 'job-time': '09:10' }); await w.saveJob();
  assert.equal(w.db.rows.jobs[0].reminded_at, 'sent');
  w = jobWorld([j], { ...f, 'job-time': '10:00' }); await w.saveJob();
  assert.equal(w.db.rows.jobs[0].reminded_at, null);
});

await test('two quick taps record once, and the guard lets go after a failure', async () => {
  const block = src.match(/const _inFlight = new Set\(\);\n\[[\s\S]*?\n\}\);/)[0];
  const names = [...block.split('.forEach')[0].matchAll(/'(\w+)'/g)].map(m => m[1]);
  for (const n of names) assert.match(src, new RegExp('^(async )?function ' + n + '\\(', 'm'), n + ' does not exist');
  const win = {}; let runs = 0;
  for (const n of names) win[n] = async () => { runs++; await null; if (runs === 2) throw new Error('x'); };
  new Function('window', block)(win);
  await Promise.all([win.bulkDelete(), win.bulkDelete()]); assert.equal(runs, 1);
  await assert.rejects(win.bulkDelete()); await win.bulkDelete(); assert.equal(runs, 3);
});

await test('a Budget save that fails says so and puts the screen back', async () => {
  const run = async msg => {
    const profile = { budget_bills: [{ id: 'a' }], paycheck_amounts: { d: 1 } }, toasts = [];
    const env = { profile, showToast: m => toasts.push(m), updateProfileJson: async (c, f, e) => ({ error: msg && { message: msg } }), mergeListEdit: (b, n) => n };
    const names = ['getBills', 'saveBills', 'paycheckAmounts', 'savePaycheckAmount'];
    const a = new Function(...Object.keys(env), names.map(extract).join('\n') + `;return {${names}}`)(...Object.values(env));
    return { ok: [await a.saveBills([{ id: 'a' }, { id: 'b' }]), await a.savePaycheckAmount('d', 9)], n: profile.budget_bills.length, d: profile.paycheck_amounts.d, toasts };
  };
  let x = await run('network'); assert.deepEqual([x.ok, x.n, x.d, x.toasts.length], [[false, false], 1, 1, 2]);
  x = await run(null); assert.deepEqual([x.ok, x.n, x.d, x.toasts.length], [[true, true], 2, 9, 0]);
});
await test('a success message cannot cover an error that came just before it', () => {
  const el = { setAttribute() {}, textContent: '', className: '' }; let now = 1e6;
  const show = new Function('document', 'Date', 'setTimeout', 'clearTimeout', 'let _toastTimer=null,_lastErrToast=0;' + extract('showToast') + ';return showToast')(
    { getElementById: () => el }, { now: () => now }, () => 1, () => {});
  show('bad', 'error'); now += 200; show('Saved', 'success'); assert.equal(el.textContent, 'bad');
  now += 2000; show('Saved', 'success'); assert.equal(el.textContent, 'Saved');
});

// ── v529: what a missing list, a dropped read or a slow start may not do ──
const loadWorld = bad => {
  const cacheLit = src.match(/let cache = (\{.*?\});/)[1], toasts = [], ran = [];
  const el = { hidden: true, textContent: '' };
  const env = {
    sb: { from: t => { const q = { select: () => q, eq: () => q, order: () => q, range: () => q, single: () => q,
      then: (a, b) => Promise.resolve(bad[t] ? { data: null, error: bad[t] } : { data: t === 'profiles' ? { id: 'u' } : [{ id: t }], error: null }).then(a, b) }; return q; } },
    currentUser: { id: 'u' }, document: { getElementById: () => el }, showToast: m => toasts.push(m), setTimeout: () => 0,
    setHiddenModulesLS() {}, applyModuleVisibility() {}, ensurePlaidBanks() {}, migrateReconTags() {}, mergeAccountCategories() {}, migrateInvoiceNumbers: async () => ran.push('numbers') };
  const head = src.slice(src.indexOf('let _dataLoadFailed = false'), src.indexOf('async function loadAllData()'));
  const api = new Function(...Object.keys(env), `let profile = {}, cache = ${cacheLit};` + head + extract('loadAllData') + extract('paintLoadError') +
    ';return { loadAllData, recordsReady, cache, failed: () => _loadFailed };')(...Object.values(env));
  return { ...api, el, ran, toasts };
};
await test('one table that fails to load is named, and blocks what depends on it', async () => {
  const bad = { expenses: { message: 'TypeError: Failed to fetch' } }, w = loadWorld(bad);
  await w.loadAllData();
  assert.deepEqual(w.failed(), ['expenses']); assert.equal(w.el.hidden, false); assert.match(w.el.textContent, /expenses/);
  assert.equal(w.recordsReady(), false); assert.deepEqual(w.ran, []);
  delete bad.expenses; await w.loadAllData();
  assert.equal(w.el.hidden, true); assert.equal(w.recordsReady(), true); assert.equal(w.cache.expenses.length, 1);
  bad.expenses = { message: 'timeout' }; await w.loadAllData();
  assert.equal(w.cache.expenses.length, 1, 'a failed reload threw away what was already here');
});
await test('a table whose SQL has not been run, or a new account, is not a failure', async () => {
  const w = loadWorld({ loans: { code: 'PGRST205', message: "Could not find the table 'public.loans' in the schema cache" }, trips: { code: '42P01', message: 'relation "trips" does not exist' }, profiles: { code: 'PGRST116', message: 'no rows' } });
  await w.loadAllData(); assert.deepEqual(w.failed(), []);
});
await test('a dropped read never writes a stale column back; a missing column still saves', async () => {
  const go = async error => {
    const writes = [], profile = { recon_bank: { old: 1 } };
    const sb = { from: () => ({ select: () => ({ eq: () => ({ single: async () => ({ data: null, error }) }) }), upsert: async x => (writes.push(x), { error: null }) }) };
    const f = new Function('sb', 'profile', 'currentUser', 'console', extract('notMigrated') + extract('updateProfileJson') + ';return updateProfileJson')(sb, profile, { id: 'u' }, console);
    return { r: await f('recon_bank', c => ({ ...c, n: 1 }), {}), writes, profile };
  };
  let x = await go({ message: 'Failed to fetch' });
  assert.ok(x.r.error); assert.equal(x.writes.length, 0); assert.deepEqual(x.profile.recon_bank, { old: 1 });
  x = await go({ code: '42703', message: 'column profiles.recon_bank does not exist' }); assert.equal(x.writes.length, 1);
});
const expForm = (amount, failing) => {
  const els = { 'exp-id': 'e1', 'exp-vendor': 'Cable', 'exp-date': '2026-08-10', 'exp-amount': amount };
  const w = world({ expenses: [linked] }, ['saveExpense'], { document: { getElementById: id => ({ value: els[id] || '', checked: false, options: [] }) },
    pendingReceiptFile: null, pendingReceiptRemove: true, _recPairTxn: null, _recState: null, giftIdOf: () => '', recBankFor: () => '', cents: n => +n || 0,
    applyReconBankPicker: async () => {}, recomputeInvoiceTotals: async () => {}, fmt: String, closeModal() {}, renderExpenses() {}, refreshHome() {}, renderStoreCredits() {}, refreshReconcileIfOpen() {} });
  w.db.fail = (t, op) => failing && op === 'update'; return w;
};
await test('a receipt photo is deleted only after the save that drops it', async () => {
  let w = expForm('25', true); await w.saveExpense(); assert.deepEqual(w.removed, []);
  w = expForm('25', false); await w.saveExpense();
  assert.equal(w.removed[0].receipt_path, 'u/r.jpg'); assert.equal(w.db.rows.expenses[0].receipt_path, null);
});
await test('an expense with no amount asks for one instead of saving $0', async () => {
  const w = expForm('', false); await w.saveExpense();
  assert.equal(w.db.rows.expenses[0].amount, 25); assert.match(w.toasts[0][0], /amount/);
});
await test('deleting an invoice says what goes with it', () => {
  const f = new Function('cache', 'fmt', extract('alsoDeleted') + ';return alsoDeleted')({ expenses: [linked], trips: [{ invoice_id: 'i1' }] }, n => '$' + n);
  assert.match(f(['i1']), /1 customer expense \(\$25, with 1 receipt photo\) and 1 mileage trip/); assert.equal(f(['zz']), '');
});
await test('a slow start never shows the sign-in screen to someone signed in', () => {
  const b = extract('boot'), t = b.slice(b.indexOf('setTimeout('), b.indexOf('}, 6000)'));
  assert.ok(t.indexOf('if (currentUser)') > 0 && t.indexOf('if (currentUser)') < t.indexOf("'auth-wrap'"));
  assert.match(b, /currentUser = session\.user;[\s\S]*?getElementById\('auth-wrap'\)\.style\.display='none'/);
});

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
