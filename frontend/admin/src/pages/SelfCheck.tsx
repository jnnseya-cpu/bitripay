import { useState } from 'react';
import { tr } from '../lib/i18n';
import { api } from '../lib/api';
import { useStore } from '../lib/store';
import { Alert, Button, Chip, Field, KV, Modal, PageHeader, StatusBadge, StepUpButton, Switch, Table, Tabs, Textarea, fmtDate, useAsync } from '../components/ui';

type Tab = 'issues' | 'checks' | 'boundary' | 'sweeps';

const SEVERITY_KIND: Record<string, 'danger' | 'warning' | 'primary' | undefined> = { critical: 'danger', high: 'danger', medium: 'warning', low: undefined };

/**
 * What the platform has found wrong with itself.
 *
 * The page leads with the one thing that decides whether anything below it is worth reading: when the platform last
 * looked, and whether every check managed to run. A register that says "no issues" means nothing if the checks
 * stopped running a fortnight ago, so that is stated before the list rather than buried under it.
 */
export function SelfCheck() {
  const { toast } = useStore();
  const [tab, setTab] = useState<Tab>('issues');
  const [showClosed, setShowClosed] = useState(false);
  const [accepting, setAccepting] = useState<{ id: string; title: string; reason: string } | null>(null);

  const data = useAsync(() => api.get<any>('/api/admin/self-check'), []);
  const err = (e: any) => toast(e.message, 'error');
  const ok = (m: string) => {
    toast(m, 'success');
    data.reload();
  };

  const d = data.data;
  const stale = d?.status?.staleHours;
  const failing: string[] = d?.status?.detectorsFailing ?? [];
  const skipped: { detector: string; reason: string }[] = d?.status?.detectorsSkipped ?? [];
  const issues: any[] = (d?.issues ?? []).filter((i: any) => showClosed || i.status === 'open' || i.status === 'auto_fixed');

  return (
    <div>
      <PageHeader
        title={tr('Self-check')}
        subtitle={tr('What the platform has found wrong with itself, what it repaired, and what is waiting for a person.')}
        actions={
          <>
            <Button
              variant="secondary"
              onClick={() =>
                api
                  .post<any>('/api/admin/self-check/run', { fix: false })
                  .then((r) => ok(`${tr('Looked')}: ${r.found} ${tr('finding(s)')}, ${r.opened} ${tr('new')}`))
                  .catch(err)
              }
            >
              {tr('Look now (no repairs)')}
            </Button>
            <Button
              onClick={() =>
                api
                  .post<any>('/api/admin/self-check/run', {})
                  .then((r) => ok(`${tr('Swept')}: ${r.found} ${tr('found')}, ${r.fixes.filter((x: any) => x.ok && x.changed > 0).length} ${tr('repaired')}, ${r.resolved} ${tr('resolved')}`))
                  .catch(err)
              }
            >
              {tr('Sweep and repair')}
            </Button>
          </>
        }
      />

      {/* The honest headline: a clean register is only meaningful if something ran recently. */}
      {d && (
        <Alert kind={failing.length ? 'error' : stale === null ? 'warning' : stale > 24 ? 'warning' : d.summary.bySeverity.critical ? 'error' : d.summary.open ? 'warning' : 'success'}>
          {failing.length
            ? `${tr('Some checks are failing to run')}: ${failing.join(', ')}. ${tr('Nothing they look for is being checked, and their open issues are deliberately left open.')}`
            : stale === null
              ? tr('The platform has not looked at itself yet. An empty register is not a clean bill of health.')
              : stale > 24
                ? `${tr('Last looked')} ${stale} ${tr('hours ago. A register nothing has refreshed is not evidence of anything.')}`
                : d.summary.open === 0
                  ? `${tr('Every check ran')} ${stale} ${tr('hour(s) ago and found nothing open.')}`
                  : `${d.summary.open} ${tr('open')} — ${d.summary.bySeverity.critical} ${tr('critical')}, ${d.summary.bySeverity.high} ${tr('high')}, ${d.summary.bySeverity.medium} ${tr('medium')}, ${d.summary.bySeverity.low} ${tr('low')}. ${tr('Last looked')} ${stale} ${tr('hour(s) ago.')}`}
        </Alert>
      )}

      {skipped.length > 0 && (
        <Alert kind="info">
          {`${tr('Some checks do not apply to this deployment and reported nothing rather than guessing')}: ${skipped.map((x) => x.detector).join(', ')}. ${tr(
            'They read the server source, which a deployed build does not ship, so they are enforced on every commit by the test suite instead. Nothing they look for was resolved by this sweep.',
          )}`}
        </Alert>
      )}

      {d?.summary?.autoFixed > 0 && (
        <Alert kind="info">
          {`${d.summary.autoFixed} ${tr('issue(s) were repaired automatically and are waiting for the next sweep to confirm the repair held. They are not counted as resolved until it does.')}`}
        </Alert>
      )}

      {!d?.policy?.enabled && <Alert kind="warning">{tr('Automatic repair is switched off. Detection is still running, so the register below is current.')}</Alert>}
      {d?.policy?.dryRun && <Alert kind="info">{tr('Dry run: repairs are reported but not applied.')}</Alert>}

      <Tabs
        tabs={[
          { id: 'issues', label: tr('Issues') },
          { id: 'checks', label: tr('What is checked') },
          { id: 'boundary', label: tr('What may be repaired') },
          { id: 'sweeps', label: tr('History') },
        ]}
        value={tab}
        onChange={(v) => setTab(v as Tab)}
      />

      {tab === 'issues' && (
        <div className="card">
          <h4>{tr('Issues')}</h4>
          <p className="muted">
            {tr(
              'One row per fault, however many times it has been seen. An issue is closed only by a check that actually ran and did not find it again — a check that failed leaves its issues open, because “found nothing” and “never ran” look identical from outside.',
            )}
          </p>
          <div className="nowrap-head">
            <Table
              head={[tr('Severity'), tr('What'), tr('Area'), tr('Check'), tr('Seen'), tr('First seen'), tr('Last seen'), tr('Status'), '']}
              rows={issues.map((i) => [
                <Chip key="s" kind={SEVERITY_KIND[i.severity]}>
                  {i.severity}
                </Chip>,
                <div key="t">
                  <b>{i.title}</b>
                  <div className="muted" style={{ fontSize: 13 }}>
                    {i.detail}
                  </div>
                </div>,
                i.area,
                i.detector,
                i.occurrences,
                fmtDate(i.first_seen_at),
                fmtDate(i.last_seen_at),
                <StatusBadge key="st" status={i.status} />,
                i.status === 'open' || i.status === 'auto_fixed' ? (
                  <Button key="a" size="sm" variant="secondary" onClick={() => setAccepting({ id: i.id, title: i.title, reason: '' })}>
                    {tr('Accept')}
                  </Button>
                ) : (
                  i.resolution && (
                    <span key="r" className="muted" style={{ fontSize: 13 }}>
                      {i.resolution}
                    </span>
                  )
                ),
              ])}
              empty={d?.status?.lastSweepAt ? tr('Nothing is open. Every check ran and found nothing.') : tr('Nothing has been checked yet.')}
            />
          </div>
          <Switch
            on={showClosed}
            onChange={setShowClosed}
            label={`${tr('Also show closed issues')} (${(d?.issues ?? []).filter((i: any) => i.status === 'resolved' || i.status === 'accepted').length})`}
          />
        </div>
      )}

      {tab === 'checks' && (
        <div className="card">
          <h4>{tr('What is checked')}</h4>
          <p className="muted">{tr('Each of these exists because the fault it looks for has happened here, or because it would be invisible until it cost something.')}</p>
          <div className="nowrap-head">
            <Table
              head={[tr('Check'), tr('Area'), tr('Looks for'), tr('Repairs itself?')]}
              rows={(d?.status?.detectors ?? []).map((x: any) => [
                x.id,
                x.area,
                x.describe,
                x.fixer ? (
                  <Chip key="f" kind="success">
                    {x.fixer}
                  </Chip>
                ) : (
                  <span key="f" className="muted">
                    {tr('a person decides')}
                  </span>
                ),
              ])}
              empty={tr('No checks registered.')}
            />
          </div>
        </div>
      )}

      {tab === 'boundary' && (
        <div className="card">
          <h4>{tr('What may be repaired, and what may never be')}</h4>
          <p className="muted">
            {tr(
              'A repair declares every table it writes, and one that touches money, credentials, a module switch, an approved claim or the audit log is refused before it can run. This is the list the code enforces, not a description of it.',
            )}
          </p>
          <div className="grid cols-2">
            <div>
              <KV k={tr('Repairable')} v={(d?.boundary?.repairableTables ?? []).join(', ') || '—'} />
            </div>
            <div>
              <KV k={tr('Never repairable')} v={(d?.boundary?.neverRepairable ?? []).join(', ') || '—'} />
            </div>
          </div>
          <div className="nowrap-head mt">
            <Table
              head={[tr('Repair'), tr('What it does'), tr('Tables it writes'), tr('Schema changes')]}
              rows={(d?.boundary?.fixers ?? []).map((f: any) => [f.id, f.describe, (f.writes ?? []).join(', ') || tr('none'), (f.ddl ?? []).join('; ') || tr('none')])}
              empty={tr('No repairs registered.')}
            />
          </div>
          <h4 className="mt">{tr('Public API routes, and why each is public')}</h4>
          <div className="nowrap-head">
            <Table head={[tr('Mount'), tr('Why it carries no session guard')]} rows={Object.entries(d?.reviewedPublicMounts ?? {}).map(([m, why]) => [m, String(why)])} empty={tr('None.')} />
          </div>
          <h4 className="mt">{tr('Repair policy')}</h4>
          <div className="row">
            <StepUpButton
              variant={d?.policy?.enabled ? 'danger' : undefined}
              title={d?.policy?.enabled ? tr('Switch automatic repair off') : tr('Switch automatic repair on')}
              onConfirm={(pin) =>
                api
                  .put('/api/admin/self-check/policy', { enabled: !d?.policy?.enabled, pin })
                  .then(() => ok(d?.policy?.enabled ? tr('Automatic repair is off; detection continues') : tr('Automatic repair is on')))
                  .catch(err)
              }
            >
              {d?.policy?.enabled ? tr('Switch automatic repair off') : tr('Switch automatic repair on')}
            </StepUpButton>
            <StepUpButton
              variant="secondary"
              title={d?.policy?.dryRun ? tr('Apply repairs for real') : tr('Report repairs without applying them')}
              onConfirm={(pin) =>
                api
                  .put('/api/admin/self-check/policy', { dryRun: !d?.policy?.dryRun, pin })
                  .then(() => ok(tr('Saved')))
                  .catch(err)
              }
            >
              {d?.policy?.dryRun ? tr('Apply repairs for real') : tr('Dry run only')}
            </StepUpButton>
            <KV k={tr('Cap per sweep')} v={d?.policy?.maxFixesPerSweep ?? '—'} />
          </div>
        </div>
      )}

      {tab === 'sweeps' && (
        <div className="card">
          <h4>{tr('History')}</h4>
          <p className="muted">{tr('Every pass is kept, with which checks ran. A pass where a check failed is the one worth reading.')}</p>
          <div className="nowrap-head">
            <Table
              head={[tr('When'), tr('Trigger'), tr('Checks that ran'), tr('Checks that failed'), tr('Checks not applicable'), tr('Found'), tr('Repaired'), tr('Resolved')]}
              rows={(d?.sweeps ?? []).map((s: any) => {
                const failed = JSON.parse(s.detectors_failed || '[]');
                return [
                  fmtDate(s.finished_at ?? s.started_at),
                  s.trigger,
                  JSON.parse(s.detectors_run || '[]').length,
                  failed.length ? (
                    <Chip key="f" kind="danger">
                      {failed.map((x: any) => x.detector).join(', ')}
                    </Chip>
                  ) : (
                    '0'
                  ),
                  (() => {
                    const sk = JSON.parse(s.detectors_skipped || '[]');
                    return sk.length ? <Chip key="sk">{sk.map((x: any) => x.detector).join(', ')}</Chip> : '0';
                  })(),
                  s.found,
                  s.fixed,
                  s.resolved,
                ];
              })}
              empty={tr('Nothing has run yet.')}
            />
          </div>
        </div>
      )}

      <Modal open={!!accepting} onClose={() => setAccepting(null)} title={tr('Accept this issue')}>
        <Alert kind="warning">{tr('Accepting does not fix anything. It records that somebody decided to live with this fault, with their name and their reason, and the issue stays visible.')}</Alert>
        <p className="muted">{accepting?.title}</p>
        <Field label={tr('Why is this being accepted?')} hint={tr('Written for whoever reads this in six months, not for today.')}>
          <Textarea rows={3} value={accepting?.reason ?? ''} onChange={(e) => setAccepting((a) => (a ? { ...a, reason: e.target.value } : a))} />
        </Field>
        <StepUpButton
          title={tr('Accept this issue')}
          onConfirm={(pin) =>
            api
              .post(`/api/admin/self-check/issues/${accepting!.id}/accept`, { reason: accepting!.reason, pin })
              .then(() => {
                setAccepting(null);
                ok(tr('Accepted, with your reason on the record'));
              })
              .catch(err)
          }
        >
          {tr('Accept with step-up')}
        </StepUpButton>
      </Modal>
    </div>
  );
}
