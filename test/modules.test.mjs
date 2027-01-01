// Harness for the SECTIONS (module show/hide) system.
//
// WHY THIS EXISTS: every tab in the app can be switched off in Settings → Sections,
// and the whole UI is expected to follow — nav tabs, dashboard cards, report tabs,
// reconcile actions, and individual form fields that belong to another section. That
// contract had no tests, and the failure mode is silent: a `data-module` typo just
// never hides anything, and a stale memo hides the wrong tab. Both look fine in code
// review.
//
// HOW: same approach as reconcile.test.mjs — extract the ACTUAL functions and the
// MODULES table out of index.html and eval them with stubbed globals, so the harness
// always runs shipped code. Plus static checks over the markup, which is where the
// module ids are actually consumed.
//
//   run:  node test/modules.test.mjs
//
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const src = readFileSync(join(__dirname, '..', 'index.html'), 'utf8');

// --- Extract a top-level `function name(...) {...}` by brace matching. --------
// Comment-aware (contractions in comments would otherwise read as string quotes).
function extract(name) {
  const start = src.indexOf('function ' + name + '(');
  if (start < 0) throw new Error('cannot find function ' + name);
  let i = src.indexOf('{', start), depth = 0, inStr = null;
  for (; i < src.length; i++) {
    const c = src[i], n = src[i + 1];
    if (inStr) {
      if (c === '\\') { i++; continue; }
      if (c === inStr) inStr = null;
      continue;
    }
    if (c === '/' && n === '/') { i = src.indexOf('\n', i); if (i < 0) break; continue; }
    if (c === '/' && n === '*') { i = src.indexOf('*/', i + 2) + 1; continue; }
    if (c === '"' || c === "'" || c === '`') { inStr = c; continue; }
    if (c === '{') depth++;
    else if (c === '}') { depth--; if (depth === 0) { i++; break; } }
  }
  return src.slice(start, i);
}

// --- Extract the MODULES table + NAV_ORDER literal. --------------------------
function extractConst(name) {
  const start = src.indexOf('const ' + name + ' = ');
  if (start < 0) throw new Error('cannot find const ' + name);
  const end = src.indexOf('\n];', start) >= 0 && src.indexOf('\n];', start) < src.indexOf(';\n', start) + 2
    ? src.indexOf('\n];', start) + 3
    : src.indexOf(';\n', start) + 1;
  return src.slice(start, end);
}

// --- Sandbox: localStorage is the only dependency of the module functions. ----
// lsGet/lsSet are the app's own wrappers (they swallow errors where storage is
// blocked), so a plain in-memory map is a faithful stand-in.
function build() {
  const store = new Map();
  const factory = new Function('lsGet', 'lsSet', `
    ${extractConst('MODULES')}
    // The memo the real file declares alongside these functions. It MUST be declared
    // inside the factory: a Function body is sloppy mode, so without it the first
    // assignment would create a global and leak state between build() instances.
    let _hidMods = null, _hidPages = null;
    ${extract('getHiddenModules')}
    ${extract('setHiddenModulesLS')}
    ${extract('hiddenPagesSet')}
    ${extract('isPageHidden')}
    ${extract('isModuleHidden')}
    return { MODULES, getHiddenModules, setHiddenModulesLS, hiddenPagesSet, isPageHidden, isModuleHidden };
  `);
  const api = factory(
    k => (store.has(k) ? store.get(k) : null),
    (k, v) => store.set(k, v)
  );
  return { ...api, store };
}

// --- Sandbox for buildNotifications() ----------------------------------------
// The bell feed is derived from `cache`, so it is the one place a switched-off
// section can still put a row in front of the user (and badge the app icon with
// it). Runs the SHIPPED function over the real module gates; everything else it
// touches — formatting, status helpers — is stubbed to something inert.
function buildNotifSandbox(hidden, cache) {
  const store = new Map([['bk-hidden-modules', JSON.stringify(hidden)]]);
  const factory = new Function('lsGet', 'lsSet', 'cache', `
    ${extractConst('MODULES')}
    let _hidMods = null, _hidPages = null;
    ${extract('getHiddenModules')}
    ${extract('setHiddenModulesLS')}
    ${extract('isModuleHidden')}
    const NOTIF_SOON_DAYS = 3;
    ${extract('ymd')}
    ${extract('today')}
    ${extract('_daysAhead')}
    const effectiveStatus = i => i.status;
    const balanceDue = i => i.total || 0;
    const fmt = v => '$' + v;
    const fmtDate = d => d;
    const fmtTime = t => t;
    ${extractConst('RECUR_KINDS')}
    ${extract('recurMeta')}
    ${extract('recurHidden')}
    ${extract('recurDetail')}
    ${extract('buildNotifications')}
    return buildNotifications();
  `);
  return factory(k => (store.has(k) ? store.get(k) : null), () => {}, cache);
}

// --- Tiny assert harness (matches reconcile.test.mjs output style). ----------
let pass = 0, fail = 0;
function test(name, fn) {
  try { fn(); console.log('• ' + name); pass++; }
  catch (e) { console.log('✗ ' + name + '\n    ' + e.message); fail++; }
}
function eq(a, b, msg) {
  const sa = JSON.stringify(a), sb = JSON.stringify(b);
  if (sa !== sb) throw new Error((msg || 'not equal') + `\n    got:      ${sa}\n    expected: ${sb}`);
}
function ok(v, msg) { if (!v) throw new Error(msg || 'expected truthy'); }

console.log('\nSECTIONS / module visibility\n');

// ---------------------------------------------------------------- memoization
test('nothing hidden by default', () => {
  const m = build();
  eq(m.getHiddenModules(), []);
  eq(m.isModuleHidden('mileage'), false);
});

test('setHiddenModulesLS invalidates the memo (both shapes)', () => {
  const m = build();
  m.getHiddenModules();               // prime the memo
  m.hiddenPagesSet();                 // prime the derived page set too
  m.setHiddenModulesLS(['mileage']);
  eq(m.getHiddenModules(), ['mileage'], 'module memo went stale');
  ok(m.hiddenPagesSet().has('mileage'), 'page memo went stale');
});

test('memo is not poisoned by a caller mutating the returned array', () => {
  // getHiddenModules() hands back the live memo by design (it is read constantly).
  // toggleModule builds a new array instead of splicing — this pins WHY.
  const m = build();
  m.setHiddenModulesLS(['loan']);
  const a = m.getHiddenModules();
  const b = m.getHiddenModules();
  ok(a === b, 'expected the same memoized array instance on repeat reads');
});

// ------------------------------------------------------------- page ↔ module
test('hiding a module hides every page it owns', () => {
  const m = build();
  // invoicing owns TWO pages — the one module that does.
  m.setHiddenModulesLS(['invoicing']);
  ok(m.isPageHidden('invoices'), 'invoices page should be hidden');
  ok(m.isPageHidden('customers'), 'customers page should be hidden');
  ok(!m.isPageHidden('expenses'), 'expenses page should stay visible');
});

test('statements module owns the accounts page', () => {
  const m = build();
  m.setHiddenModulesLS(['statements']);
  ok(m.isPageHidden('accounts'), 'the Statements tab is the "accounts" page id');
});

test('dashboard and settings can never be hidden', () => {
  const m = build();
  m.setHiddenModulesLS(m.MODULES.map(x => x.id));   // everything off
  ok(!m.isPageHidden('dashboard'), 'Home must survive');
  ok(!m.isPageHidden('settings'), 'Settings must survive — it is the way back');
  ok(!m.isPageHidden('profile'), 'Profile must survive');
});

test('unknown ids in storage are discarded, not trusted', () => {
  const m = build();
  m.store.set('bk-hidden-modules', JSON.stringify(['mileage', 'not-a-module']));
  eq(m.getHiddenModules(), ['mileage'], 'a retired/typo id must not linger');
});

test('corrupt storage degrades to "nothing hidden"', () => {
  const m = build();
  m.store.set('bk-hidden-modules', '{not json');
  eq(m.getHiddenModules(), [], 'must not throw or hide the whole app');
  m.store.set('bk-hidden-modules', '"a string"');
  eq(m.getHiddenModules(), [], 'a non-array must be rejected');
});

// ------------------------------------------------- static checks over markup
// These are the cheap guards for the failure mode that code review misses: a
// module id typo in an attribute silently does nothing at all.
const MODULE_IDS = build().MODULES.map(m => m.id);

test('every data-module id in the markup is a real module', () => {
  const bad = [];
  for (const mm of src.matchAll(/data-module="([^"]+)"/g))
    mm[1].trim().split(/\s+/).forEach(id => { if (!MODULE_IDS.includes(id)) bad.push(id); });
  eq(bad, [], 'unknown module id(s) in data-module — that field will never hide');
});

test('every data-module-all id in the markup is a real module', () => {
  const bad = [];
  for (const mm of src.matchAll(/data-module-all="([^"]+)"/g))
    mm[1].trim().split(/\s+/).forEach(id => { if (!MODULE_IDS.includes(id)) bad.push(id); });
  eq(bad, [], 'unknown module id(s) in data-module-all');
});

test('every id passed to isModuleHidden() is a real module', () => {
  const bad = [];
  for (const mm of src.matchAll(/isModuleHidden\(\s*'([^']+)'\s*\)/g))
    if (!MODULE_IDS.includes(mm[1])) bad.push(mm[1]);
  eq(bad, [], 'isModuleHidden() called with an id that is not in MODULES');
});

test('every module page exists as a #page-<id> element and is in NAV_ORDER', () => {
  const navLine = src.match(/const NAV_ORDER = \[([^\]]+)\]/);
  ok(navLine, 'NAV_ORDER not found');
  const nav = navLine[1].split(',').map(s => s.trim().replace(/^'|'$/g, ''));
  const missingPage = [], missingNav = [];
  for (const m of build().MODULES)
    for (const p of m.pages) {
      if (!src.includes('id="page-' + p + '"')) missingPage.push(p);
      if (!nav.includes(p)) missingNav.push(p);
    }
  eq(missingPage, [], 'module page(s) with no matching #page-<id> element');
  eq(missingNav, [], 'module page(s) missing from NAV_ORDER — the tab can never hide');
});

// --------------------------------------------------- a module with no nav page
test('jobs is a module and owns no nav page', () => {
  // Jobs & Calendar lives on Home, so it has no tab to hide — every gate is a
  // data-module attribute or an isModuleHidden('jobs') check. Hiding it must not
  // take any OTHER page down with it.
  const m = build();
  const jobs = m.MODULES.find(x => x.id === 'jobs');
  ok(jobs, 'jobs module missing from MODULES');
  eq(jobs.pages, [], 'jobs should own no nav page');
  m.setHiddenModulesLS(['jobs']);
  eq([...m.hiddenPagesSet()], [], 'hiding a page-less module must hide no pages');
  ok(m.isModuleHidden('jobs'));
});

// ----------------------------------------------- the notification feed follows
const _d = n => { const d = new Date(); d.setDate(d.getDate() + n); return d.toISOString().slice(0, 10); };
const NOTIF_FIXTURE = {
  invoices: [{ id:'i1', status:'sent', due:_d(-2), total:100, customer_name:'Acme' }],
  jobs:     [{ id:'j1', date:_d(1), title:'On-site', done:false }],
  customers:[],
  recurring:[{ id:'r1', active:true, next_date:_d(1), kind:'invoice', label:'Monthly retainer', data:{} },
             { id:'r2', active:true, next_date:_d(1), kind:'expense', label:'Web hosting', data:{} },
             { id:'r3', active:true, next_date:_d(1), kind:'trip', label:'Weekly bank run', data:{ miles:12.5, trips:1 } }],
};
const notifIds = hidden => buildNotifSandbox(hidden, NOTIF_FIXTURE).map(n => n.id.replace(/-.*/, ''));

test('nothing hidden → every source shows up in the bell', () => {
  const kinds = new Set(notifIds([]));
  ok(kinds.has('inv'), 'expected an invoice notification');
  ok(kinds.has('job'), 'expected a job notification');
  ok(kinds.has('rec'), 'expected recurring notifications');
});

test('a switched-off section puts nothing in the bell', () => {
  // The badge also drives the Home Screen app-icon badge, so a leak here is a red
  // dot for a tab that no longer exists — and a row that opens a hidden page.
  ok(!notifIds(['invoicing']).includes('inv'), 'invoice notifications survived Invoices being off');
  ok(!notifIds(['jobs']).includes('job'), 'job notifications survived Jobs being off');
});

test('recurring notifications follow the section that owns each kind', () => {
  // Every one of these gates used to be `kind==='invoice' ? invoicing : expenses`,
  // which files ANY unfamiliar kind under Expenses. A recurring trip would then have
  // pushed "due" rows for a section the user has on, and gone silent for the section
  // it actually belongs to — both wrong, and both invisible in review.
  const recs = hidden => buildNotifSandbox(hidden, NOTIF_FIXTURE)
    .filter(n => n.id.startsWith('rec-')).map(n => n.id.split('-')[1]);
  eq(recs([]), ['r1', 'r2', 'r3'], 'all three kinds should reach the bell');
  eq(recs(['invoicing']), ['r2', 'r3'], 'the recurring INVOICE should be gone, the others kept');
  eq(recs(['expenses']), ['r1', 'r3'], 'the recurring EXPENSE should be gone, the others kept');
  eq(recs(['mileage']), ['r1', 'r2'], 'the recurring TRIP should be gone, the others kept');
});

test('a recurring trip is measured in miles, never in dollars', () => {
  // The bell body reaches for the occurrence's worth. A trip has no `amount`, so a
  // money-only reader prints nothing (or "$0.00") for a drive.
  const trip = buildNotifSandbox([], NOTIF_FIXTURE).find(n => n.id.startsWith('rec-r3-'));
  ok(trip, 'the recurring trip is missing from the bell');
  ok(/12\.5 mi/.test(trip.body), 'expected miles in the body, got: ' + trip.body);
  ok(!/\$/.test(trip.body), 'a trip must not be priced: ' + trip.body);
});

test('everything off → an empty bell, not a crash', () => {
  eq(buildNotifSandbox(build().MODULES.map(m => m.id), NOTIF_FIXTURE), []);
});

// ------------------------------------------- generated records follow sections
test('processRecurring skips kinds whose section is off', () => {
  // Otherwise a hidden section keeps filling up behind the user's back: expenses
  // auto-post and draft invoices pile up where nobody can see them.
  const body = extract('processRecurring');
  ok(/recurHidden\(rec\.kind\)/.test(body),
    'processRecurring still generates for switched-off sections');
  // The gate must be the shared table, not another two-way ternary — that shape is
  // what silently files a new kind under Expenses.
  ok(!/kind===?'invoice'\s*\?/.test(body),
    'processRecurring is back to guessing the section from a ternary');
});

test('every recurring kind maps to a real section — client and Worker agree', () => {
  const kinds = new Function(`${extractConst('RECUR_KINDS')} return RECUR_KINDS;`)();
  const ids = build().MODULES.map(m => m.id);
  for (const [kind, meta] of Object.entries(kinds))
    ok(ids.includes(meta.module), `recurring kind '${kind}' maps to '${meta.module}', which is not a module`);
  ok(kinds.trip && kinds.trip.module === 'mileage', 'a recurring trip belongs to Mileage');
  // The Worker cron can't import RECUR_KINDS, so it keeps a second copy of the
  // mapping. Two copies that disagree = a push for a section the user switched off.
  const worker = readFileSync(join(__dirname, '..', 'worker', 'push-cron.js'), 'utf8');
  const fn = worker.match(/function recurModuleId\(kind\) \{[\s\S]*?\n\}/);
  ok(fn, 'the Worker has no recurModuleId() — its gate cannot know about new kinds');
  const workerModule = new Function(`${fn[0]} return recurModuleId;`)();
  for (const [kind, meta] of Object.entries(kinds))
    eq(workerModule(kind), meta.module, `the Worker files a '${kind}' under the wrong section`);
});

// --------------------------------------------- shared surfaces + settings gates
test('Home\'s calendar surfaces linger while ANY of their sources is on', () => {
  // Events come from Jobs, but the same cards also carry invoice due dates,
  // recurring runs, budget bills and loan payments — so they use data-module-all.
  // Each card must list EXACTLY what it draws from: renderUpcoming has no budget-bill
  // rows, so tagging it with `budget` would leave a permanently-empty Upcoming card
  // on Home for someone running Budget on its own.
  const want = {
    'dash-grp-cal':  'jobs invoicing expenses mileage budget loan',   // header over both cards
    'dash-card-up':  'jobs invoicing expenses mileage loan',          // renderUpcoming's sources
    'dash-card-cal': 'jobs invoicing expenses mileage budget loan',   // calItemsByDate's sources
  };
  for (const [id, list] of Object.entries(want)) {
    const tag = src.match(new RegExp('<div[^>]*id="' + id + '"[^>]*>'));
    ok(tag, id + ' not found');
    ok(tag[0].includes('data-module-all="' + list + '"'),
      id + ' should hide only when every section it draws from is off (expected: ' + list + ')');
  }
  // The two renderers back that up: only the calendar reads budget bills.
  ok(/isModuleHidden\('budget'\)/.test(extract('calItemsByDate')), 'calendar should draw budget bills');
  ok(!/isModuleHidden\('budget'\)/.test(extract('renderUpcoming')), 'Upcoming has no budget rows to gate');
});

test('a folded Home widget is not drawn, and unfolding it draws it', () => {
  // The widgets default to COLLAPSED and a collapsed card's body is display:none,
  // so drawing one is a full pass over the ledgers that nobody can see. They're
  // rendered lazily instead — which only works if the SAVED fold state is applied
  // before the draw pass, and if expanding a card draws it right then. Get the
  // order wrong and the failure is silent: an expanded card comes back empty.
  const body = extract('renderDashboard');
  const applyAt = body.indexOf('applyDashCollapsed()');
  const firstDraw = body.indexOf('renderDashCard(');
  ok(applyAt > -1 && firstDraw > -1, 'renderDashboard should apply fold state, then draw');
  ok(applyAt < firstDraw, 'applyDashCollapsed() must run BEFORE the widgets are drawn');
  for (const id of ['dash-card-flow', 'dash-card-cat', 'dash-card-up'])
    ok(body.includes("renderDashCard('" + id + "')"), id + ' should be drawn lazily');

  const gate = extract('renderDashCard');
  ok(/classList\.contains\('collapsed'\)/.test(gate), 'renderDashCard should skip a folded card');
  ok(/if \(!collapsed\) renderDashCard\(card\.id\)/.test(extract('toggleDashCard')),
    'unfolding a card must draw it');
  // The calendar is opened by inline display, not the .collapsed class, and no write
  // path redraws it — so renderDashboard has to refresh it while it's open.
  ok(/calendarOpen\(\)\) renderCalendar\(\)/.test(body), 'an open calendar should be refreshed');
});

test('a topbar action never writes into a switched-off section', () => {
  // "Rebuild" on the Mileage tab overwrites mileage on EVERY invoice and recreates
  // their trips — a destructive bulk write into Invoices, offered from a different
  // tab. Logging a trip needs nothing but Mileage, so only Rebuild is gated.
  const body = extract('showPage');
  ok(/mileage:\(isModuleHidden\('invoicing'\)\?''/.test(body),
    'the Mileage tab still offers Rebuild with Invoices switched off');
  ok(/openTripModal\(\)/.test(body), 'Log Trip must survive — Mileage stands alone');
});

test('a hidden card does not keep calling out to the network', () => {
  // The Tax card is data-module="invoicing" and openTaxModal() is only reachable
  // from it, so with Invoices off every dashboard render was posting to
  // /tax-estimate (which proxies PolicyEngine) for a card nobody can see.
  const body = extract('renderTaxCard');
  ok(/isModuleHidden\('invoicing'\)/.test(body), 'renderTaxCard still fetches with Invoices off');
  ok(body.indexOf("isModuleHidden('invoicing')") < body.indexOf('ensureLiveTax()'),
    'the gate must come before the fetch');
});

test('a section that is off costs nothing at launch', () => {
  // ensurePlaidBanks() runs fire-and-forget from loadAllData on every launch. With
  // Statements off every picker it feeds is hidden, so the round trip is pure waste
  // — and it must NOT memoize the empty result, or switching Statements back on
  // mid-session could never fetch for real.
  const body = extract('ensurePlaidBanks');
  ok(/isModuleHidden\('statements'\)/.test(body), 'ensurePlaidBanks still fetches with Statements off');
  const gate = body.indexOf("isModuleHidden('statements')");
  ok(gate >= 0 && gate < body.indexOf('if (_plaidBanksPromise)'),
    'the gate must come before the promise memo, or the empty result gets cached');
});

test('the Notifications panel follows everything that can push', () => {
  // Push only fires for recurring items (Invoices/Expenses) and events (Jobs).
  const tag = 'data-module-all="invoicing expenses jobs"';
  eq((src.match(new RegExp(tag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g')) || []).length, 2,
    'the Notifications nav button and panel should both be tagged');
  ok(/data-module-all="invoicing expenses">\s*<span><span class="setting-row-title">Morning reminder time/.test(src),
    'the morning-reminder row configures recurring items only — gate it on those');
});

test('the "new event" buttons follow Jobs alone', () => {
  const btns = [...src.matchAll(/<button[^>]*openJobModal\(\)[^>]*>/g)].map(m => m[0]);
  eq(btns.length, 2, 'expected the Upcoming + calendar "new event" buttons');
  btns.forEach(b => ok(/data-module="jobs"/.test(b), 'a "new event" button is not gated on jobs'));
});

test('Settings panels that configure one section follow it', () => {
  ok(/data-sec="invoice" data-module="invoicing"/.test(src), 'Invoice Defaults panel not gated');
  ok(/data-sec="categories" data-module="expenses"/.test(src), 'Expense Categories panel not gated');
  // Both the nav button and the panel carry the tag, so neither is left orphaned.
  eq((src.match(/data-sec="invoice"/g) || []).length, 2, 'nav button + panel should both be tagged');
  eq((src.match(/data-sec="categories"/g) || []).length, 2, 'nav button + panel should both be tagged');
});

test('customer expenses on an invoice follow the Expenses section', () => {
  // They are written into the expenses ledger — but hidden only, so an existing
  // invoice keeps its links (openInvoiceModal fills it, saveInvoice writes it).
  // Checked structurally rather than by the exact markup around the heading: the
  // block became a collapsible fold in v508 and the old string test broke on a
  // pure re-layout, which is noise. What must hold is that the container holding
  // the rows carries the gate.
  const openTag = src.match(/<div[^>]*id="invfold-expenses"[^>]*>/);
  ok(openTag, 'no container around the invoice editor\'s customer-expense rows');
  ok(/data-module="expenses"/.test(openTag[0]),
    'the invoice editor\'s Customer Expenses block is not gated on the expenses module');
  const from = src.indexOf(openTag[0]);
  const next = src.indexOf('class="form-fold"', from + openTag[0].length);
  ok(src.slice(from, next < 0 ? undefined : next).includes('id="inv-exp-wrap"'),
    'the customer-expense rows sit outside the gated container');
  ok(/id="inv-exp-wrap"/.test(src) && /function saveInvoice/.test(src));
});

test('Home explains itself whenever it has nothing to draw', () => {
  ok(/id="dash-all-off"/.test(src), 'no empty state on Home');
  // NOT "every module is hidden": Time Clock and Bank Statements own a tab and
  // draw nothing on Home, so running only those left the page blank AND kept the
  // explanation suppressed — the exact failure this card exists to prevent.
  const body = extract('applyModuleVisibility');
  ok(/HOME_MODULES\.every\(id => hid\.includes\(id\)\)/.test(body),
    'the empty state should key off the sections Home actually draws from');
  // And that list must be exactly the module ids used inside #page-dashboard.
  const home = src.slice(src.indexOf('<div id="page-dashboard"'), src.indexOf('id="page-invoices"'));
  const used = new Set();
  for (const m of home.matchAll(/data-module(?:-all)?="([^"]+)"/g))
    m[1].split(/\s+/).forEach(x => used.add(x));
  const declared = extractConst('HOME_MODULES').match(/'([a-z]+)'/g).map(s => s.slice(1, -1));
  eq(declared.slice().sort(), [...used].sort(),
    'HOME_MODULES must match the sections Home draws from — add the id here when you '
    + 'put a new section on Home, or its blank state goes unexplained');
  // The copy has to be able to tell the two cases apart.
  ok(/id="dash-off-title"/.test(src) && /id="dash-off-sub"/.test(src), 'the copy needs its hooks');
  // Run the shipped copy-painter against a stub document for both cases.
  const say = hidden => {
    const els = { 'dash-off-title': { textContent: '' }, 'dash-off-sub': { textContent: '' } };
    new Function('document', 'hid', `
      ${extractConst('MODULES')}
      ${extract('paintHomeEmptyCard')}
      paintHomeEmptyCard(hid);
    `)({ getElementById: id => els[id] || null }, hidden);
    return els['dash-off-title'].textContent + ' | ' + els['dash-off-sub'].textContent;
  };
  const allIds = new Function(`${extractConst('MODULES')} return MODULES.map(m => m.id);`)();
  ok(/Every section is switched off/.test(say(allIds)), 'everything off should say so');
  const timeOnly = say(allIds.filter(id => id !== 'time'));
  ok(/Nothing to show on Home/.test(timeOnly), 'a section that draws nothing here is not "every section off"');
  ok(/Time Clock has its own tab/.test(timeOnly), 'and the card should name it: ' + timeOnly);
  ok(/Time Clock and Statements have their own tabs/
    .test(say(allIds.filter(id => id !== 'time' && id !== 'statements'))), 'two of them read naturally');
});

// --- "Paid from" tags must survive a section being switched off ---------------
// Runs the SHIPPED applyReconBankPicker against a fake <select>. The five save
// paths (expense, invoice, loan, loan payment, bill) all call it unconditionally,
// so it is the single place that decides whether a save writes the tag.
function applyPickerSandbox(selectStub, banks) {
  const calls = [];
  const factory = new Function('sel', 'banks', 'calls', `
    const document = { getElementById: () => sel };
    const knownPlaidBanks = () => banks;
    const setReconBank = async (fp, id, exact) => { calls.push([fp, id, !!exact]); };
    // extract() starts at "function …", dropping the async keyword — put it back,
    // or the awaits inside are a syntax error.
    async ${extract('applyReconBankPicker')}
    return applyReconBankPicker('x', 'e:1');
  `);
  factory(selectStub, banks, calls);
  return calls;
}

test('switching Statements off does not wipe a record’s "Paid from" tag', () => {
  // renderReconBankPicker empties the select when the section is hidden (so the
  // per-account category list falls back to the global one). knownPlaidBanks still
  // reports the banks, so the old guard let the write through — and sel.value on an
  // emptied select reads '', which setReconBank treats as "Any account". Editing an
  // expense for an unrelated reason then silently dropped its account attribution.
  const banks = [{ item_id: 'itm_a' }, { item_id: 'itm_b' }];
  eq(applyPickerSandbox({ options: [], value: '' }, banks), [],
    'an undrawn picker must not write anything');
});

test('a drawn picker still writes both a bank and an explicit "Any account"', () => {
  const banks = [{ item_id: 'itm_a' }, { item_id: 'itm_b' }];
  eq(applyPickerSandbox({ options: [{}, {}, {}], value: 'itm_b' }, banks), [['e:1', 'itm_b', false]],
    'picking a bank should tag the record');
  // A drawn picker DOES carry the "Any account" row, so '' there is a real choice
  // and must still clear the tag — that is the only way to untag from a form.
  eq(applyPickerSandbox({ options: [{}, {}, {}], value: '' }, banks), [['e:1', null, false]],
    'explicitly choosing "Any account" should clear the tag');
});

// --- The reconcile default must not outlive the form it was armed for ---------
// Fake <select>: innerHTML drives options, the way the real one does, so the
// picker's own "drawn / not drawn" signal stays honest.
function fakeSelect() {
  const sel = { value: '', options: [], _html: '' };
  Object.defineProperty(sel, 'innerHTML', {
    get() { return this._html; },
    set(v) { this._html = v; this.options = (String(v).match(/<option/g) || []).map(() => ({})); }
  });
  return sel;
}
function renderPickerSandbox(sel, banks, opts) {
  const grp = { style: {} };
  const factory = new Function('sel', 'grp', 'banks', 'opts', `
    const document = { getElementById: id => (id === 'g' ? grp : sel) };
    const isModuleHidden = () => false;
    const knownPlaidBanks = () => banks;
    const escHtml = s => String(s == null ? '' : s);
    const bankDisplayName = b => b.item_id;
    const reconBankMap = () => ({});
    const recBankFor = () => '';
    let _plaidBanksPromise = true;   // pretend the list is already loading/loaded
    const ensurePlaidBanks = async () => banks;
    ${extract('reconBankChoices')}
    ${extract('renderReconBankPicker')}
    renderReconBankPicker('s', 'g', null, opts);
  `);
  factory(sel, grp, banks, opts);
  return sel;
}

test('a form opened from reconciliation defaults its bank — per call, not forever', () => {
  // addExpenseFromTxn passes the account being reconciled so the new expense is
  // attributed to it. That used to live in a module-level `_recDefaultBank` that
  // ONLY openExpenseModal cleared, so one "Add as expense" left it armed for the
  // whole session and the next new invoice / loan / bill silently pre-tagged itself
  // to whatever bank the Statements page had open — a wrong "Paid from" written
  // without the user touching the field.
  const banks = [{ item_id: 'itm_a' }, { item_id: 'itm_b' }];
  eq(renderPickerSandbox(fakeSelect(), banks, { defaultBank: 'itm_a' }).value, 'itm_a',
    'an explicit defaultBank should preselect that account');
  eq(renderPickerSandbox(fakeSelect(), banks, undefined).value, '',
    'the very next picker, with no default passed, must fall back to Any account');
  eq(renderPickerSandbox(fakeSelect(), banks, { defaultBank: 'itm_gone' }).value, '',
    'a default naming an account that is no longer linked is ignored');
});

test('every consumer of the bank list goes through reconBankChoices()', () => {
  // reconBankChoices() = knownPlaidBanks() + the Statements gate, and CLAUDE.md calls
  // it "the single rule" behind everything that surfaces the "Paid from" tag. The
  // Expenses tab's Account switcher was the one consumer that missed it: its row is
  // JS-managed, so it carries no data-module attribute for applyModuleVisibility (or
  // the markup checks above) to catch, and it went on offering to filter expenses by
  // an account attribution nothing else in the app was still showing.
  // Strip line comments first: these functions EXPLAIN the rule in prose, and a
  // check that matches its own documentation is a check that proves nothing.
  const code = name => extract(name).replace(/^\s*\/\/.*$/gm, '');
  ok(/reconBankChoices\(\)/.test(code('getFilteredExpenses')),
    'the expenses bank filter is applied without the Statements gate');
  ok(!/knownPlaidBanks\(/.test(code('renderExpenses')),
    'renderExpenses reaches for the raw bank list — use reconBankChoices()');
  // The bulk-edit rows already do this; keep them honest too.
  ok(/reconBankChoices\(\)/.test(extract('bulkExpFieldsHTML')), 'bulk expense fields');
  ok(/reconBankChoices\(\)/.test(extract('bulkInvFieldsHTML')), 'bulk invoice fields');
});

test('a trip can be saved with no client and no expense', () => {
  // The mileage section must stand alone: requiring a customer or an expense link
  // made trips unrecordable whenever Invoices AND Expenses were both switched off,
  // and blocked ordinary unlinked driving (bank run, parts pickup) outright.
  const body = extract('saveTrip');
  ok(!/if \(!cid && !expId\)/.test(body),
    'saveTrip still hard-requires a client or expense link');
  ok(/if \(!miles\)/.test(body), 'saveTrip should still require the miles');
});

test('the trip link fields follow their own sections', () => {
  // Client belongs to Invoices, Linked Expense to Expenses — each hides with its
  // own section, and the row only disappears entirely when BOTH are off.
  ok(/id="trip-client"/.test(src) && /data-module="invoicing"><label>Client/.test(src),
    'trip-client group is not gated on the invoicing module');
  ok(/data-module="expenses"><label>Linked Expense/.test(src),
    'trip-expense group is not gated on the expenses module');
  ok(/data-module-all="invoicing expenses"/.test(src),
    'the trip link row should hide only when both sections are off');
});

// --- v519: one name per place, and the colour rules on a phone ----------------
test('a tab, its page title and its Sections row all use the same name', () => {
  const titles = Object.fromEntries([...src.match(/const titles = \{([^}]*)\}/)[1]
    .matchAll(/(\w+):'([^']*)'/g)].map(m => [m[1], m[2]]));
  const nav = [...src.matchAll(/data-page="(\w+)" onclick="showPage[^>]*><i [^>]*><\/i><span>([^<]*)<\/span>/g)];
  ok(nav.length === 9, 'expected 9 nav tabs, found ' + nav.length);
  for (const [, page, label] of nav) ok(titles[page] === label, `tab "${label}" opens a page titled "${titles[page]}"`);
  for (const m of src.matchAll(/id:'(\w+)',\s*label:'([^']*)'[^\n]*pages:\['(\w+)'\]/g))
    ok(titles[m[3]] === m[2], `section "${m[2]}" vs page title "${titles[m[3]]}"`);
});
test('expense amounts stay red on the phone card', () => {
  const base = src.indexOf('.m-card-amount{'), red = src.indexOf('.m-card-amount.red{color:var(--red)}');
  ok(base > -1 && red > base, '.m-card-amount sets a colour, so .red needs its own rule after it');
});

console.log(`\n${pass} passed, ${fail} failed\n`);
process.exit(fail ? 1 : 0);
