// Estimates, duplicate invoice numbers, billed hours, the pay link, backups and the
// problem log (v521). Runs the SHIPPED functions.   run:  node test/extras.test.mjs
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import assert from 'node:assert/strict';
import * as zlib from 'node:zlib';
const crc32 = zlib.crc32;   // newer Node only

const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'index.html'), 'utf8');
// Every function here is top level and closes with a brace in column 0 (or on its own line).
function extract(name) {
  const m = new RegExp(`^(async )?function ${name}\\(`, 'm').exec(src);
  if (!m) throw new Error('cannot find function ' + name);
  const line = src.slice(m.index, src.indexOf('\n', m.index));
  return /\}\s*(\/\/.*)?$/.test(line) ? line : src.slice(m.index, src.indexOf('\n}', m.index) + 2);
}
const load = (names, env = {}) => new Function(...Object.keys(env), names.map(extract).join('\n') + `;return {${names}}`)(...Object.values(env));
let pass = 0, fail = 0;
async function test(name, fn) { try { await fn(); pass++; console.log('• ' + name); } catch (e) { fail++; console.log('✗ ' + name + '\n    ' + e.message); } }

const cache = { invoices: [
  { id: '1', number: '2613', status: 'sent', total: 150 },
  { id: '2', number: 'EST-2604', status: 'draft', total: 900, due: '2020-01-01' },
  { id: '3', number: 'est-2509', status: 'draft', lines: null },
  { id: '4', number: '2614', status: 'draft', lines: [{ desc: 'x', time_id: 't1' }, null, { desc: 'y' }] },
] };
const today = () => '2026-08-20';

await test('an estimate never reads as owed, overdue or paid', () => {
  const f = load(['isEstimate', 'effectiveStatus'], { today });
  assert.deepEqual(cache.invoices.map(f.isEstimate), [false, true, true, false]);
  assert.equal(f.effectiveStatus(cache.invoices[1]), 'draft');
});
await test('estimates and invoices are numbered separately', () => {
  const f = load(['nextEstimateNumber'], { cache, today });
  assert.equal(f.nextEstimateNumber(), 'EST-2605');
  const g = load(['nextInvoiceNumber'], { cache: { invoices: [{ number: 'EST-' + String(new Date().getFullYear()).slice(-2) + '90' }] }, profile: {} });
  assert.match(g.nextInvoiceNumber(), /^\d\d01$/);
});
await test('a saved estimate is forced to an unpaid draft', () => {
  assert.match(extract('saveInvoice'), /if \(est\) \{ status = 'draft'; amountPaid = 0; paidDate = null; \}/);
});
await test('the places that total or offer invoices leave estimates out', () => {
  assert.match(extract('renderCustomers'), /!isEstimate\(i\)/);
  assert.match(extract('renderExpInvoiceOptions'), /!isEstimate\(i\)/);
  assert.match(extract('bulkEditApply'), /isEstimate\(i\)/);
});
await test('a reused number is caught, but not against itself', () => {
  const { invoiceNumberClash: c } = load(['invoiceNumberClash'], { cache });
  assert.equal(c(' 2613 ', '').id, '1'); assert.equal(c('2613', '1'), undefined); assert.equal(c('', ''), null); assert.equal(c('9', ''), undefined);
});
await test('only a plain https address becomes a pay button', () => {
  const { cleanPayUrl: c, payOnlineUrl: p } = load(['cleanPayUrl', 'payOnlineUrl']);
  assert.equal(c('buy.stripe.com/a'), 'https://buy.stripe.com/a');
  for (const bad of ['', 'abc', 'http://x.com', 'javascript:alert(1)', 'data:text/html,x', 'https://paypal.com@evil.com']) assert.equal(c(bad), '', bad);
  assert.equal(p({ pay_methods: [{ type: 'cash' }] }), ''); assert.equal(p({}), '');
});
await test('spreadsheet text cannot run as a formula, and numbers stay numbers', () => {
  const { csvCell: c } = load(['csvCell']);
  assert.equal(c('=1+1'), "'=1+1"); assert.equal(c('@x'), "'@x"); assert.equal(c('-5.20'), '-5.20'); assert.equal(c(-5), '-5');
  assert.equal(c('a "b", c'), '"a ""b"", c"'); assert.equal(c(null), ''); assert.equal(c(false), 'No');
});
await test('the zip is well formed', async () => {
  const { makeZip } = load(['makeZip']);
  const files = [{ name: 'a.txt', data: 'héllo' }, { name: 'r/b.bin', data: new Uint8Array([0, 1, 255]) }];
  const b = Buffer.from(await makeZip(files).arrayBuffer()), end = b.length - 22;
  assert.equal(b.readUInt32LE(end), 0x06054b50); assert.equal(b.readUInt16LE(end + 10), 2);
  let at = b.readUInt32LE(end + 16);
  for (const f of files) {
    const want = Buffer.from(f.data), off = b.readUInt32LE(at + 42), nl = b.readUInt16LE(at + 28);
    assert.equal(b.toString('utf8', at + 46, at + 46 + nl), f.name);
    assert.deepEqual(b.subarray(off + 30 + nl, off + 30 + nl + want.length), want);
    if (crc32) assert.equal(b.readUInt32LE(at + 16), crc32(want));
    at += 46 + nl;
  }
});
await test('a backup reads past 1000 rows, skips a missing table, and refuses a failed one', async () => {
  const run = (rows, error) => { const q = { select: () => q, eq: () => q, order: () => q, range: async (a, z) => error ? { error } : { data: rows.slice(a, z + 1) } };
    return load(['backupRows'], { sb: { from: () => q }, currentUser: { id: 'u' } }).backupRows('expenses'); };
  assert.equal((await run(Array.from({ length: 2300 }, (_, i) => i))).length, 2300);
  assert.equal(await run([], { code: 'PGRST205', message: 'x' }), null);
  await assert.rejects(run([], { message: 'timeout' }), /expenses: timeout/);
  assert.match(extract('makeBackup'), /Object\.keys\(cache\)/); assert.match(extract('makeBackup'), /delete settings\.push_subscription/);
});
await test('the problem log keeps where it failed and drops what was in it', async () => {
  const box = {}, localStorage = { getItem: k => box[k] ?? null, setItem: (k, v) => { box[k] = v; } };
  const mk = fetch => load(['readErrors', 'logError', 'watchedFetch'], { localStorage, currentPage: 'home', fetch, ERR_KEY: 'e', ERR_MAX: 3 });
  const res = { ok: false, status: 500 }, f = mk(async () => res);
  assert.equal(await f.watchedFetch('https://h/rest/v1/customers?name=eq.Ann', { method: 'PATCH' }), res, 'the response must pass through untouched');
  await f.watchedFetch('https://h/rest/v1/customers?name=eq.Bob', { method: 'PATCH' });
  assert.equal(f.readErrors().length, 1); assert.equal(f.readErrors()[0].n, 2); assert.ok(!/Ann|Bob|name=/.test(box.e), box.e);
  await assert.rejects(mk(async () => { throw new TypeError('Load failed'); }).watchedFetch('https://h/x'), /Load failed/);
  for (let i = 0; i < 9; i++) f.logError('Crash', 'm' + i + ' "secret"'); assert.equal(f.readErrors().length, 3); assert.ok(!/secret/.test(box.e));
  box.e = '{bad'; assert.deepEqual(f.readErrors(), []);
});

await test('the debug file accounts for every cent between the bank and the books', () => {
  const inv = (id, number, date, total, paid_date, x = {}) => ({ id, number, customer_name: 'C' + id, date, total, status: 'paid', amount_paid: total, paid_date, ...x });
  const cache = {
    invoices: [inv('1', '2502', '2025-12-31', 500, '2026-01-06'), inv('2', '2601', '2026-01-05', 30, '2026-01-06'), inv('3', '2602', '2026-03-01', 145, '2026-03-02'), inv('4', '2603', '2026-04-01', 70, null, { amount_paid: 0 })],
    expenses: [{ id: '1', date: '2026-03-01', vendor: 'UPS', amount: 100, reimbursed: true, invoice_id: '3' }, { id: '2', date: '2026-02-01', vendor: 'Cash buy', amount: 20 }, { id: '3', date: '2026-02-03', vendor: 'Parts', amount: 50 }],
    owner_transactions: [{ id: '1', date: '2026-02-09', kind: 'draw', amount: 200 }, { id: '2', date: '2025-12-08', kind: 'draw', amount: 1000 }], store_credits: [], loans: [] };
  const rec = (fp, kind, date, amount, label) => ({ fp, kind, date, amount, label });
  const recs = [rec('p:1', 'Payment', '2026-01-06', 500, 'Invoice 2502'), rec('p:2', 'Payment', '2026-01-06', 30, 'Invoice 2601'), rec('p:3', 'Payment', '2026-03-02', 145, 'Invoice 2602'),
    rec('e:1', 'Expense', '2026-03-01', -100, 'UPS'), rec('e:2', 'Expense', '2026-02-01', -20, 'Cash buy'), rec('e:3', 'Expense', '2026-02-03', -50, 'Parts'), rec('o:1', 'Owner draw', '2026-02-09', -200, 'Draw'), rec('o:2', 'Owner draw', '2025-12-08', -1000, 'Draw')];
  const T = (date, description, amount, x) => ({ date, description, amount, ...x });
  const comp = (txns, matched) => ({ txns, recs, matched, skippedRecs: [] });
  const comps = {
    '2025-12': comp([T('2025-12-08', 'TO SAVINGS', -1000)], [{ tIdxs: [0], rIdxs: [7] }]),
    '2026-01': comp([T('2026-01-06', 'DEPOSIT 123456789012', 530)], [{ tIdxs: [0], rIdxs: [0, 1], manualIdx: 0 }]),
    '2026-02': comp([T('2026-02-03', 'PARTS', -52), T('2026-02-09', 'X6499', -200), T('2026-02-10', 'AMZ', -40, { washId: 'w' }), T('2026-02-11', 'AMZ', 40, { washId: 'w' }), T('2026-02-20', 'MYSTERY', 15)], [{ tIdxs: [0], rIdxs: [5] }, { tIdxs: [1], rIdxs: [6] }]),
    '2026-03': comp([T('2026-03-01', 'UPS', -100), T('2026-03-02', 'DEPOSIT', 145)], [{ tIdxs: [0], rIdxs: [3] }, { tIdxs: [1], rIdxs: [2] }]) };
  const raw = Object.values(comps).flatMap(c => c.txns).map(t => t.description === 'MYSTERY' ? { ...t, amount: 18 } : t);   // its amount was changed by hand
  const f = load(['debugDump', 'reimbursedByInvoice', 'invoiceRevenue', 'effectiveStatus', 'isEstimate'], { cache, today, recBankFor: () => '', bankDisplayName: x => x });
  const out = f.debugDump(comps, raw, '2026', { bank: 'A', name: 'B', accounts: [], pending: [], from: 'a', to: 'b', at: 'c', v: '1' });
  const figure = label => parseFloat(new RegExp(label + '\\s+(-?[\\d.]+)').exec(out)[1]);
  assert.equal(figure('Bank moved by'), 341); assert.equal(figure('Books say'), 145 - 70 - 200);
  assert.equal(figure('Difference'), 466); assert.equal(figure('other did not'), 450); assert.equal(figure('matched to nothing'), 15);
  assert.equal(figure('do not add up'), -2); assert.equal(figure('washes'), 0); assert.equal(figure('changed by hand'), 3);
  assert.equal(figure('should be 0\\)'), 0);
  assert.match(out, /Invoice 2502 \| counted 0\.00 \| bank 500\.00 \| cleared 2026-01-06/); assert.match(out, /Invoice 2603.*NO PAYMENT RECORDED/);
  assert.ok(!/123456789012/.test(out) && /…9012/.test(out), 'an account number must not be written out whole');
});

await test('a past year can be opened, and nothing later than this one', () => {
  let drawn = 0;
  const mk = (cache, today) => new Function('cache', 'today', 'rerenderCurrentView', 'renderOwnerTx', `let currentPage='dashboard', _viewYear=null;${['curYear', 'viewYear', 'dataYears', 'setViewYear', 'yearNavHTML', 'yearWords'].map(extract).join('\n')};return {viewYear,dataYears,setViewYear,yearNavHTML,yearWords}`)(cache, today, () => drawn++, () => {});
  const f = mk({ invoices: [{ date: '2025-12-31' }, { date: null }], expenses: [{ date: '0202-01-01' }], trips: [], owner_transactions: [] }, () => '2027-01-01');
  assert.deepEqual(f.dataYears(), [2027, 2026, 2025]); assert.equal(f.viewYear(), 2027);
  f.setViewYear(2026); assert.equal(f.viewYear(), 2026); assert.equal(drawn, 1); assert.equal(f.yearWords(2026), 'in 2026');
  f.setViewYear(2028); assert.equal(f.viewYear(), 2027); assert.match(f.yearNavHTML(), /aria-label="Next year" disabled/);
  assert.equal(mk({}, () => '2027-01-01').yearNavHTML(), '', 'one year needs no switcher');
});
await test('income by paid date counts the year the money came in', () => {
  const cache = { expenses: [], invoices: [
    { id: 'a', date: '2025-12-31', paid_date: '2026-01-06', status: 'paid', total: 500, amount_paid: 500 },
    { id: 'b', date: '2026-06-01', paid_date: '2026-06-02', status: 'paid', total: 200, amount_paid: 200 },
    { id: 'c', date: '2026-07-01', paid_date: '2026-07-02', status: 'sent', total: 100, amount_paid: 50 },
    { id: 'd', date: '2026-08-01', status: 'draft', total: 900, amount_paid: 0 }, { id: 'e', date: '2026-09-01', status: 'paid', total: 70, amount_paid: 0 },
    { id: 'f', date: '2026-12-31', paid_date: '2027-01-02', status: 'paid', total: 40, amount_paid: 40 }] };
  const f = load(['revenueByPaidDate', 'effectiveStatus', 'isEstimate'], { cache, today });
  assert.equal(f.revenueByPaidDate(2026, new Map([['b', 99.99], ['c', 20]])), 500 + 100.01 + 40 + 70);
  assert.equal(f.revenueByPaidDate(2025, new Map()), 0);
});
await test('no yearly total is tied to the calendar year', () => {
  for (const fn of ['renderDashboard', 'renderDashMileage', 'renderMileage', 'getFilteredExpenses', 'renderReport', 'renderOwnerTx', 'renderOwnerTxStats'])
    assert.ok(!/new Date\(\)\.getFullYear|now\.getFullYear/.test(extract(fn)) && /viewYear\(\)/.test(extract(fn)), fn + ' must use viewYear()');
});

await test('a gift card counts down by what was bought with it, and is never read as a bank', () => {
  const cache = { store_credits: [{ id: 'g', merchant: 'Amazon', amount: 26.99 }], expenses: [{ id: '1', amount: 14.28 }, { id: '2', amount: '12.71' }, { id: '3', amount: 50 }] };
  const tags = { 'e:1': 'gift:g', 'e:2': 'gift:g', 'e:3': 'bankA' };
  const f = load(['giftIdOf', 'giftUses', 'giftLeft', 'cents', 'bankDisplayName'], { cache, recBankFor: fp => tags[fp] || '', bankLabels: () => ({}), bankInstitution: () => 'First Bank' });
  assert.equal(f.giftLeft('g'), 0); assert.equal(f.giftLeft('g', '2'), 12.71, 'editing one leaves its own amount free');
  assert.equal(f.giftIdOf('bankA'), ''); assert.equal(f.giftIdOf(null), '');
  assert.equal(f.bankDisplayName('gift:g'), 'Gift card · Amazon'); assert.equal(f.bankDisplayName('bankA'), 'First Bank');
});

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
