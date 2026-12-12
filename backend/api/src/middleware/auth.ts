import type { Request, Response, NextFunction } from 'express';
import { verifyToken, type TokenPayload } from '../lib/jwt';
import { forbidden, unauthorized } from '../lib/errors';
import { findUserById, isMerchantRole, MERCHANT_ROLES, type UserRow } from '../services/users';
import { getDb } from '../db';
import { sha256 } from '../lib/crypto';
import { getClientIp } from '../lib/http';
import { now } from '../lib/ids';
import { getAppSettings, getSecuritySettings } from '../services/settings';
import type { Role, OrgPermission, OrgRole } from '@bitripay/shared';
import type { ApiKeyScope } from '../services/merchant';
import { findOrganisationForOwner, hasOrgPermission, resolveMembership, type OrganisationRow } from '../services/organisations';
import { resolveConnectedAccount } from '../services/platform';

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      user?: UserRow;
      /** The signed-in person when the request acts for an organisation (req.user is then the organisation's owner account). */
      actor?: UserRow;
      /** The organisation the request acts for: the caller's own (merchant-class accounts, API keys) or the one they are a member of. */
      organisation?: OrganisationRow;
      organisationRole?: OrgRole;
      organisationPermissions?: string[];
      /** Set when an API key acts for a connected account (`BitriPay-Account: acct_…`): req.user is then the customer, req.actor the platform. */
      connectedAccountId?: string;
      apiKeyId?: string;
      apiKeyKind?: 'secret' | 'publishable' | 'restricted';
      apiKeyScopes?: string[];
      apiKeyMode?: 'live' | 'test';
      authVia?: 'jwt' | 'api_key';
      /** The verified token of a signed-in person (absent for API keys); `session.jti` is what sign-out revokes. */
      session?: TokenPayload;
    }
  }
}

/** Whether this token was signed out (`POST /api/auth/logout`). Tokens issued before session ids existed carry none and pass. */
export function isSessionRevoked(payload: TokenPayload): boolean {
  if (!payload.jti) return false;
  return Boolean(getDb().prepare('SELECT 1 FROM revoked_sessions WHERE jti = ?').get(payload.jti));
}

/**
 * Sign out the one token in hand: its session id is kept until the token's own expiry, so a stolen or forgotten copy
 * stops working now instead of in seven days. Other devices of the same person keep their sessions
 * (`POST /api/account/sessions/revoke` is the sign-out-everywhere). Expired rows are swept on every call.
 */
export function revokeSession(payload: TokenPayload): boolean {
  if (!payload.jti) return false;
  const db = getDb();
  const at = now();
  db.prepare('DELETE FROM revoked_sessions WHERE expires_at < ?').run(at);
  const expiresAt = payload.exp ? new Date(payload.exp * 1000).toISOString() : new Date(Date.now() + 7 * 24 * 3600 * 1000).toISOString();
  db.prepare('INSERT OR IGNORE INTO revoked_sessions (jti, user_id, revoked_at, expires_at) VALUES (?, ?, ?, ?)').run(payload.jti, payload.sub, at, expiresAt);
  return true;
}

/** Surfaces where a member of a merchant-class organisation acts for it with their own session (§44). */
const MERCHANT_SURFACES = ['/api/v1', '/v1'];
/** Surfaces where a member of an agent organisation (counter staff) acts for the agent: the till, float, pickups and the payout queue. */
const AGENT_SURFACES = ['/api/agents/me', '/api/risk/agents/me', '/api/payouts/agent', '/api/insights/float-outlook'];
/** Shared: the organisation itself (members, roles), whichever kind the person belongs to. */
const SHARED_SURFACES = ['/api/organisations'];

const under = (path: string, prefixes: readonly string[]) => prefixes.some((p) => path === p || path.startsWith(`${p}/`));

/**
 * Resolve the organisation context. Merchant-class accounts, agents and API keys act for the organisation they own
 * with every permission. A personal account that is a member of an organisation acts for it on that organisation's
 * surfaces (merchant surfaces for a shop, the till surfaces for an agent): the request runs as the owner account
 * (every merchant and agent table is keyed on it) while `req.actor` keeps the human for audit and step-up, and
 * `req.organisationRole` / `req.organisationPermissions` drive `requireOrgPermission`. Elsewhere (their wallet,
 * profile, security settings) members stay themselves.
 */
export function resolveOrganisationContext(req: Request, user: UserRow): UserRow {
  if (user.role === 'admin') return user;
  const header = req.headers['x-organisation-id'];
  const requested = typeof header === 'string' && header ? header : null;
  if (req.authVia === 'api_key') {
    // A platform key acting for one of its connected accounts: the request runs as the customer (merchant of record),
    // the platform stays the actor for audit, and it holds the administrator permissions of that organisation.
    const accountHeader = req.headers['bitripay-account'];
    if (typeof accountHeader === 'string' && accountHeader) {
      const c = resolveConnectedAccount(user, accountHeader.trim());
      req.actor = user;
      req.organisation = c.organisation;
      req.organisationRole = 'administrator';
      req.organisationPermissions = c.permissions;
      req.connectedAccountId = c.account.id;
      return c.user;
    }
  }
  if (req.authVia === 'api_key' || isMerchantRole(user.role) || user.role === 'agent') {
    const own = findOrganisationForOwner(user.id);
    // An owner acts for its own organisation unless the session explicitly picks another workspace it belongs to
    // (a developer account integrating several clients); API keys always act for the organisation that issued them.
    if (req.authVia === 'jwt' && requested && own?.id !== requested) return actAsMember(req, user, resolveMembership(user, requested, 'any'));
    if (own) {
      req.organisation = own;
      req.organisationRole = 'owner';
      req.organisationPermissions = ['*'];
    }
    return user;
  }
  const path = (req.originalUrl || req.url || '').split('?')[0];
  const surface = under(path, MERCHANT_SURFACES) ? 'merchant' : under(path, AGENT_SURFACES) ? 'agent' : under(path, SHARED_SURFACES) ? 'any' : null;
  if (!surface) return user;
  return actAsMember(req, user, resolveMembership(user, requested, surface));
}

/** Runs the request as the organisation's owner account with the person kept as `req.actor`; the person stays themselves when the owner is unavailable. */
function actAsMember(req: Request, user: UserRow, membership: ReturnType<typeof resolveMembership>): UserRow {
  if (!membership) return user;
  const principal = findUserById(membership.organisation.owner_user_id);
  if (!principal || principal.status !== 'active') return user;
  req.actor = user;
  req.organisation = membership.organisation;
  req.organisationRole = membership.role;
  req.organisationPermissions = membership.permissions;
  return principal;
}

function resolveBearer(req: Request): UserRow | null {
  const header = req.headers.authorization;
  if (!header?.startsWith('Bearer ')) return null;
  const token = header.slice(7).trim();
  // Merchant API keys: sk_/rk_/pk_ (secret, restricted, publishable) in live or test mode; legacy bp_ keys are secret keys.
  if (/^(bp|sk|rk|pk)_(live|test)_/.test(token)) {
    const row = getDb().prepare('SELECT * FROM api_keys WHERE key_hash = ? AND revoked_at IS NULL').get(sha256(token)) as any;
    if (!row) throw unauthorized('Invalid API key', 'invalid_api_key');
    if (row.ip_allowlist) {
      let allowed: string[] = [];
      try {
        allowed = JSON.parse(row.ip_allowlist);
      } catch {
        allowed = [];
      }
      // Resolved through the trusted-hop setting, not read straight off the header: taking the caller's first
      // X-Forwarded-For entry meant the allowlist could be satisfied by claiming an address on it.
      const ip = getClientIp(req);
      if (allowed.length && !allowed.includes(ip)) throw forbidden('This API key cannot be used from this IP address', 'ip_not_allowed');
    }
    getDb().prepare('UPDATE api_keys SET last_used_at = ? WHERE id = ?').run(now(), row.id);
    req.apiKeyId = row.id;
    req.apiKeyKind = row.kind ?? 'secret';
    req.apiKeyMode = row.mode === 'test' ? 'test' : 'live';
    try {
      req.apiKeyScopes = JSON.parse(row.scopes || '["*"]');
    } catch {
      req.apiKeyScopes = ['*'];
    }
    req.authVia = 'api_key';
    return findUserById(row.user_id) ?? null;
  }
  const payload = verifyToken(token);
  if (!payload) throw unauthorized('Session expired. Please sign in again.', 'invalid_token');
  if (payload.mfa) throw unauthorized('Two-factor authentication required', 'mfa_required');
  if (isSessionRevoked(payload)) throw unauthorized('Session expired. Please sign in again.', 'invalid_token');
  req.authVia = 'jwt';
  req.session = payload;
  const user = findUserById(payload.sub) ?? null;
  // Password change, sign-out everywhere and closure invalidate every token issued before that moment.
  if (user?.status === 'closed') throw forbidden('This account has been closed', 'account_closed');
  // Second resolution (JWT iat): a token issued in a second strictly before the invalidation is refused.
  if (user?.sessions_invalidated_at && payload.iat !== undefined && payload.iat < Math.floor(Date.parse(user.sessions_invalidated_at) / 1000))
    throw unauthorized('Session expired. Please sign in again.', 'invalid_token');
  return user;
}

export function optionalAuth(req: Request, _res: Response, next: NextFunction) {
  try {
    const user = resolveBearer(req);
    if (user && user.status === 'active') req.user = resolveOrganisationContext(req, user);
    next();
  } catch (err) {
    next(err);
  }
}

export function requireAuth(req: Request, _res: Response, next: NextFunction) {
  try {
    const user = resolveBearer(req);
    if (!user) throw unauthorized();
    if (user.status === 'suspended') throw forbidden('Your account has been suspended', 'account_suspended');
    assertTwoFactorPolicy(req, user);
    const app = getAppSettings();
    if (app.maintenanceMode && user.role !== 'admin' && req.method !== 'GET') {
      throw forbidden('The platform is under maintenance. Please try again later.', 'maintenance');
    }
    req.user = resolveOrganisationContext(req, user);
    next();
  } catch (err) {
    next(err);
  }
}

/**
 * Paths an account that must enable 2FA may still reach: the 2FA setup itself, its own profile, sign-out and what the
 * settings page needs to render (`/api/auth/me`, `/api/config`).
 */
const TWO_FACTOR_EXEMPT: { method?: string; test: (path: string) => boolean }[] = [
  { test: (p) => p.startsWith('/api/account/2fa/') },
  { method: 'GET', test: (p) => p === '/api/account/profile' },
  { test: (p) => p === '/api/auth/logout' },
  { test: (p) => p === '/api/auth/me' },
  { test: (p) => p === '/api/config' },
];

/** Whether an account of a required role is past its grace period without 2FA (null when the policy does not apply). */
export function twoFactorDeadline(user: Pick<UserRow, 'role' | 'two_factor_enabled' | 'created_at'>): { required: boolean; deadline: string | null; overdue: boolean } {
  const s = getSecuritySettings();
  const required = isMerchantRole(user.role) ? s.require2fa.merchant : user.role === 'agent' ? s.require2fa.agent : user.role === 'admin' ? s.require2fa.admin : false;
  if (!required || user.two_factor_enabled) return { required, deadline: null, overdue: false };
  const deadline = new Date(Date.parse(user.created_at) + Math.max(0, s.graceDays) * 86_400_000).toISOString();
  return { required, deadline, overdue: Date.now() >= Date.parse(deadline) };
}

/**
 * 2FA policy: when the security settings require two-factor authentication for the account's role and the grace
 * period since account creation has passed, session requests are refused with 403 two_factor_required until the
 * account enables it. Machine credentials (API keys) are not human sessions and are not affected.
 */
function assertTwoFactorPolicy(req: Request, user: UserRow) {
  if (req.authVia === 'api_key') return;
  const path = (req.originalUrl || req.url || '').split('?')[0];
  if (TWO_FACTOR_EXEMPT.some((e) => (!e.method || e.method === req.method) && e.test(path))) return;
  const policy = twoFactorDeadline(user);
  if (policy.overdue) throw forbidden('Two-factor authentication is required for your account. Enable it in Settings › Security to continue.', 'two_factor_required');
}

/** Resolves the partially-authenticated user during the 2FA step of login. */
export function requireMfaToken(req: Request, _res: Response, next: NextFunction) {
  const header = req.headers.authorization;
  if (!header?.startsWith('Bearer ')) return next(unauthorized());
  const payload = verifyToken(header.slice(7).trim());
  if (!payload) return next(unauthorized('Session expired', 'invalid_token'));
  // Only the ten-minute partial token issued by the password step belongs here. It used to accept any valid token,
  // including a full session, and it ignored both sign-out and the account's status.
  if (payload.mfa !== true) return next(unauthorized('Two-factor authentication is not in progress', 'invalid_token'));
  if (isSessionRevoked(payload)) return next(unauthorized('Session expired', 'invalid_token'));
  const user = findUserById(payload.sub);
  if (!user) return next(unauthorized());
  if (user.status === 'suspended') return next(forbidden('Your account has been suspended', 'account_suspended'));
  if (user.status === 'closed') return next(forbidden('This account has been closed', 'account_closed'));
  if (user.sessions_invalidated_at && payload.iat !== undefined && payload.iat < Math.floor(Date.parse(user.sessions_invalidated_at) / 1000))
    return next(unauthorized('Session expired. Please sign in again.', 'invalid_token'));
  req.user = user;
  next();
}

/**
 * Scope check for API-key callers. Sessions (JWT) carry every scope; secret keys carry `*`; restricted keys must list
 * the scope; publishable keys only pass for scopes they were issued with (public intent reads).
 */
export function requireScope(...scopes: ApiKeyScope[]) {
  return (req: Request, _res: Response, next: NextFunction) => {
    if (req.authVia !== 'api_key') return next();
    const held = req.apiKeyScopes ?? ['*'];
    if (held.includes('*') || scopes.some((s) => held.includes(s))) return next();
    next(forbidden(`This API key does not have the ${scopes.join(' or ')} scope`, 'scope_denied'));
  };
}

/**
 * Surfaces that only a session or a secret key may reach.
 *
 * `requireScope` bounds an API key wherever a route declares the scope it needs, but a route that declares nothing
 * bounded nothing: the key simply became `req.user`. That was fine for secret keys, which carry every scope by
 * design, and wrong for the other two kinds. A publishable key (`pk_`) exists to be shipped inside a web page or a
 * mobile app — it is public, and anyone who views source has it — yet on an undeclared route it reached the
 * merchant's own profile, wallet balances and transaction history and could create payment requests in their name.
 *
 * So a key that is not a secret key is refused here rather than granted everything by default. Scoped routes are
 * unaffected: they keep deciding for themselves through `requireScope`.
 */
export function requireTrustedKey(req: Request, _res: Response, next: NextFunction) {
  if (req.authVia !== 'api_key') return next();
  if ((req.apiKeyScopes ?? ['*']).includes('*')) return next();
  next(forbidden(`A ${req.apiKeyKind ?? 'restricted'} key cannot be used here: this endpoint is not scoped, so it needs a secret key (sk_) or a signed-in session.`, 'key_kind_denied'));
}

export function requireRole(...roles: Role[]) {
  return (req: Request, _res: Response, next: NextFunction) => {
    if (!req.user) return next(unauthorized());
    if (!roles.includes(req.user.role)) return next(forbidden(`This action requires role: ${roles.join(' or ')}`, 'role_required'));
    next();
  };
}

/**
 * Organisation permission check (§44). Passes when the caller holds any of the permissions: owners, merchant-class
 * accounts acting for themselves, administrators and API keys hold everything; members are checked against the
 * `ORG_PERMISSIONS` matrix for their role plus per-member grants. The refusal names the role and the permission so
 * the dashboard can show it.
 */
export function requireOrgPermission(...permissions: OrgPermission[]) {
  return (req: Request, _res: Response, next: NextFunction) => {
    if (!req.user) return next(unauthorized());
    if (req.user.role === 'admin' || req.authVia === 'api_key' || !req.organisationRole) return next();
    const ctx = { role: req.organisationRole, permissions: req.organisationPermissions ?? [] };
    if (permissions.some((p) => hasOrgPermission(ctx, p))) return next();
    next(forbidden(`Your organisation role (${req.organisationRole.replace(/_/g, ' ')}) does not allow this: it needs ${permissions.join(' or ')}`, 'org_permission_denied'));
  };
}

export const requireAdmin = [requireAuth, requireRole('admin')];
export const requireMerchant = [requireAuth, requireRole(...MERCHANT_ROLES, 'admin')];
export const requireAgent = [requireAuth, requireRole('agent', 'admin')];
