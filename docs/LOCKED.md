# Locked invariants

What must not silently change or drop, and the guard that fails if it does. Every row names a test or gate that
runs in CI — nothing here relies on anybody remembering it.

Stabilised at `2185c85` (CI run 100, green), verified again on this branch before the lock was added.

## How to use this

If you are about to change something on this list, that is fine — change it deliberately and update the row. The
point is that you cannot change it *by accident*, and that nobody has to take an earlier session's word for it.
A guard with no test is a comment, so each row below has one, and each was mutation-tested: the invariant was
broken on purpose and the named guard was confirmed to fail.

## Money, ledger and controls

| Invariant | Guard |
| --- | --- |
| Postings balance per currency at write time; an unbalanced transaction is refused, not written and corrected | `ledger.test.ts`, `guardian.test.ts`; reconciliation probe in `scripts/launch-audit.mjs` |
| Balances are derived from entries, never stored — no administrator can set one | ledger suites; `launch-audit.mjs` probe `ledger.reconcile-after-probes` |
| E-money is not issued beyond cleared safeguarded funds; the rule refuses rather than warns | `emoney.test.ts`, `safeguarding` suites |
| Sanctions screening runs inside the posting, before entries are written | `launch-audit.mjs` probe set (`authz.*`, `money.*`); `sanctions_sources.test.ts` |
| Every module flag the console offers is read somewhere on the server | **`module_switches.test.ts`** — walks the whole server source; a new switch with no reader fails the suite |
| KYC and referral switches are enforced server-side, not only in one interface | `module_switches.test.ts` |
| Credential values never leave the server; the mask round-trips without erasing a key; writes are step-up protected and audited by key | `credentials.test.ts` |

## Security posture

| Invariant | Guard |
| --- | --- |
| Content-Security-Policy on everything the API serves, `script-src 'self'` with no `'unsafe-inline'` | `csp.test.ts` |
| No executable inline script in server-rendered HTML (only `application/ld+json`, which browsers do not run) | `csp.test.ts` |
| Hosted checkout is framable by a merchant: `/checkout*` carries `frame-ancestors https:` and **no** `X-Frame-Options` | `csp.test.ts` (API) and **`locked.test.ts`** (edge and web image) |
| No deployment config re-imposes same-origin framing on the host serving `/checkout` | **`locked.test.ts`** — covers the dedicated Caddyfile, both shared-host snippets, and the host-level nginx and apache configs |
| Production refuses the sample admin password and short secrets | `hardening.test.ts`; verified empirically against the compiled build |
| **A process serving a public https origin refuses them too, whatever `NODE_ENV` says** | `hardening.test.ts` |
| **One-time codes are never echoed in an API response on a public origin or in production** | `security_review.test.ts` |
| Webhook destinations are SSRF-guarded (localhost, link-local and private ranges refused) | `contract_organisations.test.ts`; `launch-audit.mjs` probe `ssrf.webhook-endpoint` |
| **Every provider callback is refused unless it can be verified** — Stripe, Paystack, Flutterwave, BTCPay by signature; M-Pesa, which signs nothing, by a secret carried in the callback URL | `security_review.test.ts`, `contract_bitcoin.test.ts` |
| **USSD and inbound SMS refuse all traffic until a shared secret is configured** | `channels.test.ts`; reported by the `security.channel_secrets` detector |
| **The transaction PIN locks for 15 minutes after 5 wrong attempts, in the database** | `security_review.test.ts` |
| **The two-factor code locks after 6 wrong attempts** (completing, enabling and disabling) | `security_review.test.ts` |
| **Sign-in failures are counted against the account, not the spelling of the identifier** | `security_review.test.ts`, `security_hardening.test.ts` |
| **The client address comes from the trusted hop count, never from the caller's `X-Forwarded-For`** | `security_review.test.ts` |
| **A publishable or restricted API key cannot reach a route that declares no scope** | `security_review.test.ts` |
| **`requireMfaToken` accepts only the two-factor partial token**, and honours sign-out and account status | `security_review.test.ts` |
| **`requirePermission` asserts the administrator role** rather than relying on where it is mounted | `security_review.test.ts` |
| JWT is signed and verified as HS256 only | `security_review.test.ts` |
| Request bodies are 256 KB on the unauthenticated surfaces, 1 MB for provider callbacks, 12 MB where documents are submitted | `security_review.test.ts` |
| `updateUser` writes only real `users` columns | `security_review.test.ts` |

Checkout framing deserves a note, because it is the one invariant whose guard is not obvious. In production that
page is static files served by the web image behind a proxy, so the API never touches the response and the API's own
CSP tests cannot see it. `www` proxies to that image in all four deployment shapes — the dedicated Caddyfile, both
shared-host Caddy snippets, and the host-level nginx/apache configs — which is why the rule lives in the image and
is asserted there. Before the fix, `X-Frame-Options: SAMEORIGIN` at the edge meant every cross-origin embed was
refused by the browser before it rendered, and nothing caught it: the SDK's unit tests only exercise the pure URL
and message helpers and never load a page.

## Runtime and dependencies

| Invariant | Guard |
| --- | --- |
| Node floor is a patch version, not just a supported line (22.23.4 / 24.22.1 / 26.12.1); `engines.node` matches the constant; every Dockerfile builds on a supported line | `runtime.test.ts` |
| `scripts/deploy.sh` builds with `--pull`, so an upstream security release reaches production on the next deploy | `runtime.test.ts` |
| zod ≥ 4.6.7, body-parser ≥ 2.4.0, nodemailer ≥ 10.2.1, react-router(-dom) ≥ 7.18.5 — in the lockfile **and** in every manifest that declares it | **`locked.test.ts`** |
| No production dependency with **any** advisory, at any severity | `npm audit --omit=dev --audit-level=high` in CI is the gate; verified clean at every severity on 1 December 2026 |
| The built API survives 34 adversarial probes — IDOR, maker-checker self-approval, double-spend races, idempotency replay, SSRF, path traversal, forged processor callbacks, brute force — and the ledger still reconciles afterwards | **`adversarial` job in CI** — boots the built API on a throwaway database and fails the build on any failed probe; previously run by hand once, against a build that no longer exists |

The build toolchain is a separate question from the production tree, and a weaker one. CI gates on
`--omit=dev`, so a vulnerable test runner or bundler does not fail the build — deliberately, because dev churn
would otherwise block every release. That is a real gap: a compromised build tool is a path into the artifact that
gets deployed. On 1 December 2026 the non-breaking fixes were applied, taking the whole tree from 17 advisories to
3. The three that remain are recorded under what is not verified, below, rather than left for somebody to rediscover.

The dependency floors are not redundant with `npm audit`. The audit gate gives way at `--audit-level=high`, and the
nodemailer advisories are *moderate* — a downgrade into their range would pass CI silently. The declared range is
checked as well as the lockfile, because a lockfile can be regenerated: a fix that holds only until someone runs
`npm install` on a clean checkout is not a fix.

## Product surface

| Invariant | Guard |
| --- | --- |
| 42 features, each tracing to an enforced code path; every module flag covered by some feature | `features.test.ts` |
| Availability is computed from live module state, never asserted in prose | `features.test.ts` — a test forbids the copy from claiming availability at all |
| French is complete for all 42 features, with nothing falling back to English | `features.test.ts` (`missingTranslations`) |
| No dead files, duplicate exports, or unused/unlisted dependencies | `npm run deps:check` (knip) in CI |
| The suite does not rot with the calendar: no test or service window gives a different answer because of today's date | **`npm run test:clock -w @bitripay/api`** with `CLOCK_FORWARD_DAYS` — run it before trusting a green suite after a quiet period |
| Formatting and lint are uniform | `npm run format:check`, `npm run lint` in CI |

## The platform checking itself

| Invariant | Guard |
| --- | --- |
| An issue is closed only by a detector that actually ran; a detector that threw never clears its own findings | **`self_check.test.ts`** — the failure mode this whole design exists to avoid |
| A detector that fails to run is itself a high-severity issue | `self_check.test.ts` — otherwise a control that stopped working presents as a clean platform |
| A check that cannot apply to this deployment is recorded as skipped rather than failed, raises no issue, and still resolves nothing | `self_check.test.ts` — the three source checks cannot run on a deployed build; permanent unclearable findings are how a register stops being read |
| An automatic repair may never touch the ledger, a wallet, a transaction, a user, an API key, a setting, a module flag, an approved claim or brief, the audit log, or the session revocation list | **`self_check.test.ts`** — a fixer is registered against each of those tables in turn and each registration is refused |
| Automatic schema change is limited to `CREATE INDEX IF NOT EXISTS` | `self_check.test.ts` — `DROP`, `DELETE`, `ALTER` and a non-idempotent `CREATE INDEX` are all refused |
| Repair can be switched off without switching detection off | `self_check.test.ts` |
| A repair is `auto_fixed`, never `resolved`, until a later sweep confirms it held | `self_check.test.ts` |
| One fault seen many times is one issue with an occurrence count, and a fault that returns opens a new issue marked as a regression | `self_check.test.ts` |
| A reporting sweep cannot halt the platform as a side effect of recording a ledger finding | `self_check.test.ts` — that decision stays with guardian's hourly job |
| Accepting a fault, or changing the repair policy, needs `security` and PIN step-up and records who did it | `self_check.test.ts` |
| Issue history is append-only | migration 047 plus `self_check.test.ts` |

## Growth and the agents

| Invariant | Guard |
| --- | --- |
| The content agent falls back to its own topic backlog whenever no approved brief resolves — revoked, lapsed, out of market, or the module switched off | **`trend_steering.test.ts`** — each of the four cases asserted separately |
| `effectiveBrief()` never throws; a switched-off growth control cannot take the content schedule down | `trend_intelligence.test.ts`, `trend_steering.test.ts` |
| A brief never consumes a queued backlog topic | `trend_steering.test.ts` |
| Only approved claim strings and prohibitions reach the drafting prompt; the site's own hard rules still apply on top | `trend_steering.test.ts` (`briefInstructions`) |
| A brief cannot add a publishing language the platform has not enabled | `trend_steering.test.ts` |
| One approved brief per market, locale and topic | partial unique index; `trend_intelligence.test.ts` |
| An approval covers the exact payload its approver read, is made by a different administrator, and takes step-up | **`trend_routes.test.ts`** — stale hash, self-approval and missing PIN each refused distinctly |
| A brief's expiry is checked on the read, not by a sweeper | `trend_intelligence.test.ts` (TI-05) |
| An exact source-record replay lands once; a changed payload under the same key is a conflict, never an overwrite | `trend_intelligence.test.ts` (TI-01) |
| One source family contributes once however many records it sends, and alone caps confidence below the brief band | `trend_scoring.test.ts`, `trend_intelligence.test.ts` (TI-04) |
| The scorer reproduces the specification's worked example unrounded (86.25 / 83.5) | `trend_scoring.test.ts` (TI-03) |
| Trend intelligence requests no credential: an unreachable source is recorded unavailable with its reason | `trend_routes.test.ts` (TI-22) |
| The claim registry sits behind `compliance`, not behind content editing | `trend_routes.test.ts` |
| Internal machinery never reaches a public surface: no hub card, no feature page, no article, no sitemap entry, no related link, in either language | **`features.test.ts`** — a sweep over everything marked `internal`, so a future one cannot leak by omission |
| No support-ticket subject, message body, user id or country ever reaches a trend table | **`trend_platform.test.ts`** — greps the stored rows for the fixture's own private strings |
| A capability awaiting an authorisation, or switched off, carries a veto and can never carry a brief | `trend_platform.test.ts` — the rule that keeps a growth tool from marketing what the API would refuse |
| One source family alone never produces a brief, however steep the rise | `trend_platform.test.ts`, `trend_scoring.test.ts` |
| The collector invents no baseline for days the platform was not counting, and never reads the day in progress | `trend_platform.test.ts` |
| Re-running the daily collection lands nothing twice | `trend_platform.test.ts` |
| Every support category and event type the collector maps resolves to a real, public feature, a category the support form offers and an event the platform emits | `trend_platform.test.ts` — a mistyped key would otherwise attribute real interest to nothing, silently |
| Observations are swept after 400 days; frozen snapshots, briefs and claims never are | `trend_platform.test.ts` — the audit trail that answers "why did it write that" must outlive the counts behind it |
| The daily collector seeks its date window instead of scanning `domain_events`, `support_tickets` or `ti_observations` | `trend_platform.test.ts` — asserts the query plan, because a missing index fails nothing and just gets slower every month |
| The automatic pass never resurrects a claim an administrator retired, and says why a topic in the brief band was not drafted | `trend_platform.test.ts` — a scheduled job must not quietly undo a human decision, nor decline silently |
| Every agent that writes public copy inherits the same claim boundary, not only the article writer | `trend_steering.test.ts`, `trend_platform.test.ts` (`claimBoundary`) |
| Changing a claim's text adds a revision; an approval keeps meaning what its approver read | `trend_intelligence.test.ts` |

## Calendar drift

This platform has produced the same defect four times, and all four passed CI the day they were written:

1. The open-banking income confidence moved between medium and high depending on the day of the month, because the
   statement generator used a rolling 180-day window that contained five or six salary dates.
2. The CSV fixture in the same suite was written with absolute months and slid out of the six-month window as the
   calendar advanced — four detected salary months instead of five, two weeks after the suite was last green.
3. `verifyIncome` kept a rolling **190-day** window after the generator was anchored, so the two disagreed and
   `monthsCovered` reported 6 on most days and 7 on others. A `reviewDate` of `2027-01-31` in the SLA suite reported
   itself overdue once that date passed.

4. The switch aggregation-fee suite derived "last month" with `setMonth(getMonth() - 1)`, which keeps the day of
   the month. On the 31st that overflows a 30-day month and lands back in the current one, so the test asked the
   platform to invoice an open period and the platform correctly refused. It failed on 31 December 2026 having been
   green on 12 December, with nothing in between touching fees — five or six days a year where a correct platform
   looked broken. Fixed by building the period from the first of the month.

The first three are service defects; the fourth is a test defect, and it is in this list because it is the same
mistake in a different file — an answer that depends on where in the month "now" falls. The rule that comes out of
it: anchor a window to a calendar boundary, never to a count of days; when you need a neighbouring month, construct
it from the first of that month rather than by shifting the current day; and write fixtures relative to the current
date unless the test needs a date to be in the past.

`npm run test:clock -w @bitripay/api` runs the whole suite with `Date` shifted forward by `CLOCK_FORWARD_DAYS`, so a
fixture or window that will break in six months breaks now instead. The suite was verified at +0, +14, +45, +75,
+100, +140, +200, +260, +330 and +400 days. It is not in CI, because it doubles the run time for a class of defect
that appears monthly rather than per commit; run it after a quiet period, or when touching anything that reads a
date.

## Not locked, because it is not verified

These are recorded so the gap is visible rather than assumed closed. Detail and owners are in
`launch-audit/human-actions.md`.

- Load, stress and soak behaviour, failure injection, alert delivery, the backup restore drill and the
  deploy-and-rollback drill: all need a reachable environment this session has never had.
- The novice value test — a first-time user reaching the core promise unaided on a phone — is **not tested**.
- Real payment-provider webhook signatures, idempotency and pending-state behaviour: sandbox credentials needed.
- Accessibility (WCAG 2.2 AA) and the cross-browser/device matrix.
- Both administrator accounts still have no second factor; one has no PIN. The self-check register now reports this
  continuously as two high-severity issues rather than leaving it in a document, but it still needs a person: nothing
  in the code can enrol somebody's second factor.
- **The December 2026 security review was a code review, not a penetration test.** It read the authorisation,
  credential, callback and configuration paths and fixed what it found (see `launch-audit/defects.md`, LA-014 to
  LA-022), each fix tested by performing the attack it prevents. What it did not do: run against a live deployment,
  fuzz anything, test the mobile apps' own storage and pinning, or review the front-end bundles for secrets. A clean
  review is evidence of care, not of absence — the same files had been read before and these findings were still
  there.
- **Replay of a two-factor code inside its own window is still possible.** A code stays valid for its 30-second step
  plus one either side, and nothing records which codes have been used, so a code observed in transit can be
  presented again within about 90 seconds. Counting wrong answers does not address this; a used-code register would.
- **The rate limiters remain in process memory.** They are now keyed on an address the caller cannot choose and the
  key map has a ceiling, but a second instance doubles every allowance. The credential lockouts are in the database
  and so do not share this limitation — which is the reason they were put there.
- **No part of this platform is penetration-tested by a person.** The self-check detectors are the subset that is
  safe to run against a live platform — configuration and code shape, read-only. The 34 adversarial traffic probes
  register accounts and move test money, so they belong against a scratch database. Neither replaces an external
  test against a reachable environment, which remains blocked on H-1.
- **Three advisories remain in the build toolchain, all requiring a major upgrade of the test runner.**
  `tinypool` prototype pollution leading to remote code execution, `@vitest/mocker` path traversal, and the
  `vitest` entry that carries both. The only fix npm offers is `vitest@5`, a major jump from 3.2.7 across 75 test
  files — a migration, not a patch, and not something to attempt in the same change as a security fix. The
  practical exposure is narrow: exploiting any of the three needs control of the test configuration or fixtures on
  the machine running the suite, and anybody who has that already has code execution in CI. It is recorded here
  because "low exposure" is a judgement somebody should be able to disagree with, not a reason to stop mentioning it.
- **No standing test applies migrations to a populated database.** Every suite builds from `:memory:`, so a
  migration that breaks only on existing data — a `NOT NULL` column with no default, a unique index that existing
  rows violate — passes CI and fails on the VPS. Migration 046 was checked by hand against a populated
  previous-release database (applied in 2 ms, idempotent, integrity `ok`, no rows lost); the class is not covered.
- The trend-intelligence scorer is deterministic and tested but **not calibrated**: §11 stage 2 of its specification
  asks for ≥80 % actionable precision replayed against hand-labelled historical periods, and no observation has been
  ingested on production. The module ships off, and should stay off until that replay exists.

A reminder that applies to the whole file: these guards prove the platform still behaves as it did when it was
verified. They do not prove it is safe to launch. The verdict in `launch-audit/` is unchanged.
