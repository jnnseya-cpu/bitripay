import type { Request, Response, NextFunction } from 'express';
import { z, ZodError } from 'zod';
import { badRequest } from './errors';

/** Free text typed by a person (notes, descriptions): control characters and bidirectional overrides are stripped, length capped. */
export const cleanText = (max: number) =>
  z
    .string()
    .max(max)
    // eslint-disable-next-line no-control-regex
    .transform((s) => s.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '').trim());

/**
 * A merchant redirect target (success / cancel URL): http(s) only — never javascript:, data: or a custom scheme — and
 * plain http only for local development hosts.
 */
export const redirectUrl = z
  .string()
  .url()
  .max(2048)
  .refine((u) => {
    try {
      const url = new URL(u);
      if (url.protocol === 'https:') return true;
      return url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    } catch {
      return false;
    }
  }, 'Redirect URLs must use https (http only for localhost)');

export function validate<S extends z.ZodTypeAny>(schema: S, data: unknown): z.output<S> {
  try {
    return schema.parse(data);
  } catch (err) {
    if (err instanceof ZodError) {
      const first = err.issues[0];
      const path = first?.path?.length ? `${first.path.join('.')}: ` : '';
      throw badRequest(`${path}${first?.message ?? 'Invalid input'}`, 'validation_error', err.issues);
    }
    throw err;
  }
}

export function parsePagination(query: Request['query'], defaultSize = 20, maxSize = 100) {
  const page = Math.max(1, Number(query.page) || 1);
  const pageSize = Math.min(maxSize, Math.max(1, Number(query.pageSize) || defaultSize));
  return { page, pageSize, offset: (page - 1) * pageSize };
}

export type Handler = (req: Request, res: Response, next: NextFunction) => Promise<unknown> | unknown;

/** Express 5 forwards rejected promises to error handlers; this wrapper keeps Express 4 compatibility. */
export const wrap = (fn: Handler) => (req: Request, res: Response, next: NextFunction) => {
  Promise.resolve(fn(req, res, next)).catch(next);
};

/**
 * The calling address, as far as it can be established.
 *
 * This used to return the first entry of X-Forwarded-For verbatim. That entry is written by the caller, so every
 * limiter keyed on this value could be stepped around by varying a header — including the limiters in front of
 * sign-in, one-time codes and the transaction PIN — and an API key's IP allowlist could be satisfied by naming an
 * allowed address. `req.ip` applies the `trust proxy` setting (see `config.trustedProxyHops`), which believes only
 * the hops that really are in front of this process and ignores anything the caller prepends.
 */
export function getClientIp(req: Request): string {
  return req.ip || req.socket?.remoteAddress || 'unknown';
}
