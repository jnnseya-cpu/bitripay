/**
 * Failed-attempt counting for the credentials that stand directly in front of money and accounts.
 *
 * Three things were being guessed without any limit worth the name. The transaction PIN is four to six digits and
 * authorises every transfer, cash-out and USSD payment; `assertPin` counted nothing. The two-factor code is six
 * digits and is the whole of the second factor; `completeTwoFactor` counted nothing either, and a ten-minute partial
 * token is long enough to cover most of a six-digit space at machine speed. Sign-in failures were counted, but in a
 * process-local map that emptied itself whenever it reached fifty thousand keys — which an attacker can arrange — and
 * under a key taken from the raw identifier, so the same account spelled two ways counted twice.
 *
 * The counters live in the database on purpose: a restart, a second instance and a flood of junk keys all leave them
 * standing. They are keyed on the account id wherever one is known, so no amount of respelling starts a fresh count.
 *
 * This is not a rate limiter. It does not care how fast attempts arrive or where from — only that a given account has
 * had more wrong answers than a person plausibly gives, after which that credential stops being answerable for a
 * while. Successful use clears the count, so nobody is punished for mistyping.
 */
import { getDb } from '../db';
import { now } from '../lib/ids';
import { AppError } from '../lib/errors';
import { recordEvent } from './events';

export type AttemptScope = 'pin' | 'two_factor' | 'login';

export interface AttemptPolicy {
  /** Wrong answers inside the window before the credential is locked. */
  maxFailures: number;
  /** How long a run of failures is remembered. */
  windowMs: number;
  /** How long the credential stops being answerable once the run is reached. */
  lockMs: number;
}

/**
 * Five wrong PINs is well past a fumble and far short of ten thousand. The lock is deliberately long relative to the
 * search space: at five tries per fifteen minutes a four-digit PIN takes over a year to walk, where before it took
 * minutes.
 */
export const PIN_POLICY: AttemptPolicy = { maxFailures: 5, windowMs: 15 * 60_000, lockMs: 15 * 60_000 };
/** A six-digit code with a thirty-second step: six tries allows for clock drift and a retyped digit, nothing more. */
export const TWO_FACTOR_POLICY: AttemptPolicy = { maxFailures: 6, windowMs: 15 * 60_000, lockMs: 15 * 60_000 };
/** Sign-in keeps the ten-in-fifteen-minutes it already had, now per account and now durable. */
export const LOGIN_POLICY: AttemptPolicy = { maxFailures: 10, windowMs: 15 * 60_000, lockMs: 15 * 60_000 };

interface Row {
  scope: string;
  subject: string;
  failures: number;
  first_failure_at: string;
  last_failure_at: string;
  locked_until: string | null;
}

const read = (scope: AttemptScope, subject: string): Row | undefined => getDb().prepare('SELECT * FROM auth_attempts WHERE scope = ? AND subject = ?').get(scope, subject) as Row | undefined;

const drop = (scope: AttemptScope, subject: string): void => {
  getDb().prepare('DELETE FROM auth_attempts WHERE scope = ? AND subject = ?').run(scope, subject);
};

export interface LockoutState {
  failures: number;
  locked: boolean;
  retryAfterSeconds: number;
}

/** What the register currently says about this subject, without changing it. */
export function lockoutState(scope: AttemptScope, subject: string, policy: AttemptPolicy): LockoutState {
  const row = read(scope, subject);
  if (!row) return { failures: 0, locked: false, retryAfterSeconds: 0 };
  const lockedUntil = row.locked_until ? Date.parse(row.locked_until) : 0;
  if (lockedUntil > Date.now()) return { failures: row.failures, locked: true, retryAfterSeconds: Math.max(1, Math.ceil((lockedUntil - Date.now()) / 1000)) };
  // The run has gone cold: the window elapsed without reaching the limit, or the lock has expired.
  if (Date.parse(row.last_failure_at) + policy.windowMs <= Date.now() || lockedUntil) return { failures: 0, locked: false, retryAfterSeconds: 0 };
  return { failures: row.failures, locked: false, retryAfterSeconds: 0 };
}

const MESSAGES: Record<AttemptScope, string> = {
  pin: 'Too many incorrect PIN attempts. Your PIN is locked for a short while; wait and try again, or change it in security settings.',
  two_factor: 'Too many incorrect authentication codes. Sign in again in a few minutes, or use one of your recovery codes.',
  login: 'Too many failed sign-in attempts for this account. Try again later or reset your password.',
};

/**
 * Refuse the attempt outright while the subject is locked.
 *
 * Call this *before* checking the credential, so a locked subject costs nothing to refuse and a wrong answer given
 * during a lock does not extend it.
 */
export function assertNotLockedOut(scope: AttemptScope, subject: string, policy: AttemptPolicy): void {
  const state = lockoutState(scope, subject, policy);
  if (!state.locked) return;
  throw new AppError(429, 'rate_limited', MESSAGES[scope], { retryAfterSeconds: state.retryAfterSeconds, scope: `auth_${scope}` });
}

/**
 * Record one wrong answer and report whether that closed the credential.
 *
 * Reaching the limit is a security event in its own right: somebody is working through a key space, and the account's
 * owner and the administrators should be able to see it after the fact.
 */
export function recordFailure(scope: AttemptScope, subject: string, policy: AttemptPolicy): LockoutState {
  const db = getDb();
  const at = now();
  const existing = read(scope, subject);
  const fresh = !existing || Date.parse(existing.last_failure_at) + policy.windowMs <= Date.now() || (existing.locked_until && Date.parse(existing.locked_until) <= Date.now());
  const failures = fresh ? 1 : existing!.failures + 1;
  const locked = failures >= policy.maxFailures;
  const lockedUntil = locked ? new Date(Date.now() + policy.lockMs).toISOString() : null;
  db.prepare(
    `INSERT INTO auth_attempts (scope, subject, failures, first_failure_at, last_failure_at, locked_until)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(scope, subject) DO UPDATE SET failures = excluded.failures, first_failure_at = excluded.first_failure_at,
       last_failure_at = excluded.last_failure_at, locked_until = excluded.locked_until`,
  ).run(scope, subject, failures, fresh ? at : existing!.first_failure_at, at, lockedUntil);
  if (locked) {
    recordEvent('auth', subject, `auth.${scope}.locked`, { type: 'system' }, { scope, failures, lockedUntil, windowMinutes: Math.round(policy.windowMs / 60_000) });
  }
  return { failures, locked, retryAfterSeconds: locked ? Math.ceil(policy.lockMs / 1000) : 0 };
}

/** A correct answer ends the run: nobody is locked out for mistyping before getting it right. */
export function clearFailures(scope: AttemptScope, subject: string): void {
  if (read(scope, subject)) drop(scope, subject);
}

/** Drop counters whose last failure is older than the retention window; called by the daily job. */
export function sweepAuthAttempts(retainHours = 48): number {
  const cutoff = new Date(Date.now() - retainHours * 3_600_000).toISOString();
  return getDb().prepare('DELETE FROM auth_attempts WHERE last_failure_at < ? AND (locked_until IS NULL OR locked_until < ?)').run(cutoff, now()).changes;
}
