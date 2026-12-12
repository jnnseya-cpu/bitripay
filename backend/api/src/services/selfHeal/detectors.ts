/**
 * What the platform checks about itself.
 *
 * Every detector here exists because the fault it looks for has actually happened in this repository, or because
 * it would be invisible until it cost something. They are deliberately boring and specific: a detector that
 * reports "something may be wrong somewhere" is noise, and noise is how a register stops being read.
 *
 * Each one declares whether it has a fixer. Most do not, and that is the honest answer — a wallet that does not
 * reconcile, a secret left at its development value, an administrator without a second factor and a route mounted
 * without a guard are all things a person must decide about. Only housekeeping is repaired automatically, and
 * `remediation.ts` enforces that boundary rather than trusting this file.
 */
import fs from 'node:fs';
import path from 'node:path';
import { getDb } from '../../db';
import { getChannelSettings } from '../settings';
import { config, assertProductionSecrets } from '../../config';
import { DEFAULT_MODULES, type ModuleFlags } from '../modules';
import { parseJson } from '../../lib/json';
import type { Finding, Severity } from './issues';

export interface Detector {
  id: string;
  area: string;
  /** What it looks for, in one line, shown in the console beside its result. */
  describe: string;
  run: () => Finding[];
  /**
   * Names the fixer in `remediation.ts` that can repair this class, or null when a person must decide. A detector
   * cannot grant itself repair powers: the fixer's own declaration of what it touches is what is checked.
   */
  fixer: string | null;
}

const SRC = path.resolve(__dirname, '../..');

/**
 * A source check cannot run on a build that ships no source, and must say so rather than guess.
 *
 * This was found by running the sweep against the compiled build: `dist/` contains no `.ts` files, so the walk
 * returned nothing. `modules.unenforced` then reported **every** module flag as unenforced, and the SQL and route
 * checks reported a clean platform — a security check silently passing because it could not find the code it is
 * meant to read. That is precisely the failure this whole engine exists to surface, so these checks now refuse to
 * produce a verdict instead of producing a false one. The refusal arrives as a `selfheal.detector_failed` issue,
 * which is visible, honest, and true.
 *
 * These three remain enforced on every commit by the test suite, where the source genuinely is present.
 */
export class SourceUnavailable extends Error {}

/** Below this, the tree is not a source tree. The server has hundreds of modules; a handful means we are in `dist`. */
const MIN_SOURCE_FILES = 50;

/** Walk the server source once per sweep. Tests are excluded: a reader in a test proves nothing about production. */
function serverSources(): { file: string; text: string }[] {
  const out: { file: string; text: string }[] = [];
  const walk = (dir: string) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (e.name !== 'tests' && e.name !== 'node_modules') walk(p);
      } else if (e.name.endsWith('.ts')) out.push({ file: path.relative(SRC, p), text: fs.readFileSync(p, 'utf8') });
    }
  };
  if (fs.existsSync(SRC)) walk(SRC);
  if (out.length < MIN_SOURCE_FILES)
    throw new SourceUnavailable(
      `this check reads the server source and found ${out.length} file(s) under ${SRC}; a deployed build ships compiled output only, so it cannot answer here. It is enforced on every commit by the test suite instead.`,
    );
  return out;
}

const f = (detector: string, area: string, severity: Severity, key: string, title: string, detail: string, evidence?: Record<string, unknown>): Finding => ({
  detector,
  area,
  severity,
  key,
  title,
  detail,
  evidence,
});

// ---------------------------------------------------------------------------------------------
// Money
// ---------------------------------------------------------------------------------------------

/**
 * Guardian's ledger invariants, read rather than re-run.
 *
 * The first version called `runGuardian()` here. That was duplicated work on the most expensive query in the
 * platform: a reconciliation is three full scans of every ledger entry — measured at **510 ms over 200,000 entries**
 * and growing linearly forever — and guardian already does it hourly and stores the result. Running a second one
 * every six hours bought no information and added a synchronous half-second to a table that only grows.
 *
 * Reading the stored check instead makes room for the question nothing else was asking: **has guardian run at
 * all?** A ledger integrity check that has quietly stopped is the same failure as a detector that has quietly
 * stopped, and far more serious. Silence is not health here either, so a stale or missing check is itself critical.
 */
export const GUARDIAN_MAX_AGE_HOURS = 3;

const ledgerDetector: Detector = {
  id: 'ledger.guardian',
  area: 'money',
  describe: 'Guardian has run recently, and its ledger invariants hold: balanced postings, wallet balances that match their lines, every captured intent posted',
  fixer: null,
  run: () => {
    const db = getDb();
    const row = db.prepare('SELECT id, ok, findings, halted, created_at FROM guardian_checks ORDER BY created_at DESC LIMIT 1').get() as
      { id: string; ok: number; findings: string; halted: number; created_at: string } | undefined;
    // An unchecked ledger with nothing in it has nothing that could be wrong. Reporting a critical on a freshly
    // installed platform would be true and useless, and the severity has to mean something to be read at all.
    const entries = db.prepare('SELECT COUNT(*) c FROM ledger_entries').pluck().get() as number;
    if (!row)
      return entries === 0
        ? []
        : [
            f(
              'ledger.guardian',
              'money',
              'critical',
              'never_run',
              'The ledger has never been checked',
              `There are ${entries} ledger entries and guardian has no recorded check at all, so nothing is known about whether they balance.`,
              { entries },
            ),
          ];
    const ageHours = (Date.now() - Date.parse(row.created_at)) / 3_600_000;
    if (ageHours > GUARDIAN_MAX_AGE_HOURS && entries > 0)
      return [
        f(
          'ledger.guardian',
          'money',
          'critical',
          'stale',
          'The ledger has not been checked recently',
          `Guardian runs hourly; its last check was ${Math.round(ageHours)} hours ago. Until it runs, a clean register says nothing about the ledger.`,
          { lastCheck: row.created_at, ageHours: Math.round(ageHours), guardianCheck: row.id },
        ),
      ];
    const findings = parseJson<{ kind: string; ref: string; detail: string }[]>(row.findings, []);
    return findings.map((x) =>
      f('ledger.guardian', 'money', 'critical', `${x.kind}:${x.ref}`, `Ledger: ${x.kind.replace(/_/g, ' ')}`, x.detail, {
        kind: x.kind,
        ref: x.ref,
        guardianCheck: row.id,
        halted: Boolean(row.halted),
      }),
    );
  },
};

// ---------------------------------------------------------------------------------------------
// Controls that report a state they do not hold
// ---------------------------------------------------------------------------------------------

/**
 * Every module switch the console offers must be read somewhere on the server.
 *
 * This is the check that caught `kyc` (read in one interface only, while the API kept accepting submissions) and
 * `referrals` (read nowhere at all, so rewards kept leaving the treasury after the programme was switched off). A
 * control that reports a state it does not enforce is worse than no control, because somebody acts on it.
 */
const moduleDetector: Detector = {
  id: 'modules.unenforced',
  area: 'controls',
  describe: 'Every module flag the console presents is read somewhere on the server',
  fixer: null,
  run: () => {
    const corpus = serverSources()
      .filter((s) => !s.file.endsWith('services/modules.ts'))
      .map((s) => s.text)
      .join('\n');
    return (Object.keys(DEFAULT_MODULES) as (keyof ModuleFlags)[])
      .filter((k) => !new RegExp(`requireModule\\('${k}'\\)|modules\\.${k}\\b|getModules\\(\\)\\.${k}\\b`).test(corpus))
      .map((k) =>
        f(
          'modules.unenforced',
          'controls',
          'high',
          String(k),
          `Module switch "${k}" is not enforced on the server`,
          'The console offers this switch but no server-side code reads it, so switching it off changes nothing an API caller would notice.',
          { module: k },
        ),
      );
  },
};

// ---------------------------------------------------------------------------------------------
// Security posture
// ---------------------------------------------------------------------------------------------

/** Development secrets and the sample administrator password. Production refuses to boot on these; a sandbox does not. */
const secretsDetector: Detector = {
  id: 'security.secrets',
  area: 'security',
  describe: 'Signing secrets and the administrator password are not development values',
  fixer: null,
  run: () =>
    assertProductionSecrets({ isProduction: false, jwtSecret: config.jwtSecret, appSecret: config.appSecret, admin: { password: config.admin.password } }).map((problem) =>
      f('security.secrets', 'security', 'critical', problem.split(' ')[0], 'Weak platform secret', problem, { problem }),
    ),
};

/**
 * A feature-phone channel that is switched on with no shared secret.
 *
 * USSD and inbound SMS both ship enabled, and until December 2026 an unset secret meant "do not check" — so a fresh
 * install answered both from anyone who could reach the port. The caller states which MSISDN is on the line, so that
 * was a stranger's menu in a stranger's name, with only the transaction PIN behind it. Both channels now refuse
 * traffic until a secret is configured, which closes the hole and leaves a channel that silently does nothing: this
 * detector is what makes that state visible in the console instead of being found by a customer who cannot pay.
 */
const channelSecretDetector: Detector = {
  id: 'security.channel_secrets',
  area: 'security',
  describe: 'Every enabled feature-phone channel has a shared secret, so it can actually accept traffic',
  fixer: null,
  run: () => {
    const channels = getChannelSettings();
    const out: Finding[] = [];
    for (const [key, label] of [
      ['ussd', 'USSD'],
      ['sms', 'Inbound SMS'],
    ] as const) {
      const channel = channels[key] as { enabled?: boolean; secret?: string };
      if (!channel?.enabled) continue;
      if (channel.secret) continue;
      out.push(
        f(
          'security.channel_secrets',
          'security',
          'high',
          key,
          `${label} is switched on with no shared secret`,
          `${label} refuses every request until a secret is set in Console › Channels and given to the aggregator. Nothing can use the channel in the meantime. Before this was enforced, an unset secret meant the channel accepted anyone, and the caller chooses which phone number it claims to be.`,
          { channel: key },
        ),
      );
    }
    return out;
  },
};

/**
 * An administrator without a second factor.
 *
 * Two administrators with no second factor is the highest-value credential target on a payment platform, and it is
 * the one finding on this list that nothing in the code can fix: only the account holder can enrol.
 */
const adminMfaDetector: Detector = {
  id: 'security.admin_mfa',
  area: 'security',
  describe: 'Every administrator has a second factor enrolled',
  fixer: null,
  run: () => {
    const rows = getDb()
      // `is_system = 0`: the treasury, fee and escrow accounts carry the admin role so their postings are
      // attributable, but nobody signs in as them and they have no second factor to enrol. Flagging them would be
      // three permanent criticals nobody can ever clear.
      .prepare("SELECT id, email, two_factor_enabled, pin_hash IS NOT NULL AS has_pin FROM users WHERE role IN ('admin', 'super_admin') AND status != 'closed' AND is_system = 0")
      .all() as { id: string; email: string; two_factor_enabled: number; has_pin: number }[];
    const out: Finding[] = [];
    for (const r of rows) {
      // The address is the account's identity to an administrator reading this, and it is already visible to anyone
      // who can see this register — but it is personal data, so only the local part is kept in the evidence.
      const masked = r.email.replace(/^(.{1,2})[^@]*(@.*)$/, '$1***$2');
      if (!r.two_factor_enabled)
        out.push(f('security.admin_mfa', 'security', 'high', `mfa:${r.id}`, 'Administrator without a second factor', `${masked} can sign in with a password alone.`, { admin: masked }));
      if (!r.has_pin)
        out.push(
          f('security.admin_mfa', 'security', 'high', `pin:${r.id}`, 'Administrator without a transaction PIN', `${masked} cannot complete a step-up, so four-eyes approvals are blocked for them.`, {
            admin: masked,
          }),
        );
    }
    return out;
  },
};

/**
 * SQL interpolation of the two shapes that are actually dangerous.
 *
 * Every query here goes through prepared statements, which is what makes injection a non-event. But this codebase
 * legitimately interpolates *clauses* — `WHERE ${where.join(' AND ')}` assembled from literal conditions, with
 * every value bound through `params` — and a detector that flagged those reported 57 criticals on a clean tree,
 * which is how a register gets muted in its first week.
 *
 * So only two shapes are reported, and both are unambiguous:
 *
 *  - **A quoted interpolation** — `'${…}'` inside the SQL. A bound parameter never needs quotation marks; quoting
 *    one is the classic injection shape and has no safe reading.
 *  - **A request value interpolated directly** — `req.`, `body.`, `query.`, `params.` or a `String(…)` of one
 *    appearing inside the template rather than being passed as a parameter.
 *
 * This is a shape check, not a proof. It cannot see a tainted value that arrived through three function calls, and
 * saying so is more useful than implying the class is closed.
 */
const sqlDetector: Detector = {
  id: 'security.sql_interpolation',
  area: 'security',
  describe: 'No SQL is built by string interpolation; only generated placeholder lists are allowed',
  fixer: null,
  run: () => {
    const out: Finding[] = [];
    const REQUEST_VALUE = /\b(req|request)\.(query|body|params|headers)\b|\bString\(\s*(req|request)\./;
    for (const { file, text } of serverSources()) {
      for (const m of text.matchAll(/\.prepare\(\s*`([^`]*)`/g)) {
        const sql = m[1];
        if (!sql.includes('${')) continue;
        const quoted = /['"]\$\{[^}]*\}['"]/.test(sql);
        const substitutions = [...sql.matchAll(/\$\{([^}]*)\}/g)].map((x) => x[1]);
        // `${req.query.state ? 'WHERE sync_state = ?' : ''}` chooses between two literal clauses and binds the
        // value separately. The request value is the *condition*, never the output, so it reaches no SQL.
        const selectsLiteralClause = (x: string) => /\?\s*(['"])[^'"]*\1\s*:\s*(['"])[^'"]*\2\s*$/.test(x.trim());
        const requestValue = substitutions.filter((x) => REQUEST_VALUE.test(x) && !selectsLiteralClause(x));
        if (!quoted && !requestValue.length) continue;
        const line = text.slice(0, m.index ?? 0).split('\n').length;
        const why = quoted ? 'a parameter is quoted inside the SQL, which a bound parameter never needs' : `a request value is interpolated: ${requestValue.join(', ')}`;
        out.push(
          f('security.sql_interpolation', 'security', 'critical', `${file}:${line}`, 'SQL interpolates a value instead of binding it', `${file}:${line}: ${why}.`, {
            file,
            line,
            shape: quoted ? 'quoted_interpolation' : 'request_value',
            substitutions,
          }),
        );
      }
    }
    return out;
  },
};

/**
 * Routes mounted under /api with no authentication guard.
 *
 * Four are public by design and are listed here with the reason, so the detector reports what is **new** rather
 * than re-reporting a decision somebody already made. That is the difference between a check that gets read and
 * one that gets muted.
 */
export const REVIEWED_PUBLIC_MOUNTS: Record<string, string> = {
  '/api': 'Public configuration, translations and brand assets. No account data is served here.',
  '/api/pay': 'The payer may be a guest on the hosted checkout; `optionalAuth` plus rate limits, and the payer’s own institution authorises the debit.',
  '/api/webhooks': 'Inbound provider callbacks, authenticated by signature rather than by session.',
  '/api/blog': 'Published content, the same as the website serves.',
};

const GUARDS = /requireAuth|requireAdmin|requireApiKey|requireScope|requireMerchant|verifySignature|requireDevice|requireChannelKey|requirePermission|requireOperator|optionalAuth/;

const routeDetector: Detector = {
  id: 'routes.unguarded',
  area: 'security',
  describe: 'Every /api mount carries an authentication guard, or is on the reviewed public list with its reason',
  fixer: null,
  run: () => {
    const appFile = path.join(SRC, 'app.ts');
    if (!fs.existsSync(appFile))
      throw new SourceUnavailable(`this check reads ${appFile}, which a deployed build does not ship, so it cannot answer here. It is enforced on every commit by the test suite instead.`);
    const app = fs.readFileSync(appFile, 'utf8');
    const imports = new Map<string, string>();
    for (const m of app.matchAll(/import\s*\{([^}]+)\}\s*from\s*'(\.[^']+)'/g)) for (const name of m[1].split(',').map((s) => s.trim().split(' as ').pop()!.trim())) imports.set(name, m[2]);

    const out: Finding[] = [];
    for (const line of app.split('\n')) {
      const m = line.match(/app\.use\('(\/api[^']*)'\s*,(.+)\);?\s*$/);
      if (!m) continue;
      const mount = m[1];
      if (mount in REVIEWED_PUBLIC_MOUNTS) continue;
      const names = [...m[2].matchAll(/\b([A-Za-z_][A-Za-z0-9_]*(?:Router|V1|Api))\b/g)].map((x) => x[1]);
      const varName = names[names.length - 1];
      if (!varName) continue;
      if (GUARDS.test(m[2])) continue;
      const rel = imports.get(varName);
      // A router may be a file or a directory with an index; resolve both before concluding anything.
      const candidates = rel ? [path.join(SRC, `${rel}.ts`), path.join(SRC, rel, 'index.ts')] : [];
      const found = candidates.find((p) => fs.existsSync(p));
      if (!found) {
        // A router composed inline in app.ts (`const partnerV1 = express.Router()`) has no file of its own. It is
        // exactly as guarded as the sub-routers it mounts, so resolve each of those and require all of them.
        const subs = [...app.matchAll(new RegExp(`\\b${varName}\\.use\\(([A-Za-z_][A-Za-z0-9_]*)\\)`, 'g'))].map((x) => x[1]);
        if (subs.length) {
          const unguardedSubs = subs.filter((sub) => {
            const subRel = imports.get(sub);
            const subFile = subRel ? [path.join(SRC, `${subRel}.ts`), path.join(SRC, subRel, 'index.ts')].find((x) => fs.existsSync(x)) : undefined;
            return !subFile || !GUARDS.test(fs.readFileSync(subFile, 'utf8'));
          });
          if (!unguardedSubs.length) continue;
          out.push(
            f('routes.unguarded', 'security', 'high', `mount:${mount}`, 'API route mounted without an authentication guard', `${mount} composes ${unguardedSubs.join(', ')}, which apply no guard.`, {
              mount,
              router: varName,
              unguarded: unguardedSubs,
            }),
          );
          continue;
        }
        out.push(
          f('routes.unguarded', 'security', 'medium', `unresolved:${mount}`, 'Mounted router could not be read', `${mount} mounts ${varName}, whose guards this check could not establish.`, {
            mount,
            router: varName,
          }),
        );
        continue;
      }
      if (!GUARDS.test(fs.readFileSync(found, 'utf8')))
        out.push(
          f(
            'routes.unguarded',
            'security',
            'high',
            `mount:${mount}`,
            'API route mounted without an authentication guard',
            `${mount} mounts ${varName} and neither the mount nor ${path.relative(SRC, found)} applies a guard.`,
            {
              mount,
              router: varName,
              file: path.relative(SRC, found),
            },
          ),
        );
    }
    return out;
  },
};

// ---------------------------------------------------------------------------------------------
// Housekeeping — the only class with a fixer
// ---------------------------------------------------------------------------------------------

/**
 * Hot queries that stopped using an index.
 *
 * A missing index fails nothing: the query returns the right answer and simply reads more of the table every
 * month, so there is no symptom until it hurts. The plan is therefore checked directly, and this is the one fault
 * class with a safe repair — an index is additive, idempotent and reversible.
 */
export interface IndexedQuery {
  name: string;
  sql: string;
  params: unknown[];
  /** The repair, if the plan is a scan. Must be `CREATE INDEX IF NOT EXISTS`. */
  createIndex: string;
}

export const INDEXED_QUERIES: IndexedQuery[] = [
  {
    name: 'trend.collect.events',
    sql: 'SELECT substr(occurred_at, 1, 10) d, type, COUNT(*) c FROM domain_events WHERE occurred_at >= ? GROUP BY d, type',
    params: ['x'],
    createIndex: 'CREATE INDEX IF NOT EXISTS idx_domain_events_occurred ON domain_events (occurred_at, type)',
  },
  {
    name: 'trend.collect.tickets',
    sql: 'SELECT substr(created_at, 1, 10) d, category, COUNT(*) c FROM support_tickets WHERE created_at >= ? GROUP BY d, category',
    params: ['x'],
    createIndex: 'CREATE INDEX IF NOT EXISTS idx_support_tickets_created ON support_tickets (created_at, category)',
  },
  {
    name: 'trend.retention.sweep',
    sql: 'DELETE FROM ti_observations WHERE window_end < ?',
    params: ['x'],
    createIndex: 'CREATE INDEX IF NOT EXISTS ti_observations_retention ON ti_observations (window_end)',
  },
  {
    name: 'issues.triage',
    sql: "SELECT * FROM platform_issues WHERE status = 'open' ORDER BY last_seen_at DESC LIMIT 1",
    params: [],
    createIndex: 'CREATE INDEX IF NOT EXISTS platform_issues_triage ON platform_issues (status, severity, last_seen_at)',
  },
];

const indexDetector: Detector = {
  id: 'db.index_missing',
  area: 'performance',
  describe: 'Queries that must seek an index still do, rather than scanning a table that grows every month',
  fixer: 'createMissingIndexes',
  run: () => {
    const db = getDb();
    const out: Finding[] = [];
    for (const q of INDEXED_QUERIES) {
      let plan = '';
      try {
        plan = (db.prepare(`EXPLAIN QUERY PLAN ${q.sql}`).all(...q.params) as { detail: string }[]).map((r) => r.detail).join(' | ');
      } catch (err) {
        out.push(f('db.index_missing', 'performance', 'low', `unreadable:${q.name}`, 'Query plan could not be read', `${q.name}: ${(err as Error).message}`, { query: q.name }));
        continue;
      }
      if (/SEARCH/.test(plan)) continue;
      out.push(f('db.index_missing', 'performance', 'medium', q.name, 'A hot query is scanning instead of seeking', `${q.name} plans as: ${plan}`, { query: q.name, plan, repair: q.createIndex }));
    }
    return out;
  },
};

/**
 * Ephemeral rows kept past any use.
 *
 * One-time codes, nonces and finished sessions. All non-financial, all with an expiry of their own, so deleting
 * them past it is housekeeping rather than a decision.
 *
 * `revoked_sessions` is **deliberately absent**. A revocation list is a security control, and a fixer that shrank
 * it would be creating exactly the hole it looks like it is tidying. Its growth is worth watching; its contents are
 * not for an automatic job to decide about.
 */
export const EPHEMERAL_TABLES: { table: string; column: string; retainHours: number }[] = [
  { table: 'otp_codes', column: 'expires_at', retainHours: 72 },
  { table: 'evidence_nonces', column: 'created_at', retainHours: 24 * 7 },
  { table: 'offline_nonces', column: 'created_at', retainHours: 24 * 30 },
  { table: 'ussd_sessions', column: 'updated_at', retainHours: 24 * 7 },
  { table: 'lite_sessions', column: 'created_at', retainHours: 24 * 30 },
];

const staleDetector: Detector = {
  id: 'db.stale_rows',
  area: 'housekeeping',
  describe: 'One-time codes, nonces and finished sessions are not kept past any use',
  fixer: 'pruneEphemeral',
  run: () => {
    const db = getDb();
    const out: Finding[] = [];
    for (const t of EPHEMERAL_TABLES) {
      const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(t.table);
      if (!exists) continue;
      const cutoff = new Date(Date.now() - t.retainHours * 3_600_000).toISOString();
      let n = 0;
      try {
        n = db.prepare(`SELECT COUNT(*) c FROM ${t.table} WHERE ${t.column} < ?`).pluck().get(cutoff) as number;
      } catch {
        continue; // the column is not there on this schema version; nothing to say about it
      }
      if (n < 500) continue; // below this it is not worth an administrator's attention
      out.push(
        f('db.stale_rows', 'housekeeping', 'low', t.table, 'Ephemeral rows kept past any use', `${t.table} holds ${n} row(s) older than ${t.retainHours} hours.`, {
          table: t.table,
          rows: n,
          retainHours: t.retainHours,
        }),
      );
    }
    return out;
  },
};

export const DETECTORS: Detector[] = [ledgerDetector, moduleDetector, secretsDetector, adminMfaDetector, sqlDetector, routeDetector, indexDetector, staleDetector, channelSecretDetector];
export const detectorById = (id: string): Detector | undefined => DETECTORS.find((d) => d.id === id);
