/**
 * The register of the platform's own defects.
 *
 * Guardian already finds ledger faults and can halt the platform, but a finding there is an alert and nothing
 * more: nobody can tell whether it was dealt with, the same fault seen hourly fills the log with copies, and a
 * repair leaves no trace. This keeps the record.
 *
 * Two rules do the work, and both are about not lying:
 *
 *  - **An issue is closed only by a detector that ran.** Absence of a finding looks identical whether the fault is
 *    gone or the detector threw before it got there. So a sweep records which detectors completed, and only those
 *    may resolve their own issues. A detector that stops running leaves its issues open, where somebody will see
 *    them, instead of silently clearing the board.
 *  - **History is append-only.** Every transition writes a row that is never updated or deleted. "Nothing silently
 *    changes" is then a property of the schema, not of whoever edits this file next.
 */
import { getDb } from '../../db';
import { uuid, now } from '../../lib/ids';
import { sha256 } from '../../lib/crypto';
import { parseJson } from '../../lib/json';

export type Severity = 'critical' | 'high' | 'medium' | 'low';
export type IssueStatus = 'open' | 'auto_fixed' | 'resolved' | 'accepted';
export const SEVERITIES: Severity[] = ['critical', 'high', 'medium', 'low'];

/** What a detector reports. `key` identifies the specific thing at fault, so the fingerprint is stable across runs. */
export interface Finding {
  detector: string;
  area: string;
  severity: Severity;
  /** The subject of the fault — a wallet id, a module name, a file path. Stable, never a timestamp or a count. */
  key: string;
  title: string;
  detail: string;
  evidence?: Record<string, unknown>;
}

export interface IssueRow {
  id: string;
  fingerprint: string;
  detector: string;
  area: string;
  severity: Severity;
  title: string;
  detail: string;
  evidence: string;
  status: IssueStatus;
  occurrences: number;
  first_seen_at: string;
  last_seen_at: string;
  fixed_at: string | null;
  fixed_by: string | null;
  fix_detail: string | null;
  resolved_at: string | null;
  resolved_by: string | null;
  resolution: string | null;
  created_at: string;
}

/**
 * Stable across runs for the same fault. Deliberately excludes anything that moves — no timestamp, no occurrence
 * count, no evidence — because a fingerprint that changes every run is not a fingerprint and would turn one
 * persistent fault into a thousand issues.
 */
export const fingerprintOf = (f: Pick<Finding, 'detector' | 'key'>): string => sha256(`${f.detector}::${f.key}`).slice(0, 32);

const event = (issueId: string, kind: string, detail = '', actor = 'system'): void => {
  getDb().prepare('INSERT INTO platform_issue_events (id, issue_id, kind, detail, actor, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(uuid(), issueId, kind, detail, actor, now());
};

export const getIssue = (id: string): IssueRow | undefined => getDb().prepare('SELECT * FROM platform_issues WHERE id = ?').get(id) as IssueRow | undefined;
export const issueByFingerprint = (fingerprint: string): IssueRow | undefined =>
  getDb().prepare("SELECT * FROM platform_issues WHERE fingerprint = ? AND status IN ('open', 'auto_fixed')").get(fingerprint) as IssueRow | undefined;

/**
 * Record a finding. Seen before and still open: bump the count and refresh what was seen. New, or seen again after
 * being resolved: open a fresh issue, because a fault that comes back is news.
 */
export function recordFinding(f: Finding): IssueRow {
  const db = getDb();
  const fingerprint = fingerprintOf(f);
  const at = now();
  const existing = issueByFingerprint(fingerprint);
  if (existing) {
    db.prepare('UPDATE platform_issues SET occurrences = occurrences + 1, last_seen_at = ?, detail = ?, evidence = ?, severity = ? WHERE id = ?').run(
      at,
      f.detail,
      JSON.stringify(f.evidence ?? {}),
      f.severity,
      existing.id,
    );
    // Only transcribe a re-sighting when something a reader would care about changed; otherwise the history of a
    // fault seen hourly becomes unreadable and hides the transitions that matter.
    if (existing.severity !== f.severity) event(existing.id, 'severity_changed', `${existing.severity} → ${f.severity}`);
    if (existing.status === 'auto_fixed') event(existing.id, 'reopened', 'seen again after an automatic fix');
    if (existing.status === 'auto_fixed') db.prepare("UPDATE platform_issues SET status = 'open' WHERE id = ?").run(existing.id);
    return getIssue(existing.id)!;
  }
  const previously = db.prepare("SELECT COUNT(*) c FROM platform_issues WHERE fingerprint = ? AND status IN ('resolved', 'accepted')").pluck().get(fingerprint) as number;
  const id = uuid();
  db.prepare(
    `INSERT INTO platform_issues (id, fingerprint, detector, area, severity, title, detail, evidence, status, occurrences, first_seen_at, last_seen_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open', 1, ?, ?, ?)`,
  ).run(id, fingerprint, f.detector, f.area, f.severity, f.title, f.detail, JSON.stringify(f.evidence ?? {}), at, at, at);
  event(id, previously > 0 ? 'regressed' : 'opened', previously > 0 ? `this fault was closed ${previously} time(s) before` : f.detail);
  return getIssue(id)!;
}

/** A fixer ran. Not resolved: the next sweep has to confirm the fault is actually gone before anyone believes it. */
export function markAutoFixed(id: string, detail: string, by = 'auto'): IssueRow {
  getDb().prepare("UPDATE platform_issues SET status = 'auto_fixed', fixed_at = ?, fixed_by = ?, fix_detail = ? WHERE id = ?").run(now(), by, detail, id);
  event(id, 'auto_fixed', detail, by);
  return getIssue(id)!;
}

/**
 * Close the issues of detectors that ran and found nothing.
 *
 * `ranDetectors` is the whole point: a detector that threw, or that was never reached, reports no findings, which
 * is indistinguishable from a clean result. Only a detector that completed is allowed to say its fault is gone.
 */
export function resolveMissing(ranDetectors: string[], seen: Set<string>, sweepId: string): number {
  if (!ranDetectors.length) return 0;
  const db = getDb();
  const placeholders = ranDetectors.map(() => '?').join(',');
  const open = db.prepare(`SELECT * FROM platform_issues WHERE status IN ('open', 'auto_fixed') AND detector IN (${placeholders})`).all(...ranDetectors) as IssueRow[];
  let n = 0;
  for (const row of open) {
    if (seen.has(row.fingerprint)) continue;
    db.prepare("UPDATE platform_issues SET status = 'resolved', resolved_at = ?, resolved_by = ?, resolution = ? WHERE id = ?").run(
      now(),
      'system',
      row.status === 'auto_fixed' ? 'the automatic fix held: no longer detected' : 'no longer detected',
      row.id,
    );
    event(row.id, 'resolved', `sweep ${sweepId}: ${row.detector} ran and did not find it`);
    n++;
  }
  return n;
}

/** A person decides not to fix something. It stays visible, with their reason attached and their name on it. */
export function acceptIssue(id: string, reason: string, by: string): IssueRow {
  const row = getIssue(id);
  if (!row) throw new Error('issue not found');
  getDb().prepare("UPDATE platform_issues SET status = 'accepted', resolved_at = ?, resolved_by = ?, resolution = ? WHERE id = ?").run(now(), by, reason, id);
  event(id, 'accepted', reason, by);
  return getIssue(id)!;
}

/** Reopen an accepted or resolved issue by hand, when somebody decides it does matter after all. */
export function reopenIssue(id: string, reason: string, by: string): IssueRow {
  const row = getIssue(id);
  if (!row) throw new Error('issue not found');
  if (issueByFingerprint(row.fingerprint)) throw new Error('an open issue already exists for this fault');
  getDb().prepare("UPDATE platform_issues SET status = 'open', resolved_at = NULL, resolved_by = NULL, resolution = NULL WHERE id = ?").run(id);
  event(id, 'reopened_by_hand', reason, by);
  return getIssue(id)!;
}

export interface IssueView extends Omit<IssueRow, 'evidence'> {
  evidence: Record<string, unknown>;
  history: { kind: string; detail: string; actor: string; createdAt: string }[];
}

export function issueView(id: string): IssueView | null {
  const row = getIssue(id);
  if (!row) return null;
  const history = getDb().prepare('SELECT kind, detail, actor, created_at FROM platform_issue_events WHERE issue_id = ? ORDER BY created_at ASC, rowid ASC').all(id) as {
    kind: string;
    detail: string;
    actor: string;
    created_at: string;
  }[];
  return { ...row, evidence: parseJson(row.evidence, {}), history: history.map((h) => ({ kind: h.kind, detail: h.detail, actor: h.actor, createdAt: h.created_at })) };
}

export function listIssues(filter: { status?: IssueStatus; severity?: Severity; detector?: string } = {}, limit = 200): IssueRow[] {
  return getDb()
    .prepare(
      `SELECT * FROM platform_issues
       WHERE (? IS NULL OR status = ?) AND (? IS NULL OR severity = ?) AND (? IS NULL OR detector = ?)
       ORDER BY CASE status WHEN 'open' THEN 0 WHEN 'auto_fixed' THEN 1 ELSE 2 END,
                CASE severity WHEN 'critical' THEN 0 WHEN 'high' THEN 1 WHEN 'medium' THEN 2 ELSE 3 END,
                last_seen_at DESC
       LIMIT ?`,
    )
    .all(
      filter.status ?? null,
      filter.status ?? null,
      filter.severity ?? null,
      filter.severity ?? null,
      filter.detector ?? null,
      filter.detector ?? null,
      Math.min(500, Math.max(1, limit)),
    ) as IssueRow[];
}

/** The headline an administrator needs: what is open, how bad, and whether anything is being hidden by a fixer. */
export function issueSummary(): { open: number; autoFixed: number; bySeverity: Record<Severity, number>; oldestOpen: string | null } {
  const db = getDb();
  const bySeverity = Object.fromEntries(SEVERITIES.map((s) => [s, 0])) as Record<Severity, number>;
  for (const r of db.prepare("SELECT severity, COUNT(*) c FROM platform_issues WHERE status = 'open' GROUP BY severity").all() as { severity: Severity; c: number }[]) {
    bySeverity[r.severity] = r.c;
  }
  return {
    open: db.prepare("SELECT COUNT(*) c FROM platform_issues WHERE status = 'open'").pluck().get() as number,
    autoFixed: db.prepare("SELECT COUNT(*) c FROM platform_issues WHERE status = 'auto_fixed'").pluck().get() as number,
    bySeverity,
    oldestOpen: (db.prepare("SELECT MIN(first_seen_at) f FROM platform_issues WHERE status = 'open'").pluck().get() as string | null) ?? null,
  };
}
