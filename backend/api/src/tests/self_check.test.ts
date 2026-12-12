/**
 * The platform checking itself.
 *
 * Most of these cases break an invariant on purpose and confirm the detector notices. The ones that matter most do
 * the opposite: they try to make the engine lie, and confirm it will not.
 *
 *  - A detector that throws must not close the issues it raised, because "found nothing" and "never ran" look
 *    identical from the outside and only one of them is good news.
 *  - A fixer that declares a write to money, credentials, settings or an approved claim must be refused at
 *    registration, whatever it says it is doing.
 *  - A repeated fault must bump one issue rather than filling the register with copies.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import request from 'supertest';
import { setupApp, adminToken } from './helpers';
import { getDb } from '../db';
import { uuid } from '../lib/ids';
import { runSweep, selfHealStatus, listSweeps } from '../services/selfHeal/sweep';
import { runGuardian } from '../services/guardian';
import { acceptIssue, issueByFingerprint, issueSummary, issueView, listIssues, recordFinding, reopenIssue, resolveMissing, fingerprintOf, type Finding } from '../services/selfHeal/issues';
import { DETECTORS, GUARDIAN_MAX_AGE_HOURS, SourceUnavailable, detectorById, INDEXED_QUERIES, EPHEMERAL_TABLES, REVIEWED_PUBLIC_MOUNTS } from '../services/selfHeal/detectors';
import { FIXABLE_TABLES, FORBIDDEN_TABLES, FixerRefused, applyFix, getRemediationPolicy, listFixers, registerFixer, setRemediationPolicy } from '../services/selfHeal/remediation';

/** One-time codes exactly as the OTP service writes them, so the fixture cannot pass against a schema that moved. */
const insertOtp = (at: string) =>
  getDb()
    .prepare('INSERT INTO otp_codes (id, user_id, channel, target, code_hash, purpose, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(uuid(), 'u', 'sms', '+243900000000', 'h', 'login', at, at);

const finding = (over: Partial<Finding> = {}): Finding => ({
  detector: 'test.detector',
  area: 'test',
  severity: 'medium',
  key: 'subject-1',
  title: 'A test fault',
  detail: 'something is wrong',
  ...over,
});

beforeEach(() => {
  setupApp();
});

describe('the register', () => {
  it('bumps one issue for a repeated fault instead of filling the table with copies', () => {
    const first = recordFinding(finding());
    for (let i = 0; i < 9; i++) recordFinding(finding({ detail: `seen again ${i}` }));
    const all = listIssues({ detector: 'test.detector' });
    expect(all, 'ten sightings of one fault is one issue').toHaveLength(1);
    expect(all[0].id).toBe(first.id);
    expect(all[0].occurrences).toBe(10);
    expect(all[0].detail, 'the latest evidence wins').toBe('seen again 8');
  });

  it('keeps a fingerprint stable across runs and distinct per subject', () => {
    expect(fingerprintOf({ detector: 'a', key: 'x' })).toBe(fingerprintOf({ detector: 'a', key: 'x' }));
    expect(fingerprintOf({ detector: 'a', key: 'x' })).not.toBe(fingerprintOf({ detector: 'a', key: 'y' }));
    expect(fingerprintOf({ detector: 'a', key: 'x' })).not.toBe(fingerprintOf({ detector: 'b', key: 'x' }));
  });

  it('records every transition in an append-only history', () => {
    const issue = recordFinding(finding());
    recordFinding(finding({ severity: 'critical' }));
    acceptIssue(issue.id, 'known, scheduled for the next release', 'admin_1');
    const view = issueView(issue.id)!;
    expect(view.history.map((h) => h.kind)).toEqual(['opened', 'severity_changed', 'accepted']);
    expect(view.history.at(-1)!.actor).toBe('admin_1');
    // Append-only in the only sense that matters: the row count only goes up.
    const before = getDb().prepare('SELECT COUNT(*) c FROM platform_issue_events').pluck().get() as number;
    reopenIssue(issue.id, 'it bit us again', 'admin_2');
    expect(getDb().prepare('SELECT COUNT(*) c FROM platform_issue_events').pluck().get()).toBe(before + 1);
  });

  it('opens a new issue when a closed fault comes back, and says it is a regression', () => {
    const first = recordFinding(finding());
    acceptIssue(first.id, 'accepted for now, with a reason', 'admin_1');
    const again = recordFinding(finding());
    expect(again.id, 'a fault that returns is news, not an edit to a closed record').not.toBe(first.id);
    expect(issueView(again.id)!.history[0].kind).toBe('regressed');
  });

  it('refuses to open a second issue for a fault that is already open', () => {
    const open = recordFinding(finding());
    expect(() => reopenIssue(open.id, 'x', 'admin')).toThrowError(/already exists/);
  });
});

describe('closing an issue honestly', () => {
  it('will not let a detector that did not run close anything', () => {
    const issue = recordFinding(finding({ detector: 'detector.a' }));
    // A sweep in which detector.a never ran: nothing it raised may be closed on the strength of its silence.
    expect(resolveMissing(['detector.b'], new Set(), 'sweep-1')).toBe(0);
    expect(issueByFingerprint(issue.fingerprint), 'still open, because nothing checked').toBeTruthy();
    // And now it ran and found nothing.
    expect(resolveMissing(['detector.a'], new Set(), 'sweep-2')).toBe(1);
    expect(issueByFingerprint(issue.fingerprint)).toBeUndefined();
    expect(issueView(issue.id)!.status).toBe('resolved');
  });

  it('makes a detector that fails an issue of its own, and leaves its findings open', () => {
    const target = DETECTORS.find((d) => d.id === 'modules.unenforced')!;
    const original = target.run;
    // A fault it found before it broke.
    recordFinding(finding({ detector: 'modules.unenforced', key: 'referrals' }));
    try {
      target.run = () => {
        throw new Error('the source tree could not be read');
      };
      const sweep = runSweep({ trigger: 'test' });
      expect(sweep.detectorsFailed.map((d) => d.detector)).toContain('modules.unenforced');
      expect(sweep.detectorsRun, 'a detector that threw did not run').not.toContain('modules.unenforced');
      const raised = listIssues({ detector: 'selfheal.detector_failed' });
      expect(raised, 'the broken check is itself a finding').toHaveLength(1);
      expect(raised[0].severity).toBe('high');
      expect(raised[0].detail).toContain('could not be read');
      // The crucial half: its earlier finding is still open rather than quietly cleared.
      expect(
        listIssues({ detector: 'modules.unenforced' }).filter((i) => i.status === 'open'),
        'a broken check must not clear the board',
      ).toHaveLength(1);
    } finally {
      target.run = original;
    }
  });

  /**
   * Found by running the sweep against the compiled build, which is the only place it shows.
   *
   * Three detectors read the server source. `dist/` ships none, so there they found zero files — and the first
   * version reported every module flag as unenforced while the SQL and route checks reported a clean platform. A
   * security check silently passing because it cannot find the code it reads is the exact failure this engine
   * exists to surface. Now they refuse to answer, and a refusal is recorded as *skipped* rather than *failed*,
   * because three permanent high-severity issues on every production deployment is how a register stops being read.
   *
   * The invariant that must survive the distinction: a skipped check resolves nothing either.
   */
  it('skips a check that cannot apply here without calling it a fault, and still resolves nothing', () => {
    const target = detectorById('modules.unenforced')!;
    const original = target.run;
    recordFinding(finding({ detector: 'modules.unenforced', key: 'referrals' }));
    try {
      target.run = () => {
        throw new SourceUnavailable('a deployed build ships compiled output only');
      };
      const sweep = runSweep({ trigger: 'test' });
      expect(sweep.detectorsSkipped.map((d) => d.detector)).toContain('modules.unenforced');
      expect(sweep.detectorsFailed, 'not applicable is not the same as broken').toEqual([]);
      expect(sweep.detectorsRun).not.toContain('modules.unenforced');
      expect(listIssues({ detector: 'selfheal.detector_failed' }), 'a check that cannot apply raises no issue').toHaveLength(0);
      // The half that must not change: its earlier finding stays open, because nothing checked it.
      expect(
        listIssues({ detector: 'modules.unenforced' }).filter((i) => i.status === 'open'),
        'a skipped check must not clear the board',
      ).toHaveLength(1);
      expect(selfHealStatus().detectorsSkipped.map((d) => d.detector)).toContain('modules.unenforced');
    } finally {
      target.run = original;
    }
  });

  it('clears the broken-detector issue once everything runs again', () => {
    const target = detectorById('db.stale_rows')!;
    const original = target.run;
    try {
      target.run = () => {
        throw new Error('boom');
      };
      runSweep({ trigger: 'test' });
      expect(listIssues({ detector: 'selfheal.detector_failed' }).filter((i) => i.status === 'open')).toHaveLength(1);
    } finally {
      target.run = original;
    }
    runSweep({ trigger: 'test' });
    expect(listIssues({ detector: 'selfheal.detector_failed' }).filter((i) => i.status === 'open')).toHaveLength(0);
  });
});

describe('the fence around automatic repair', () => {
  it('refuses a fixer that declares a write to anything that matters', () => {
    for (const table of ['wallets', 'ledger_entries', 'transactions', 'users', 'api_keys', 'settings', 'ti_claims', 'ti_briefs', 'audit_logs', 'revoked_sessions']) {
      expect(
        () => registerFixer({ id: `test_${table}`, writes: [table], describe: 'looks innocent', run: () => ({ changed: 0, detail: '' }) }),
        `${table} must never be automatically repairable`,
      ).toThrowError(FixerRefused);
    }
  });

  it('refuses a table nobody put on the repairable list, even an innocuous one', () => {
    expect(() => registerFixer({ id: 'test_unknown', writes: ['some_new_table'], describe: 'x', run: () => ({ changed: 0, detail: '' }) })).toThrowError(/not on the repairable list/);
  });

  it('allows only additive index DDL', () => {
    const bad = ['DROP TABLE wallets', 'DELETE FROM wallets', 'ALTER TABLE users ADD COLUMN x TEXT', 'CREATE INDEX x ON wallets (id)'];
    for (const ddl of bad) {
      expect(() => registerFixer({ id: `ddl_${ddl.slice(0, 6)}`, writes: [], ddl: [ddl], describe: 'x', run: () => ({ changed: 0, detail: '' }) }), ddl).toThrowError(FixerRefused);
    }
    expect(() =>
      registerFixer({ id: 'ddl_ok', writes: [], ddl: ['CREATE INDEX IF NOT EXISTS ok_idx ON platform_issues (detector)'], describe: 'x', run: () => ({ changed: 0, detail: '' }) }),
    ).not.toThrow();
  });

  it('keeps the two lists disjoint, so nothing is both repairable and forbidden', () => {
    for (const t of FIXABLE_TABLES) expect(FORBIDDEN_TABLES, `${t} is on both lists`).not.toContain(t);
    // Every registered fixer only ever declares repairable tables.
    for (const f of listFixers()) for (const t of f.writes) expect(FIXABLE_TABLES, `${f.id} writes ${t}`).toContain(t);
  });

  it('does nothing while automatic repair is switched off, and still detects', () => {
    setRemediationPolicy({ enabled: false }, 'admin_1');
    expect(getRemediationPolicy().enabled).toBe(false);
    const attempt = applyFix('pruneEphemeral', 'issue-1', finding({ key: 'otp_codes' }));
    expect(attempt.ok).toBe(false);
    expect(attempt.detail).toContain('switched off');
    // Detection is unaffected: seeing a fault and repairing it are separate decisions.
    const sweep = runSweep({ trigger: 'test' });
    expect(sweep.detectorsRun.length).toBeGreaterThan(0);
    expect(sweep.fixes).toHaveLength(0);
  });

  it('caps how much one sweep may repair', () => {
    setRemediationPolicy({ enabled: true, maxFixesPerSweep: 0 }, 'admin_1');
    const sweep = runSweep({ trigger: 'test' });
    expect(sweep.fixes, 'a cap of zero must mean zero').toHaveLength(0);
  });

  it('reports what it would do without doing it, in dry run', () => {
    const db = getDb();
    for (let i = 0; i < 600; i++) insertOtp(new Date(Date.now() - 400 * 3_600_000).toISOString());
    setRemediationPolicy({ enabled: true, dryRun: true, maxFixesPerSweep: 20 }, 'admin_1');
    const before = db.prepare('SELECT COUNT(*) c FROM otp_codes').pluck().get() as number;
    const attempt = applyFix('pruneEphemeral', 'issue-1', finding({ key: 'otp_codes' }));
    expect(attempt.ok).toBe(true);
    expect(attempt.changed).toBe(0);
    expect(attempt.detail).toMatch(/would delete \d+ row/);
    expect(db.prepare('SELECT COUNT(*) c FROM otp_codes').pluck().get(), 'dry run must change nothing').toBe(before);
  });
});

describe('what the detectors actually find', () => {
  it('finds nothing it cannot justify on a clean platform', () => {
    const sweep = runSweep({ trigger: 'test', fix: false });
    expect(sweep.detectorsFailed, 'every detector must run').toEqual([]);
    // Three things are genuinely true of a fresh platform, and each is something a person has to do: the sandbox
    // runs on development secrets, its administrator has no second factor, and the two feature-phone channels ship
    // enabled with no shared secret, which since the December 2026 review means they refuse all traffic rather than
    // accept it from anyone. Everything else must be quiet, or this register is noise.
    const byDetector = new Set(listIssues({ status: 'open' }).map((i) => i.detector));
    expect([...byDetector].sort()).toEqual(['security.admin_mfa', 'security.channel_secrets', 'security.secrets']);
  });

  it('reports an enabled feature-phone channel with no shared secret, and goes quiet once one is set', async () => {
    const { getChannelSettings, setSetting } = await import('../services/settings');
    const detector = detectorById('security.channel_secrets')!;
    // USSD and SMS both ship enabled with no secret, so a fresh platform has two of these.
    expect(
      detector
        .run()
        .map((x) => x.key)
        .sort(),
    ).toEqual(['sms', 'ussd']);

    const before = getChannelSettings();
    setSetting('channels', { ...before, ussd: { ...before.ussd, secret: 'aggregator-secret' }, sms: { ...before.sms, secret: 'aggregator-secret' } });
    try {
      expect(detector.run(), 'once the operator sets the secrets there is nothing to report').toEqual([]);
    } finally {
      setSetting('channels', before);
    }
  });

  it('notices a module switch the server stopped reading', () => {
    const detector = detectorById('modules.unenforced')!;
    // Nothing is unenforced today, which is the baseline this test depends on.
    expect(detector.run()).toEqual([]);
  });

  it('notices a hot query that stopped seeking, and repairs it', () => {
    const db = getDb();
    const q = INDEXED_QUERIES.find((x) => x.name === 'trend.retention.sweep')!;
    const indexName = q.createIndex.match(/CREATE INDEX IF NOT EXISTS (\w+)/)![1];
    db.exec(`DROP INDEX IF EXISTS ${indexName}`);

    const detector = detectorById('db.index_missing')!;
    const found = detector.run();
    expect(
      found.map((x) => x.key),
      'the dropped index must be noticed',
    ).toContain('trend.retention.sweep');
    expect(found.find((x) => x.key === 'trend.retention.sweep')!.severity).toBe('medium');

    setRemediationPolicy({ enabled: true, dryRun: false, maxFixesPerSweep: 20 }, 'admin_1');
    const sweep = runSweep({ trigger: 'test' });
    const fix = sweep.fixes.find((x) => x.fixer === 'createMissingIndexes');
    expect(fix?.ok).toBe(true);
    expect(fix?.detail).toContain('now seeks');
    // The issue is auto_fixed, not resolved: the next sweep has to confirm the repair held.
    const issue = listIssues({ detector: 'db.index_missing' })[0];
    expect(issue.status).toBe('auto_fixed');
    expect(
      detector.run().map((x) => x.key),
      'and the fault is genuinely gone',
    ).not.toContain('trend.retention.sweep');
    // Confirmed on the following pass.
    runSweep({ trigger: 'test' });
    expect(listIssues({ detector: 'db.index_missing' })[0].status).toBe('resolved');
  });

  it('deletes expired one-time codes and nothing else', () => {
    const db = getDb();
    const old = new Date(Date.now() - 400 * 3_600_000).toISOString();
    const fresh = new Date().toISOString();
    for (let i = 0; i < 600; i++) insertOtp(old);
    insertOtp(fresh);
    const users = db.prepare('SELECT COUNT(*) c FROM users').pluck().get() as number;

    setRemediationPolicy({ enabled: true, dryRun: false, maxFixesPerSweep: 20 }, 'admin_1');
    const sweep = runSweep({ trigger: 'test' });
    expect(sweep.fixes.find((x) => x.fixer === 'pruneEphemeral')?.changed).toBe(600);
    expect(db.prepare('SELECT COUNT(*) c FROM otp_codes').pluck().get(), 'the unexpired code stays').toBe(1);
    expect(db.prepare('SELECT COUNT(*) c FROM users').pluck().get(), 'and nothing outside the table was touched').toBe(users);
  });

  it('leaves the revocation list alone, because shrinking it would be the hole it looks like tidying', () => {
    expect(EPHEMERAL_TABLES.map((t) => t.table)).not.toContain('revoked_sessions');
    expect(FORBIDDEN_TABLES).toContain('revoked_sessions');
  });

  it('reports each public /api mount with the reason it is public', () => {
    const detector = detectorById('routes.unguarded')!;
    expect(detector.run(), 'nothing is unguarded today').toEqual([]);
    for (const [mount, reason] of Object.entries(REVIEWED_PUBLIC_MOUNTS)) {
      expect(mount.startsWith('/api')).toBe(true);
      expect(reason.length, `${mount} needs a real reason, not a label`).toBeGreaterThan(30);
    }
  });

  /**
   * The ledger check reads guardian's stored result rather than running its own reconciliation — that is three full
   * scans of every ledger entry, measured at 510 ms over 200,000 and growing forever, and guardian already does it
   * hourly. Reading it also lets the detector ask the question nothing else was asking.
   */
  it('treats a ledger that has not been checked as critical, not as clean', () => {
    const db = getDb();
    const detector = detectorById('ledger.guardian')!;

    // An empty ledger that has never been checked has nothing that could be wrong, and says nothing.
    db.prepare('DELETE FROM guardian_checks').run();
    expect(detector.run(), 'a critical on a fresh install is true and useless').toEqual([]);

    // One entry, and an unchecked ledger stops being harmless.
    // A real wallet, because the entry has a foreign key and the test should not be able to pass against a schema
    // that enforces less than production does.
    const walletId = db.prepare('SELECT id FROM wallets LIMIT 1').pluck().get() as string;
    expect(walletId, 'the seeded platform has system wallets').toBeTruthy();
    const txId = uuid();
    db.prepare('INSERT INTO transactions (id, reference, type, status, amount, currency, created_at) VALUES (?,?,?,?,?,?,?)').run(
      txId,
      `SC-${txId.slice(0, 8)}`,
      'transfer',
      'completed',
      100,
      'USD',
      new Date().toISOString(),
    );
    // A balanced pair on one wallet: the transaction sums to zero and the wallet's computed balance is unchanged,
    // so the ledger stays correct and the only thing being tested is whether it has been *checked*.
    for (const direction of ['debit', 'credit'] as const)
      db.prepare('INSERT INTO ledger_entries (id, transaction_id, wallet_id, direction, amount, balance_after, created_at) VALUES (?,?,?,?,?,?,?)').run(
        uuid(),
        txId,
        walletId,
        direction,
        100,
        0,
        new Date().toISOString(),
      );
    const never = detector.run();
    expect(never, 'no check is not a clean check').toHaveLength(1);
    expect(never[0].severity).toBe('critical');
    expect(never[0].key).toBe('never_run');

    // Guardian ran, and found nothing.
    runGuardian({ haltOnFailure: false });
    expect(detector.run(), 'a fresh clean check is clean').toEqual([]);

    // Guardian stopped running. Nothing else in the platform notices this.
    db.prepare('UPDATE guardian_checks SET created_at = ?').run(new Date(Date.now() - (GUARDIAN_MAX_AGE_HOURS + 2) * 3_600_000).toISOString());
    const stale = detector.run();
    expect(stale).toHaveLength(1);
    expect(stale[0].key).toBe('stale');
    expect(stale[0].severity).toBe('critical');
    expect(stale[0].detail).toMatch(/hours ago/);
  });

  it('surfaces what guardian found, and cannot halt the platform itself', () => {
    const db = getDb();
    runGuardian({ haltOnFailure: false });
    // A finding guardian recorded, surfaced here as an issue rather than reconciled a second time.
    db.prepare('UPDATE guardian_checks SET ok = 0, findings = ?').run(JSON.stringify([{ kind: 'wallet_mismatch', ref: 'wallet_1', detail: 'stored 100, computed 90' }]));
    const found = detectorById('ledger.guardian')!.run();
    expect(found).toHaveLength(1);
    expect(found[0].severity).toBe('critical');
    expect(found[0].detail).toContain('computed 90');
    expect(found[0].evidence!.kind).toBe('wallet_mismatch');

    // A reporting sweep must never stop money movement as a side effect of recording a row; guardian's own hourly
    // job owns that decision, and the sweep no longer calls it at all.
    const before = db.prepare('SELECT value FROM settings WHERE key = ?').pluck().get('operating_mode');
    const checksBefore = db.prepare('SELECT COUNT(*) c FROM guardian_checks').pluck().get() as number;
    runSweep({ trigger: 'test' });
    expect(db.prepare('SELECT value FROM settings WHERE key = ?').pluck().get('operating_mode')).toBe(before);
    expect(db.prepare('SELECT COUNT(*) c FROM guardian_checks').pluck().get(), 'the sweep must not reconcile the ledger again').toBe(checksBefore);
  });
});

describe('what a sweep tells an administrator', () => {
  it('distinguishes "nothing found" from "nothing ran"', () => {
    expect(selfHealStatus().lastSweepAt, 'no sweep yet is not a clean bill of health').toBeNull();
    runSweep({ trigger: 'test' });
    const status = selfHealStatus();
    expect(status.lastSweepAt).toBeTruthy();
    expect(status.staleHours).toBeLessThan(1);
    expect(status.detectorsFailing).toEqual([]);
    expect(status.detectors.length).toBe(DETECTORS.length);
  });

  it('keeps every sweep, with which detectors ran', () => {
    runSweep({ trigger: 'test' });
    runSweep({ trigger: 'admin:someone' });
    const sweeps = listSweeps(10);
    expect(sweeps).toHaveLength(2);
    expect(sweeps[0].trigger).toBe('admin:someone');
    expect(JSON.parse(sweeps[0].detectors_run).length).toBeGreaterThan(0);
  });

  it('summarises by severity, worst first', () => {
    runSweep({ trigger: 'test' });
    const summary = issueSummary();
    expect(summary.open).toBeGreaterThan(0);
    expect(summary.bySeverity.critical).toBeGreaterThan(0);
    // The console reads this list top-down, so the order has to be the triage order.
    const order = listIssues({ status: 'open' }).map((i) => i.severity);
    const rank = { critical: 0, high: 1, medium: 2, low: 3 } as const;
    for (let i = 1; i < order.length; i++) expect(rank[order[i]]).toBeGreaterThanOrEqual(rank[order[i - 1]]);
  });
});

describe('the console API', () => {
  let app: ReturnType<typeof setupApp>;
  let admin: Awaited<ReturnType<typeof adminToken>>;

  beforeEach(async () => {
    app = setupApp();
    admin = await adminToken(app);
  });

  it('serves the register, the boundary and the reason every public mount is public', async () => {
    runSweep({ trigger: 'test' });
    const res = await request(app).get('/api/admin/self-check').set(admin.auth);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.summary.open).toBeGreaterThan(0);
    expect(res.body.status.lastSweepAt).toBeTruthy();
    // The boundary is published rather than left to trust: a reader can see what may never be repaired.
    expect(res.body.boundary.neverRepairable).toContain('wallets');
    expect(res.body.boundary.neverRepairable).toContain('ledger_entries');
    expect(res.body.boundary.repairableTables).not.toContain('wallets');
    for (const f of res.body.boundary.fixers) for (const t of f.writes) expect(res.body.boundary.repairableTables).toContain(t);
    expect(Object.keys(res.body.reviewedPublicMounts).length).toBeGreaterThan(0);
  });

  it('needs step-up and a reason to accept an issue, and records who accepted it', async () => {
    runSweep({ trigger: 'test' });
    const issue = listIssues({ status: 'open' })[0];

    const noReason = await request(app).post(`/api/admin/self-check/issues/${issue.id}/accept`).set(admin.auth).send({ reason: 'nope', pin: admin.pin });
    expect(noReason.status, 'a one-word reason is not a reason').toBe(400);

    const noPin = await request(app).post(`/api/admin/self-check/issues/${issue.id}/accept`).set(admin.auth).send({ reason: 'known and scheduled for the next release' });
    expect(noPin.status).toBe(403);
    expect(noPin.body.error.code).toBe('invalid_pin');

    const ok = await request(app).post(`/api/admin/self-check/issues/${issue.id}/accept`).set(admin.auth).send({ reason: 'known and scheduled for the next release', pin: admin.pin });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body.issue.status).toBe('accepted');

    const view = await request(app).get(`/api/admin/self-check/issues/${issue.id}`).set(admin.auth);
    expect(view.body.issue.history.at(-1)).toMatchObject({ kind: 'accepted' });
    expect(view.body.issue.resolved_by, 'an acceptance is never anonymous').toBeTruthy();
  });

  it('needs step-up to switch automatic repair off', async () => {
    const noPin = await request(app).put('/api/admin/self-check/policy').set(admin.auth).send({ enabled: false });
    expect(noPin.status).toBe(403);
    const ok = await request(app).put('/api/admin/self-check/policy').set(admin.auth).send({ enabled: false, pin: admin.pin });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body.policy.enabled).toBe(false);
    expect(getRemediationPolicy().enabled).toBe(false);
  });

  it('runs a sweep on demand and reports what it found', async () => {
    const res = await request(app).post('/api/admin/self-check/run').set(admin.auth).send({ fix: false });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.detectorsRun.length).toBeGreaterThan(0);
    expect(res.body.detectorsFailed).toEqual([]);
    expect(res.body.trigger).toContain('admin:');
  });

  it('keeps reading the register separate from changing it', async () => {
    const email = `reader${Date.now()}@bitripay.local`;
    const created = await request(app)
      .post('/api/admin/users')
      .set(admin.auth)
      .send({ fullName: 'Report Reader', email, password: 'Reader123!', role: 'admin', permissions: ['reports'] });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const login = await request(app).post('/api/auth/login').send({ identifier: email, password: 'Reader123!' });
    const reader = { Authorization: `Bearer ${login.body.token}` };

    expect((await request(app).get('/api/admin/self-check').set(reader)).status, 'reading health needs only reports').toBe(200);
    expect((await request(app).post('/api/admin/self-check/run').set(reader).send({})).status, 'running a sweep writes, so it needs settings').toBe(403);
    const accept = await request(app).post(`/api/admin/self-check/issues/x/accept`).set(reader).send({ reason: 'long enough reason here', pin: '9999' });
    expect(accept.status, 'deciding to live with a fault is a security decision').toBe(403);
  });

  it('answers 404 for an issue that does not exist', async () => {
    const res = await request(app).get('/api/admin/self-check/issues/not-a-real-id').set(admin.auth);
    expect(res.status).toBe(404);
  });
});
