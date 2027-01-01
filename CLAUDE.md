# CLAUDE.md — Bookkeeper

Guidance for Claude Code working in this repo. Read this before editing.

Bookkeeper is a free, **single-file** accounting web app for a solo computer-repair
business (Case Johnston Computer Repair, LLC). It runs as an installable **iPhone PWA**
— think "lightweight QuickBooks": invoices, customers, expenses, accounts, mileage,
payments, recurring items, receipts, reports, jobs/calendar, and push reminders.

Current version: **536** (see `version.json` — that file is the source of truth).

---

## The one rule that breaks everything if ignored

**Every shippable change bumps the number in `version.json` AND ships `index.html`
+ `version.json` together.** `version.json` is how already-open apps detect updates
(`checkForUpdate()` polls it on launch and every 2 min; it compares to localStorage
`bk-installed-version` and prompts a reload). Forget the bump → users never get the
new `index.html`.

Pure docs/worker-config changes (no client-visible behavior change) don't need a
version bump.

---

## Workflow: ship automatically (owner's standing instruction)

The owner wants every completed change **merged to `main` automatically** — no
"should I merge?" prompt, ever. When work is done and verified: push the feature
branch, open a PR, and merge it to `main` (which auto-deploys via Cloudflare
Workers Builds). Then report what was merged.

**Always merge.** This is unconditional — reaffirmed by the owner directly.
There is no "but this one felt risky" exception: if a change is risky, say so
plainly in the report *after* merging, and offer the revert. Don't hold the
merge waiting for an answer, and don't ask again in a later session.

---

## Stack & constraints

- **Frontend:** ONE file — `index.html`. All HTML, CSS, JS inline. No build step,
  no framework, no bundler. A `<style>` block near the top, then HTML (pages +
  modals), then ONE big `<script>` at the bottom (~3000 lines total).
- **Backend:** Supabase (hosted Postgres + Auth + Storage, Row Level Security on).
- **Hosting:** ONE Cloudflare Worker named `bookkeeper` (`wrangler.toml`).
  Serves `index.html`, `sw.js`, `manifest.json`, `version.json`, and the icons
  as static assets via the `[assets]` binding; also runs a cron-triggered push
  reminder loop (`scheduled` handler) and a `/run?key=MANUAL_KEY` test endpoint.
  Auto-deploys on push to `main` via Cloudflare Workers Builds.
- **Service worker:** `sw.js` (root) registered by the client; handles `push`
  events (shows a generic notification) and `notificationclick` (focuses / opens
  the app). Its `fetch` handler is **network-first with a cache fallback** (v483,
  cache `bk-shell-v1`, navigations only): an online launch always fetches fresh
  `index.html` — so the `version.json` update prompt is unaffected and nobody can get
  pinned to a cached build — and the stored copy is reached only when the network
  genuinely fails, which turns a dropped signal into a working screen instead of the
  browser's error page. Only a real 200 is stored, so an outage can't go sticky, and
  `doUpdate()` already deletes every cache but `bk-flags`. **This is the app shell
  offline, NOT the data** — rows live in Supabase and still need a connection.
- **Client:** standalone PWA on iPhone (Add to Home Screen → full screen).

Loaded from CDN at runtime (NOT bundled): `@supabase/supabase-js v2`, `jspdf 2.5.1`,
`html2canvas 1.4.1`. Font (Google): Plus Jakarta Sans, for everything
(v521; numbers get `tabular-nums`, not a second typeface).

Supabase project URL + anon key are hard-coded in `index.html` (search `supabase.co`
/ `createClient`). RLS policies limit rows to `auth.uid() = user_id` (and
`id = auth.uid()` for `profiles`).

Worker secrets (Cloudflare dashboard → Workers & Pages → `bookkeeper` → Settings
→ Variables and Secrets):

| Name | Type | Used for |
|---|---|---|
| `SUPABASE_URL` | plaintext (in wrangler.toml) | push cron Supabase REST calls |
| `SUPABASE_SERVICE_KEY` | secret | push cron Supabase REST calls (bypasses RLS) |
| `VAPID_PUBLIC_KEY` | plaintext (in wrangler.toml) | Web Push signing |
| `VAPID_PRIVATE_KEY` | secret | Web Push signing |
| `VAPID_SUBJECT` | plaintext (in wrangler.toml) | Web Push contact `mailto:` |
| `MANUAL_KEY` | secret | gates the `/run` test endpoint |
| `SIGNUP_CODE` | secret (optional) | the invite code `/signup` demands. **Unset = nobody can register** |
| `SIGNUP_ALLOWED_EMAILS` | secret (optional) | comma-separated allowlist — even with the code, only these addresses |
| `ANTHROPIC_API_KEY` | secret | no longer used (PDF statement parsing was removed); safe to drop |
| `PLAID_CLIENT_ID` | secret | Plaid bank sync (`/plaid/*` endpoints) — optional |
| `PLAID_SECRET` | secret | Plaid bank sync — the secret for the chosen `PLAID_ENV` |
| `PLAID_ENV` | plaintext (in wrangler.toml) | `sandbox` (default) or `production` |

**Bank reconciliation (Plaid only):** reconciliation happens **inline** on the
Statements (Accounts) page — no modal, no PDF upload (the PDF/pdf.js/
`/reconcile-extract`/Claude flow was removed; Plaid is the single source). The
client pulls a month's transactions from the bank, matches them against recorded
expenses + invoice payments + owner activity + gift cards + loan payments
(recorded `loans.payments`, money out; fp `l:<loanId>:<payId>`) + paid budget
bills (each `bill_paid[YYYY-MM]` occurrence at its due day, money out, for the
amount RECORDED on that flag — see the `bill_paid` note below — falling back to
the bill's planned amount only for legacy `true` flags; fp
`b:<billId>:<YYYY-MM>`) + recorded paychecks (v479 —
each `paycheck_amounts[YYYY-MM-DD]` entry, money IN, at its payday; fp
`pc:<YYYY-MM-DD>`) (amount ±$0.01, date
window), and shows matched / in-records-only / on-statement-only buckets. Budget-tab
records (bills, paychecks) are opt-in candidates in exactly the same way — only
occurrences the user actually marked paid / entered an amount for — and they never
touch P&L: a bill isn't a business expense and a paycheck isn't revenue, they only
have to reconcile against the bank. NOTE this cuts both ways: a recorded paycheck
that does NOT clear the account being reconciled will surface as unmatched "in your
books" (set it aside, or "Paid from"-tag it to the bank it really
lands in). It writes
a per-month audit result: `profiles.audited_months` (jsonb, keyed
`{accountId: {"YYYY-MM": {passed, at}}}`) — a month "passes" when nothing is
unmatched. The page lists the year's months, newest first, with ‹ › year arrows
(`renderAuditBlock` keeps the year the user is BROWSING when it's re-drawn with no
month — the passive callers are `refreshLiveAudit` finishing, `renderPlaidBlock` and
`plaidSelectBank`, and defaulting those to the current year yanked the grid off 2025 a
second after the owner pressed ‹, v492);
**tap a month to pull & reconcile it**, or use **"Check the last 12 months"**
(`plaidCheckYear`) — one ranged Plaid pull, bucketed by month, every month run
through `reconcileMatch` and stamped onto the month list, which IS the result. All per-month state
persists in `profiles.plaid_recon` (there's no PDF sidecar): `manual_matches`,
`unmatch_t/r` (both sides of an Unlink — `unmatchByIdx` parks them for MANUAL pairs
too, not just auto ones: dropping the `manual_matches` entry alone let the auto passes
re-form the pair on the same render, since anything recorded FROM a bank line matches
it by construction, so Unlink looked broken. Pass 0 still consumes blocked items, so
an explicit re-Match is the escape hatch), **`txn_edits`** (splits + amount fixes, re-applied deterministically
on every pull by `applyTxnEdits` inside `buildPlaidStmt` so match indices stay
valid), and **`skip_fps`** (records the user set aside as "not on this statement" for
that month).

**A bank line is referenced by CONTENT, never by position (v488).** `manual_matches`
and `unmatch_t` used to store bare indices into a month that is re-fetched live on
every pull. One transaction settling late inserts itself into the (date, description,
amount) sort order and shifts every index after it — silently re-pointing an explicit
pairing at a *different* transaction, which can flip a month's verdict with no error
anywhere. They now also carry `tKeys` / `unmatch_tk`: `txnKey(t)` =
`date|description|amount`, stamped in `savePlaidRecon` (the single place every writer
funnels through, so the ~12 call sites keep working in live indices) and re-resolved in
`buildPlaidStmt` by `makeTxnRefResolver`. The resolver **consumes** keys, so two
byte-identical lines stay distinct; it falls back date+amount → unique amount within 3
days (banks rewrite the merchant name when a charge settles); and a keyed reference
that resolves to nothing is **dropped, not guessed** — the record simply returns to the
auto-match pool. Rows saved before keys existed have no key and still use their index.
If you add a new field holding bank-line positions, key it the same way.

**Account separation is ONE explicit source: the "Paid from" tag (`recon_bank`).**
A record clears through the account the USER said it clears through — set on a manual
match (`matchSelected` writes the tag, multi-bank only), a "Paid from" pick, or a
form's Bank field. `reconcileMatch` excludes a record from a statement ONLY when it's
tagged to a DIFFERENT bank (`recBankFor(fp) !== stmt.bankKey`), collected in the
returned `assignedAway` map so the finder shows "Paid from &lt;bank&gt;" with a Change
action. Untagged records still auto-match ANY bank (the default), so single-bank users
and untouched records are unaffected. **Auto-matches are NEVER persisted as
cross-account authority** — they re-derive fresh on every pull. This is deliberate: an
auto-match is only an amount ±$0.01 + date coincidence, and the retired `matched_fps`
system (which persisted those guesses and withheld them from other accounts, plus a
background `seedOtherBanksMatched` that reconciled every other bank to seed them) is
exactly what made business months stop balancing. **Do not reintroduce a persisted
auto-match / cross-account-inference map.** The tradeoff — a genuine cross-account
amount collision needs one manual match (which then tags the record) — is the
predictable behavior the owner asked for. `migrateReconTags()` (run once from
`loadAllData`) converts existing `manual_matches` into tags so old data keeps its
separation; weak `matched_fps` are intentionally dropped, not baked in. The matcher is
covered by `test/reconcile.test.mjs` (`node test/reconcile.test.mjs`) — extend it when
you touch `reconcileMatch`.

**Cross-month settlement (v488) — a record clears when the BANK says it did.**
A record dated near a month boundary routinely settles on the next month's
statement: the date on the record is when the purchase happened, the bank line is
when it posted. A July 30th expense that cleared August 1st made July report it as
"in your books · not on the bank" and FAIL, while August matched it and passed. The
only escape was to unlink and re-match by hand — which writes a `manual_matches`
entry, and *that* (via `gManual`) is what finally told July the record was spoken
for. Auto-matches now close the same loop, in **two phases**:

- **Phase 1** is `reconcileMatch` — unchanged, per-month, knows nothing of its
  neighbours.
- **Phase 2** is `applyClearedElsewhere(comp, clearedElsewhereMap(neighbourComps))`:
  an in-period record a neighbouring month MATCHED at the bank moves out of
  `inRecordsOnly` into `comp.clearedElsewhere` (`{...rec, clearedIn:'YYYY-MM'}`) and
  `passed` is recomputed. It renders as a "Cleared on a neighbouring statement"
  reference section with a button to open that month, and as a green
  `Cleared · <Mon>` chip in the finder.

Three constraints, all load-bearing:
1. **Phase 2 runs AFTER matching, never as a filter on the candidate pool.**
   Withholding a record up front would let BOTH months drop it — each seeing the
   other's match — and both would fail. Post-matching forgiveness is *monotone*: it
   can only turn a failure into a pass, so it can never invent a discrepancy. An
   unexplained bank line still fails the month.
2. **Only real matches forgive, not set-asides.** "Not on August's statement" is no
   evidence a record cleared in July. (`accountedFpsOf`, which includes set-asides,
   is for the finder's *display* only — `clearedElsewhereMap` reads `matchedFps`.)
3. **Nothing is persisted.** It re-derives from the session's pulls on every render,
   exactly like the auto-matches it reads. This is NOT the retired `matched_fps`
   map — see the paragraph above; don't turn it into one.

**Double-claim arbitration (v504) — the same neighbours, the dangerous direction.**
Phase 2 above only ever *forgives*, so it could not catch the mirror-image failure:
because an auto-match is never persisted, August's pass knows nothing about what July
matched, while the ±18-day window makes every record dated in the last stretch of July
a live candidate for August. Give August a $150 charge with no record of its own and it
paired it with the $150 expense **July had already cleared** — one record explaining two
different bank lines, *both months reporting PASSED*, and a genuinely unrecorded
transaction absorbed with no mark anywhere. That is the one outcome this screen exists
to prevent; a missed item has to be loud. (Reported from the field: an August deposit
matched to book items July had already matched.)

`resolveDoubleClaims(comp, nbComps)` is phase 2's other half, running BEFORE
`applyClearedElsewhere`: when two months' AUTO matches claim the same record, exactly
one keeps it and the loser's bank line goes back to `onBankOnly`. Ownership
(`claimBeats`): an explicit pairing beats an auto one; else the closer record-date ↔
bank-date wins; ties go to the month whose period the record is dated in, then to the
earlier month key. Four constraints:
1. **Deterministic and symmetric** — both months compute the same winner from the same
   phase-1 results, so they can never both drop it. That mutual-withholding trap is why
   this can't be a filter on the candidate pool (same reason phase 2 can't be).
2. **Monotone the safe way** — it can only ever surface an unexplained bank line, never
   hide one. Worst case is an amber month that deserved amber.
3. **A combo loses whole** — the sum stops holding the moment one leg belongs to
   another month.
4. **Nothing persisted.** Re-derives from the session's pulls every render, exactly
   like the auto-matches it reads. Do NOT turn it into a stored map (see `matched_fps`).
It needs `matchedInfo` (fp → `{d, manual, inP}`) off `reconcileMatch`, records what it
revoked in `comp.claimedElsewhere` so the freed line can say *why* it reappeared rather
than looking like the matcher changed its mind, and is wired into all three month
reconcilers: `renderReconcile` (open month + each neighbour stamp), `refreshLiveAudit`,
`plaidCheckYear`. `test/reconcile.test.mjs` pins it, including that an uncontested
cross-month settlement is untouched and that three contending months still leave exactly
one owner in any processing order.

Neighbours are only knowable if they're in the session cache, so `plaidPull` now
fetches month−1…month+1 in **one** ranged call (`pullMonthSpan`, bucketed by month,
pending bucketed by its own date) — the same round trip as asking for one month —
and `plaidCheckYear` extends its span one month either side of the 12 it reports.
Opening a month also **re-stamps its neighbours' audit marks** (`nbStamps` →
`recordAudit`'s `extraStamps`), so pulling August heals July's amber dot instead of
leaving the owner to chase it. `setAuditResult` refuses future months and
`compHasContent` keeps the re-stamp from painting marks on empty months nobody asked
about.

**Wash (v518) — a charge and its refund explain each other.** A purchase that was
refunded is two bank lines with nothing for the books on either side. `washFromTxn`
(⋯ menu; leads the menu when a counterpart is already in hand) or ticking bank lines
that net to zero (Link several → Wash, which also covers one charge ↔ several refunds)
saves `{id, lines:[{m, k:txnKey}]}`. Rules:
1. **It writes no record.** If the purchase is ALREADY a matched expense, washing would
   strand that expense in the P&L, so the picker offers `applyReimburseFromTxn` instead.
2. **The entry is stored under EVERY month it touches** (`plaid_recon[bank][month].washes`,
   one delta in `commitWash`) since refunds routinely post on a later statement.
   `applyWashes` honours it only whole: a line missing from the pull, or the other
   month's half gone, frees the lines again. Never hide half a wash.
3. Lines carry `washId` rather than an index list, so splits can't shift them;
   `reconcileMatch` consumes them before Pass 0. `savePlaidRecon` rewrites the month's
   entry, so it must keep carrying `washes`.
4. Same account only, same amount ±$0.01. A partial refund is split first, then washed.

Cash records are NOT excluded from matching — this business deposits cash income,
so a cash-paid invoice hits the bank as a deposit and reconciles like everything
else (several cash payments deposited together match via the combo pass). A
record that genuinely never hits the bank is set aside per month from its
sheet (`skip_fps`).
The **Find** tab (`searchOtherRecs` over `_recState.searchPool`) covers EVERY record with
its status, and a tap opens what can be done about it. Before typing it shows unmatched
records dated within ±18 days of the month, so "an expense is missing" always has a visible
answer.

**The Statements screen (v522, rebuilt at the owner's request).** Two levels:
1. **The months** (`#rec-audit`, `renderAuditBlock`): a bank switcher, then one row per month
   saying Matched / N to sort out / Not checked. N (`_monthLeft`) lives in memory for the
   session only; what's stored is still just pass/fail.
2. **One month** (`#rec-result`, `renderReconcile`): **To sort out | Done | Find**. On a phone
   it replaces the list (`.month-open` on `#page-accounts`; Android back and a tap on the tab
   both return). From 1000px the two sit side by side.

Rules:
- **Rows carry no buttons or checkboxes.** Every line is the same row (`row()`), and
  `stTap` opens what its `data-act` names: `openTxnMenu` for a bank line, `openRecMenu` for a
  record, `openMatchedMenu` for a matched pair. Put a new action in one of those sheets.
- **Linking is one tick-list sheet** (`linkTxn` / `linkRec`, v524), same amount first, then
  nearest date, with a running "$X still to find". It takes SEVERAL: one deposit is often a few
  customers' payments, and the old one-record picker marked the deposit done after the first
  with no way to add the rest. "Change what's linked" on a matched line reopens it
  (`replaces` in `linkPair` swaps the old match out). Searching also shows records that can't
  be ticked and why (`linkTaken`), and ones in an older month that is only *marked* done
  (`info.guess`), which may have been added since. It asks before joining different amounts.
  **Link several** in the month's ⋮ menu stays for many-to-many and washes; its
  ticks live in `_recPicks`, not in the page, so searching can't lose them. Both end in
  `linkPair()`, the one place an explicit match is saved and tagged to its bank.
- **`_openMonth` decides what may be drawn.** A pull or save that lands after the owner went
  back, changed month or switched bank still stamps its verdict but must not draw. Anything
  that invalidates the open month calls `dropMonthView()`.
- **A date shows its year only when it isn't this year** (`stDate`), so rows stay on one line.

Three anti-false-alarm rules: (1) the CURRENT month stamps pass/fail like any
other month, so its row shows discrepancies on load — `refreshLiveAudit`
quietly re-checks it (and LAST month) whenever the Statements page opens,
re-pulling when the session copy is over 10 minutes old; failures are
silent. It pulls **three** months and stamps **two** (v489): a month's verdict
depends on BOTH its neighbours, so judging last month with only the current one in
hand was a weaker test than opening it — a record dated the 1st that the bank
posted on the 31st before stayed unforgiven and the grid painted an amber dot that
turned green the instant the owner tapped the month. Month−2 is context only and is
never stamped, or the same gap just moves down one and the regress never ends.
Still one ranged call;
(2) an out-of-period record isn't called a stray if its own month accounts for
it — `monthReconcile(m, bank)` recomputes an adjacent month from the session
cache and `accountedFpsOf` reads what it matched OR set aside (fallback: that
month's stamped audit); such records render as
"Matched in <month>" instead of unmatched;
(3) **cross-month settlement (v488)** — see below. Each
unmatched bank line opens a sheet when tapped (`openTxnMenu`, called the ⋯ menu below) that records the line
into the books and explicit-pairs it via `manual_matches`. **Every action follows the
section it files into (v483)** — expense/reimbursement/prior-year-refund need
`expenses`, prior-year-payment needs `invoicing`, bill and
paycheck need `budget`;
owner draw/contribution and the gift-card split have no module of their own and
always show. **The menu is one screen in three sections (v510–511).** Nine actions, each under a
two-sentence explanation, spread over three headers, meant the owner read the whole
thing every time to reach the one he uses every time. v510 cut the hints to a single
clause — **keep them to ~46 characters**, or they wrap to a second line on a phone and
the row grows back. v511 grouped what's left by **which books the record lands in**,
which is the question the user is actually answering:

| Section | Holds | Why |
|---|---|---|
| **Business** | build an invoice, build an expense, owner draw/contribution, reimbursement, gift-card credit, prior-year payment/refund | hits the ledgers and the P&L |
| **Budget** | bill payment, paycheck | Budget-tab records that NEVER touch the P&L — a bill isn't a business expense, a paycheck isn't revenue; they exist so the account still reconciles |
| **Already recorded** | link to a record I have | nothing new is written; leads only when a record has the same amount |
| **Cancels out** | wash | bank line ↔ bank line; writes to no books, but IS an answer to "what is this?" |
| **Tools** | split / rejoin / fix amount | records NOTHING — edits the bank line itself, so it isn't an answer to "what is this?" at all |

Put a new action in the group whose books it writes to; that's the rule, not taste.
The likeliest section leads and it differs by direction — a charge is nearly always a
business cost, a deposit is nearly always the paycheck. **An empty group prints no
header**, so a switched-off section never leaves a heading over nothing. Tools is the
only folded one (`txnMenuMore()`, ruled off, a one-way reveal — the sheet is transient,
so re-collapsing is noise) and its row NAMES what it holds, built from the tools
actually present: a menu that hides the answer someone needs is worse than the wall it
replaced. **Build the record, never author it silently (v511 → v512).** v511 removed
"Payment on an invoice" and "Income without an invoice" (with
`payInvoiceFromTxn`/`applyPaymentFromTxn`/`recordIncomeFromTxn`): both wrote an invoice
FOR the user — one applied a payment to an invoice picked off a list, the other invented
a paid invoice with a single line reading "Service", which is what then prints to the
customer. Neither let you say what the work actually was. v512 replaced them with
**"Build an invoice"** (`buildInvoiceFromTxn`), the deposit-side mirror of **"Build an
expense"** (`addExpenseFromTxn`, renamed from "Add as expense"): it opens the REAL
invoice form pre-filled from the line — date, amount as the first line's rate, the
payment (paid, dated the day the money landed, method `bank` via
`selectValuePreserving`), and the reconciled account pre-selected — then
`saveInvoice()` explicit-pairs the new invoice's payment via `_recPairInv`, exactly as
`saveExpense` does with `_recPairTxn`. Both globals are cleared by `open<Thing>Modal()`
and re-armed only by the build action, so an ordinary edit can never claim whatever
bank line happens to be on screen; `saveInvoice` additionally pairs only when the save
was an INSERT. **The line description is deliberately left blank** — the bank knows the
money and the day, not the story, and "REGULAR DEPOSIT" is not a line item anyone
should print. If you add another way in from here, open the form; don't write the
record for them. The actions: Add as expense
(pre-fills the expense modal; `_recPairTxn` makes `saveExpense` pair it), owner
draw/contribution, gift-card split, prior-year income/refund,
**Bill payment** (`billPayFromTxn` → pick one of the statement month's unpaid
budget bills; flips `bill_paid` and pairs it — plus **"New bill from this charge"**
(v478): `newBillFromTxn` renders a small inline form in the same menu shell,
prefilled from the line (`cleanBankDesc` name, abs amount, its own date) with a
"Repeats every month" toggle defaulting OFF (one-time, matching the Budget tab's
default — an unwanted recurring bill would silently alter every future month's
budget AND add a reconcile candidate per month). `createBillFromTxn` writes the same
row shape as `saveBill` and hands off to `applyBillPayFromTxn`, so it's identical to
picking an existing bill from there on. The action is gated on the budget MODULE
being enabled, not on `getBills().length` — otherwise a user with no bills yet can
never create their first one from here),
**Paycheck** (v479, deposits only: `paycheckFromTxn` → pick which of the statement
month's paydays this deposit is → `applyPaycheckFromTxn` writes
`paycheck_amounts[payday]` and pairs it). **Two paychecks on ONE payday (v481):**
`paycheck_amounts` holds a SINGLE amount per payday (the Budget page and report both
read one scalar), so a household with two earners paid the same day can't store them
separately — recording the second would overwrite the first. The picker lists **every**
unmatched same-day deposit INCLUDING the tapped one (pre-ticked; others unticked, since
a same-day deposit could be a customer payment and folding that into "what I was paid"
would be wrong). Listing the tapped line as its own row is deliberate — with only the
OTHER deposit boxed, the sheet read as one checkbox for two paychecks. It shows a live
combined total (`pcTotal`, mirrored onto each payday button so the figure about to be
saved is visible), spells out `now $X — this replaces it` on a payday that already has
an amount, and records the SUM for that payday paired to every ticked line
(`manual_matches` is N↔1). The combined total also auto-matches those
lines on later pulls via Pass 4, so the pairing survives losing the manual match.
`applyPaycheckFromTxn`'s success toast referenced an `extras` variable that never
existed (v489 fix): the paycheck saved and the sheet closed, then the
ReferenceError killed the rest of the handler — so the `renderReconcile` on the
last line never ran and the deposit sat in "on the bank · not in your books" with
the month's mark unmoved until the next pull. **Nothing after the write is
optional**; a throw between saving and re-rendering reads to the owner as "it
didn't work" for a record that is, in fact, already in the books. If
per-earner amounts are ever needed, that's a `paycheck_amounts` schema change plus the
Budget page/report — don't fake it with extra date keys, they'd be invisible there.
The picker offers **projected paydays**, never a free date, because the Budget page
and its report look amounts up by exactly that key — an amount stored under any other
date would be invisible there. But it asks **`paydaysOnStatement(y,m)`, not
`paydaysForMonth` (v501)**, and the difference is load-bearing: on a fixed-day
schedule a payday landing on a weekend MOVES (default "pay the Friday before"), so
the payday a budget month plans against is routinely dated in the month next door —
with a monthly schedule on the 1st, August 2026's paycheck is a **July 31st**
deposit. Reconciling July offered "Jul 1" and nothing else: every option was wrong,
so the honest move was to record nothing, and the deposit stayed unexplained with
July's mark amber for good. `paydaysOnStatement` keeps the month's own list (a payday
can also post a day or two late, which is the same shift seen from the other side)
and ADDS any neighbouring month's payday whose date lands inside this month. Weekly /
biweekly schedules are unaffected — their paydays are already dated in the month that
lists them. `paydaysForMonth` stays keyed to the BUDGET month, because that's where
the card and the amount key live; don't collapse the two. `test/budget.test.mjs`
pins both. With no `pay_schedule` set it doesn't dead-end: it offers
`openPayScheduleModal()` inline (that function is self-contained and `renderBudget()`
no-ops off-page, so both are safe to call from reconciliation),
**Reimbursement of an expense** (v474, deposits only: `reimburseFromTxn` → pick the
expense being paid back, exact-amount candidates first → `applyReimburseFromTxn`
writes a NEGATIVE expense in that expense's own category and pairs it, so the cost
nets to zero and nothing lands in revenue — same vehicle as the prior-year refund),
plus split/rejoin/fix-amount. **Anything logged from reconciliation is attributed to
the account being reconciled (v475)** — `activeReconBank()` (open statement's
`bankKey`, else `_selBank`) feeds both halves: `renderReconBankPicker`'s
**`opts.defaultBank`** pre-selects the Expense form's "Bank account" field
(`addExpenseFromTxn` passes it), and `tagFromRecon(fp, exact)` writes the same tag for the form-less
actions. **`defaultBank` is an argument, never a global (v491).** It used to be
`_recDefaultBank`, which only `openExpenseModal` cleared — so a single "Add as
expense" left it armed for the rest of the session and the next NEW invoice / loan /
bill silently pre-tagged itself to whatever account the Statements page had open. With
two banks that's a wrong "Paid from" written without the user touching the field: the
record stops matching the bank it really cleared, and that bank's month fails on an
unexplained line. A per-form default has to be passed per call, or every other form
inherits it. It never overrides a tag the
user already set, and passes `exact` for bill months so one occurrence
can't retag its whole parent. **Two ways to book a customer reimbursement, never both
for the same cost:** the invoice route (bill it, link the expense via `invoice_id` +
`reimbursed`, so `invoiceRevenue` nets it out) OR the deposit route above (a negative
expense). `reimburseFromTxn` deliberately does NOT set the original's `reimbursed`
flag — that flag already removes the cost from net profit, so doing both would deduct
it twice. Matching itself never silently alters records — only the
⋯ actions the user picks write anything. The combo passes (one line ↔ several
records) cap their candidate pool at the 30 nearest-by-date so a big ledger can't
freeze the page.

**Plaid bank sync:** the bank switcher (`#rec-plaid`) sits at the top of the
page. "Connect a bank" lazy-loads Plaid Link
(`cdn.plaid.com`), and the Worker mints a link token (`/plaid/link-token`),
exchanges the returned `public_token` for a long-lived `access_token`
(`/plaid/exchange`), and stores it **server-side only** in the `plaid_items` table
(RLS on, no authenticated policy → only the Worker's service key can read it; the
browser never sees the token). "Pull & reconcile" for a chosen month calls
`/plaid/transactions`, which fetches that month's **cleared** (non-pending)
transactions and maps them into the exact same `stmt` shape the PDF flow produces —
**with the sign flipped** (Plaid uses +money-out / −money-in; the app's ledger
convention is −out / +in). Pending transactions are returned separately
(`pending`, same mapped shape) and rendered as a display-only "Pending at the
bank" section (`stmt.pending`) — never matched, never part of the pass, since
banks can still change a pending line's amount/description before it settles. That `stmt` flows through `renderReconcile` unchanged, so
matching, buckets, and the audit grid all just work. Plaid statements aren't saved
as sidecars (Plaid is the live source, no PDF to archive) and carry `opening/closing
balance = null` (Plaid gives no per-month opening/closing), so the balance check is
"unknown" — a month still passes when nothing is unmatched. `PLAID_ENV=sandbox` uses
Plaid's fake test banks (free, works immediately with the client credentials); switch
to `production` once Plaid approves the account. `/plaid/disconnect` removes the item
at Plaid and drops the stored token (one bank when passed `{item_id}`, else all).
`/plaid/refresh` repairs a link **in place** (item_id preserved, so no lost
history): it checks item health and, when the login is still good, calls Plaid
`/transactions/refresh` to force a fresh bank sync (fixes stale data / a settled
transaction stuck "pending"); if the item needs a fresh sign-in it returns
`needs_reauth` so the client opens update-mode Link. The **Reconnect** button runs
this first (silent refresh) and only opens Plaid Link when `needs_reauth` — so
"Reconnect" fixes both stale-data and login-required breakage without a
disconnect/re-add.

**Bank data needs a 2FA'd session, enforced by the WORKER (v517).** The client's
`requirePlaidMfa()` / `requirePlaidPasskey()` gates run in the browser, and the anon key is
public — so a stolen password minted an `aal1` token that every `/plaid/*` route accepted
from curl, and "remember this device" leaves real sessions at `aal1` too. `plaidAuth()`
(GoTrue-verified user + the token's `aal` claim, read only AFTER GoTrue accepted it) now
guards `link-token`, `exchange`, `transactions` and `refresh`, answering 403
`{mfa_required:'verify'|'enroll'}`. `plaidFetch` treats `'verify'` as a cue to step up:
`plaidStepUp()` asks for the authenticator code once (concurrent calls share one prompt; a
Cancel holds off re-asking for 60s so `refreshLiveAudit` can't pop it straight back up),
`challengeAndVerify` raises the session to `aal2` for its lifetime, and the call retries once.
`/plaid/status` and `/plaid/disconnect` stay at plain sign-in — removing access must never be
harder than granting it. **Any new `/plaid/*` route that touches bank data uses `plaidAuth`,
and any new client call goes through `plaidFetch`** (`test/plaid.test.mjs` fails on a bare
`fetch('/plaid/…')`).

**A token is forgotten only after Plaid lets go of the item (v517).** Disconnect and account
deletion used to delete the `plaid_items` row even when `/item/remove` failed — "disconnected"
in the app, still live at Plaid, and with the only token gone, unrevokable by anyone.
`plaidRemoveItem()` returns true on success or `ITEM_NOT_FOUND`/`INVALID_ACCESS_TOKEN`
(already gone); otherwise disconnect keeps the row and returns 502, and `deleteAccount`
stops BEFORE deleting anything (Plaid is step 1, so "nothing was deleted, try again" is
true). `plaidStore` throws on a failed write and `plaidExchange` then revokes the brand-new
item instead of reporting success. The Plaid requirements map + quarterly code checklist live
in `policies/plaid-requirements.md`.

**Per-bank nicknames (v460+):** Plaid only gives the institution name, so two
accounts at the same bank (or a generic "Your bank") are indistinguishable.
`profiles.bank_labels` (jsonb `{item_id: nickname}`) lets the user name each account;
`bankDisplayName(bank|item_id)` returns nickname → institution → "Your bank" and is
used everywhere a bank is shown (the Statements bank list, the "Paid from" picker,
the finder's "Paid from &lt;bank&gt;" chip, the restore-history confirm). A pencil on
each bank row calls `renameBank()` (a `prompt()`, matching the app's other inline
edits); when a nickname overrides the real name the row shows the institution as a
sub-line so both stay visible. Works before the migration (`bankLabels()` → `{}`).

**Multi-bank (v275+):** a user can link several banks. `/plaid/status` returns a
`banks: [{item_id, institution}]` array. `/plaid/link-token` takes an optional
`{item_id}` to mint an **update-mode** token (re-auth a bank in place, no duplicate).
The non-sensitive bank names are mirrored (comma-joined) to
`profiles.plaid_institution` for legacy UI, but `banks` is the source of truth.

**Per-bank reconciliation (v276+):** banks are a **row of buttons** — tapping one sets `_selBank` (the selected `item_id`), and the audit grid +
"Check all 12 months" + month taps all act on THAT bank only. `plaidSelectBank()`
must redraw the new bank's audit grid **synchronously** (`renderAuditBlock` reads the
in-memory `audited_months`, no network) before kicking off the async
`renderPlaidBlock()` — otherwise the month grid blanks out while `/plaid/status`
reloads and the Owner Activity card below pops up, then back down (v461 fix).
**Same rule, same reason, for `acctId` (v493):** `renderAuditBlock(null, …)` falls back
to the legacy `'_'` bucket, which `migratePlaidKeys` deletes — so the grid draws from an
empty map and every month reads as a hollow "not checked yet" dot. `renderAccountsPage`
was passing null, which flashed a wiped audit history on every Statements open and every
rotation until `/plaid/status` answered. Every caller holding a bank passes `_selBank`;
only the genuinely bankless branches (Plaid not configured, no bank linked) may pass
null, and `test/reconcile.test.mjs` pins that split. `/plaid/transactions`
takes an optional `{item_id}` and pulls just that one bank (omit it → legacy
merge-all). Everything downstream is namespaced per bank: the session pull cache
(`_plaidCache[item_id][month]` via `bankCache()`), the audit grid (`audited_months`
keyed by `item_id`, threaded as the reconcile `acctId`/`stmt.bankKey`), and the
manual-match sidecar (`plaid_recon[item_id][month]` via `reconBucket()`). **Matching
itself stays unfiltered** — `reconcileMatch(stmt, null)` — because a record can be
paid from any bank; only the audit/persistence keys are per-bank. `migratePlaidKeys()`
does a one-time move of legacy single-bank data (audit key `'_'`, bare-month
`plaid_recon` keys) under the primary bank's `item_id` so history survives. Cross-bank
double-claims are prevented by the explicit "Paid from" tag (`recon_bank`): a record
tagged to another bank is excluded (see the account-separation note above).

**"Paid from" per-bank record tagging (v459+, multi-bank only):** the SOLE
cross-account filter on otherwise-unfiltered matching (it replaced the retired
`matched_fps` inference — see the account-separation note above). A user with 2+ banks
can tag a record to the specific bank it
clears through, stored as a flat `profiles.recon_bank` map `{fp: item_id}`
(`reconBankMap()`/`setReconBank()`). In `reconcileMatch`, a record tagged to a bank
OTHER than `stmt.bankKey` is marked used up front (dropped from this bank's lists +
auto-match pool) and collected in the returned `assignedAway` map; the finder renders
those as "Paid from &lt;bank&gt;" with a Change action. An UNTAGGED record still
matches any bank (the default), so single-bank users and untouched records are
unaffected — the feature is inert until something is tagged. The UI is gated on
`_plaidBanks.length > 1`: unmatched "in your books" rows get a **Paid from** button
(`openBankAssignMenu` → `assignRecBank`, reusing the `modal-txn-menu` shell) offering
each bank + "Any bank". The map key folds recurring records to their parent
(`reconBankKey()`: `l:<loanId>` / `b:<billId>` drop the payment/month suffix), so one
tag on a loan or bill covers all its occurrences; one-off records key by full fp.
**Exact (per-occurrence) overrides (v470+):** `recBankFor(fp)` checks the FULL fp
first and only then the folded parent, and `setReconBank(fp, itemId, exact)` writes
the full fp when `exact` is true. That's what lets ONE bill month clear a different
account than the bill's usual one — without exact-first, tagging a single month
would silently retag every month of that bill. `renderReconBankPicker`/
`applyReconBankPicker` take `{exact, anyLabel}` for this. Other records are unaffected — their exact and folded keys
are identical. The
app works before the column migration (`reconBankMap()` → `{}`).

The SAME tag is also settable up front from the forms (v464): the **Expense** and
**Invoice** editors have a "Bank account" `<select>` (`exp-recon-bank` /
`inv-recon-bank`, via `renderReconBankPicker`/`applyReconBankPicker`,
fp `e:<id>` / `p:<id>`) so a record can be attributed as it's created, not only from
the reconcile screen. New records apply the tag after insert (once they have an id).

**Making the pickers actually appear (v471).** They render whenever **≥1** bank is
known (was 2+, which hid them for single-bank users). More importantly,
`knownPlaidBanks()` alone is NOT enough: it reads `_plaidBanks` (only populated by
the Statements page) falling back to the `bk-plaid-banks` localStorage cache — and
iOS clears an installed PWA's local storage, the same reason `expense_categories`
lives on the profile. So on a fresh launch every picker saw zero banks and silently
hid itself. `ensurePlaidBanks()` fixes it: a memoized `/plaid/status` fetch that
populates `_plaidBanks` + the cache, called fire-and-forget from `loadAllData()` so
every tab has the list, and again from `renderReconBankPicker` itself (which re-draws
when the list lands) so a modal opened mid-flight still gets its field. It never
throws — no bank sync configured is a normal state. **If you add another "Paid from"
picker, gate it on `reconBankChoices()` and let this path fill it in; never assume the
Statements page ran first.** Setting the tag up front here is equivalent to setting it
from a manual match later — both write `recon_bank`, the single attribution source.

**They also follow the Statements section (v483).** `reconBankChoices()` is
`knownPlaidBanks()` minus a `isModuleHidden('statements')` gate, and it's the single
rule behind all of them — the per-record pickers (expense, invoice, bill) via `renderReconBankPicker`, the bulk-edit "Paid from" row, and (v492)
the **Expenses tab's Account switcher**, which had been reading `knownPlaidBanks()`
directly and so went on filtering the list by an attribution nothing else was still
showing. That row is JS-managed, so it carries no `data-module` attribute for
`applyModuleVisibility` — or the static markup checks — to catch; `getFilteredExpenses`
reads its value through the same rule too, so the filter can't outlive the section even
for one render. **Anything that surfaces the tag reads `reconBankChoices()`, never
`knownPlaidBanks()`** — `test/modules.test.mjs` now asserts that. The
tag exists only to steer reconciliation, so with Statements off it's dead weight on
every form. `renderReconBankPicker` also CLEARS the select in that case.

**But an undrawn picker must never WRITE (v491).** Clearing the select makes
`sel.value` read `''`, which is exactly what "— Any account —" reads as, so
`applyReconBankPicker` — called unconditionally by all five save paths — cleared the
record's existing tag on any unrelated edit. Switch Statements off, fix a typo on a
tagged expense, and its account attribution is gone; switch Statements back on and it
auto-matches every bank again. This is the account-separation regression reached from
the other side, and it broke the Sections rule that **a hidden field keeps its value**.
The guard is `if (!sel.options.length) return;`: a drawn picker always carries at least
the "Any account" row, so an empty option list is the faithful test for "never shown to
the user" — and it covers the other way in too (saving before `ensurePlaidBanks()`
lands on a fresh launch). Gating on `knownPlaidBanks()` did NOT cover either case: the
banks are still known, it's the field that isn't there. `test/modules.test.mjs` pins
it.

```sql
alter table profiles add column if not exists audited_months jsonb default '{}'::jsonb;
-- Plaid bank sync: the (non-sensitive) linked bank's name, shown in the UI.
alter table profiles add column if not exists plaid_institution text;
-- Plaid reconcile edits: Plaid statements have no saved PDF sidecar (their
-- transactions are re-pulled live), so a month's manual matches / unmatches /
-- month-override are stored here (jsonb, keyed {"YYYY-MM": {...}}) and merged back
-- into the statement on the next pull.
alter table profiles add column if not exists plaid_recon jsonb default '{}'::jsonb;
-- "Paid from" per-bank record tagging (multi-bank reconciliation). Flat map
-- {reconcile-fingerprint: item_id}: a tagged record only reconciles against that
-- bank; untagged records match any bank (the default). App works before this runs
-- (reconBankMap() falls back to {}).
alter table profiles add column if not exists recon_bank jsonb default '{}'::jsonb;
-- Per-bank nicknames so same-institution accounts are distinguishable. Flat map
-- {item_id: nickname}; bankDisplayName() falls back to institution then "Your bank".
-- App works before this runs (bankLabels() falls back to {}).
alter table profiles add column if not exists bank_labels jsonb default '{}'::jsonb;
-- Plaid access tokens live here, NOT on profiles: RLS is enabled with NO policy for
-- authenticated users, so PostgREST returns nothing to the browser — only the Worker
-- (service key) can read/write it. MULTI-BANK (v275+): the PK is item_id (unique per
-- Plaid item), so one user can have MANY rows — one per linked bank. Upsert-on-conflict
-- is keyed on item_id, so exchanging a public_token ADDS a bank (or refreshes the same
-- one on re-link); disconnect removes a single item_id (or all when none is given).
create table if not exists plaid_items (
  item_id text primary key,
  user_id uuid not null,
  access_token text not null,
  institution text,
  updated_at timestamptz default now()
);
create index if not exists plaid_items_user_id_idx on plaid_items (user_id);
alter table plaid_items enable row level security;
-- (intentionally no policy — service-key-only access)

-- MIGRATION for accounts created before v275 (single-bank plaid_items keyed on
-- user_id) → multi-bank keyed on item_id. Existing rows already carry item_id
-- (every exchange stored it), so switching the PK is safe:
--   alter table plaid_items drop constraint if exists plaid_items_pkey;
--   alter table plaid_items alter column item_id set not null;
--   alter table plaid_items add constraint plaid_items_pkey primary key (item_id);
--   create index if not exists plaid_items_user_id_idx on plaid_items (user_id);
```

Cron schedule (in `wrangler.toml`): `* * * * *` (every minute) — keeps reminder
latency under ~60 seconds.

---

## Validating changes (no build, sandbox is offline)

CDN domains, Supabase, and the Cloudflare Worker are **blocked** in the sandbox, so
the full app can't run here. Validate JS syntax/CSS balance via Node:

```bash
node -e "const h=require('fs').readFileSync('index.html','utf8'); \
  const s=[...h.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m=>m[1]).reduce((a,b)=>a.length>b.length?a:b,''); \
  require('fs').writeFileSync('/tmp/app.js',s)"
node --check /tmp/app.js
```

There are multiple `</style>` tags — the **first** (~line 540) closes the main
style block; the others are inside JS report/print HTML templates. Target the
right one.

**`node --check worker/push-cron.js` is a NO-OP — do not trust it.** The Worker is
an ES module (`export default`), and on Node 22 `--check` against such a `.js` file
exits 0 on source with a real syntax error in it (caught while writing v513: a
stray `}` inside a call passed cleanly). A broken Worker deploys and every endpoint
500s. Check it as a module instead:

```bash
node --input-type=module --check < worker/push-cron.js
```

**GitHub runs all of this on every pull request and every push to `main`**
(`.github/workflows/test.yml`, v521). It picks up `test/*.test.mjs` by itself.

Seventeen test suites run the SHIPPED code (they extract functions out of `index.html` by
brace-matching and eval them with stubbed globals — no copy-paste, no build step):

```bash
node test/reconcile.test.mjs   # the bank-statement matcher
node test/modules.test.mjs     # Sections (show/hide) + the cross-section form rules
node test/money.test.mjs       # balanceDue / effectiveStatus / invoiceRevenue
node test/ask.test.mjs         # askText() — every dismiss route must settle its promise
node test/touch.test.mjs       # viewport zoom + the 16px minimum on touch inputs
node test/retention.test.mjs   # account deletion actually deletes every table
node test/reminders.test.mjs   # the Worker's Denver wall-clock → UTC reminder math
node test/recurring.test.mjs   # unattended auto-posting: no silent skips, no duplicates
node test/forms.test.mjs       # a save must not blank a select value it didn't recognise,
                               #   + what a collapsed form fold states and what stays typeable
node test/dates.test.mjs       # "what day is it" — local calendar dates, never UTC
node test/home.test.mjs        # Home's refresh contract + its fold controls
node test/budget.test.mjs      # paydays, bill months, and what a paid bill actually cost
node test/a11y.test.mjs        # tappable divs stay operable through every redraw
node test/saving.test.mjs      # partial failures, double taps, and what a save may not overwrite
node test/signup.test.mjs      # nobody registers without an invite — and it fails CLOSED
node test/extras.test.mjs      # estimates, duplicate numbers, billed hours, pay link, backup, problem log
node test/plaid.test.mjs       # bank data needs aal2; a token is never dropped before Plaid revokes it
```

`retention.test.mjs` and `reminders.test.mjs` are the two that read the **Worker**. `deleteAccount()`
wipes the user's rows from a hard-coded table list, and nothing tied that list to the
rest of the app — so it fell behind as features were added. `time_entries` (Time
Clock) and `loans` (balances + payment history) were both missing: deleting the
account removed the login, so those rows became unreachable through RLS but were
never actually deleted, and `data-retention-policy.html` publicly promises the
opposite. The test pins the list against the client's own `cache` literal — which
names every user-owned table — so **adding a table to `cache` and forgetting
`deleteAccount` now fails the build**. It also pins the FK delete order and that
`deleteUserStorage` pages past the storage list API's 1000-object cap (a single call
left every receipt after the first 1000 sitting in the private bucket).
**There is exactly ONE `cache` literal (v501).** `doLogout` used to rebuild the object
from a second copy of the table list, and that copy fell a table behind the real one —
it never got `loans`, so a signed-out session carried `cache.loans === undefined`
until the next login refilled it. It clears by key now
(`Object.keys(cache).forEach(...)`), and the test rejects any new literal there:
the `cache` declaration stays the single source the retention check reads.

`modules.test.mjs` also statically checks the markup: every `data-module` /
`data-module-all` / `isModuleHidden('…')` id must exist in `MODULES`, and every module
page must have a `#page-<id>` element and a `NAV_ORDER` entry. A typo in any of those
silently does nothing at runtime, which is exactly what code review misses.

---

## Sign-ups are invite-only, and the gate FAILS CLOSED (v513)

This is a personal app for one business, so the resting state is: **nobody can
create an account.**

`index.html` no longer calls `sb.auth.signUp()` at all — that call goes to
Supabase's public signup endpoint with the anon key that is **hard-coded in this
very page**, so it was an open registration form for anyone who loaded the URL.
`doSignup()` POSTs to the Worker's **`/signup`** instead, which checks an invite
code against the `SIGNUP_CODE` secret (constant-time, via `timingSafeEqual`) and
creates the login on the GoTrue **admin** API with the service key. Don't add a
client-side `signUp()` fallback: a fallback for "the Worker said no" is a way
around the Worker saying no. `signInWithOtp` is banned for the same reason — a
magic link creates the user unless `shouldCreateUser:false`.

**Unset `SIGNUP_CODE` means closed, never open.** `/signup` refuses before it
reads the body or touches Supabase; `/signup-status` reports `open:false`, which
hides the Create Account tab entirely. To invite someone: set the secret, hand
over the code, unset it again. `SIGNUP_ALLOWED_EMAILS` (optional, comma-separated)
is a second gate so a leaked code still can't mint an account for a stranger — and
a bad code and an uninvited address return through **one** branch with **one**
message after the same delay, or the response becomes an oracle for "is this
address invited".

**THE OTHER DOOR — this is the one that matters.** Everything above is decoration
until public sign-ups are turned off in the **Supabase dashboard → Authentication
→ Sign In / Providers → "Allow new users to sign up"**. The anon key is public, so
while that toggle is on, anyone can register by posting straight to Supabase and
never opening the app. Turning it off does NOT lock the owner out: the Worker
creates users on the service key, which bypasses the setting — that is the whole
reason signup moved server-side. `signupStatus()` reads GoTrue's public
`/auth/v1/settings` for `disable_signup` and reports `open`/`closed`/`unknown`, and
**an unreadable check stays `unknown`** — reporting "closed" without having looked
is a false all-clear on the only door that counts. Settings → Security shows both
rows and re-checks on open.

**The client gate is convenience, not the lock, and every failure path leaves it
closed** — a Worker that's down, an old Worker that falls through to the SPA asset
handler (which answers **200 with `index.html`**, so check the JSON *shape*, not
the status), a malformed body. `_signupOpen` starts `false` and only an explicit
`open === true` opens it. Two ordering traps, both pinned by
`test/signup.test.mjs`: `resetAuthView()` un-hides the whole `.auth-tabs` strip, so
it must call `applySignupGate()` afterwards or signing out hands back a Create
Account tab; and `applySignupGate` must skip the strip by testing **the 2FA form**,
not the strip's own `display` — "leave it alone if it's already hidden" reads as
the same thing and isn't, because the gate's own closed first paint hid it, so a
later `open:true` could never put it back.

The Worker writes the new user's `profiles` row itself. The client isn't signed in
yet, so its own upsert is refused by RLS and the company name silently vanishes.

---

## Two data-safety rules (v484) — both failed SILENTLY before

**1. Never `.select()` a whole table without paging.** Supabase/PostgREST caps a
response at **1000 rows** by default and returns the truncated set with **no error**.
Because the ledgers are ordered newest-first, what silently disappeared was the oldest
history — so the P&L, the expense summary and reconciliation would quietly stop seeing
records that are still sitting in the database. `loadAllData()` now pages every table
through `paged(build)` in `PAGE_ROWS` blocks until a short page comes back. Two things
that matter if you touch it: `build` must be a **factory** (each page needs a fresh
query builder), and every paged query ends with a unique tiebreaker (`.order('id')`) —
without one, rows sharing a date reshuffle between pages, which duplicates some and
drops others.

**2. Never write a collection-shaped jsonb column from the in-memory `profile`.**
`bill_paid`, `paycheck_amounts`, `budget_bills`, `recon_bank`, `expense_categories`,
`account_categories`, `bank_labels` and — since v488 — `plaid_recon` and
`audited_months` are collections that a phone and a laptop add to
independently. The old pattern cloned the `profile` fetched **at login**, changed one
entry, and wrote the whole column back — so a tab left open since morning would
overwrite everything the other device had done since, with no error (a perfectly valid
write built on a stale base, which is why nobody noticed).

Use **`updateProfileJson(col, apply, empty)`**: it re-reads the column immediately
before writing and applies the change as a **delta** to that fresh value. `apply(current)`
must be pure and must touch **only** the entries it owns — then a concurrent edit to any
other key survives. For the two ordered arrays the user edits wholesale
(`budget_bills`, `expense_categories`) pass the edit through **`mergeListEdit(base, next,
fresh, key)`**, a 3-way merge that honours local deletes and keeps entries only the
server knows about. Neither is atomic — PostgREST gives us no transaction — but the
conflict window drops from "as long as this tab has been open" to one round trip.

The two reconciliation columns were the last holdouts (v488): `savePlaidRecon`,
`resetMonthMatches`, `recordAudit`/`persistAuditStamps`, `migratePlaidKeys` and
`persistOrphanMerge` all write a **delta** now — one month, or one re-key applied
inside `apply(current)` — so reconciling March on the phone can't roll back the months
the laptop checked since login. `deleteLoan` was the one that got missed (fixed v499):
it cleaned up the deleted loan's `recon_bank` tags by cloning the in-memory map and
upserting the whole column, so deleting a loan on a tab left open since morning
silently reverted every "Paid from" tag the other device had set. Its delta now
recomputes the doomed keys **inside** `apply(current)`, which also catches per-payment
tags this device has never seen. `migrateReconTags` was the last one (fixed v501): it
ran at EVERY login and wrote the whole `recon_bank` map whenever a manual match implied
a tag the map didn't have yet, so a "Paid from" tag set on the other device in the
seconds since this one fetched the profile was rolled back — silently, and at the one
moment a second device is most likely to be in use. `manualMatchTagMap` was already
pure and only ADDS tags, so it drops straight into `apply(fresh)`. **Every writer of a
collection column goes through `updateProfileJson` — grep for
`.upsert({ id: currentUser.id` before adding another.**

**Saving rules (v520, `test/saving.test.mjs`).** From an audit that ran every form against
a database that could fail on purpose:
1. **A failed write is never a removal.** `syncInvoiceExpenses` listed a row as kept only
   after its update succeeded, so one dropped update deleted the expense and its receipt.
   Decide what to delete from what is on the FORM. It and `syncInvoiceTrip` report failures,
   and `saveInvoice` then stays open, pointing at the saved id, so Save retries.
2. **A form writes only the fields it shows.** An invoice save leaves a linked expense's
   method, description and Reimbursed, and its trip's purpose, alone. A deleted customer's
   name stays on old invoices and trips (`removedClientName`).
3. **A linked expense moves its invoice's total**, from either side: `saveExpense` calls
   `recomputeInvoiceTotals` and names the new total in the toast.
4. **Invoice money is whole cents** (`cents()`), and paid / owing is compared in cents.
   Choosing Paid with no amount records the full amount, as the Mark paid button does.
5. **Actions with no button to disable go in the `_inFlight` list**, or two quick taps
   record twice. Form Save buttons use `withBusy`.
6. **No false "Saved".** The Budget savers return false and restore the stored value on
   failure, so check the result. `showToast` won't let a success cover a fresh error.
7. **A table that failed to load is not an empty table (v529).** `loadAllData` lists failures in
   `_loadFailed`, and `#load-error` names them until Retry works. A table or column whose SQL
   hasn't been run (`notMigrated`) doesn't count. While anything is missing, nothing recurring is
   generated and no month is stamped; anything else that works its answer out from other records
   calls `recordsReady()` first.
8. **A read that failed is not permission to write (v529).** `updateProfileJson` returns the
   error instead of saving over the column from this device's older copy.
9. **Delete a file only after the save that drops it has worked (v529).** Same order as rows.

Scalar settings (`notify_hour`, `logo`, `time_format`, `hourly_rate`,
`push_subscription`, `hidden_modules`) are a different case: last-write-wins is the
correct semantics for a single value, so they still write directly.

---

## Architecture & the core pattern

- Global **`cache`** object holds all data: `cache.customers`, `.invoices`,
  `.expenses`, `.accounts`, `.trips`, `.recurring`, `.jobs`. (`vendors` was
  removed — do not reintroduce it. **`accounts` (the old chart of accounts) is
  vestigial as of v472 and its code was REMOVED in v483:** the list page had been
  gone for a while (`renderAccounts()` early-returned because nothing mounts
  `#accounts-table`, and the page renderer is `renderAccountsPage`), so the whole
  unreachable subgraph — `renderAccounts` / `openAccountModal` / `editAccount` /
  `saveAccount` / `deleteAccount` plus `#modal-account` — is deleted. The Expense
  form's "Account" select went earlier: two competing "account" fields confused the
  owner, who wants the connected **Plaid bank** to be the only one. Rows are still
  LOADED into `cache.accounts` because the Owner Activity modal names a transaction's
  account from them; nothing creates or edits one any more. `expenses.account_id` is
  no longer written (existing values are left alone). Don't add a chart-of-accounts
  picker back to a form — use the "Paid from" / bank picker.) `loadAllData()` fills it on login via a
  `safe()` wrapper that catches errors → empty arrays (so the app keeps working
  before a new SQL migration is run). **`profile`** holds the user's settings row.
- Every entity follows: **`render<Thing>()`** draws the list → **`open<Thing>Modal()`**
  opens the add/edit form → **`save<Thing>()`** upserts to Supabase AND updates
  `cache` in place → **`delete<Thing>()`** removes from both. Re-render after writes.
- `showPage(page, el)` switches pages, sets the title, populates `#topbar-actions`,
  and calls `updateTopbarLogo()`. `currentPage` tracks the active page.
- `rerenderCurrentView()` is called on resize/orientationchange so mobile/desktop
  layouts swap correctly.

### Sections — every tab can be switched off, so every section must stand alone

**Time Clock and Loans were removed in v522 at the owner's request. Don't bring them back.**
Their rows were not deleted: `time_entries` and `loans` still load into `cache`, so they're in
the backup and `deleteAccount` still covers them, and recorded loan payments (fp `l:…`) are
still match candidates, or every past month that balanced on one would turn amber. Nothing
creates or edits either any more; a new loan payment at the bank is recorded as an expense.

`MODULES` (one entry per switchable section: `invoicing`, `expenses`, `mileage`,
`jobs`, `budget`, `statements`) maps a module id → the nav page(s) it
owns. **A module can own NO page** — `jobs` (Jobs & Calendar) lives entirely on Home,
so its `pages` is `[]`; `hiddenPagesSet()` then adds nothing and every gate is a
`data-module` attribute or an `isModuleHidden('jobs')` check. Don't invent a nav tab
just to make a section switchable.
The hidden set lives on `profiles.hidden_modules` with a `bk-hidden-modules`
localStorage mirror so the nav hides instantly on boot and keeps working before the
migration runs. `getHiddenModules()` / `hiddenPagesSet()` are **memoized** (`_hidMods`
/ `_hidPages`) and invalidated only in `setHiddenModulesLS()` — they're read on every
render pass, so re-parsing JSON each time was pure waste. The returned array is the
LIVE memo: treat it as read-only and build a new array to change it (that's why
`toggleModule` filters/concats instead of splicing).

**The rule: a section is independent, with the *option* to connect.** A section must
never *require* another section's data, and must never show a field that belongs to a
switched-off section. Two mechanisms, both already wired:

- **Markup** — tag the field with `data-module="<id>"` (hides if ANY listed id is off)
  or `data-module-all="<id> <id>"` (hides only when EVERY listed id is off, for a row
  or hint that should survive as long as one child is still usable).
  `applyModuleVisibility()` sweeps the whole document — including modal HTML — on
  boot, on login, and on every toggle, so a static field needs no JS at all. Don't tag
  an element whose `display` is already managed by JS; gate it in that code instead.
- **Generated UI** — call `isModuleHidden('<id>')` (e.g. the reconcile ⋯ menu only
  offers actions whose destination section is on; `renderReconBankPicker` hides every
  "Paid from" picker when `statements` is off, via `reconBankChoices()`).

Worked example, v483: **the trip modal used to hard-require a customer or an expense
link** (`saveTrip` bailed with "Select a client or linked expense"), which made the
Mileage section unusable whenever Invoices and Expenses were both off — and made
ordinary unlinked driving impossible to record at all. Now miles are the only
requirement, both link fields carry their own `data-module`, and the row + hint carry
`data-module-all`. Same fix applied to mileage on the invoice form, one-way miles on
the customer form, and the invoice link on the expense form. **A hidden field keeps
its value** (`open<Thing>Modal()` still populates it and `save<Thing>()` still writes
it) so switching a section off never destroys existing links.

**Hiding a section also has to silence what it generates in the background (v486).**
A tab disappearing is the easy half; the leaks were everywhere the app speaks up on
its own:

- **The bell** (`buildNotifications`) filters per source — invoices follow
  `invoicing`, events follow `jobs`, a recurring item follows the section its `kind`
  belongs to. It feeds the unread badge AND the Home Screen app-icon badge, so a leak
  here is a red dot for a tab that no longer exists, on a row that opens a hidden page.
- **`processRecurring()`** skips a kind whose section is off, so a hidden section
  can't quietly auto-post expenses or pile up draft invoices. It deliberately does NOT
  advance `next_date` for those — turning the section back on catches everything up
  exactly as it always did.
- **The Worker cron** reads the same `profiles.hidden_modules`
  (`hiddenModulesFor(env, userIds)` → `moduleOff(...)`) before sending a job or
  recurring push. Best-effort: a missing column or a failed read means "nothing
  hidden", i.e. the behavior before this existed. A skipped job reminder is left
  unstamped on purpose — the existing window-expiry branch clears the row 30 min
  later, and until then re-enabling the section still lets it land.
- **Home's shared surfaces** — the Upcoming card and the month calendar draw from
  several sections at once (events, invoice due dates, recurring runs, budget
  bills), so they carry `data-module-all` and only vanish when every source
  is off. **Each card lists exactly what it actually draws from**: the calendar gets
  `jobs invoicing expenses mileage budget`, Upcoming gets the same MINUS `budget`
  (`renderUpcoming` has no budget-bill rows, so tagging it with `budget` would leave
  a permanently-empty card on Home for someone running Budget on its own). The "new
  event" buttons inside them carry `data-module="jobs"` on their own. With Jobs off
  the calendar stays as a read-only view (a second tap on a day no longer opens the
  event sheet).
- **A topbar action can write into another section** — the Mileage tab's **Rebuild**
  overwrites mileage on every INVOICE and recreates their trips, so it's built
  conditionally in `showPage`'s `actions` map and drops out with `invoicing`. Log Trip
  stays; Mileage stands alone. Check the `actions` map when you add a bulk action.
- **Switched off should also cost nothing.** `ensurePlaidBanks()` (fire-and-forget from `loadAllData`,
  feeding "Paid from" pickers that `reconBankChoices()` already hides) now returns
  early when `statements` is off — **before** the `_plaidBanksPromise` memo, so
  switching Statements back on mid-session can still fetch for real.
- **Settings → Notifications follows everything that can push** — recurring items
  (`invoicing`/`expenses`) and events (`jobs`), so the nav button and panel carry
  `data-module-all="invoicing expenses jobs"`. Inside it, the morning-reminder-time
  row is recurring-only (`data-module-all="invoicing expenses"`) and the help text
  splits into a recurring half and an events half.
- **Settings panels that configure one section follow it** — Invoice Defaults
  (`invoicing`) and Expense Categories (`expenses`), both the nav button and the
  panel. On desktop the panel column is `.active`-driven, so `applyModuleVisibility`
  clearing the inline style hands it straight back to that CSS; if the *active* panel
  is the one that just went off, it falls back to Appearance (which can never hide).
- **Leaving Home with nothing to draw** read as a broken app, so `#dash-all-off`
  explains it and links to Settings → Sections. Its display is JS-managed from
  `applyModuleVisibility` — that's why it has no `data-module` tag. **The trigger is
  `HOME_MODULES`, not "every module is hidden" (v498):** `statements` owns
  a tab and draws NOTHING on Home, so running only that left the page blank
  with the explanation still suppressed — the exact failure the card exists to
  prevent. `HOME_MODULES` is the five ids used inside `#page-dashboard`, and
  `test/modules.test.mjs` pins it against the markup: **put a new section on Home and
  you must add its id there**, or its blank state goes unexplained. `paintHomeEmptyCard`
  also switches the copy — telling someone running Statements that "every section
  is switched off" is plainly false, so it names what they have on and where it lives.

`test/modules.test.mjs` pins all of this, including a static check that every module
id used in markup or `isModuleHidden()` actually exists, and a functional harness that
runs the shipped `buildNotifications()` over each hidden set.

### The usual task — add a field to an entity
1. Add the `<input>`/`<select>` to that entity's modal HTML.
2. Set its `.value` in `open<Thing>Modal()` (with a sane default for the "new" branch).
3. Include it in the row object in `save<Thing>()`.
4. If it's a new DB column, give the user the `alter table ... add column if not
   exists ...` to run in the Supabase SQL Editor (they run migrations manually).
   The app must keep working **before** the SQL runs (see `safe()`).
5. If the field belongs to another section, gate it (see Sections above).
6. Bump `version.json`. Ship both files.

---

## Database

Tables: `profiles, customers, invoices, expenses, accounts, trips, recurring, jobs`.

Columns added beyond the base schema (run in Supabase SQL Editor if a save errors
with "could not find the X column in the schema cache"):

```sql
-- profiles: company, address, email, phone, currency, base_address, logo,
--   push_subscription. (tax + terms columns exist but their Settings fields
--   were removed; tax is saved as 0. logo = downscaled PNG data URL, NOT
--   Storage. routes_api_key column also exists, dating from when mileage used
--   Google APIs — no longer read; safe to drop.)
alter table profiles add column if not exists base_address text;
alter table profiles add column if not exists logo text;
alter table profiles add column if not exists push_subscription jsonb;
-- hidden_modules: which Sections (tabs) the user switched OFF, as a jsonb array of
-- MODULES ids e.g. '["mileage","budget"]'. This column was in use since the Sections
-- feature shipped but went undocumented until v483 — worth actually running, because
-- without it the choice lives only in localStorage, and iOS clears an installed PWA's
-- local storage, so the hidden tabs silently come back. The app works before this
-- runs (the localStorage mirror carries it on-device, and a missing-column error on
-- upsert is swallowed on purpose).
alter table profiles add column if not exists hidden_modules jsonb default '[]'::jsonb;
-- expense_categories: user-editable spending categories (jsonb array of strings).
-- Source of truth; localStorage bk-expense-cats is now just a local cache.
alter table profiles add column if not exists expense_categories jsonb;
-- account_categories: RETIRED in v532. Each bank account used to keep its own category list,
-- so a category added under one was missing everywhere else. The owner wants ONE list:
-- expense_categories, read through getCategories(). mergeAccountCategories() folds any old
-- lists into it at launch. Don't bring back per-account categories.
alter table profiles add column if not exists account_categories jsonb default '{}'::jsonb;
-- notify_hour: hour (America/Denver, 6–11) the recurring-due morning push fires.
alter table profiles add column if not exists notify_hour integer default 8;
-- invoice defaults (Settings → Invoice Defaults): payment window in days + a
-- user-chosen starting sequence for auto YYNN numbers. (terms already exists and
-- now also holds the default invoice notes/footer prefilled on new invoices.)
alter table profiles add column if not exists invoice_due_days integer;
alter table profiles add column if not exists invoice_start integer;
-- pay_instructions: free-text "How to pay" block (no-fee methods the user types —
-- cash/check/Zelle/etc.); printed on every invoice above the footer. No payment
-- processing, no integration, no fees — it's display-only text.
alter table profiles add column if not exists pay_instructions text;
-- time_format: how job/calendar times display app-wide — '12' (default, 12-hour
-- AM/PM) or '24' (24-hour / military). Toggled in Settings → Appearance.
alter table profiles add column if not exists time_format text default '12';
-- Per-section logo control. The business logo can be shown/hidden independently
-- per printable output, so invoices can keep it while reports don't.
-- All default on (unset/null = on, so the app works before the migration runs).
--   report_logo  → P&L, Expense Summary, Budget (the financial reports). NO UI
--                  toggle any more (the Appearance row was removed) — unset/null
--                  reads as on, so these reports just print the logo. The column
--                  is still honored by reportDoc's fallback if it was ever set.
--   invoice_logo → invoice PDFs. Toggled in Settings → Sections → Invoices.
--   loan_logo    → unused since v522 (Loans removed).
-- reportDoc() takes a showLogo arg (falls back to report_logo when omitted, so
-- P&L/Expense/Budget are unchanged); the
-- invoice builder gates on invoice_logo. Per-section toggles live in the Sections
-- panel: an enabled module row is tappable to expand its own settings drawer
-- (renderModuleToggles → moduleHasSettings/sectionSettingsHTML/toggleSectionLogo).
alter table profiles add column if not exists report_logo boolean default true;
alter table profiles add column if not exists invoice_logo boolean default true;
alter table profiles add column if not exists loan_logo boolean default true;

-- App lock is fully on-device (no DB): localStorage bk-lock-pin (SHA-256 hash),
-- bk-lock-len, bk-lock-cred (WebAuthn platform credential id for Face ID unlock).

-- invoices: payments + mileage
alter table invoices add column if not exists amount_paid numeric default 0;
alter table invoices add column if not exists paid_date date;
alter table invoices add column if not exists payment_method text;
alter table invoices add column if not exists miles numeric default 0;
alter table invoices add column if not exists trips integer default 0;
alter table invoices add column if not exists total_miles numeric default 0;

-- expenses: reimbursed flag, invoice link, receipt photo
alter table expenses add column if not exists reimbursed boolean default false;
alter table expenses add column if not exists invoice_id uuid references invoices(id) on delete cascade;
alter table expenses add column if not exists receipt_path text;

-- customers: per-customer ONE-WAY miles (user-typed; invoices ×2 for round trip)
alter table customers add column if not exists miles numeric;

-- trips (mileage log): link back to the invoice or an expense
alter table trips add column if not exists invoice_id uuid references invoices(id) on delete cascade;
alter table trips add column if not exists invoice_number text;
alter table trips add column if not exists expense_id uuid references expenses(id) on delete set null;

-- recurring invoices/expenses/trips. `kind` is one of the RECUR_KINDS ids —
-- 'invoice' | 'expense' | 'trip' — and `data` is that kind's payload:
--   invoice  {customer_id, description, amount, due_days, notes}
--   expense  {vendor, category, amount, method, description}
--   trip     {customer_id, miles, trips, purpose}     (v514, recurring mileage)
-- No migration was needed for trips: the table was already kind-keyed with a free
-- jsonb payload, which is the whole reason a new recurring kind is cheap.
create table if not exists recurring (
  id uuid primary key default gen_random_uuid(),
  user_id uuid, kind text, label text,
  frequency text default 'monthly', next_date date,
  active boolean default true, data jsonb, created_at timestamptz default now()
);
-- + RLS policy "recurring_own" for all using (auth.uid() = user_id)
-- recurring push reminders (one morning ping on the due date):
alter table recurring add column if not exists notify boolean default true;
alter table recurring add column if not exists reminded_date date;  -- last occurrence (next_date) we pushed for

-- jobs (calendar entries with optional push reminders)
create table if not exists jobs (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null,
  title text not null,
  date date not null,
  time time,
  customer_id uuid references customers(id) on delete set null,
  notes text,
  done boolean default false,
  repeat_monthly boolean default false,
  remind_minutes integer,    -- null = no push reminder; else "N min before"
  reminded_at timestamptz,   -- set by Worker cron when a reminder fires (or window expires)
  created_at timestamptz default now()
);
alter table jobs enable row level security;
create policy "jobs_own" on jobs for all using (auth.uid() = user_id);

-- owner_transactions: equity moves between business and personal (NOT P&L).
-- Contributions = money in (you covered a purchase from personal); draws = money
-- out (you paid yourself). Sign is derived from `kind`; amount is stored positive.
create table if not exists owner_transactions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null,
  date date not null,
  kind text not null,                                -- 'contribution' | 'draw'
  amount numeric not null,                           -- stored positive; sign from kind
  account_id uuid references accounts(id) on delete set null,
  note text,
  created_at timestamptz default now()
);
alter table owner_transactions enable row level security;
create policy "owner_tx_own" on owner_transactions for all using (auth.uid() = user_id);

-- store_credits: gift card / merchant credit gained from a partial return where
-- the bank wasn't credited. Reconciles against the original bank charge so the
-- books don't overstate expenses. Amount stored positive (the credit gained).
create table if not exists store_credits (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null,
  date date not null,
  merchant text not null,
  amount numeric not null,
  note text,
  created_at timestamptz default now()
);
alter table store_credits enable row level security;
create policy "store_credits_own" on store_credits for all using (auth.uid() = user_id);

-- time_entries: the old Time Clock's punches. Feature removed v522, rows kept (see Sections).
create table if not exists time_entries (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null,
  clock_in timestamptz not null,
  clock_out timestamptz,
  label text,
  rate numeric,
  created_at timestamptz default now()
);
alter table time_entries enable row level security;
create policy "time_entries_own" on time_entries for all using (auth.uid() = user_id);
-- unused since v522
alter table profiles add column if not exists hourly_rate numeric;

-- loans: the old Loans tab. Feature removed v522; rows kept and read-only (see Sections).
-- `payments` [{id,date,amount,note}] is still read by reconcileMatch.
create table if not exists loans (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null,
  name text not null,
  amount numeric,
  rate numeric,
  term_num numeric,
  term_unit text default 'years',        -- 'years' | 'months'
  extra numeric default 0,               -- optional extra principal per month
  start_date date,                       -- first payment date (anchors the schedule + calendar)
  rate_steps jsonb default '[]'::jsonb,  -- [{month,date,rate}] ARM rate changes
  payments jsonb default '[]'::jsonb,    -- [{id,date,amount,note}] recorded payments
  created_at timestamptz default now()
);
alter table loans enable row level security;
create policy "loans_own" on loans for all using (auth.uid() = user_id);

-- Budget (paycheck bill planner). All on profiles (jsonb), no separate table:
--   pay_schedule  {freq:'biweekly'|'semimonthly'|'weekly'|'monthly', anchor:'YYYY-MM-DD'
--                  (weekly/biweekly reference payday), days:[d1,d2] (semimonthly),
--                  day:d (monthly), weekend:'before'|'after'|'none' (fixed-day
--                  schedules only — a payday landing on a weekend moves to the Friday
--                  before (default) / Monday after / stays put)}. paydaysForMonth()
--                  projects the actual paydays for the shown month; biweekly/weekly
--                  auto-produce an extra (3rd) paycheck in the months that have one.
--   budget_bills  [{id,name,due(1-31 day),date('YYYY-MM-DD'),recurring(bool),amount,
--                  reimbursed,notes}] — the bill list. recurring=true (or a legacy bill
--                  with no flag) repeats monthly and uses `due`; recurring=false is a
--                  ONE-TIME bill that shows only in `date`'s month (new bills default
--                  to one-time). Each bill is dropped on the LAST payday on/before its
--                  due date; a paycheck's total is YOUR share (amount − reimbursed),
--                  and `reimbursed` (the part someone pays back) also drives the net
--                  "you pay" hero + the "· $X back" note.
--   reimburse_label  generic label for the reimbursed portion (e.g. "Kids"); default
--                    "Reimbursed". Bills saved by rewriting the whole array + upsert
--                    (same pattern as expense_categories), so the app works before the
--                    migration runs (getBills() → []).
--   paycheck_amounts  {"YYYY-MM-DD": amount} — what you were ACTUALLY paid on that
--                     payday (keyed by the payday date). Drives the "$X left" after a
--                     paycheck's bills on the Budget page.
--   bill_paid         {"YYYY-MM": {billId: <amount paid>}} — per-month paid flags (a
--                     bill recurs monthly, so "paid" is per occurrence). Green check +
--                     strikethrough on the row; also marks the calendar chip done.
--                     THE VALUE IS THE AMOUNT, and it must stay TRUTHY (v503): a $0 or
--                     unknown amount stores `true`, which is also what every row saved
--                     before v503 holds. It used to ALWAYS be `true`, so the only
--                     figure reconciliation could offer for a paid occurrence was the
--                     bill's CURRENT planned amount — wrong twice, silently. A variable
--                     bill (electric, water, gas) is planned at $118.42 and charged at
--                     $143.10, so it could never match the line it is; and editing a
--                     recurring bill's amount RETROACTIVELY restated every occurrence
--                     ever paid, so months that had already reconciled and stamped ✅
--                     flipped to ⚠️ on their next pull with nothing to point at.
--                     `toggleBillPaid(id,y,m,amount)` freezes the real figure:
--                     `applyBillPayFromTxn` passes the BANK LINE's amount (the one path
--                     that knows for certain), the Budget row passes the bill's amount
--                     as planned right now, and `billRow` shows "paid $X" when the two
--                     differ. Readers go through `billPaidAmount(id,y,m)` /
--                     `billPaidFlagAmount(flag)` (→ null for a legacy `true`);
--                     `isBillPaid` stays a plain truthiness check. Deleting a bill runs
--                     `forgetBillTraces(id)`, which drops its flags AND its `recon_bank`
--                     tags (folded `b:<id>` plus every `b:<id>:<YYYY-MM>` override) as
--                     DELTAS — an orphan/clobber pair first fixed
--                     in v499. `test/budget.test.mjs` + `test/reconcile.test.mjs` pin
--                     all of it.
alter table profiles add column if not exists pay_schedule jsonb;
alter table profiles add column if not exists budget_bills jsonb;
alter table profiles add column if not exists reimburse_label text;
alter table profiles add column if not exists paycheck_amounts jsonb;
alter table profiles add column if not exists bill_paid jsonb;

-- Storage: private buckets "receipts" and "statements" + RLS policies scoped to
-- (storage.foldername(name))[1] = auth.uid()::text  (select/insert/delete).
-- "statements" archives reconciled bank-statement PDFs; the reconcile modal can
-- upload a new one (saved here) or download/re-run a previously saved one
-- (sb.storage.from('statements').list/download under <uid>/).
```

Note: Supabase caches the schema; after an ALTER, saves may keep failing for ~a
minute until the cache refreshes.

---

## Features (current intent)

- **Dashboard:** 4 stat cards (Total Revenue, Total Expenses, Net Profit,
  Outstanding) + Upcoming card (next 30 days of jobs / unpaid invoices /
  recurring runs) + collapsible Calendar (month-grid view) + 6-month
  Income-vs-Expenses bar chart + collapsible Reports. (The Recent
  Invoices/Expenses cards were removed in v452 — the Invoices/Expenses tabs
  hold the full lists.)
  **The collapsible widgets are drawn LAZILY (v496)** — each one (cash flow,
  category donut, Upcoming) is a full pass over the ledgers, they all
  default to *collapsed*, and a collapsed card's body is `display:none`, so every
  `renderDashboard()` was building all of them whether or not anyone could see them.
  (A fourth, the "Spend This Month" red heat calendar, was **removed in v509** at the
  owner's request — it duplicated Spending by Category on the same page and made an
  already-long Home longer. `renderSpendMonth`, the `.sc-*` / `.spend-*` CSS and the
  desktop grid's `spend` area went with it; don't add a second month grid back to
  Home.) `renderDashboard`
  now calls `applyDashCollapsed()` **first** and then `renderDashCard(id)` per card,
  which no-ops on a folded one; `toggleDashCard()` draws a card the moment it's
  unfolded. **Order is load-bearing** — draw before the saved fold state is applied
  and an expanded card comes back empty, silently. The Calendar is NOT part of this
  (it's opened by inline `display`, not the `.collapsed` class); it's refreshed by
  `renderDashboard` whenever `calendarOpen()`, since no write path redraws it and a
  paid invoice used to leave a stale chip on its old due date.
  **Home answers for what it changes (v497).** It's the only page that edits its own
  data in place — a job saved or deleted from the calendar re-draws two cards and
  returns — so anything else fed by that data has to be refreshed by hand.
  `refreshHomeAfterJobWrite()` is the single place: Upcoming, the calendar (only
  while open), and **`refreshNotifBadge()`** — the bell counts missed/today events
  out of `cache.jobs` and mirrors that count onto the Home Screen app icon, so
  ticking tonight's job done used to leave a red dot on both until the user changed
  pages. Route any new Home-local write through it. (The failed-load Retry, now `retryLoad`, had
  the same shape of bug from the other end: it re-rendered the Dashboard whatever
  page you were on, so retrying from Invoices reloaded the data and left the empty
  list sitting there. It calls `rerenderCurrentView()` now.) `test/home.test.mjs`
  pins this.
- **One year, everywhere (v526):** `viewYear()` is the year Home, Expenses, Mileage, the P&L
  and Owner activity all show; `setViewYear` changes it for all of them and it
  goes back to the current year on the next launch. **Never read `new Date().getFullYear()` for a
  total**: on Jan 1 that made the year just finished unreachable and unprintable. `.yr-nav` is
  the ‹ 2026 › control (`paintYearNavs`), blank while there is only one year. Statements' months
  keep their own year. The P&L adds "By the date you were paid" (`revenueByPaidDate`) when it
  differs from the invoice-date figure; it is only as right as each invoice's paid date.
- **Paid with a gift card (v527):** a `store_credits` row is money the bank already paid out, so
  buying with it is an expense with no bank line. The expense form's gift card field (also in
  a record's Statements sheet) stores `recon_bank['e:<id>'] = 'gift:<store credit id>'`, and the
  matcher then treats it like a record on another bank. So **a `recon_bank` value is not always
  an item_id**: check `giftIdOf()` before using one as a bank. What's left is derived
  (`giftLeft`), never stored. A purchase split between card and bank is two expenses.
- **The tax estimate was removed in v528 at the owner's request** (Home tile, its modal, and the
  Worker's `/tax-estimate`). Don't bring it back. `invoices.tax` is unrelated and stays.
- **Jobs / Calendar:** its own switchable section (`jobs`, no nav tab — see
  Sections). Add jobs (title + date + optional time + optional
  customer link + optional `remind_minutes` push reminder). The Calendar card
  on the dashboard shows a month grid with color-coded chips (violet=job,
  amber=invoice due, cyan=recurring). Tap a day to select; tap again (or the
  + button) to add a job pre-filled with that date. "Repeats monthly" checkbox
  auto-generates 11 future copies on save (dedup by date+title+customer_id);
  un-checking offers to delete the series. Changing the name, customer or date of one asks
  whether the later ones change too (v520); topping up from the new details alone put a
  second event in every month.
- **Push reminders:** per-job, fires at `remind_minutes` before the job's
  wall-clock time in America/Denver. Worker cron runs every minute; query
  predicate `done=false AND remind_minutes IS NOT NULL AND reminded_at IS NULL`;
  for each match, computes `triggerAt = jobUtc - remind_minutes*60_000`; if
  `now >= triggerAt` and `now < triggerAt + 30 min`, sends a Web Push and stamps
  `reminded_at`. If `now > triggerAt + 30 min` (window blown), stamps
  `reminded_at = triggerAt` so the row stops matching the predicate.
  Skipped entirely (unstamped) when the user has the `jobs` section switched off.
  **`wallToUtc` samples the zone offset TWICE** — once at the wall time read as UTC,
  then again at the instant that first pass produced. One pass is right all year
  except where the two samples straddle a DST change, which put the whole 2:00–8:30am
  band on both switch days a full hour out (early in November, late in March). Don't
  "simplify" it back. `test/reminders.test.mjs` walks every half hour on both days.
  Those stamps are also the ONLY dedupe: `supaPatch` used to swallow a failed write
  entirely, so a dropped stamp re-sent the same reminder every minute with nothing in
  the logs. It checks the status and returns success now.
  **Detailed payloads (v335+):** `sendWebPush(sub, env, message)` encrypts the
  `{title, body, url, tag}` JSON per RFC 8291 (aes128gcm) using the stored
  subscription's `keys.p256dh`/`keys.auth` (from `sub.toJSON()`), so the push
  names the item (job title + time, recurring label + amount). `sw.js` renders
  `data.title`/`data.body` and uses a per-item `data.tag` so multiple reminders
  don't collapse into one. If encryption throws or the push service rejects the
  encrypted body, `sendWebPush` retries **payload-less** (same generic
  "items due today" fallback) so a reminder always lands — never a regression.
  User enables via Settings → Notifications → Enable on this device; chatty debug
  pane surfaces each step's outcome.
- **Recurring reminders:** in addition to jobs, the Worker cron sends one
  morning push (>= 8am Denver) on the day a recurring item comes due.
  `runRecurringReminders()` matches `active AND notify AND next_date <= today
  (Denver) AND reminded_date <> next_date`, sends the same (detailed) push,
  and stamps `reminded_date = next_date` to dedupe per occurrence (the client
  advancing `next_date` in `processRecurring()` re-arms the next one). Toggled
  per item by the "Push reminder on the due date" checkbox in the recurring
  editor (default on), and skipped when the section that owns the item's `kind`
  (`invoicing` / `expenses`) is switched off.
- **Notification center (in-app, v318+):** a bell in the top bar
  (`#notif-bell`) with a red unread-count badge (`#notif-badge`). Notifications
  are **derived client-side from `cache`** (no DB table) by `buildNotifications()`:
  overdue/due-soon invoices, jobs today or missed, recurring items coming due
  (`NOTIF_SOON_DAYS = 3` horizon) — **each source gated on its own section**
  (v486). Each has a **stable id**; seen ids live in
  localStorage `bk-notif-seen`. `refreshNotifBadge()` (called from `showPage()`
  and on load) sets the badge to the unseen count **and mirrors it to the Home
  Screen app-icon badge via the Web Badging API** (`setIconBadge()` →
  `navigator.setAppBadge`/`clearAppBadge`, no-op where unsupported); the `sw.js`
  push handler also raises the icon badge (`self.navigator.setAppBadge`, count
  from `data.badge` or 1) so a reminder badges the icon while the app is closed,
  and the next open recomputes the exact count. `openNotifPane()` renders the
  `#modal-notifications` pane and marks all shown as seen (clearing the badge);
  a row tap dispatches to `editInvoice`/`editJob`/`openRecurringManager`.
  `initNotifications()` runs after `renderDashboard()` in all three login paths;
  it and the foreground/`pageshow`/SW-message listeners call
  `showNotificationsOnOpen()`, which **auto-opens the pane only after an actual
  push reminder the user hasn't been shown yet** — the `sw.js` push handler
  stamps a timestamp into the `bk-flags` Cache (`markPush()`) and pings open
  windows (`notifyClients()` → `postMessage {type:'bk-push'}`); the client reads
  it via `getLastPushTs()` and pops once when it exceeds `bk-push-seen-ts`
  (localStorage), then advances that marker. Fires once per foreground
  (`_notifFgShown`), and never over the app-lock screen or another open modal.
  (It no longer pops on every open — only when a reminder actually fired.)
- **Estimates (v521):** an estimate is an `invoices` row numbered `EST-YYNN`, always
  `draft`, never paid. `isEstimate(inv)` (the prefix) is the only test. Being a draft is what
  keeps it out of Outstanding, Upcoming, the bell and the calendar, so **never give one
  another status** (bulk edit refuses; `saveInvoice` forces it). "Turn into an invoice"
  (`convertEstimateInForm`) changes the same record to the next number and today's date, and
  writes nothing until Save. Payment, customer expenses and mileage are hidden on it
  (`.no-est`): those write real ledger rows. No migration.
- **Billing safeguards (v521):** a number already on another invoice asks first
  (`invoiceNumberClash`, against what this device has loaded).
- **Pay online (v521):** `pay_methods` type `online` holds a link the owner made at Stripe,
  Square or PayPal. https only (`cleanPayUrl`). Unpaid invoices print a button; `htmlToPDF`
  lays real link areas over the picture, since html2canvas flattens anchors. The app never
  learns of the payment: it is recorded like any other.
- **Backup (v521, Settings → Backup):** a .zip of spreadsheets plus `backup.json`, built on
  the device (`makeZip`). It reads the server, never `cache`, and **makes nothing if any
  table fails**: `cache` turns a failed load into an empty list. It takes its tables from
  `Object.keys(cache)`, so a new one is included by itself. Saving is a second tap because
  the share sheet needs a fresh one. There is no restore button.
- **Debug file (v525, Statements → the bank's ⋮ menu):** `makeDebugFile` pulls the year (last
  year, in January) and `debugDump` writes one .txt: why the bank moved by a different amount
  than profit plus owner activity, then every bank line with its match, then every record. Its
  five parts must add up to the difference exactly ("Left over" is 0). Read-only: it stamps no
  month and doesn't touch the session cache. It counts by Home's rules, so **change how Home
  counts profit and change it here too**. Runs of 7+ digits are cut to the last four.
- **Problem log (v521, Settings → About):** crashes and failed requests, last 30, in
  localStorage `bk-errors`; sent nowhere. Method and path only, never the query string or a
  quoted value, because those hold customer data. `watchedFetch` only observes.
- **Invoices:** status tabs (All/Draft/Sent/Paid/Overdue) + search; pro PDF/print
  modeled on the business Word template; numbers auto-generate **YYNN** (2-digit
  year + sequence, editable). Share builds a real PDF via an off-screen 780px
  clone + native share sheet; Print uses a hidden iframe + native dialog.
  **Per-item dates (v506):** the printed DATE column is per row, not per invoice —
  a job spanning several days should print the day each item happened. Each line
  in `invoices.lines` carries an optional `date`, and each customer-expense row
  does too. **Blank means "follow the invoice date"** (`l.date || inv.date`), which
  is what makes this a no-migration, no-behavior-change addition: every line ever
  saved has no `date` and prints exactly as it did. Don't "helpfully" default a new
  line to today or to the invoice date — a filled-in date stops following when the
  user changes the invoice's own date, which is the wrong default for the common
  case. Same rule on load: `openInvoiceModal` shows a linked expense's date as
  blank when it equals `inv.date`, so it keeps following. A customer-expense row's
  date is a REAL ledger date (`syncInvoiceExpenses` writes `item.date || inv.date`
  onto the expense row); a line item's date is display-only — revenue is recognised
  per invoice (`invoiceRevenue`), never per line.
  **The closing thank-you prints ONCE (v507):** the invoice footer always ends with
  "THANK YOU FOR YOUR BUSINESS!", and Settings → Invoice Defaults suggested that same
  sentence as the default notes (prefilled onto every new invoice) — so the courtesy
  landed on the page twice, once under the total and once at the bottom.
  `isJustThanks(notes)` gates the notes block: notes that are ENTIRELY a thank-you are
  skipped, notes that say anything else (terms, a due date, a thank-you *with*
  something after it) print in full. Suppress the notes, never the footer — the footer
  is the designed closer and it's what a note-less invoice ends on. `money.test.mjs`
  pins both directions, since too loose a match would swallow real payment terms.
  **The invoice form (v535, rebuilt at the owner's request: "muddy, a lot going on").** Top to
  bottom: customer, items, total, Draft | Sent | Paid. Number & dates, Mileage and Notes are flat
  one-line folds (`.form-fold.flat`). Rules, pinned by `test/forms.test.mjs`:
  1. **Nothing is unmounted, and a closed fold says what it holds** (`updateInvFolds`, called from
     every path that can change it). Mileage and changed notes open themselves.
  2. **`#inv-status` holds the status; the three buttons are its face** (`setInvStatus`). Payment
     fields show only for Paid, or a part payment. Tapping Paid fills in the total and today and
     follows the total (`_invPayAuto`) until the amount is typed over. Leaving Paid takes the
     payment off, or Save would turn it straight back; tapping Paid again restores it.
  3. **Part of the money is never Paid** (`invPayStatus`, used by the form and Save). `balanceDue`
     reads Paid as owing nothing, so the rest vanished from Outstanding. Old invoices saved that
     way keep their status until their amount or total changes.
  4. **Overdue is worked out from the due date**, so it isn't a choice here.
  5. **Opening an invoice keeps the miles on it.** Only picking a customer takes that customer's
     distance (`calcInvMiles(true)`).
  6. Date boxes on items stay hidden until asked for or used (`_invLineDates`). Customer expenses
     sit under the items, above the total. Blank items aren't saved. "+ New customer" is in the
     customer list (`pickInvCustomer`). Item rows are one grid for phone and desktop (`.il-row`).
- **Every form (v536).** The invoice treatment, on expense, customer, trip, event, bill, owner
  activity, recurring, pay schedule. Pinned by `test/forms.test.mjs`:
  1. What you always type is at the top; the rest is a `.form-fold.flat` whose closed row says what
     it holds. `paintFormFolds()` writes all those summaries, from one listener on any edit inside a
     `.modal` and from each `open*Modal`. Code that sets a field after opening calls it too.
  2. **An optional date or time is wrapped in `.dt` with a clear button** (`clearDate`). iPhone's
     picker has no dependable way back to blank. "Remove item dates" on an invoice empties them
     all: a hidden date would still print.
  3. An event reminder needs a time; without one it counted back from midnight.
  4. A schedule nobody named is called after its vendor, service or purpose (`recurAutoLabel`), and
     the name box stays blank so it keeps following. 0 days until due is a real answer
     (`dueDaysOr30`).
  5. Checkbox rows are `.ck`, two-way choices are `.form-seg`, hints are `.il-hint`. No "(optional)".
- **Payments:** `amount_paid`/`paid_date`/`payment_method`; partial payments;
  `balanceDue(inv)` and `effectiveStatus(inv)` (fully-paid → paid; past-due →
  overdue). Outstanding = sum of balances (excl. drafts). PDF shows Paid/Balance
  Due when partly paid.
- **Recurring (invoices/expenses/trips):** `recurring` table; `processRecurring()`
  runs on boot, catches up missed periods, generates invoices as DRAFTS, auto-posts
  expenses and (v514) logs mileage trips. `data.day` holds the day the
  schedule was set for: the 31st lands on a short month's last day, then returns to the
  31st (`advanceDate`, v520; it used to skip February and stay on the 3rd).
  **`RECUR_KINDS` is the single kind → section table, and every gate reads it.**
  What it replaced was `kind==='invoice' ? invoicing : expenses` — a two-way ternary
  repeated in FIVE places (`processRecurring`, `renderUpcoming`,
  `buildNotifications`, `calItemsByDate`, and the Worker's `runRecurringReminders`)
  — and every one of them silently files an unfamiliar kind under **Expenses**. A
  recurring trip added that way keeps auto-posting mileage with the Mileage section
  switched off, pushes "Payment due today" for a drive, and stops generating when
  Expenses is switched off, which has nothing to do with it. All five are wrong, all
  five look right in review. **Add a kind to `RECUR_KINDS`, never to another
  ternary.** `recurHidden(kind)` is the gate, `recurMeta(kind)` the labels, and
  `recurDetail(kind, data)` the worth of one occurrence — money for an
  invoice/expense, **miles** for a trip, because anything reaching straight for
  `d.amount` prints "$0.00" for a drive (Upcoming carries it in a separate `note`
  field for exactly this reason; the money column stays money). The Worker can't
  import the table, so it keeps a deliberate second copy in `recurModuleId()` —
  `test/modules.test.mjs` asserts the two agree, since two copies that drift mean a
  push for a section the user switched off.
  **This is the only path that writes financial records with nobody watching, so
  three rules hold it together (v494, `test/recurring.test.mjs`):** (1) `genOneRecurring`
  **throws** on a failed insert — it used to swallow the error and return normally
  while the caller advanced `next_date` anyway, which skipped that occurrence
  *permanently* and still counted it in the success toast; (2) `processRecurring`
  catches **per item** and stamps `next_date` with whatever DID generate, so a
  half-finished catch-up resumes instead of re-posting duplicates; (3) nothing may
  escape — all three login paths `await processRecurring()` immediately before hiding
  the loading screen with no catch of their own, so an escaping rejection strands the
  user on the spinner. A failure toasts as an error; it is never silent.
- **Expenses:** list sorts by date (newest first).
  **A `<select>` never silently drops a stored value (v495).** Assigning
  `select.value` a string with no matching `<option>` sets `selectedIndex` to −1, so
  `.value` reads `''` — and every `save*()` reads straight from `.value`, writing that
  blank back over the record. Reconciliation books expenses with method `'bank'` and
  category `'Prior-year refund'`, and invoice payments with method `'bank'`, none of
  which are in the corresponding option lists: opening one of those to fix a typo and
  saving used to erase the field. Deleting a category older expenses still use
  reaches the same place.
  **`selectValuePreserving(sel, value)`** appends the stored value as its own labelled
  option instead — use it for ANY select fed from a record, never a bare
  `.value =`. It's wired into `exp-category` (via `renderCategoryOptions`),
  `exp-method` and `inv-pay-method`; `test/forms.test.mjs` pins it.
  User-editable categories saved
  to `profiles.expense_categories` (synced/durable; localStorage `bk-expense-cats`
  is a local cache + fallback);
  "Reimbursed by customer" flag excludes from net profit / P&L / chart (green
  Reimbursed badge); "Link to Invoice"; receipt photo upload to private
  `receipts` bucket (signed URLs; paperclip indicator; removed on delete).
- **Bulk select / edit (expenses + invoices):** the topbar **Select** button on
  either list enters select mode (`bulkStart(kind)`; `_bulkMode` + `_bulkSel`).
  `renderExpenses`/`renderInvoices` read `_bulkMode` to draw a checkbox per row
  (`bulkCheckHTML`, `data-bulk-id`) instead of the per-row action buttons; a fixed
  `#bulk-bar` tracks the count with select-all / Edit / Delete / Done. `showPage`
  drops the mode on navigation. **Edit** opens `#modal-bulk-edit`, whose fields are
  built per type (`bulkExpFieldsHTML`/`bulkInvFieldsHTML`) and each default to
  "Leave unchanged" so only set fields apply (`bulkEditApply` → one `.update().in('id',
  ids)` for column fields; `setReconBankBulk` for the "Paid from" tag in one profile
  write; invoice "Paid" is per-row since `amount_paid = each total`). **Delete**
  (`bulkDelete`) mirrors the single-delete cleanup (receipts, linked trips/expenses,
  invoice retotal) with `.in('id', ids)` and one confirm.
- **Invoice ↔ expense linking (both ways):** customer-expense rows on an invoice
  are saved as reimbursed expenses linked by `invoice_id`, appear as invoice line
  rows, and add to the invoice total. `invoiceRevenue(inv)` = `inv.total` minus
  linked reimbursed expenses (pass-throughs don't count as income; Outstanding
  still shows the full amount owed). Deleting a linked expense recomputes invoice
  totals.
- **Mileage:** per-customer **one-way** miles is **user-typed** (stored in
  `customers.miles`). The customer modal has a **Maps** button that opens the
  address in the Google Maps app via universal link
  (`https://www.google.com/maps/search/?api=1&query=...`). User reads the one-way
  distance, types it back. Per-invoice mileage: Trips Made (default 0) ×
  (customer one-way × 2) → Total Miles; saving syncs a linked trip in the Mileage
  log. (The ×2 lives in `calcInvMiles`/`propagateCustomerMiles`; `customers.miles`
  itself holds the raw one-way value.) **Auto-calculation was removed** — earlier versions
  tried Google Routes API, Distance Matrix API, Places API, US Census Geocoder
  + OSRM, all gave numbers that drifted from the Maps app, and Google does not
  expose the consumer Maps routing engine to developers. Don't reintroduce the
  auto-calc.
  **A trip is a STANDALONE record (v483)** — `saveTrip` requires only the miles.
  The Client and Linked Expense fields are optional conveniences that each hide with
  their own section, so the trip log works with Invoices and Expenses both off, and
  plain unlinked driving (bank run, parts pickup) is recordable. An unlinked trip
  titles itself from its purpose (`tripTitle`), falling back to "Trip". Don't put the
  "must link something" requirement back.
  **Recurring mileage (v514)** — a trip that gets made on a schedule (weekly bank
  run, monthly parts pickup) is set up once instead of logged fifty times. It is
  `kind:'trip'` on the **existing** `recurring` table (data `{customer_id, miles,
  trips, purpose}`), so it inherits the catch-up engine, the pause switch, the due-date
  push and the per-item failure isolation for free — don't give it a table of its own.
  `genOneRecurring` writes the row `saveTrip()` writes, `total_miles` included, so a
  generated trip is indistinguishable from a hand-logged one in the log, the year
  total and the reports. Two ways in: **Recurring** on the Mileage topbar
  (`openRecurringManager('trip')`), and **Repeat** in the Log Trip footer
  (`repeatTrip()`), which builds a template out of the trip on screen — it reads the
  FORM, not the stored row, seeds `next_date` one period ahead so the trip already
  logged isn't duplicated, and deliberately does NOT save the trip itself (two records
  from one button is a duplicate nobody asked for). It's edit-only, because a template
  is built from a trip that exists. Miles are the only requirement, matching
  `saveTrip` — a client link is the same optional convenience it is there, and
  demanding one would make recurring mileage unusable for anyone running Mileage
  alone. Picking a customer on either
  trip form fills in `roundTripMiles(c)`, one-way × 2, because the box is there-and-back (v536;
  it used to fill in the one-way figure and log half the drive). Home's Upcoming card and the month calendar now draw
  recurring trips, which is why both carry `mileage` in their `data-module-all` lists.
  **The running total is a LINE OF TEXT, never a readonly `<input>` (v515).** It
  shipped as a boxed "Total Miles" field styled exactly like the two editable boxes
  above it — and a `.form-row` stacks on a phone, so the form read as three identical
  number boxes with the biggest, boldest one, the one labelled with the word closest
  to "mileage", silently refusing focus. iOS shows no keyboard for a readonly input,
  so tapping it is indistinguishable from the app being broken; that is exactly what
  the owner hit ("Need to be able to input mileage. It's not allowing me to"), while
  the miles field beside it was working the whole time. `calcRecurTripMiles()` paints a
  `Logs <b>24.50 mi</b> each time` line instead (since v536 only when there is more than one trip). **One
  typeable miles box, and nothing else on the form that looks typeable**;
  `test/forms.test.mjs` fails on any `readonly`/`disabled` input in **either** mileage
  form — the owner then asked for the two to match (v516), which spent the carve-out
  the Log Trip form had for being older and familiar, so `calcTripMiles()` paints
  `Logs <b>24.50 mi</b>` the same way. The INVOICE form's readonly totals went
  the same way in v535. The recurring editor's
  Label placeholder is per-kind too (`RECUR_KINDS[kind].hint`): an invoice's example
  sitting over a trip schedule is its own small lie.
  **The two mileage forms are one form twice, and the optional half is folded
  (v516).** Log Trip asked for date, round trips, a client, a linked expense, a locked
  total, miles, a purpose and an invoice number — with the two optional pickers wedged
  between the date and the miles, i.e. between the only two fields a bank run actually
  needs. Both forms now read core-first (date · miles · round trips · total line ·
  purpose) with every optional attachment in ONE `.form-fold` headed **Optional
  links** — `tripfold-links` (client, linked expense, invoice #, and the Maps link,
  which belongs beside the client picker that paints it) and `tripfold-recur-links`
  (client). Same three rules the invoice folds follow, all pinned by
  `test/forms.test.mjs`: nothing is unmounted, so `saveTrip`/`saveRecurring` and
  `repeatTrip` read exactly what they always did; a collapsed header STATES what is
  attached (`updateTripFold` / `updateRecurTripFold`, repainted from every path that
  can change one — both selects, the invoice field, and on open); and a record that
  already has an attachment opens its own fold. The summary skips a half whose section
  is off, for the same reason `paintRecurTripHint` blanks itself — with Invoices off
  the header would be the one thing still naming a customer on a form that has no
  customer field. `toggleFold(id, force)` is now the SINGLE toggle behind all three
  folded forms; `toggleInvFold(key)` is the invoice form's thin `key → id` wrapper.
  Put a new optional trip field in the fold; the test fails if one drifts back above
  it.
- **Settings → Business Logo:** stored as a downscaled PNG data URL on
  `profiles.logo` (NOT Storage — data URLs render in the html2canvas PDF
  without tainting and sync across devices). Saves immediately on pick. Shows
  in the desktop sidebar (replaces the Bookkeeper book icon), invoice header,
  and report header. `applyIconLinks()` also rewrites `<link rel="icon">` so
  it's the browser tab favicon.
  **The HOME SCREEN icon is NOT the logo — it's the Bookkeeper icon, on every
  platform (v505).** Android was already that way and can't be anything else (a
  WebAPK builds its launcher icon from the MANIFEST at install time and ignores
  `apple-touch-icon`), so pointing iOS at `profiles.logo` only made the owner's two
  phones show different icons for the same app; the owner asked for the app's own
  mark on the iPhone. `apple-touch-icon` is now hard-pointed at `icon-180.png`.
  The square-icon builder that existed only to feed it (`buildAppIcon` /
  `refreshAppIcon`, which painted the logo onto an opaque 180×180 canvas) and the
  "Use as app icon" button + `forceUpdateAppIcon()` + `#modal-appicon` — a platform
  explainer whose whole job was walking an iPhone owner through the remove/re-add —
  are deleted with it. An iPhone installed before v505 keeps the old icon until it's
  removed and re-added; iOS locks the icon in at add-to-Home-Screen time. Don't
  point `apple-touch-icon` at the user's logo again.
- **Reports:** Profit & Loss, Expense Summary and Budget, same invoice-style
  PDF + print pipeline. **A scoped report needs a picker (v503).** The Budget report
  hard-coded `new Date()`, so the current month was the only month that could ever
  be printed — the wrong single choice for a forward planner twice over: printing
  NEXT month's bills is the point of the tab, and in the first days of a month you
  still want the one just closed. It now has a month `<select>` defaulting to whatever month `budgetCursor` is showing so opening the
  report straight after browsing prints what the user was just looking at, and
  pinning to an explicit pick after that. `budgetReportMonths(sel)` offers ±6 months
  around today and always folds `sel` in — a Budget page browsed outside that window
  would otherwise render a picker with nothing selected and silently print a
  different month than the one named in the dropdown.

---

## Styling / UX rules to preserve

- **Clarity rules (v519).** The owner called the app "muddy": right behaviour, hard to
  read. Nothing was removed; these are what fixed it, so keep them:
  1. **One name per place.** Tab = page title = Sections row (Home, Statements,
     Mileage). `test/modules.test.mjs` pins it. The account a record clears
     through is called **Bank account** in every form and menu. Code, comments and the
     notes above still say "Paid from" for the `recon_bank` tag; the screen doesn't,
     because it was wrong for a deposit.
  2. **Three text levels that look different**: `--text`, `--text2` (about 9:1 or more on
     `--surface`), `--text3` (4.5:1 or more). `--text2` had drifted to within a shade of
     `--text3` in every dark theme, which flattened every screen.
  3. **Row buttons are quiet.** `.m-card-actions` and `.btn-sm.btn-danger` are neutral
     until pressed. Red at rest means money out or overdue. A form footer's Delete is
     a red bin icon on every form, with an `aria-label`.
  4. **Labels are ordinary sentences**; an explanation after one is lighter, not smaller caps.
  5. **Don't say it twice.** No group header over a single card of the same name (Home's
     groups are Schedule and Money), no zero tax line on the invoice form.

- **Income is ALWAYS green, expenses red** (charts, amounts, badges). Non-negotiable. Home's
  Upcoming rows too (v534): the section's own icon, tinted, and a + or − on the amount.
- **Design layer (v521).** Replaced the v90 "modern revamp" (gradients, glows, frosted
  glass, mono capitals, pill buttons, the scroll "rolodex"). The block is marked
  "DESIGN LAYER (v521)" just before the **first** `</style>`. Rules:
  1. **Flat and quiet.** One accent colour, hairline borders, one soft shadow. Filled
     accent means THE action on the screen; give a page one of those. White-on-accent uses
     `--accent-solid` / `--on-accent`, never `--accent` with `#fff` (it fails contrast in
     the dark themes).
  2. **One typeface, sentence case.** No mono, no `text-transform:uppercase`, nothing under
     11px on screen. The printed documents keep their own capitals.
  3. **Phone rows have no edit or delete buttons.** Tapping the row edits; Delete lives in
     the form's footer (`deleteFromForm`), where you can see what you're deleting, and the
     form closes only if the record really went. A row keeps at most one icon for something
     the form can't do (preview an invoice, open a receipt). Desktop tables keep theirs.
  4. **One `+` in the phone top bar.** Secondary actions carry `.tb-sec` in `showPage`'s
     `actions` map: labelled buttons on a desktop, folded into the ⋮ sheet on a phone
     (`openPageMenu` reads them from the bar, so there is no second list to maintain).
  5. **`openSheet(title, items)` is the one "pick something" sheet**: More, a page's menu, a
     bank's menu. More used to swap the bar's tabs in place, so the tab you were reaching
     for moved.
  6. **A bank's Rename / Reconnect / Add another / Disconnect sit in its ⋮ menu** (`openBankMenu`).
     Disconnect was a thumb-width from Reconnect.
  7. **Settings is a list that opens one section** below 1000px (`.sec-open`), two panes above.
  8. **Home starts with Upcoming and Cash flow open**; a saved fold choice still wins.
     `refreshHome()` redraws it after any invoice, expense or trip write made from there.
  9. **Polish rules (v523).** List dates drop the year when it's this year (`stDate`). Money
     in a desktop table is right-aligned (`.num`). Filters sit behind a Filter button beside
     the search (`toggleFilters`) that stays highlighted while one is set (`paintFilterBtn`).
     A customer row has one ⋮ (`openCustomerMenu`: call, email, map, invoices). Home's
     figures carry no icons and wrap by flex, so a switched-off section leaves no gap. On a
     desktop two Home cards share a row only while both are open.
- **No double card layering on list pages.** Wrappers are
  `class="card list-card"`; on mobile `.list-card` is flattened (transparent,
  no border/shadow) so each row is its own card. Row cards get the shadow via
  `.list-card table tr`. If you add a header/filter needing a card
  background, keep it in a real `.card` and render rows OUTSIDE it.
- **Top bar action buttons must wrap their label in `<span>`** — the mobile
  rule `#topbar-actions .btn span{display:none}` collapses them to icon-only
  so the gear + theme toggle don't get pushed off-screen.
- **Lists re-render on rotation/breakpoint change** (`rerenderCurrentView` on
  resize/orientationchange) so landscape uses the desktop table and portrait
  uses cards. Reuse this when adding a list page.
- Dashboard recent tables are 3 columns on purpose (amounts must fit); don't
  add a 4th. Tables can't take reliable padding on mobile — wrap in a padded div.
- Toasts/install hint sit above the bottom nav via
  `calc(62px + env(safe-area-inset-bottom,0px) + ...)` — never a flat bottom
  offset.
- Keep Settings/help captions (small, `var(--text3)`) accurate when behavior
  changes.

---

## PDF / print

- Two builders share a pattern: `buildInvoicePDF` and `buildReportPDF`. Both
  render an **off-screen 780px-wide clone** (so tables keep columns instead of
  mobile-stacking), then html2canvas → jsPDF, letter size, multi-page.
- `print*` functions render into a hidden iframe + native print dialog;
  `*Fallback` open the PDF blob if printing is blocked.
- The global mobile table-stacking rule is scoped to `.page table`, with
  overrides so invoice/report print areas keep real columns. Reuse this scoping
  for new printables.
- **A report doc is authored at 780px but ALSO rendered inline on the dashboard**,
  where a phone is ~360px. Anything in `reportDoc`'s styles has to survive both.
  `.rrow`/`.rtotal` do it with `flex-wrap` + `margin-left:auto` + `white-space:
  nowrap` on the amount — one code path, no media/container query, so the preview
  can't drift from the PDF. Don't "fix" a narrow-screen report with a viewport
  media query: `htmlToPDF` renders its 780px clone in the SAME document while the
  viewport is still phone-width, so a viewport query would corrupt the PDF too.

---

## Android / Samsung (v420+)

The app is built and tested on an installed iPhone PWA, so Android-only
behaviors are easy to break without noticing. What exists and must keep working:

- **Back button / back gesture** (`navBackTarget` / `navSync` / the `popstate`
  handler, just above the MODAL section). Android's back affordance drives
  `window.history`; with no history of our own, one press quit the installed app
  outright. Rather than mirror every UI step into history (which desyncs the
  moment a modal closes out of order) we keep **at most ONE sentinel entry**
  (`history.state.bkGuard`) parked whenever something is open, and read live DOM
  state to decide what back means: topmost open modal → close it; a
  an open Settings section on a narrow screen → back to the list; an open Statements month
    on a narrow screen → back to the months; else walk `_pageHistory` back a page;
  else Dashboard; else don't intervene (leaving the app is correct). `navSync()`
  is coalesced onto a `setTimeout(0)` and is called from `openModal`,
  `closeModal`, `showPage`, `setNavMore`, and once after `boot()` (a reload
  preserves `history.state`, so a stale sentinel must be reconciled).
  - `showPage(page, el, fromBack)` — a back-driven call must pass `fromBack` so
    the page being left isn't re-pushed onto `_pageHistory`.
  - `data-keep-open` overlays (invoice editor, onboarding) are NOT closed by
    back — same rule the backdrop tap and Escape already follow. Back is
    swallowed with a toast instead, so an accidental One UI edge-swipe can
    neither discard the edit nor quit the app.
  - Modals with a custom closer are listed in `MODAL_CLOSERS`; add new ones
    there or back will strand their in-flight state.
- **Install:** `beforeinstallprompt` is stashed in `_deferredInstall` and drives
  a real Install button in `#install-hint`. `evaluateInstallHint()` picks the
  copy per platform (one-tap install / Samsung Internet's "Add page to" / Chrome's
  ⋮ / iOS Share sheet). iOS has no programmatic install — don't try.
- **The viewport must NOT block pinch-zoom — AND no touch input may be under 16px.**
  These two pull against each other and you need both; getting only the first is what
  caused the v484 stranded-zoom bug.
  `maximum-scale=1.0, user-scalable=no` was removed in v483 because it fails WCAG
  1.4.4 (Lighthouse flags it) and Android was the only platform honouring it for
  pinch — i.e. the one place it did real harm. **But the claim that "nothing
  regressed" was wrong**, and it shipped: iOS *does* still honour `maximum-scale` for
  auto-zoom-on-focus, so that tag had been quietly masking a scattering of inline
  `style="font-size:13px"` overrides on the tight rows. With the tag gone, focusing an
  invoice line item zoomed the whole page in — and iOS never zooms back out, so the
  owner was left stranded at ~2x with the layout cut off. The base
  `input,select,textarea` rule being 16px was NOT enough, because inline styles beat it.
  The fix is the font size, never the viewport: a
  `@media (pointer: coarse){input,select,textarea{font-size:16px!important}}` guard
  (just after the base rule). `!important` is required — inline styles win over
  everything else — and `pointer: coarse` keeps compact type on mouse-driven desktop
  while still covering iPad in landscape, which renders the >768px desktop layout on a
  touch screen. **Never answer a zoom complaint by re-adding maximum-scale.**
  `test/touch.test.mjs` pins both halves.
- **App-shortcut targets can point at a switched-off section.** Manifest `shortcuts`
  are baked into the WebAPK at install time and can't be varied per user, so
  `applyShortcutLink()` checks `isPageHidden(go)` and toasts which section is off
  rather than silently landing on Home.
- **Icons:** `icon-180.png` is what `<link rel="apple-touch-icon">` points at — that
  is the size iOS actually renders, and aiming the tag at the 512 `icon.png` made
  every install pull 20KB to draw 6KB of pixels. `icon-maskable.png` is the
  `purpose:maskable` entry. One UI masks
  maskable icons to the inner ~80% circle, which sliced the corners off the
  full-bleed `icon.png`. It's generated by scaling the artwork to 72% on a
  flat-background 512 canvas — regenerate the same way if the logo changes.
  A user's own logo can never become the Android launcher icon (a WebAPK builds
  it from the manifest at install time and ignores `apple-touch-icon`) — and as of
  v505 it isn't the iOS Home Screen icon either, so both phones show the same mark.
  See Settings → Business Logo above.
- **Manifest:** `orientation:"any"` (was `portrait`) so Galaxy tablets and the
  Z Fold's unfolded screen work — the app already has a >768px desktop layout
  and `rerenderCurrentView()` on orientationchange. `shortcuts` long-press
  entries launch `./?go=<page>&new=1`, handled by `applyShortcutLink()`.
- **Platform strings:** use `isIOSDevice()` / `isAndroidDevice()` /
  `isSamsungBrowser()` and `bioLabel()` / `bioIcon()` — never hard-code "Face ID"
  or point a Galaxy owner at "iOS Settings". These UA checks pick WORDS only;
  never gate a capability on them when it can be feature-detected.
- **Push works from a plain Android tab** — only iOS needs Add-to-Home-Screen
  first, so that gate is `isIOSDevice()`-scoped.
- `overscroll-behavior` on `html`/`body`/`.main` suppresses Chrome's
  pull-to-refresh (a stray downward swipe used to reload the app mid-edit).
- `100dvh` alongside `100vh` on `.app` / `.auth-wrap` / `.loading-screen`:
  Android reports `100vh` as the LARGE viewport, so content sat under the URL bar.
- `touch-action:manipulation` is deliberately NOT applied to `input`/`textarea`
  (the logo-crop range slider needs the browser's own drag handling).
- **The update prompt has to be triggered differently than on iOS.** An iPhone
  standalone PWA is evicted from memory constantly, so the load-time
  `checkForUpdate()` runs on nearly every open. An Android PWA lives in the app
  switcher for days: Chrome freezes the page after a few minutes (killing the
  2-minute `setInterval`) and a bfcache restore doesn't guarantee a
  `visibilitychange`. So the check ALSO runs on `pageshow` (every show, not just
  `e.persisted`) and on `window` focus. If you add another update trigger, add it
  to all three — a check that only fires on load is effectively iOS-only.
- **`doUpdate()` must not unregister the service worker.** Unregistering bought
  zero freshness (the worker is network-first, so it never withholds a new build),
  while on Android it tore down the push subscription (reminders dead until the next
  boot re-subscribed) and dropped the worker that makes the app an installed WebAPK.
  It calls `registration.update()` instead, and deletes every cache EXCEPT `bk-flags`
  — which drops the `bk-shell-v1` offline copy (correct: the update should re-fetch)
  while preserving the "a push arrived" marker, which is state, not content.
- **Settings → About** shows running vs. latest version with a manual check —
  keep it working, it's the only way to tell a stuck install from a stale one
  without a debugger attached to the phone.
- **Printing (`printDocInIframe`) has three Android rules**, all learned from
  reports printing blank on a Galaxy while iPhone was fine:
  1. The print iframe needs **real dimensions parked off-screen** — never
     `width:0;height:0;visibility:hidden`. Chromium never lays out or paints a
     zero-size hidden frame, so the print snapshot is empty. iOS snapshots it
     anyway, which is why this stayed invisible.
  2. **Wait for `load` + `document.fonts.ready`** (bounded by a timeout) before
     calling `print()`. A blind delay races the font CDN on mobile data.
  3. **Clean up on `afterprint`, never on a timer.** `window.print()` blocks
     until dismissed on iOS/desktop but returns immediately on Android, where the
     preview renders async — removing the frame pulled the document out from
     under it.
  Also set `print-color-adjust:exact`, or Android drops the report's background
  fills and prints white-on-white.
- **html2canvas must not hard-code `scale:2`.** Chrome on Android returns a
  silently BLANK canvas past ~2^24 px (or ~8k a side) instead of throwing.
  `safeCanvasScale()` picks the largest scale inside that budget and
  `canvasLooksBlank()` steps down further if a device still gives up. Reports are
  the tallest documents in the app, so they hit this where invoices don't.

---

## Gotchas learned the hard way

- **`innerHTML` wipes accessibility, and Home is where that showed (v497).**
  `enhanceA11y()` retrofits `role="button"` + `tabindex` onto the app's tappable
  DIVs (and the keydown handler turns Enter/Space into a click). It ran ONCE over
  the static shell, then only via `rerenderCurrentView()` — so anything redrawn by
  its own renderer kept whatever the last sweep left. Home is the worst case: all
  three login paths call `renderDashboard()` **directly**, never through
  `rerenderCurrentView()`, so the landing page's generated rows had no roles at all
  until the user navigated away and back; the same held for a lazily-expanded widget
  and for every calendar month change. `renderDashCard()` and `renderCalendar()`
  re-run it on what they just wrote.
  **A MutationObserver now does this for every renderer (v502).** Per-renderer calls
  were the fix you have to remember each time, and it was still missed everywhere
  else: typing in the invoice or expense search re-renders that list on every
  keystroke, so do a filter change, the year scope, a status tab, and every save or
  delete — all of them came back as bare `onclick` DIVs until the user left the page
  and returned. Modals that draw their own rows never got a sweep at all, which is
  why the **notification centre had never been keyboard-reachable**. The observer
  watches `document.body` for inserted elements and hands each subtree to
  `enhanceA11y`; it cannot feed itself (it watches `childList`, and `enhanceA11y`
  only sets attributes), a microtask hop batches one render into one sweep, and the
  function is idempotent so the explicit calls above just cost a no-op. **Two rules
  if you touch it:** never add `attributes: true` (that is the self-trigger), and
  keep `enhanceA11y` checking the ROOT node itself — a row inserted by
  `list.innerHTML = rows.map(...)` IS the `[onclick]` div, and a descendants-only
  scan wires the insides of every row and skips the row. `test/a11y.test.mjs` pins
  both against a fake DOM. Its nested-control guard skips an element containing a real
  control (a button inside a `role=button` hides the inner one from assistive tech);
  it used to skip headings too, which disqualified exactly one shape — the fold
  header (`<div class="card-header" onclick="toggle…"><h3>…</h3>`) — i.e. the
  collapse toggle of every widget on Home. Headings are fine
  now (the `<h3>` becomes the control's accessible name). Two Home headers DO hold
  real controls (Upcoming's "Event" button, the category card's Month/Year segment):
  there `markFoldState()` wires the **chevron** as the control instead, with
  `stopPropagation()` — without it the header's own onclick fires on the same tap and
  the card toggles twice, back to where it started. `markFoldState` also carries
  `aria-expanded`, and Calendar/Reports (which fold by inline `display`, not the
  `.collapsed` class) get theirs from `setHeaderExpanded()`.
- **A calendar date is read with `ymd()`/`today()`, NEVER `toISOString()` (v496).**
  Every date in this app is a bare `'YYYY-MM-DD'` string a human typed in Montana,
  but `today()` derived that string in UTC — so from 6pm MDT (5pm MST) until
  midnight, the app thought it was TOMORROW. Nothing errored; it just quietly
  disagreed with the wall clock for the last third of every day: an invoice due
  today rendered (and pushed) as **overdue**, tonight's job showed as a **missed
  event** in the bell, the calendar's today-ring and the **Today** button landed on
  tomorrow, and an expense logged after supper **saved with tomorrow's date**. On
  New Year's Eve it moved the *year*, against YTD totals that bucket by local year.
  `parseDate()` has always parsed at LOCAL NOON to dodge exactly this in the other
  direction — `today()` was the hole in the same wall. `ymd(d)` (now declared beside
  `today()`/`parseDate()` as a core primitive) formats a Date's LOCAL parts, and it's
  correct in both hemispheres, which is why the calendar's own cell keys use it too.
  A full timestamp (`clock_in`, audit stamps) is a different thing and still uses
  `toISOString()` — the rule is about truncating an instant to a *day*. **But
  truncating a STORED timestamp is the same bug (v501):** the old Time Log's From/To
  filter did `t.clock_in.slice(0,10)`, which is that instant's UTC day, while the row
  beside it printed the LOCAL day (`fmtDayShort`). An evening punch in Montana was
  filed under tomorrow, so filtering Aug 4 → Aug 4 hid an entry the app had just drawn
  as Aug 4, and the header's hours + dollar total — and any "create invoice" selection
  made from that view — silently left it out. Use `ymd(new Date(x))` for any instant → day.
  `test/dates.test.mjs` pins the behavior under several timezones AND statically
  rejects both shapes — a new `new Date()…toISOString().slice(0,10)` and a
  `clock_in`/`created_at`/`reminded_at` sliced to a day — because either is one
  plausible-looking line away and reads fine in review.
- **`window.prompt()` is banned — use `askText()`.** It was the entry point for real
  records (a customer name that becomes an invoice) while being unstyled, unreadable on
  a phone, showing the app-lock passcode in clear text, and blocked outright by some
  browsers in an installed PWA. `askText({title, message, label, value, type,
  inputMode, placeholder, hint, okLabel})` returns a Promise with `prompt()`'s exact
  contract: the string, or `null` when cancelled. **The promise must settle on EVERY
  dismiss route** — OK, Cancel, the X, Escape, the backdrop tap and Android back — and
  only two of those call `askCancel()`. That is why `closeModal()` itself settles when
  the id is `modal-ask`, and why `askSettle()` is idempotent. Get this wrong and the
  awaiting call site hangs forever with no error and the sheet already gone from the
  screen. `test/ask.test.mjs` pins all six routes.
- **Deleting an expense row deletes its receipt file — from every path (v502).**
  The row is the only reference to the object, so a receipt left behind is
  unreachable AND still counted against the 1GB storage allowance.
  `deleteExpense` and the expenses bulk-delete did it; the three paths that
  delete an expense as a SIDE EFFECT of an invoice — deleting the invoice,
  bulk-deleting invoices, and removing a billed row from the invoice editor
  (`syncInvoiceExpenses`) — dropped the row and orphaned the photo. All five
  call sites (including `saveExpense` replacing a photo) now go through
  **`removeReceipts(rows)`**, and `test/a11y.test.mjs` fails if a path that
  deletes an expense doesn't call it, or if anything else calls storage remove
  directly. It stays fire-and-forget: an orphaned file is waste, not data loss,
  and must never hold up the delete the user asked for.
- **Receipt photos are downscaled before upload** (`shrinkReceipt`, ~1600px JPEG q0.8,
  reusing `decodeImageForCrop` so iPhone HEIC works). A camera photo is 3–8MB, which is
  a stalled save on rural cell service and ~15× more of the 1GB storage allowance than
  a receipt needs. It returns the ORIGINAL file untouched on any failure, and keeps the
  original if the re-encode didn't actually get smaller — a slow upload always beats a
  lost receipt.
- **`invoiceRevenue(inv, idx)` takes an optional index.** Without it, it re-scans every
  expense; the dashboard's 6-month chart calls it per paid invoice per month, which was
  ~70ms of pure re-scanning per render at ~1500 invoices / 6000 expenses (worse on a
  phone). Loops build `reimbursedByInvoice()` once and pass it. Nothing is memoized on
  purpose — there is no cache to go stale after an expense is edited. `money.test.mjs`
  pins the indexed and scanning paths against each other, because if they ever diverge
  the chart and the P&L report different revenue for the same year.

- **localStorage** works in the real PWA but is blocked in sandbox/preview —
  anything using it (theme `bk-theme`, categories `bk-expense-cats`,
  `bk-installed-version`, `bk-hide-install-hint`) won't persist in preview,
  only on the deployed app.
- **Temporal-dead-zone:** a function called early must not reference a
  top-level `const`/`let` declared later. Inline small constant lists in the
  function or declare before use.
- **Re-render-on-keystroke kills the keyboard:** per-input handlers must update
  values in place (e.g. `calcLine` edits the amount cell by id + recomputes
  totals) — never re-render the whole list on input, or mobile keyboards
  dismiss after each digit.
- **Write back DB ids immediately after insert** (e.g. `item.id = r.data.id`).
  Newly-saved rows that keep a temp id silently break later cleanup-by-id.
- **Light + dark must both be checked** after any color/token change — the
  accent and surfaces differ per theme.
- **Push notifications need iOS 16.4+ AND Add-to-Home-Screen installation.**
  In-Safari-tab subscribe attempts silently fail. The Settings → Notifications
  → Enable button has a debug pane that surfaces each step's outcome.
  (Android/Samsung Internet subscribe fine from a plain tab — don't widen that
  gate past `isIOSDevice()`.)
- **Test both phones after touching navigation, modals or the install flow.**
  An iPhone PWA has no back affordance, so an Android-breaking history bug is
  invisible on iOS. See the Android / Samsung section above.
- **Never go back to `black-translucent` (v533).** On iOS 26 it blurs the top of the app and makes
  the page one status bar too short (tab bar floating 59px up). The style is read when the app is
  added to the Home Screen, so `FULL SCREEN ON iOS` in the CSS plus `fitScreen()` cover installs
  made before. None of this reproduces in Chromium. Anything fixed above the tab bar adds
  `var(--tab-pad)`.
- **`hidden` loses to any author `display:` rule.** The `hidden` attribute only
  works via the UA stylesheet's `[hidden]{display:none}`, which ANY author rule
  setting `display` beats. `.bulk-bar{display:flex}` made the bulk bar permanently
  visible on every page (v468 → fixed v469 by adding `.bulk-bar[hidden]{display:none}`).
  If a `hidden`-toggled element needs a `display` value, ship the matching
  `[hidden]` rule with it, or toggle a class instead.
- **A tap-driven list must not re-render the whole list.** Same family as the
  keystroke rule above: re-rendering on each bulk-select tap flickered and reset the
  scroll position. `bulkPaint(id)` toggles only the touched
  row's classes.
- **A reconcile run can outlive the panel it draws into (v490).** `plaidCheckYear`
  and `plaidPull` are the slowest things in the app, so they're the ones a user
  actually navigates away from — and `#rec-result` is gone once they do. Every
  `out.innerHTML` in that flow (`showMonth`, `renderReconcile`) checks `out` first. Two rules when you add another: an
  unguarded write inside a `try` throws INTO the catch and gets reported as a bank
  error — `plaidCheckYear` told the owner "couldn't pull from the bank" for a
  12-month check that had already finished and stamped every mark. And the render
  is the optional half: `renderReconcile` still calls `recordAudit` when `out` is
  null, because the month's verdict is real whether or not there's a panel left to
  show it on.
- **`bankCache()` falls back to `'_'`, like everything else keyed per bank.** The
  audit key (`stmt.bankKey || acctId || '_'`) and `reconBucket()` both fall back to
  `'_'`; the session pull cache used to return a throwaway `{}` instead, so on the
  legacy no-item_id status shape `pullMonthSpan` wrote each month into an object
  nobody could read back — every month looked empty and `plaidCheckYear` crashed on
  the missing bucket. Keep the three fallbacks identical.
- **Don't reintroduce the mileage auto-calc.** We exhausted Google Routes API,
  Distance Matrix API, Places API, US Census Geocoder + OSRM; none match the
  consumer Maps app. The Maps button (universal link to maps.google.com search)
  is the resolved design.

---

## Deploy & install

- Push to GitHub `main`; Cloudflare Workers Builds auto-deploys the
  `bookkeeper` Worker (per `wrangler.toml`). The Worker serves `index.html`
  + assets via the `[assets]` binding and runs the cron-triggered push
  reminder loop.
- `.assetsignore` keeps `wrangler.toml`, `worker/` source, `.git/`, and `*.md`
  docs out of the asset bundle.
- iPhone: open the URL in Safari → Share → Add to Home Screen → launch from
  the icon.
- Android/Samsung: open the URL → Install button in the bottom hint bar (or the
  browser's ⋮ / ≡ menu → Add to Home screen) → launch from the icon.
- App icon: `icon.png` (512) + `icon-192.png` (192) + `icon-180.png` (180, Apple
  touch) + `icon-maskable.png` (512, Android/One UI safe-zone), referenced by
  `manifest.json` and the `apple-touch-icon` tag. iOS caches the icon at
  install time; changing it requires remove + re-add to the Home Screen.
- **VAPID keys:** generated once via `worker/vapid-keygen.html` (open the
  file locally). Public key lives as a plaintext var in `wrangler.toml`;
  private key is a Worker secret. Rotating requires re-subscribing every
  device.

---

## Business details (live in `profiles`, editable in Settings — not hard-coded)

```
Company:  Case Johnston Computer Repair, LLC
Address:  111 W McGowan St, Plains, MT 59859
Phone:    (406) 249-1466
Email:    casejohnstoncomputerrepair@hotmail.com
```

Montana has no state sales tax — tax is saved as 0 and tax rows are hidden on
invoices.
