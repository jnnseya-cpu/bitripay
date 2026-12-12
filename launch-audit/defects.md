# Defects — cycle 1

## LA-001 · Module switch "KYC verification" was enforced in the interface only

- **Severity** P2 (high) · **Blocker** No · **Area** authorisation / regulatory control surface · **Status** FIXED, retested
- **Preconditions** Administrator switches *KYC verification* off in Console → Modules.
- **Steps** `GET /api/kyc` and `POST /api/kyc` with any authenticated user token.
- **Expected** `422 module_disabled` — the route family is off.
- **Actual (before)** `200` / submission accepted. The flag was read in exactly one place,
  `frontend/web/src/pages/Settings.tsx:21`, which hid a settings tab. Lite, the phone app and any direct API
  caller were unaffected.
- **Root cause** `app.use('/api/kyc', kycRouter)` was the only mount in that block without `requireModule(...)`.
  Every sibling line (`transfers`, `qrPayments`, `savings`, `creditScore`, `openBanking`, `restrictedWallets`)
  has one, so this was an omission, not a design decision.
- **Impact** A control in a regulated console reported a state it did not enforce. An administrator switching KYC
  off — because a provider is down, or a programme is not live — would believe submissions had stopped while they
  continued. Not an exploitable bypass: tier limits still applied, so no user gained anything. The harm is a false
  belief about control state.
- **Fix** `app.use('/api/kyc', requireModule('kyc'), kycRouter)`.
- **Regression test** `module_switches.test.ts` — "refuses the KYC route family when KYC verification is switched off".
- **Residual risk** None known.

## LA-002 · Module switch "Referral system" was enforced nowhere

- **Severity** P3 (medium) · **Blocker** No · **Area** treasury / growth controls · **Status** FIXED, retested
- **Steps** Switch *Referral system* off; register a user carrying a referral code; complete a first deposit.
- **Expected** No attribution, no reward paid.
- **Actual (before)** Rewards paid from the treasury as normal. `modules.referrals` was read in **no** file.
- **Root cause** The flag was added to `ModuleFlags`, `DEFAULT_MODULES` and the console's switch list without a
  reader. Attribution happens inside registration and payout inside deposit completion, so there was no referral
  endpoint for route middleware to guard and the gap was invisible to a route-level audit.
- **Impact** Money left the treasury on a programme an administrator believed was stopped.
- **Fix** `referralsOn()` guard in `services/referrals.ts` at all three entry points (`payRewards`,
  `onUserRegistered`, `onDepositCompleted`), plus `enabled` on `referralStats` so no interface keeps offering a
  share link that would attribute nobody. Past earnings stay readable — they were earned.
- **Regression test** `module_switches.test.ts` — "stops attributing and paying referral rewards…".
- **Residual risk** None known.

## LA-003 · Pattern sweep made permanent

Not a defect — the control that stops LA-001 and LA-002 recurring. `module_switches.test.ts` walks the whole
server source and fails if any flag in `DEFAULT_MODULES` has no reader. Adding a switch to the console without
enforcing it is now a failing test.

## LA-004 · Eight tests reported a failure that was not in the code

- **Severity** P4 (low, test harness) · **Blocker** No · **Area** test infrastructure · **Status** FIXED, retested
- **Steps** `npx vitest run src/tests/trend_intelligence.test.ts`.
- **Expected** The suite exercises services directly and passes.
- **Actual (before)** Eight failures, all `TypeError: Cannot set properties of undefined (setting 'res')` from
  `express/lib/application.js:165`.
- **Root cause** `beforeEach(() => setupApp())` — the arrow returns `setupApp()`'s value, which is an Express app,
  and an Express app is a function. A function returned from a vitest hook is its **teardown**, so vitest invoked
  the app as `app(undefined, undefined)` after every test in those two suites. The third suite passed only because
  its hook has statements after the call and so returns `undefined`.
- **Impact** None on the product. It is listed because the failure pointed at Express and at the services under
  test, and chasing it there would have wasted a cycle or, worse, produced a "fix" to working code.
- **Fix** The hooks return nothing.
- **Regression test** A sweep confirmed no other test file in the repository returns a value from a hook.
- **Residual risk** None known.

## LA-005 · A console column that silently read nothing

- **Severity** P3 (medium) · **Blocker** No · **Area** trend-intelligence console · **Status** FIXED, retested
- **Steps** Open Trend intelligence → Opportunities with a scored topic present.
- **Expected** The Market column shows the topic's market.
- **Actual (before)** An em dash on every row. Nothing threw; the page rendered; only somebody who knew the value
  should be there could tell.
- **Root cause** `listOpportunities` joined `ti_topics` for its label but selected no market, and
  `ti_opportunities` has no market column of its own.
- **Impact** Market is part of the topic key in this module and is never inferred, so a console that cannot show
  it undercuts the one thing the design is careful about.
- **Fix** Select `t.market` and `t.locale` in the join.
- **Regression test** `trend_routes.test.ts` — "returns every field the console page renders" asserts every field
  of all four lists, and that the three JSON columns the page parses are really JSON text. Confirmed end to end
  against the compiled build and a live database.
- **Residual risk** None known.

## LA-006 · Raw floats in the console

- **Severity** P4 (low, presentation) · **Blocker** No · **Area** trend-intelligence console · **Status** FIXED
- **Actual (before)** Confidence displayed as `91.0833296875`, which told a reader nothing and squeezed the header
  row into "MARKE / T" and "DEMAN / D".
- **Root cause** The scorer deliberately does not round before deciding a band — that is why the specification's
  worked example reproduces exactly — and the console printed the value it was given.
- **Fix** One decimal in the console, exact value on the cell; headers keep their words together via a new opt-in
  class, since `.table-wrap` already scrolls. Nothing server-side changed.
- **Residual risk** None. Long topics still break mid-word in narrow cells on a phone; that is
  `overflow-wrap: anywhere`, which is platform-wide and is what stops brief ids overflowing on this same page.

## LA-007 · A console switch with no feature behind it

- **Severity** P3 (medium) · **Blocker** No · **Area** product surface · **Status** FIXED, retested
- **Actual (before)** `features.test.ts` failed: `modules with no feature: trendIntelligence`.
- **Root cause** A new module flag was added without a catalogue entry tracing it to an enforced code path.
- **Impact** None reached a user — the guard caught it before the suite went green. It is recorded because the
  tempting fix was to exempt the flag, which would have weakened the invariant that caught LA-001 and LA-002.
- **Fix** The feature was written instead: feature 42, English and French, openly not a customer product and
  explicit that it ships off.
- **Regression test** The existing `features.test.ts` coverage test, unchanged.
- **Residual risk** None known.

## LA-008 · The collector invented a baseline of zero

- **Severity** P2 (high, correctness of a signal) · **Blocker** No · **Area** trend intelligence · **Status** FIXED, retested
- **Steps** Switch trend intelligence on for a platform that has never recorded a support ticket or a domain event, and run the daily cycle.
- **Expected** No observation for a period the platform was not counting.
- **Actual (before)** Forty-five days of zeros per mapped feature, for every signal with no history.
- **Root cause** `completedDays(null, days)` returned the whole window when there was no first row. The page-view
  path had the guard; the ticket and event paths did not.
- **Impact** Every mapped feature got a flat zero baseline, so the first real ticket or event would read as an
  enormous spike against it. The module's whole claim is that it refuses to assert what it cannot support, and this
  manufactured exactly the kind of confident number it exists to avoid.
- **Fix** No row means no history; those days are skipped entirely.
- **Regression test** `trend_platform.test.ts` — "invents no baseline for days the platform was not counting".
- **Residual risk** None known.

## LA-009 · A scheduled pass overruled an administrator

- **Severity** P2 (high) · **Blocker** No · **Area** trend intelligence / claims · **Status** FIXED, retested
- **Steps** Register the catalogue claims, close one claim's validity window by hand (the sentence stopped being
  true), wait for the next daily cycle.
- **Expected** The claim stays retired, and any brief citing it is refused.
- **Actual (before)** `claimsForFeature` re-registered every proof line each pass, and `upsertClaim` treats a
  changed validity window as a new revision — so the retired claim came back the next morning as a fresh, open
  revision, and the brief citing it was approved.
- **Impact** The automatic loop silently reversed a human decision about **what the platform is allowed to claim**,
  which is the one thing in this module that is supposed to be a person's to decide.
- **Fix** A revision is created only when the catalogue *text* differs. An existing revision with the same words is
  reused whatever its window, so a retired claim stays retired, is still cited, and `proposeBrief` refuses by name.
- **Regression test** `trend_platform.test.ts` — "says why a topic in the brief band was not drafted…".
- **Residual risk** None known. Found only because the test for LA-010 could not be made to fail.

## LA-010 · Briefs were declined in silence

- **Severity** P3 (medium, observability) · **Blocker** No · **Area** trend intelligence · **Status** FIXED, retested
- **Actual (before)** `autoProposeBriefs` swallowed every refusal into a counter. A veto is on the snapshot, but a
  lapsed claim or a band that moved is not, so an administrator saw "nothing drafted" and no reason.
- **Impact** None directly; but a module that insists on saying why it scored something and then declines to act
  without explanation has given up the property it is built on.
- **Fix** Refusals carry the topic and the reason, through the cycle result and into the daily log. A topic skipped
  because it already has a live brief is not a refusal — that is the one-brief-per-topic rule working.
- **Regression test** `trend_platform.test.ts`, same case as LA-009.
- **Residual risk** None known.

## LA-011 · The daily collector scanned the platform's busiest table

- **Severity** P3 (medium, performance) · **Blocker** No · **Area** trend intelligence · **Status** FIXED, retested
- **Steps** `EXPLAIN QUERY PLAN` on the collector's three aggregate queries.
- **Actual (before)** `SCAN domain_events` (covering index, but the whole history) and `SCAN support_tickets` (no
  index at all). The retention sweep deleted by an unindexed column.
- **Root cause** `domain_events` was indexed `(type, occurred_at)`, which cannot seek a range on `occurred_at`
  alone. `support_tickets` had no date index.
- **Impact** The morning cycle read every event the platform had ever emitted, getting slower every month. It
  returned the right answer throughout, so there was no symptom to notice.
- **Fix** Migration `046_trend_signal_indexes.sql`, grouping column second so each index covers its query. All
  three plans are now `SEARCH … USING COVERING INDEX`.
- **Regression test** `trend_platform.test.ts` — asserts the query plan, not a timing.
- **Residual risk** None known. Cycle cost measured at 282 ms cold / 126 ms warm against a year of synthetic data
  (49,200 page-view rows, 200,000 events, 8,000 tickets) on an in-memory database — a scale check, not a VPS
  prediction.

## LA-012 · The website's image compiled a database driver it never uses

- **Severity** P2 (high, build integrity) · **Blocker** Yes, while red · **Area** container images / CI · **Status** FIXED, not yet confirmed in CI
- **Steps** Push any commit; watch the `docker (frontend/web/Dockerfile, web)` job.
- **Expected** The website is a static bundle; its image needs React, Vite and the shared packages.
- **Actual (before)** `npm install --workspaces --include-workspace-root` installed *every* workspace, so the
  website's image installed the API's `better-sqlite3`. That module downloads a prebuilt binary and, when the
  download fails, compiles from source with `node-gyp`. `node:22-alpine` carries no Python, so the fallback failed
  and took the whole image with it: `Could not find any Python installation to use`.
- **Root cause** Two independent faults, and the first is the one that matters. (1) Three images installed all eight
  workspaces regardless of what each builds, so a failure in any workspace's dependencies could break any image.
  (2) The one image that genuinely needs the native module had no toolchain for its documented fallback path.
- **Timeline** Green at 08:33 on 2026-12-01, red at 08:47. The commit between them changed only the dev toolchain
  (`typescript-eslint`, `vite`, `concurrently` and five transitive packages); a full lockfile diff shows
  `better-sqlite3`, `prebuild-install`, `node-abi`, `detect-libc`, `tar-fs` and `bindings` all unchanged. The
  `docker` job sets no `cache-from`/`cache-to`, so buildx has no cross-run cache and every run builds from scratch
  — a stale cached layer cannot explain it either. What is left is a transient failure fetching the prebuilt
  binary, in a build step that had no business running at all.
- **Impact** A red build. While it was red the `adversarial` probe job and the `npm audit` gate stopped vouching for
  anything that followed, which is the real cost: the controls added this week only protect commits that run them.
- **Fix** The two consoles install only the workspaces they build (`shared/*` plus their own), so neither touches a
  native module again. The API image keeps every workspace — see LA-013 for why it must — and gains
  `apk add --no-cache python3 make g++` in its build stage so the fallback works rather than failing. That stage is
  discarded at the second `FROM`, so none of it reaches the published image.
- **Also fixed here** The API's runtime stage copies `node_modules` wholesale, so TypeScript, vitest, eslint,
  prettier, knip, playwright-core, tsx and Vite were all shipping to production. A second
  `npm install --omit=dev --workspaces --include-workspace-root` after the build drops them before the copy.
- **Verification** Docker is not available in this container, so each image's `RUN` sequence was replayed directly
  against the real manifests and sources: website 263 packages and a built `dist` with no `better-sqlite3` in the
  tree; console 242 packages, same; API installed, built, pruned to production, and then booted on
  `NODE_ENV=production` and served `/api/health` with the native binary and every runtime dependency intact. The
  one line that could not be exercised here is `apk add` itself, which needs an Alpine image — CI proves that.
- **Residual risk** The images still run `npm install` rather than `npm ci`, so they resolve dependencies afresh
  instead of installing the audited lockfile. Nothing in this change alters that, and it is the remaining reason a
  build can differ from what `verify` checked. `react`, `react-dom` and `react-router-dom` also stay in the API's
  production tree: they belong to the consoles' workspaces, which the root manifest declares, so npm never treats
  them as removable. They are inert — nothing in the API requires them — but they are present.

## LA-013 · A shared package compiles React without declaring the types it needs

- **Severity** P3 (medium, latent) · **Blocker** No · **Area** shared packages · **Status** OPEN, documented
- **Steps** Install the workspaces an API-only build needs (`shared/*` plus `backend/api`) and run
  `npm run build:shared`.
- **Expected** The shared packages build from their own declared dependencies.
- **Actual** `@bitripay/charts` fails: `src/react.tsx(68,26): error TS7026: JSX element implicitly has type 'any'
  because no interface 'JSX.IntrinsicElements' exists` — twenty-odd times.
- **Root cause** `shared/charts/package.json` declares `react` as a peer dependency and has no `devDependencies` at
  all, so the `@types/react` it compiles against arrives only by hoisting from `frontend/web` and `frontend/admin`.
  Any install that leaves the consoles out cannot build it.
- **Impact** None today: every build in the repository installs the consoles too. It is recorded because it was
  found while narrowing the API image's install in LA-012, and it is the reason that narrowing was reverted — the
  API image installs all eight workspaces to get a type package that one of its own dependencies should declare.
- **Proposed fix** Add `@types/react` to `shared/charts` as a devDependency, matching the version the consoles
  declare. Not done here: it changes `package.json` and the lockfile, which is wider than the red build needed, and
  a lockfile change is what preceded LA-012.
- **Residual risk** Until it is declared, the API image carries the two consoles' build toolchains through its build
  stage. The `--omit=dev` pass keeps them out of the published image.

# Defects — security review, December 2026

A read of the authorisation, credential, callback and configuration paths. Every fix below is tested by performing
the attack it prevents; `backend/api/src/tests/security_review.test.ts` holds those tests, and three of them were
confirmed to fail when their fix was temporarily reverted.

The first entry is the one that mattered. The others are mostly its ingredients.

## LA-014 · Any wallet could be drained knowing only a phone number

- **Severity** P1 (critical) · **Blocker** Yes · **Area** feature-phone channels / transaction PIN · **Status** FIXED, retested
- **Preconditions** None. A default installation, reachable over the network.
- **Steps**
  1. `POST /api/ussd` with `{sessionId, phoneNumber: <victim>, text: ''}`. No credential of any kind.
  2. Walk the menu to *Send money* or *Balance*. The menu asks for the account's transaction PIN.
  3. Submit PINs. Four digits is ten thousand possibilities.
  4. Vary `X-Forwarded-For` between attempts.
- **Actual (before)** Each step worked. The wallet emptied.
- **Root cause** Three separate faults that only matter together, which is why each had survived its own review.
  1. `checkSecret` in `routes/channels.ts` began `if (!secret) return` — an unset shared secret meant *do not
     check*. `DEFAULT_CHANNELS` ships `ussd.enabled: true` with `secret: ''`, so this was not a misconfiguration to
     reach: it was the state of every fresh install.
  2. The caller names the MSISDN the session belongs to. That is correct for an aggregator, whose traffic has been
     authenticated by the secret above, and it is identity-by-assertion without it.
  3. `assertPin` counted nothing. Not a failed-attempt counter, not a lockout, nothing — the only throttle in front
     of it was per-address, and (see LA-016) the address came from a header the caller writes.
- **Impact** Theft of customer funds at scale, from an unauthenticated endpoint, needing only a phone number —
  which merchants print on receipts. No account on the platform was required. The audit trail would show the
  victim's own PIN authorising each transfer.
- **Fix** All three, because any one of them left the chain intact:
  - `checkSecret` refuses the request when no secret is configured, and compares in constant time. USSD and inbound
    SMS now answer nothing until an operator sets a secret and gives it to the aggregator.
  - `assertPin` is counted in the new `auth_attempts` table: five wrong PINs lock the PIN for fifteen minutes, the
    lock holds even against the correct PIN, a correct PIN clears the count, and the account holder is notified. At
    five attempts per fifteen minutes a four-digit PIN takes over a year to walk.
  - The client address is resolved through the trusted-hop count (LA-016).
- **Regression test** `security_review.test.ts` — the PIN lockout, including over HTTP on `/api/transfers`;
  `channels.test.ts` — the channel refuses without the secret, with the wrong secret, and outright when none is
  configured.
- **Operator action required** USSD and SMS refuse all traffic until a secret is set, in Console › Channels or with
  `npm run channel-secrets` on the host, which generates one per channel and prints it once (see `docs/PLATFORM.md`).
  The new `security.channel_secrets` self-check detector reports this as high severity on every sweep, so the
  console shows it rather than a customer discovering it.
- **Residual risk** A four-digit PIN is still a four-digit PIN. The lockout makes guessing impractical; it does not
  make the PIN strong. Six digits, or a passkey step-up, would.

## LA-015 · Forged provider callbacks credited real money

- **Severity** P1 (critical) · **Blocker** Yes · **Area** payment gateways · **Status** FIXED, retested
- **Steps** `POST /api/webhooks/mpesa` with `{"Body":{"stkCallback":{"CheckoutRequestID":"<a pending ref>","ResultCode":0}}}`.
- **Actual (before)** The payment was treated as paid and the funds credited. M-Pesa's parser took no credentials
  at all and verified nothing, ever.
- **Root cause** One shape repeated across four adapters: the signature check was conditional on the secret being
  configured, so an unconfigured secret disabled the check instead of refusing the callback. Stripe went further
  and explicitly fell back to `event = req.body`. Paystack and Flutterwave compared their signatures with `!==`.
  M-Pesa had no check to disable. Only BTCPay failed closed.
- **Impact** Anyone who could name a pending payment reference could have it settled. Combined with a sandbox
  gateway that enabled itself whenever `NODE_ENV` was not `production` (LA-017), a mis-deployed server would also
  accept payments that never happened.
- **Fix** Every adapter refuses what it cannot verify. Stripe, Paystack and Flutterwave require their secret and
  compare in constant time; the checks run before the API client is built, so the refusal names the real reason.
  M-Pesa, whose callbacks cannot be signed, gained a `callbackSecret` credential field which is appended to the
  `CallBackURL` registered with the STK push and required on the way in.
- **Regression test** `security_review.test.ts` — each adapter refused without its secret, M-Pesa also with the
  wrong one and accepted with the right one, and the credential field asserted to exist so an administrator can
  actually set it.
- **Considered and rejected** Refusing callbacks for a *disabled* gateway. It was implemented, then reverted: a
  gateway is switched off while payments are still in flight, and dropping their settlement callbacks loses real
  money to prevent nothing the signature check does not already prevent. The signature is the security boundary;
  enablement is an operational switch.
- **Residual risk** Real provider signatures are still untested against real providers (sandbox credentials
  needed). M-Pesa's secret travels in a URL, so it will appear in the provider's logs; it authenticates the caller
  and nothing more, and rotating it is a credential edit.

## LA-016 · Every per-address rate limit could be stepped around with a header

- **Severity** P2 (high) · **Blocker** No · **Area** rate limiting / API keys · **Status** FIXED, retested
- **Actual (before)** `getClientIp` returned `X-Forwarded-For[0]` verbatim, and `app.set('trust proxy', true)`
  trusted every hop. That entry is written by the caller. Varying it gave a fresh allowance on sign-in, one-time
  codes, the PIN and every other address-keyed limiter, and satisfied an API key's IP allowlist by naming an
  address on it.
- **Fix** `trust proxy` is the configured hop count (`TRUSTED_PROXY_HOPS`, default 1 — Caddy in front of the
  container), `getClientIp` returns `req.ip`, and the API-key allowlist uses the same resolution. The limiter's key
  map also gained a ceiling: its sweep only dropped keys that had gone quiet, so a flood of fresh keys grew it
  without bound and made every later request walk all of it.
- **Regression test** `security_review.test.ts`.
- **Residual risk** The limiters are still process-local, so a second instance doubles every allowance. The
  credential lockouts of LA-014 are in the database for exactly this reason.

## LA-017 · Dev-only relaxations switched themselves back on when NODE_ENV was missing

- **Severity** P1 (critical) · **Blocker** Yes · **Area** configuration · **Status** FIXED, retested
- **Root cause** `assertProductionSecrets` refused the built-in `dev-jwt-secret-change-me`, `dev-app-secret-change-me`
  and `Admin123!` — but only when `config.isProduction`. With `NODE_ENV` unset it warned to the log and started.
  The same flag gated three other relaxations: `issueOtp` returned the one-time code in its own response, the SSRF
  guard on webhook targets stood down, and the sandbox gateway (whose payments always succeed) enabled itself.
- **Impact** A deployment that lost one environment variable ran on a signing key published in this repository —
  so anyone could mint an administrator token — with card PANs and gateway credentials encrypted under a published
  key, a known admin password, and every OTP handed to whoever asked for it. It would look healthy.
- **Fix** A second trigger that does not depend on being told: `config.publiclyServed` is true when any configured
  origin is https and not loopback or `.local`. The boot check refuses either way, and `treatAsProduction` and
  `exposeOneTimeCodes` (getters, so tests that set `isProduction` at runtime still work) gate the other three.
- **Regression test** `hardening.test.ts` for the boot refusal, `security_review.test.ts` for the withheld code.
- **Residual risk** The heuristic reads configured origins, not reality. A public deployment configured only with
  `http://` origins is not detected; it would also not have TLS, which `goLive` already refuses.

## LA-018 · A public API key read the merchant's balances and transaction history

- **Severity** P2 (high) · **Blocker** No · **Area** API keys · **Status** FIXED, retested
- **Steps** Mint a publishable key (`pk_…`), then `GET /api/v1/me` and `GET /api/v1/transactions` with it.
- **Actual (before)** Both returned. So did `POST /api/v1/payment-requests`, in the merchant's name.
- **Root cause** A publishable key exists to be shipped inside a web page — anyone who views source has it — and
  it is issued with the single scope `payment_intents:read`. But `requireScope` only bounds a key where a route
  declares a scope, and the merchant v1 router declares none: the key simply became `req.user`. `requireOrgPermission`
  also returns early for every API-key caller, so nothing else stood in the way.
- **Fix** `requireTrustedKey` refuses any key that does not hold `*` on that router, so an unscoped route is no
  longer an unbounded one. `switchRouter.post('/consents')`, the only other unscoped write found on the partner
  surface, now declares `payments:create`.
- **Regression test** `security_review.test.ts`, which also asserts a secret key keeps its access on the same routes.
- **Residual risk** The guard is per-surface, not structural: a new router with no scopes would repeat the mistake.
  A default-deny that cannot be forgotten would need the scope declared where the route is mounted.

## LA-019 · The second factor could be brute-forced

- **Severity** P2 (high) · **Blocker** No · **Area** two-factor authentication · **Status** FIXED, retested
- **Actual (before)** `completeTwoFactor` counted nothing. The partial token issued after the password step lives
  ten minutes, and three codes out of a million are valid at any instant, so an attacker holding a stolen password
  had a better-than-even chance of getting in within one token's lifetime at machine speed.
- **Fix** Six wrong codes lock the second factor for fifteen minutes, counted in `auth_attempts`. Enabling and
  disabling 2FA are code checks too and are counted the same way — disabling it is as sensitive as getting past it.
  `verifyTotp` also compares in constant time now.
- **Regression test** `security_review.test.ts`.
- **Residual risk** Replay inside the code's own window is still possible: nothing records which codes have been
  used, so a code observed in transit can be presented again for about 90 seconds. Recorded in `docs/LOCKED.md`.

## LA-020 · The sign-in throttle could be flushed, and counted the same account twice

- **Severity** P3 (medium) · **Blocker** No · **Area** sign-in · **Status** FIXED, retested
- **Actual (before)** The throttle was a process-local map that ran `LOGIN_FAILURES.clear()` once it held 50,000
  keys — fifty thousand failed sign-ins against invented identifiers cleared the count standing against the one
  account being attacked. It was also keyed on the identifier as typed, so an account reachable by both its email
  address and its phone number had two allowances of ten.
- **Fix** Counted in `auth_attempts` against the resolved account id, inside `services/auth.login`.
- **Regression test** `security_review.test.ts` (alternating identifiers for one account), and the existing
  `security_hardening.test.ts` case still proves address-independence.

## LA-021 · `requireMfaToken` accepted any valid token

- **Severity** P3 (medium) · **Blocker** No · **Area** two-factor authentication · **Status** FIXED, retested
- **Actual (before)** The guard on `POST /api/auth/2fa/verify` resolved any signed token — a full session included —
  and checked neither sign-out, nor suspension, nor closure, nor password-change invalidation.
- **Fix** Only `mfa === true` passes, and the revocation, status and `sessions_invalidated_at` checks that
  `resolveBearer` performs are applied here too.
- **Regression test** `security_review.test.ts`.

## LA-022 · Hardening with no known exploit

- **Severity** P4 (low) · **Area** several · **Status** FIXED
- `requirePermission` passed for any account whose permissions list is empty, because an empty list means super
  administrator. Every use is behind `requireAdmin`, so it was not reachable — but it is one careless mount from an
  open door, so the role is now asserted in the check itself.
- `jwt.verify` was called with no `algorithms`, letting the token name the algorithm used to check it. Not
  exploitable with a symmetric secret an attacker does not hold; pinned to HS256 regardless, since it is the shape
  behind every algorithm-confusion bug.
- `express.json({ limit: '12mb' })` applied to every endpoint. JSON parsing is synchronous, so a handful of
  concurrent 12 MB bodies at sign-in costs the process its event loop with no account and no rate limit involved.
  Now 256 KB on the unauthenticated surfaces, 1 MB for provider callbacks, 12 MB only where documents are
  submitted — all of which are behind a session.
- `updateUser` interpolated its column names. Every caller passes keys written in the source, so nothing reached it
  from a request body; it is one `updateUser(id, req.body)` from being an injection point, and now validates
  against the real column list.
- `manualMomo` compared its shared secret with `!==`. Constant-time now, like the others.

## What this review looked at and found nothing wrong with

Recorded so the next reader knows where not to start. SQL construction (every interpolation is an internal
constant, column name or placeholder count — the one exception is LA-022's `updateUser`); the one-time code
implementation (hashed, five attempts per code, three codes a minute per target, invalidated on reissue); the
server-rendered Lite and marketing pages (consistent HTML escaping, and the Markdown renderer escapes before
rendering and rejects `javascript:` targets); the event log's hash chain; the admin router's guard ordering; and
the step-up token (five-minute expiry, bound to the account).

Not looked at, and therefore not cleared: the two Expo applications, the front-end bundles, and anything that
needs a running deployment.
