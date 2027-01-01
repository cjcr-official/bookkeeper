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
await test('hours are billed exactly while an invoice line points at them', () => {
  const { timeBilledOn } = load(['timeBilledOn'], { cache });
  assert.deepEqual(Object.keys(timeBilledOn()), ['t1']); assert.equal(timeBilledOn().t1.number, '2614');
  assert.match(extract('invoiceFromTime'), /time_id: t\.id/);
  assert.match(extract('invoiceFromTime'), /filter\(id => !billed\[id\]\)/);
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

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
