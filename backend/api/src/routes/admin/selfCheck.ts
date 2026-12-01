/**
 * The self-check console API, mounted at /api/admin/self-check.
 *
 * Reading the register is `reports`: an administrator who can read the platform's health should not need the
 * permission to change it. Running a sweep is `settings`, because it writes. Accepting an issue — deciding not to
 * fix something — and changing the repair policy both take `security` and PIN step-up: "we have decided to live
 * with this" is a security decision with somebody's name on it, and switching automatic repair off while a fault
 * is live is exactly the moment to be sure who did it.
 *
 * There is no route that repairs an arbitrary issue on demand. A fixer runs inside a sweep, against a finding the
 * detectors just produced, or not at all — so a repair can never be aimed at a stale issue whose evidence has
 * moved on.
 */
import { Router } from 'express';
import { z } from 'zod';
import { validate, wrap } from '../../lib/http';
import { requirePermission } from '../../middleware/permissions';
import { audit } from '../../services/audit';
import { assertAdminStepUp } from '../../services/verification';
import { acceptIssue, issueSummary, issueView, listIssues, reopenIssue, SEVERITIES } from '../../services/selfHeal/issues';
import { listSweeps, runSweep, selfHealStatus } from '../../services/selfHeal/sweep';
import { FIXABLE_TABLES, FORBIDDEN_TABLES, getRemediationPolicy, listFixers, setRemediationPolicy } from '../../services/selfHeal/remediation';
import { REVIEWED_PUBLIC_MOUNTS } from '../../services/selfHeal/detectors';

export const adminSelfCheckRouter = Router();
const r = adminSelfCheckRouter;

const reports = requirePermission('reports');
const settings = requirePermission('settings');
const security = requirePermission('security');

r.get('/', reports, (_req, res) =>
  res.json({
    summary: issueSummary(),
    status: selfHealStatus(),
    policy: getRemediationPolicy(),
    issues: listIssues({}, 200),
    sweeps: listSweeps(10),
    /** What may and may never be repaired automatically, so the boundary is readable rather than taken on trust. */
    boundary: {
      repairableTables: FIXABLE_TABLES,
      neverRepairable: FORBIDDEN_TABLES,
      fixers: listFixers().map((f) => ({ id: f.id, describe: f.describe, writes: f.writes, ddl: f.ddl ?? [] })),
    },
    reviewedPublicMounts: REVIEWED_PUBLIC_MOUNTS,
  }),
);

r.get('/issues', reports, (req, res) =>
  res.json({
    data: listIssues(
      {
        status: (req.query.status as any) ?? undefined,
        severity: (req.query.severity as any) ?? undefined,
        detector: req.query.detector ? String(req.query.detector) : undefined,
      },
      Number(req.query.limit) || 200,
    ),
  }),
);

r.get('/issues/:id', reports, (req, res) => {
  const view = issueView(String(req.params.id));
  if (!view) return res.status(404).json({ error: { code: 'issue_not_found', message: 'Issue not found' } });
  res.json({ issue: view });
});

/** Run a sweep now, rather than waiting six hours to find out what the platform already knows about itself. */
r.post(
  '/run',
  settings,
  wrap(async (req, res) => {
    const body = validate(z.object({ fix: z.boolean().optional(), only: z.array(z.string().max(64)).max(20).optional() }), req.body ?? {});
    const sweep = runSweep({ trigger: `admin:${req.user!.id}`, fix: body.fix, only: body.only });
    audit(req.user!.id, 'selfheal.sweep', 'platform_sweep', sweep.id, {
      found: sweep.found,
      opened: sweep.opened,
      fixed: sweep.fixes.filter((x) => x.ok && x.changed > 0).length,
      resolved: sweep.resolved,
      detectorsFailed: sweep.detectorsFailed.length,
    });
    res.json(sweep);
  }),
);

/** "We have decided to live with this." Stays visible, with the reason and the name attached. */
r.post(
  '/issues/:id/accept',
  security,
  wrap(async (req, res) => {
    const body = validate(z.object({ reason: z.string().min(8).max(500), pin: z.string().optional() }), req.body);
    assertAdminStepUp(req.user!, body.pin, req);
    const issue = acceptIssue(String(req.params.id), body.reason, req.user!.id);
    audit(req.user!.id, 'selfheal.issue.accepted', 'platform_issue', issue.id, { reason: body.reason, detector: issue.detector, severity: issue.severity });
    res.json({ issue });
  }),
);

r.post(
  '/issues/:id/reopen',
  security,
  wrap(async (req, res) => {
    const body = validate(z.object({ reason: z.string().min(4).max(500), pin: z.string().optional() }), req.body);
    assertAdminStepUp(req.user!, body.pin, req);
    const issue = reopenIssue(String(req.params.id), body.reason, req.user!.id);
    audit(req.user!.id, 'selfheal.issue.reopened', 'platform_issue', issue.id, { reason: body.reason });
    res.json({ issue });
  }),
);

/**
 * Change the repair policy. Step-up protected because switching automatic repair off, or raising the cap, changes
 * how much the platform does to itself without being asked.
 */
r.put(
  '/policy',
  security,
  wrap(async (req, res) => {
    const body = validate(
      z.object({ enabled: z.boolean().optional(), maxFixesPerSweep: z.number().int().min(0).max(200).optional(), dryRun: z.boolean().optional(), pin: z.string().optional() }),
      req.body,
    );
    assertAdminStepUp(req.user!, body.pin, req);
    const { pin: _pin, ...patch } = body;
    res.json({ policy: setRemediationPolicy(patch, req.user!.id) });
  }),
);

/** Severities, for a console that should not hard-code them. */
r.get('/meta', reports, (_req, res) => res.json({ severities: SEVERITIES, detectors: selfHealStatus().detectors }));
