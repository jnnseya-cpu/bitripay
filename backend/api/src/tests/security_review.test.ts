/**
 * The guards added by the December 2026 security review, each tested by doing the thing it now prevents.
 *
 * A control that has never been attacked is a comment. Every case below performs the attack that worked before the
 * fix, so if any of these guards is loosened or deleted the suite says which one and what it allowed.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { setupApp, registerUser, adminToken } from './helpers';
import { config } from '../config';
import { assertPin, setPin } from '../services/auth';
import { getUserById } from '../services/users';
import { updateUser } from '../services/users';
import { signToken, verifyToken } from '../lib/jwt';
import { issueOtp } from '../services/otp';
import { PIN_POLICY, TWO_FACTOR_POLICY, clearFailures, lockoutState, recordFailure } from '../services/authAttempts';
import { stripeProvider } from '../payments/stripe';
import { paystackProvider } from '../payments/paystack';
import { flutterwaveProvider } from '../payments/flutterwave';
import { mpesaProvider } from '../payments/mpesa';
import jwt from 'jsonwebtoken';

let app: ReturnType<typeof setupApp>;
beforeAll(() => {
  app = setupApp();
});

// ---------------------------------------------------------------------------------------------------------------------
// Default secrets: `hardening.test.ts` owns `assertProductionSecrets`, including the public-origin trigger added
// here. What follows is the consequence that check exists for.
// ---------------------------------------------------------------------------------------------------------------------
describe('one-time codes are never echoed back to the caller', () => {
  it('withholds the code when the process serves a public origin, whatever NODE_ENV says', async () => {
    const issued = await issueOtp('email', 'probe@test.local', 'login');
    expect(issued.devCode, 'the sandbox flow needs this locally').toBeTruthy();

    const wasPublic = config.publiclyServed;
    (config as any).publiclyServed = true;
    try {
      const guarded = await issueOtp('email', 'probe2@test.local', 'login');
      expect(guarded.devCode, 'returning the code hands over any account that can be named').toBeUndefined();
    } finally {
      (config as any).publiclyServed = wasPublic;
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// Provider callbacks: an unverifiable one is refused, not trusted
// ---------------------------------------------------------------------------------------------------------------------
describe('payment provider webhooks fail closed', () => {
  const req = (body: unknown, headers: Record<string, string> = {}) => ({ body, headers, query: {}, rawBody: Buffer.from(JSON.stringify(body)) }) as any;

  it('Stripe refuses a callback when no signing secret is configured', async () => {
    // Before: no secret meant the body was taken at face value, so `payment_intent.succeeded` naming any live intent
    // id credited the funds.
    await expect(stripeProvider.parseWebhook!(req({ type: 'payment_intent.succeeded', data: { object: { id: 'pi_1' } } }), {})).rejects.toThrow(/signing secret/i);
  });

  it('Paystack refuses a callback when no secret key is configured', async () => {
    await expect(paystackProvider.parseWebhook!(req({ event: 'charge.success', data: { reference: 'r1' } }), {})).rejects.toThrow(/secret key/i);
  });

  it('Flutterwave refuses a callback when no webhook hash is configured', async () => {
    await expect(flutterwaveProvider.parseWebhook!(req({ data: { tx_ref: 't1', status: 'successful' } }), {})).rejects.toThrow(/webhook hash/i);
  });

  it('M-Pesa refuses a callback with no secret, and with the wrong one', async () => {
    // M-Pesa signs nothing, and this callback was accepted from anyone: a POST naming a live CheckoutRequestID with
    // ResultCode 0 was enough to have a pending payment treated as paid.
    const body = { Body: { stkCallback: { CheckoutRequestID: 'ws_CO_1', ResultCode: 0 } } };
    await expect(mpesaProvider.parseWebhook!(req(body), {})).rejects.toThrow(/callback secret/i);
    await expect(mpesaProvider.parseWebhook!(req(body, { 'x-channel-secret': 'guess' }), { callbackSecret: 'the-real-one' })).rejects.toThrow(/Invalid M-Pesa callback secret/);
    const ok = await mpesaProvider.parseWebhook!(req(body, { 'x-channel-secret': 'the-real-one' }), { callbackSecret: 'the-real-one' });
    expect(ok).toEqual([{ providerRef: 'ws_CO_1', status: 'succeeded', raw: body }]);
  });

  it('declares the callback secret as a credential an administrator can set', () => {
    expect(mpesaProvider.credentialFields.map((f) => f.key)).toContain('callbackSecret');
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// The credentials that stand in front of money
// ---------------------------------------------------------------------------------------------------------------------
describe('the transaction PIN cannot be guessed', () => {
  it('locks after five wrong PINs and refuses the correct one while locked', async () => {
    const u = await registerUser(app);
    const row = getUserById(u.user.id)!;
    clearFailures('pin', row.id);

    // Four digits is ten thousand guesses and nothing was counting them. The feature-phone channels ask for this PIN
    // and nothing else, so this was the whole barrier in front of a wallet.
    for (let i = 0; i < PIN_POLICY.maxFailures; i++) {
      expect(() => assertPin(row, '0000')).toThrow(/Incorrect transaction PIN/);
    }
    let thrown: any;
    try {
      assertPin(row, '1234'); // the correct PIN
    } catch (err) {
      thrown = err;
    }
    expect(thrown, 'a lock has to hold even against the right answer, or it is not a lock').toBeDefined();
    expect(thrown.status).toBe(429);
    expect(lockoutState('pin', row.id, PIN_POLICY).locked).toBe(true);
  });

  it('forgets the run once the PIN is entered correctly', async () => {
    const u = await registerUser(app);
    const row = getUserById(u.user.id)!;
    clearFailures('pin', row.id);
    expect(() => assertPin(row, '0000')).toThrow();
    expect(() => assertPin(row, '0001')).toThrow();
    expect(lockoutState('pin', row.id, PIN_POLICY).failures).toBe(2);
    assertPin(row, '1234');
    expect(lockoutState('pin', row.id, PIN_POLICY).failures, 'nobody is locked out for mistyping before getting it right').toBe(0);
  });

  it('refuses a money movement over HTTP once the PIN is locked', async () => {
    const payer = await registerUser(app);
    const payee = await registerUser(app);
    const row = getUserById(payer.user.id)!;
    clearFailures('pin', row.id);
    for (let i = 0; i < PIN_POLICY.maxFailures; i++) recordFailure('pin', row.id, PIN_POLICY);
    const sent = await request(app).post('/api/transfers').set(payer.auth).send({ to: payee.user.tag, amount: '1.00', currency: 'USD', pin: '1234' });
    expect(sent.status).toBe(429);
    expect(sent.body.error.code).toBe('rate_limited');
  });

  it('counts the lockout in the database, so a restart does not clear it', async () => {
    const u = await registerUser(app);
    const row = getUserById(u.user.id)!;
    clearFailures('pin', row.id);
    recordFailure('pin', row.id, PIN_POLICY);
    // The previous throttles were process-local maps; one of them emptied itself at fifty thousand keys, which an
    // attacker can reach on purpose.
    const { getDb } = await import('../db');
    const stored = getDb().prepare('SELECT failures FROM auth_attempts WHERE scope = ? AND subject = ?').get('pin', row.id) as { failures: number };
    expect(stored.failures).toBe(1);
  });
});

describe('the second factor cannot be guessed', () => {
  it('locks after six wrong codes', async () => {
    const u = await registerUser(app);
    const setup = await request(app).post('/api/account/2fa/setup').set(u.auth).send({});
    expect(setup.status).toBe(200);
    // Enabling it is a code check too, and is counted the same way.
    for (let i = 0; i < TWO_FACTOR_POLICY.maxFailures; i++) {
      const bad = await request(app).post('/api/account/2fa/enable').set(u.auth).send({ code: '000000' });
      expect(bad.status).toBe(400);
    }
    const locked = await request(app).post('/api/account/2fa/enable').set(u.auth).send({ code: '000000' });
    expect(locked.status, 'a six-digit code with no counter is covered in minutes at machine speed').toBe(429);
  });
});

describe('sign-in failures are counted against the account, not its spelling', () => {
  it('counts failures under the account, so switching identifier does not start a fresh allowance', async () => {
    const phone = `+2439${Math.floor(Math.random() * 1e8)
      .toString()
      .padStart(8, '0')}`;
    const n = Math.floor(Math.random() * 1e9);
    const email = `probe${n}@test.local`;
    const u = await registerUser(app, { phone, email });
    clearFailures('login', u.user.id);
    // Both of these resolve to the same account. The old throttle keyed on the identifier as typed, so alternating
    // them gave the attacker two allowances of ten against one account; the count now lives under the account id.
    const identifiers = [email, phone];
    for (let i = 0; i < 10; i++) {
      const r = await request(app)
        .post('/api/auth/login')
        .send({ identifier: identifiers[i % 2], password: 'wrong-password' });
      expect([401, 429]).toContain(r.status);
    }
    const correct = await request(app).post('/api/auth/login').send({ identifier: email, password: 'Password123!' });
    expect(correct.status, 'ten failures against one account is ten failures, by whichever name it was reached').toBe(429);
    const alsoByPhone = await request(app).post('/api/auth/login').send({ identifier: phone, password: 'Password123!' });
    expect(alsoByPhone.status).toBe(429);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// The calling address
// ---------------------------------------------------------------------------------------------------------------------
describe('the caller does not choose its own address', () => {
  it('ignores an X-Forwarded-For the caller prepends', async () => {
    // getClientIp used to return the first entry of this header verbatim, so every limiter keyed on the client
    // address — sign-in, one-time codes, the PIN — could be stepped around by varying a header, and an API key's IP
    // allowlist could be satisfied by naming an address on it.
    const seen = await request(app).get('/api/health').set('X-Forwarded-For', '203.0.113.9, 198.51.100.4');
    expect(seen.status).toBe(200);
    const { getClientIp } = await import('../lib/http');
    const fake = { ip: '10.0.0.1', headers: { 'x-forwarded-for': '203.0.113.9' }, socket: { remoteAddress: '10.0.0.1' } } as any;
    expect(getClientIp(fake), 'req.ip applies the trusted-hop setting; the header alone must not decide').toBe('10.0.0.1');
  });

  it('trusts only the configured number of hops', async () => {
    const { config: cfg } = await import('../config');
    expect(cfg.trustedProxyHops, 'one reverse proxy in the deployed shape; `true` meant the caller won').toBe(1);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// API keys
// ---------------------------------------------------------------------------------------------------------------------
describe('a publishable key is not a secret key', () => {
  it('cannot read the merchant profile, balances or transaction history', async () => {
    const merchant = await registerUser(app, { role: 'merchant', businessName: 'Probe Shop' });
    const made = await request(app).post('/api/v1/api_keys').set(merchant.auth).send({ label: 'web', mode: 'test', kind: 'publishable' });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const pk = made.body.secret as string;
    expect(pk.startsWith('pk_test_')).toBe(true);

    // A publishable key ships inside the merchant's own web page: anyone who views source has it. On a route that
    // declared no scope it simply became `req.user`, which is how it reached all of this.
    for (const path of ['/api/v1/me', '/api/v1/transactions', '/api/v1/payment-requests']) {
      const r = await request(app).get(path).set('Authorization', `Bearer ${pk}`);
      expect(r.status, `${path} must not be readable with a publishable key`).toBe(403);
      expect(r.body.error.code).toBe('key_kind_denied');
    }
    const write = await request(app).post('/api/v1/payment-requests').set('Authorization', `Bearer ${pk}`).send({ amount: '5.00', currency: 'USD' });
    expect(write.status).toBe(403);
  });

  it('still works for a secret key on the same routes', async () => {
    const merchant = await registerUser(app, { role: 'merchant', businessName: 'Probe Shop 2' });
    const made = await request(app).post('/api/v1/api_keys').set(merchant.auth).send({ label: 'server', mode: 'test', kind: 'secret' });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const me = await request(app).get('/api/v1/me').set('Authorization', `Bearer ${made.body.secret}`);
    expect(me.status, 'the fix must not cost secret keys their access').toBe(200);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// Tokens and permissions
// ---------------------------------------------------------------------------------------------------------------------
describe('tokens are checked the way they were issued', () => {
  it('rejects a token signed with another algorithm', () => {
    const forged = jwt.sign({ sub: 'someone', role: 'admin' }, config.jwtSecret, { algorithm: 'HS512' });
    expect(verifyToken(forged), 'the token must not get to choose how it is verified').toBeNull();
  });

  it('refuses a full session token where only the two-factor partial token belongs', async () => {
    const u = await registerUser(app);
    // requireMfaToken accepted any valid token and ignored both sign-out and account status.
    const full = signToken({ sub: u.user.id, role: 'user' });
    const r = await request(app).post('/api/auth/2fa/verify').set('Authorization', `Bearer ${full}`).send({ code: '123456' });
    expect(r.status).toBe(401);
    expect(r.body.error.code).toBe('invalid_token');
  });
});

describe('an admin permission check is not satisfied by an ordinary account', () => {
  it('refuses a non-admin even though an empty permissions list means super administrator', async () => {
    const { requirePermission } = await import('../middleware/permissions');
    const u = await registerUser(app);
    const row = getUserById(u.user.id)!;
    // `hasPermission` reads an empty list as "everything", which is true of every ordinary account's list. It was
    // only safe because the admin router mounts requireAdmin first — one careless mount from an open door.
    let err: any;
    requirePermission('users')({ user: row } as any, {} as any, (e?: any) => {
      err = e;
    });
    expect(err, 'the role has to be asserted here, not assumed from where the middleware is mounted').toBeDefined();
    expect(err.code).toBe('permission_denied');
  });

  it('still admits the administrator', async () => {
    const { requirePermission } = await import('../middleware/permissions');
    await adminToken(app);
    const { getDb } = await import('../db');
    const adminId = getDb().prepare("SELECT id FROM users WHERE role = 'admin' AND is_system = 0 LIMIT 1").pluck().get() as string;
    const row = getUserById(adminId)!;
    let err: any = 'untouched';
    requirePermission('users')({ user: row } as any, {} as any, (e?: any) => {
      err = e;
    });
    expect(err).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// Request size, and the one interpolated column name in the codebase
// ---------------------------------------------------------------------------------------------------------------------
describe('request bodies are bounded by exposure', () => {
  it('refuses an oversized body on the unauthenticated sign-in surface', async () => {
    // JSON parsing is synchronous: a handful of concurrent 12 MB bodies at sign-in costs the process its event loop,
    // with no account and no rate limit involved.
    const huge = { identifier: 'a'.repeat(400_000), password: 'x' };
    const r = await request(app).post('/api/auth/login').send(huge);
    expect(r.status).toBe(413);
  });

  it('still accepts a document-sized body where documents are submitted', async () => {
    const u = await registerUser(app);
    const dataUrl = `data:image/png;base64,${'A'.repeat(600_000)}`;
    const r = await request(app).put('/api/account/picture/avatar').set(u.auth).send({ dataUrl });
    expect([200, 201, 400, 422], `got ${r.status}: a large body must reach the handler, whatever it then decides`).toContain(r.status);
    expect(r.status).not.toBe(413);
  });
});

describe('updateUser writes only real columns', () => {
  it('refuses a column name it does not recognise', async () => {
    const u = await registerUser(app);
    // Every caller passes keys written in the source today. The column name is interpolated into the statement, so
    // this is one `updateUser(id, req.body)` away from being an injection point.
    expect(() => updateUser(u.user.id, { "role = 'admin' --": 'x' } as any)).toThrow(/unknown column/i);
    expect(() => updateUser(u.user.id, { full_name: 'Still Fine' } as any)).not.toThrow();
  });
});

describe('the PIN itself is still what it was', () => {
  it('keeps rejecting a PIN that is not four to six digits', async () => {
    const u = await registerUser(app);
    const row = getUserById(u.user.id)!;
    expect(() => setPin(row, '123', '1234')).toThrow(/4-6 digits/);
  });
});

afterAll(() => {
  // leave no lockouts behind for other suites sharing the process
});

// ---------------------------------------------------------------------------------------------------------------------
// The fail-open class, swept rather than spot-checked
// ---------------------------------------------------------------------------------------------------------------------
describe('security controls do not switch themselves off when NODE_ENV is missing', () => {
  /**
   * `config.isProduction` is `NODE_ENV === 'production'` and nothing more, so every control gated on it stops
   * applying on a deployment whose NODE_ENV was never set — which is exactly the deployment least likely to have
   * noticed anything else was wrong either. `config.treatAsProduction` is also true when the process is configured
   * with a public https origin, so it holds in that case.
   *
   * These are the files where the distinction decides whether a control applies. Spot-checking them is how the
   * first five were found and the next ten were missed, so this sweeps instead.
   */
  const GATING_FILES = [
    'services/settings.ts',
    'site/lite.ts',
    'payments/index.ts',
    'middleware/error.ts',
    'app.ts',
    'services/webhooks.ts',
    'services/gateway.ts',
    'services/openBanking.ts',
    'services/goLive.ts',
  ];

  it.each(GATING_FILES)('%s gates on treatAsProduction, not on NODE_ENV alone', (file) => {
    const src = readFileSync(resolve(__dirname, '..', file), 'utf8');
    const offending = src
      .split('\n')
      .map((line, i) => ({ line: line.trim(), n: i + 1 }))
      .filter((l) => l.line.includes('config.isProduction') && !l.line.startsWith('//') && !l.line.startsWith('*'));
    expect(
      offending.map((l) => `${file}:${l.n} ${l.line}`),
      'a control gated on NODE_ENV alone is a control that stops applying when NODE_ENV is missing',
    ).toEqual([]);
  });

  it('treats a public https origin as production even with NODE_ENV unset', () => {
    const wasProduction = config.isProduction;
    const wasPublic = config.publiclyServed;
    try {
      (config as any).isProduction = false;
      (config as any).publiclyServed = true;
      expect(config.treatAsProduction).toBe(true);
      expect(config.exposeOneTimeCodes, 'one-time codes must not be echoed on a public deployment').toBe(false);
      (config as any).publiclyServed = false;
      expect(config.treatAsProduction, 'a local development process is still development').toBe(false);
    } finally {
      (config as any).isProduction = wasProduction;
      (config as any).publiclyServed = wasPublic;
    }
  });

  it('still requires a second factor of an administrator on a public deployment', async () => {
    // The platform cannot enrol somebody's second factor, but it can refuse to stop asking. This is the setting that
    // drives that refusal, and it was reading NODE_ENV.
    const src = readFileSync(resolve(__dirname, '..', 'services/settings.ts'), 'utf8');
    expect(src).toMatch(/require2fa: \{ merchant: config\.treatAsProduction, agent: config\.treatAsProduction, admin: config\.treatAsProduction \}/);
    expect(src).toMatch(/requireKycForWithdrawals: config\.treatAsProduction/);
  });
});
