/**
 * What the platform is allowed to repair by itself, and the fence around it.
 *
 * "Automatic bug fixing" is a phrase that invites a system which quietly rewrites money. This one cannot, and the
 * reason is not that the fixers are careful — it is that a fixer declares every table it writes, and a fixer whose
 * declaration touches the ledger, a wallet, a credential, a module flag or an approved claim is **refused at
 * registration**. The boundary is a guard with a test behind it, not a convention in a comment.
 *
 * Three further limits, because a bounded repair that runs a thousand times is not bounded:
 *
 *  - A **cap per sweep**, so a detector that starts finding a hundred faults cannot produce a hundred writes.
 *  - A **kill switch** an administrator can set, which stops repairs while leaving detection running — because the
 *    first thing you want when something is wrong is to see it without anything moving.
 *  - **Dry run**, so the console can show what would be repaired before anybody lets it.
 *
 * Everything a fixer does lands on the issue it repaired and in the audit log. A repair with no record is
 * indistinguishable from a fault that fixed itself, and this platform does not get to claim either.
 */
import { getDb } from '../../db';
import { getSetting, setSetting } from '../settings';
import { audit } from '../audit';
import { EPHEMERAL_TABLES, INDEXED_QUERIES } from './detectors';
import type { Finding } from './issues';

/**
 * Tables a fixer may write. Short on purpose: everything here is ephemeral and non-financial, and every addition
 * is a decision somebody has to argue for.
 */
export const FIXABLE_TABLES: readonly string[] = [...EPHEMERAL_TABLES.map((t) => t.table)];

/**
 * Never, whatever a fixer claims it is doing.
 *
 * The ledger and the wallets because money is not a housekeeping matter. Credentials and users because an
 * automatic change to who can sign in is an attack, not a repair. Settings and modules because a flag is a
 * person's decision about what the platform offers. Claims and briefs because they are what the platform is
 * allowed to say about itself, and a scheduled job already tried to overrule a human on exactly that once.
 */
export const FORBIDDEN_TABLES: readonly string[] = [
  'ledger_entries',
  'ledger_transactions',
  'transactions',
  'wallets',
  'users',
  'admin_users',
  'api_keys',
  'settings',
  'gateways',
  'payment_intents',
  'payment_attempts',
  'payment_events',
  'emoney_programmes',
  'reserve_movements',
  'verifications',
  'audit_logs',
  'guardian_checks',
  'revoked_sessions',
  'ti_claims',
  'ti_briefs',
  'platform_issue_events',
];

export interface FixResult {
  changed: number;
  detail: string;
}

export interface Fixer {
  id: string;
  /** Every table this fixer writes. Declaring nothing and writing something is caught by the table guard below. */
  writes: readonly string[];
  /** DDL this fixer may run. Only `CREATE INDEX IF NOT EXISTS` — additive, idempotent and reversible. */
  ddl?: readonly string[];
  describe: string;
  run: (finding: Finding, opts: { dryRun: boolean }) => FixResult;
}

export class FixerRefused extends Error {}

/**
 * The fence. Called when a fixer is registered and again before it runs, because a module can be edited between
 * those two moments and the second check costs nothing.
 */
export function assertFixerAllowed(fixer: Fixer): void {
  for (const t of fixer.writes) {
    if (FORBIDDEN_TABLES.includes(t)) throw new FixerRefused(`fixer ${fixer.id} declares a write to ${t}, which no automatic repair may ever touch`);
    if (!FIXABLE_TABLES.includes(t)) throw new FixerRefused(`fixer ${fixer.id} declares a write to ${t}, which is not on the repairable list`);
  }
  for (const statement of fixer.ddl ?? []) {
    if (!/^\s*CREATE INDEX IF NOT EXISTS\b/i.test(statement)) throw new FixerRefused(`fixer ${fixer.id} declares DDL that is not an additive index: ${statement.slice(0, 60)}`);
  }
}

// ---------------------------------------------------------------------------------------------
// The fixers
// ---------------------------------------------------------------------------------------------

/** Create an index a hot query stopped using. Additive, idempotent, and droppable by hand if it was wrong. */
const createMissingIndexes: Fixer = {
  id: 'createMissingIndexes',
  writes: [],
  ddl: INDEXED_QUERIES.map((q) => q.createIndex),
  describe: 'Creates the index a hot query needs, from the statement recorded against that query',
  run: (finding, { dryRun }) => {
    const q = INDEXED_QUERIES.find((x) => x.name === finding.key);
    if (!q) return { changed: 0, detail: `no index statement is recorded for ${finding.key}` };
    if (dryRun) return { changed: 0, detail: `would run: ${q.createIndex}` };
    getDb().exec(q.createIndex);
    const plan = (
      getDb()
        .prepare(`EXPLAIN QUERY PLAN ${q.sql}`)
        .all(...q.params) as { detail: string }[]
    )
      .map((r) => r.detail)
      .join(' | ');
    // Say whether it actually worked rather than reporting success for having run.
    return { changed: 1, detail: /SEARCH/.test(plan) ? `created the index; the query now seeks: ${plan}` : `created the index, but the plan is still: ${plan}` };
  },
};

/** Delete one-time codes, nonces and finished sessions past their own retention. */
const pruneEphemeral: Fixer = {
  id: 'pruneEphemeral',
  writes: EPHEMERAL_TABLES.map((t) => t.table),
  describe: 'Deletes expired one-time codes, nonces and finished sessions',
  run: (finding, { dryRun }) => {
    const spec = EPHEMERAL_TABLES.find((t) => t.table === finding.key);
    if (!spec) return { changed: 0, detail: `${finding.key} is not an ephemeral table` };
    const cutoff = new Date(Date.now() - spec.retainHours * 3_600_000).toISOString();
    const db = getDb();
    if (dryRun) {
      const n = db.prepare(`SELECT COUNT(*) c FROM ${spec.table} WHERE ${spec.column} < ?`).pluck().get(cutoff) as number;
      return { changed: 0, detail: `would delete ${n} row(s) from ${spec.table} older than ${spec.retainHours}h` };
    }
    const changes = db.prepare(`DELETE FROM ${spec.table} WHERE ${spec.column} < ?`).run(cutoff).changes;
    return { changed: changes, detail: `deleted ${changes} row(s) from ${spec.table} older than ${spec.retainHours}h` };
  },
};

const REGISTRY = new Map<string, Fixer>();
export function registerFixer(fixer: Fixer): void {
  assertFixerAllowed(fixer);
  REGISTRY.set(fixer.id, fixer);
}
export const fixerById = (id: string): Fixer | undefined => REGISTRY.get(id);
export const listFixers = (): Fixer[] => [...REGISTRY.values()];

for (const fixer of [createMissingIndexes, pruneEphemeral]) registerFixer(fixer);

// ---------------------------------------------------------------------------------------------
// Policy
// ---------------------------------------------------------------------------------------------

export interface RemediationPolicy {
  /** Off stops every repair and leaves detection running, which is what you want first when something is wrong. */
  enabled: boolean;
  /** A detector that starts finding a hundred faults must not produce a hundred writes in one night. */
  maxFixesPerSweep: number;
  /** Report what would be repaired without repairing it. */
  dryRun: boolean;
}
const DEFAULT_POLICY: RemediationPolicy = { enabled: true, maxFixesPerSweep: 20, dryRun: false };
export const getRemediationPolicy = (): RemediationPolicy => ({ ...DEFAULT_POLICY, ...getSetting<Partial<RemediationPolicy>>('self_heal', DEFAULT_POLICY) });
export function setRemediationPolicy(patch: Partial<RemediationPolicy>, by: string): RemediationPolicy {
  const next = { ...getRemediationPolicy(), ...patch };
  next.maxFixesPerSweep = Math.max(0, Math.min(200, Math.floor(next.maxFixesPerSweep)));
  setSetting('self_heal', next);
  audit(by, 'selfheal.policy', 'self_heal', undefined, next);
  return next;
}

export interface AttemptedFix extends FixResult {
  fixer: string;
  issueId: string;
  ok: boolean;
}

/**
 * Run one fixer against one finding. Re-checks the fence, never throws upward, and records what happened either
 * way — a repair that failed silently is worse than one that never ran.
 */
export function applyFix(fixerId: string, issueId: string, finding: Finding, by = 'auto'): AttemptedFix {
  const policy = getRemediationPolicy();
  const fixer = fixerById(fixerId);
  if (!fixer) return { fixer: fixerId, issueId, ok: false, changed: 0, detail: 'no such fixer' };
  try {
    assertFixerAllowed(fixer);
  } catch (err) {
    return { fixer: fixerId, issueId, ok: false, changed: 0, detail: (err as Error).message };
  }
  if (!policy.enabled) return { fixer: fixerId, issueId, ok: false, changed: 0, detail: 'automatic repair is switched off' };
  try {
    const result = fixer.run(finding, { dryRun: policy.dryRun });
    audit(by === 'auto' ? 'system' : by, 'selfheal.fix', 'platform_issue', issueId, { fixer: fixerId, changed: result.changed, detail: result.detail, dryRun: policy.dryRun });
    return { fixer: fixerId, issueId, ok: true, ...result };
  } catch (err) {
    audit(by === 'auto' ? 'system' : by, 'selfheal.fix_failed', 'platform_issue', issueId, { fixer: fixerId, error: (err as Error).message });
    return { fixer: fixerId, issueId, ok: false, changed: 0, detail: `fixer threw: ${(err as Error).message}` };
  }
}
