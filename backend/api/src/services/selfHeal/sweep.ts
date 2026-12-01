/**
 * One pass: look, record, repair what may be repaired, and close what is genuinely gone.
 *
 * The ordering matters. Detection happens first and completely, so a repair can never change what a later detector
 * sees in the same pass. Resolution happens last and only for detectors that finished, so a detector that threw
 * cannot clear the board by reporting nothing.
 *
 * A detector that fails becomes an issue of its own. Without that, the most dangerous failure in this whole
 * design — a check that quietly stopped running — would present as a clean platform.
 */
import { getDb } from '../../db';
import { uuid, now } from '../../lib/ids';
import { recordEvent } from '../events';
import { DETECTORS, SourceUnavailable, detectorById, type Detector } from './detectors';
import { applyFix, getRemediationPolicy, type AttemptedFix } from './remediation';
import { fingerprintOf, markAutoFixed, recordFinding, resolveMissing, type Finding, type IssueRow } from './issues';

export interface SweepResult {
  id: string;
  trigger: string;
  detectorsRun: string[];
  detectorsFailed: { detector: string; error: string }[];
  /** Checks that cannot apply to this deployment — not a fault, but they resolve nothing either. */
  detectorsSkipped: { detector: string; reason: string }[];
  found: number;
  opened: number;
  fixes: AttemptedFix[];
  resolved: number;
  /** The worst severity still open after the pass, which is the one number an administrator reads first. */
  worstOpen: string | null;
  startedAt: string;
  finishedAt: string;
}

const DETECTOR_FAILED = 'selfheal.detector_failed';

export function runSweep(opts: { trigger?: string; fix?: boolean; only?: string[] } = {}): SweepResult {
  const db = getDb();
  const id = uuid();
  const startedAt = now();
  const trigger = opts.trigger ?? 'schedule';
  const detectors: Detector[] = opts.only?.length ? (opts.only.map(detectorById).filter(Boolean) as Detector[]) : DETECTORS;

  const ran: string[] = [];
  const failed: { detector: string; error: string }[] = [];
  const skipped: { detector: string; reason: string }[] = [];
  const findings: Finding[] = [];
  const seen = new Set<string>();

  // --- look -------------------------------------------------------------------------------
  for (const d of detectors) {
    try {
      const got = d.run();
      ran.push(d.id);
      for (const finding of got) {
        findings.push(finding);
        seen.add(fingerprintOf(finding));
      }
    } catch (err) {
      // A source check on a compiled build cannot answer, and says so. It is not added to `ran`, so it still
      // resolves nothing — silence must never read as health — but it is not a fault to be chased either.
      if (err instanceof SourceUnavailable) skipped.push({ detector: d.id, reason: (err as Error).message });
      else failed.push({ detector: d.id, error: (err as Error).message });
    }
  }

  // A check that stopped running is the failure that hides every other one, so it is an issue in its own right.
  for (const fail of failed) {
    const finding: Finding = {
      detector: DETECTOR_FAILED,
      area: 'self_check',
      severity: 'high',
      key: fail.detector,
      title: `Self-check "${fail.detector}" failed to run`,
      detail: `${fail.error}. While it cannot run, nothing it looks for is being checked, and its open issues are deliberately left open.`,
      evidence: { detector: fail.detector, error: fail.error },
    };
    findings.push(finding);
    seen.add(fingerprintOf(finding));
  }
  // `selfheal.detector_failed` only resolves its own entries when every detector ran, which this pass can say.
  if (!failed.length) ran.push(DETECTOR_FAILED);

  // --- record -----------------------------------------------------------------------------
  const issues: { issue: IssueRow; finding: Finding }[] = [];
  let opened = 0;
  for (const finding of findings) {
    const before = db.prepare("SELECT COUNT(*) c FROM platform_issues WHERE fingerprint = ? AND status IN ('open','auto_fixed')").pluck().get(fingerprintOf(finding)) as number;
    const issue = recordFinding(finding);
    if (!before) opened++;
    issues.push({ issue, finding });
  }

  // --- repair -----------------------------------------------------------------------------
  const fixes: AttemptedFix[] = [];
  const policy = getRemediationPolicy();
  if (opts.fix !== false && policy.enabled) {
    for (const { issue, finding } of issues) {
      if (fixes.length >= policy.maxFixesPerSweep) break;
      // An issue already marked auto_fixed is waiting for this pass to confirm the repair held; running the fixer
      // again would hide a repair that is not working behind a repair that keeps being attempted.
      if (issue.status !== 'open') continue;
      const fixerId = detectorById(finding.detector)?.fixer;
      if (!fixerId) continue;
      const result = applyFix(fixerId, issue.id, finding);
      fixes.push(result);
      if (result.ok && !policy.dryRun) markAutoFixed(issue.id, result.detail);
    }
  }

  // --- close ------------------------------------------------------------------------------
  const resolved = resolveMissing(ran, seen, id);

  const worstOpen =
    (db
      .prepare(
        `SELECT severity FROM platform_issues WHERE status = 'open'
         ORDER BY CASE severity WHEN 'critical' THEN 0 WHEN 'high' THEN 1 WHEN 'medium' THEN 2 ELSE 3 END LIMIT 1`,
      )
      .pluck()
      .get() as string | undefined) ?? null;

  const finishedAt = now();
  db.prepare(
    `INSERT INTO platform_sweeps (id, started_at, finished_at, detectors_run, detectors_failed, found, fixed, resolved, trigger, created_at, detectors_skipped)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    startedAt,
    finishedAt,
    JSON.stringify(ran),
    JSON.stringify(failed),
    findings.length,
    fixes.filter((x) => x.ok && x.changed > 0).length,
    resolved,
    trigger,
    finishedAt,
    JSON.stringify(skipped),
  );

  recordEvent(
    'self_check',
    id,
    findings.length ? 'selfheal.findings' : 'selfheal.clean',
    { type: 'system' },
    {
      found: findings.length,
      opened,
      fixed: fixes.filter((x) => x.ok && x.changed > 0).length,
      resolved,
      detectorsFailed: failed.length,
    },
  );

  return { id, trigger, detectorsRun: ran, detectorsFailed: failed, detectorsSkipped: skipped, found: findings.length, opened, fixes, resolved, worstOpen, startedAt, finishedAt };
}

export interface SweepRow {
  id: string;
  started_at: string;
  finished_at: string | null;
  detectors_run: string;
  detectors_failed: string;
  detectors_skipped: string;
  found: number;
  fixed: number;
  resolved: number;
  trigger: string;
}

export const listSweeps = (limit = 20): SweepRow[] =>
  getDb()
    .prepare('SELECT * FROM platform_sweeps ORDER BY created_at DESC LIMIT ?')
    .all(Math.min(100, Math.max(1, limit))) as SweepRow[];

/**
 * When the platform last looked at itself, and whether it managed to.
 *
 * `staleHours` is the question behind the dashboard: a register that says "no issues" is only worth reading if
 * something ran recently enough to mean it.
 */
export function selfHealStatus(): {
  lastSweepAt: string | null;
  staleHours: number | null;
  detectorsFailing: string[];
  /** Checks that cannot apply to this deployment, with the reason — a deployed build ships no source to read. */
  detectorsSkipped: { detector: string; reason: string }[];
  detectors: { id: string; area: string; describe: string; fixer: string | null }[];
} {
  const last = listSweeps(1)[0];
  const lastSweepAt = last?.finished_at ?? null;
  return {
    lastSweepAt,
    staleHours: lastSweepAt ? Math.round(((Date.now() - Date.parse(lastSweepAt)) / 3_600_000) * 10) / 10 : null,
    detectorsFailing: last ? (JSON.parse(last.detectors_failed) as { detector: string }[]).map((x) => x.detector) : [],
    detectorsSkipped: last ? (JSON.parse(last.detectors_skipped || '[]') as { detector: string; reason: string }[]) : [],
    detectors: DETECTORS.map((d) => ({ id: d.id, area: d.area, describe: d.describe, fixer: d.fixer })),
  };
}
