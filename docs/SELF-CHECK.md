# Self-check: automated issue detection and bounded repair

**What this is:** the platform looking at itself every six hours, recording what it finds in a register nobody can
quietly edit, repairing a narrow class of housekeeping faults on its own, and leaving everything else where a person
will see it.

**What this is not:** a system that fixes bugs. It cannot read your code, reason about your logic or write a patch.
"Automated bug fixing" in that sense does not exist, and a document claiming otherwise would be the first defect.
What it does is narrower and real: it finds specific faults it has been taught to look for, proves each one with
evidence, repairs the few that are safe to repair mechanically, and refuses to touch anything else.

---

## 1. On "impenetrable"

This section exists because the work was asked for as *hacker-proof, impenetrable regardless*, and the honest answer
has to come before the feature list.

**No system is impenetrable, and this one is not.** Nobody can build that, and certifying a payment platform as
unhackable would be exactly the false security claim this project's own rules forbid. Any document, vendor or
assistant telling you otherwise is selling something.

What is achievable, and what has been built:

| | |
| --- | --- |
| **Make an attacker's job expensive at every layer** | Not one wall but many, so a single mistake is not a breach |
| **Prove each defence actually bites** | Every control below has a test that breaks it on purpose and watches the guard fail |
| **Make the platform attack itself continuously** | A control that silently stops working surfaces in hours, not after a breach |
| **Make a regression visible rather than quiet** | A check that stops running is itself a high-severity issue |

The last one is the part most "hardening" work skips. The dangerous failure is not the control you never built; it
is the control you did build, that stopped working, while the dashboard stayed green.

---

## 2. What it checks

Each detector exists because the fault it looks for has actually happened in this repository, or because it would be
invisible until it cost money.

| Check | Severity | Looks for | Repairs itself? |
| --- | --- | --- | --- |
| `ledger.guardian` | critical | Unbalanced postings, wallet balances that disagree with their lines, a captured intent with no posting, an AMBIGUOUS outcome credited | **No** — money is not a housekeeping matter |
| `security.secrets` | critical | Signing secrets or the administrator password left at development values | **No** |
| `security.sql_interpolation` | critical | SQL that interpolates a value instead of binding it | **No** |
| `security.admin_mfa` | high | An administrator who can sign in with a password alone, or who has no PIN and so cannot complete a step-up | **No** — only the account holder can enrol |
| `modules.unenforced` | high | A console switch with no server-side reader | **No** |
| `routes.unguarded` | high | An `/api` route mounted with no authentication guard and not on the reviewed public list | **No** |
| `db.index_missing` | medium | A hot query that stopped seeking an index and started scanning | **Yes** |
| `db.stale_rows` | low | One-time codes, nonces and finished sessions kept past any use | **Yes** |
| `selfheal.detector_failed` | high | Any of the above failing to run | **No** |

Two of those have histories worth knowing. `modules.unenforced` is the check that caught `kyc` (read in one
interface while the API kept accepting submissions) and `referrals` (read nowhere at all, so rewards kept leaving the
treasury after the programme was switched off). `db.index_missing` exists because a missing index fails nothing: the
query returns the right answer and reads more of the table every month, so there is no symptom until it hurts.

### Three of these checks were wrong when first run

Recorded because it is the most useful thing in this document.

- The SQL check reported **57 criticals on a clean tree**. Every one was `WHERE ${where.join(' AND ')}` assembled
  from literal conditions with values bound through `params` — the safe pattern used throughout this codebase. A
  critical that cries wolf 57 times gets the whole register muted in its first week. It now reports only two shapes
  with no safe reading: a quoted interpolation (`'${…}'`, which a bound parameter never needs) and a request value
  interpolated rather than passed.
- The MFA check flagged the treasury, fee and escrow accounts — internal ledger accounts that carry the admin role so
  their postings are attributable, that nobody signs in as, and that have no second factor to enrol. Three permanent
  criticals nobody could ever clear.
- The route check could not read a router composed inline in `app.ts` and reported `/api/v1` as unknown.

A detector with false positives is worse than no detector, because the register stops being read and then the real
finding arrives into a muted channel.

---

## 3. What it may repair, and what it may never touch

"Automatic bug fixing" invites a system that quietly rewrites money. This one cannot, and the reason is not that the
fixers are careful.

**A fixer declares every table it writes.** A fixer whose declaration touches the ledger, a wallet, a transaction, a
user, an API key, a setting, a module flag, an approved claim or brief, the audit log or the session revocation list
is **refused at registration**. Not warned about — refused, before it can run once. A test registers exactly such a
fixer against each of those tables and confirms each is rejected.

Schema changes are limited to `CREATE INDEX IF NOT EXISTS`: additive, idempotent, and droppable by hand if it was
the wrong index. `DROP`, `DELETE`, `ALTER` and a non-idempotent `CREATE INDEX` are all refused.

On top of that: a **cap per sweep** so a check that starts finding a hundred faults cannot produce a hundred writes; a
**kill switch** that stops repair while leaving detection running, because the first thing you want when something is
wrong is to see it without anything moving; and a **dry run** that reports what would be repaired.

### `revoked_sessions` is deliberately not repairable

A revocation list is a security control. A fixer that shrank it would be creating precisely the hole it looks like it
is tidying. Its growth is worth watching; its contents are not for a scheduled job to decide about.

---

## 3a. Three checks cannot run on a deployed build, and say so

Found by running the sweep against the compiled build, which is the only place it shows.

`modules.unenforced`, `security.sql_interpolation` and `routes.unguarded` read the server source. A deployed build
ships compiled output only, so in `dist/` they found **zero** files — and the first version of this engine reported
every module flag as unenforced while the SQL and route checks reported a clean platform. A security check silently
passing because it cannot find the code it is meant to read is precisely the failure this engine exists to surface.

They now refuse to produce a verdict, and a refusal is recorded as **skipped**, not **failed** — because three
permanent high-severity issues on every production deployment is how a register stops being read, which is the same
trap as a detector with false positives.

The invariant that survives the distinction: **a skipped check resolves nothing either.** Silence must never read as
health, whether the check broke or simply does not apply. Those three remain enforced on every commit by the test
suite, where the source genuinely is present, and the console states which checks were skipped and why.

What this means in practice:

| Where | What runs |
| --- | --- |
| **Production** (deployed build) | Ledger invariants, secrets, administrator second factor, index plans, stale rows |
| **CI, on every commit** | All of the above plus the three source checks, through the test suite |

---

## 4. Two rules that stop the register lying

**An issue is closed only by a check that ran.** Absence of a finding looks identical whether the fault is gone or
the check threw before reaching it — and only one of those is good news. So every sweep records which detectors
completed, and only those may resolve their own issues. A detector that stops running leaves its issues open, where
somebody will see them.

**A check that fails is an issue in its own right.** Without this, the most dangerous failure in the whole design — a
control that quietly stopped running — would present as a clean platform.

Alongside those: history is append-only, so nothing silently changes; an issue is keyed by a fingerprint, so one
fault seen ninety-four times is one row that says so rather than ninety-four rows; and a repaired issue is marked
`auto_fixed`, not `resolved`, until a later sweep confirms the repair actually held.

---

## 5. What it does not cover

Stated so the gaps are visible rather than assumed closed.

- **It does not find logic bugs.** Nothing here would have caught a wrong fee calculation, an off-by-one in a
  statement, or a corridor priced the wrong way round. Those need tests, review and a reader.
- **The SQL check is a shape check, not a proof.** It cannot see a tainted value that arrived through three function
  calls. It closes the obvious shapes and says so.
- **It does not test running traffic.** The detectors here are deliberately the subset that is safe to run on a
  live platform: configuration and code shape, read-only. Traffic is attacked in CI instead — see below.
- **Penetration testing by a person is not replaced by any of this.** An external test against a reachable
  environment remains an open item in `launch-audit/human-actions.md`.
- **It cannot enrol a second factor, rotate a secret, or decide a policy.** The three findings it reports today on a
  sandbox are all of that kind, and all of them need a person.

---

## 6. The build is attacked on every commit

The detectors above are read-only by design, which leaves a gap: nothing was firing real traffic at the platform.
The 34 adversarial probes in `scripts/launch-audit.mjs` had been run **by hand, once, against a build that no longer
exists** — verification nobody repeats is a claim about the past.

They now run as a CI job on every commit. The job builds the API, boots it against a throwaway SQLite database on
the runner with secrets generated inside the step, fires all 34 probes, uploads the evidence as an artifact, and
**fails the build if any probe fails** — confirmed by running the probes against a port with nothing listening and
watching the exit code come back 1.

What gets fired at it:

| Area | Probes |
| --- | --- |
| Authorisation | Admin routes without a session, IDOR against another party's payment request and transaction, a maker approving their own proposal |
| Money | Invalid amounts, below-minimum, insufficient funds, wrong PIN, idempotency replay with a different body, and twenty parallel transfers racing for a balance that fits three |
| Injection and traversal | Script tags through blog Markdown, path traversal in four shapes, a `javascript:` success URL |
| Forgery | An unsigned processor callback |
| SSRF | Webhook endpoints pointed at localhost, the cloud metadata address, and `127.0.0.1` |
| Abuse | Brute force on login, rate limits on the public site |
| Privacy | Account closure: wrong password refused, token and login dead afterwards |
| Integrity | The ledger reconciles and the hash chain verifies *after* every probe above has run |

It registers accounts and moves test money, so it runs against a throwaway database on the runner and must never be
pointed at production — that constraint is why these are not among the continuous detectors.

**Where each thing runs:**

| | Production, every 6h | CI, every commit |
| --- | --- | --- |
| Ledger invariants, secrets, administrator MFA, index plans, stale rows | yes | yes |
| Module switches, SQL shape, route guards (source checks) | no — skipped, with the reason | yes |
| 34 adversarial traffic probes | no — they move test money | yes |

---

## 7. Tests

`backend/api/src/tests/self_check.test.ts`, 31 cases. The ones that matter most do not break an invariant and watch a
detector notice — they try to make the engine lie, and confirm it will not:

- A detector that throws does not close the issues it raised, and becomes a high-severity issue itself.
- A fixer declaring a write to money, credentials, settings, an approved claim or the audit log is refused at
  registration, for each of those tables in turn.
- Only additive index DDL is accepted; `DROP TABLE`, `DELETE FROM`, `ALTER TABLE` and a bare `CREATE INDEX` are not.
- A dry run changes nothing; a cap of zero repairs nothing; repair off still detects.
- A fault seen ten times is one issue with ten occurrences, and a fault that returns after being closed opens a new
  issue marked as a regression.
- A reporting sweep cannot halt the platform as a side effect of recording a ledger finding — that decision stays
  with guardian's own hourly job.
- Reading the register needs `reports`; running a sweep needs `settings`; accepting a fault or changing the repair
  policy needs `security` **and** PIN step-up, because "we have decided to live with this" is a decision with a name
  on it.
