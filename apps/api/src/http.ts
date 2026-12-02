import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { ZodError, type ZodTypeAny, type z } from 'zod';

export class HttpError extends Error {
  constructor(public status: number, message: string, public extra?: Record<string, unknown>) {
    super(message);
  }
}

/** Express 4 does not catch rejected promises; this forwards them to the error handler. */
export const h = (fn: (req: Request, res: Response, next: NextFunction) => Promise<unknown>): RequestHandler =>
  (req, res, next) => { fn(req, res, next).catch(next); };

export function parse<S extends ZodTypeAny>(schema: S, data: unknown): z.infer<S> {
  const result = schema.safeParse(data);
  if (!result.success) {
    throw new HttpError(400, 'Invalid request.', { issues: result.error.flatten() });
  }
  return result.data;
}

export function errorHandler(err: any, _req: Request, res: Response, _next: NextFunction) {
  if (err instanceof HttpError) return res.status(err.status).json({ error: err.message, ...(err.extra || {}) });
  if (err instanceof ZodError) return res.status(400).json({ error: 'Invalid request.', issues: err.flatten() });
  if (err?.type === 'entity.too.large') return res.status(413).json({ error: 'Request body too large.' });
  if (err?.type === 'entity.parse.failed') return res.status(400).json({ error: 'Malformed JSON body.' });
  // pg: unique violation / FK violation / check violation
  if (err?.code === '23505') return res.status(409).json({ error: 'That record already exists.' });
  if (err?.code === '23503') return res.status(409).json({ error: 'Related record not found.' });
  if (err?.code === '23514') return res.status(409).json({ error: 'The change violates a data rule (for example, quantity limits).' });
  if (err?.code === 'ECONNREFUSED' || err?.code === '57P03' || err?.code === '3D000' || err?.code === '42P01') {
    return res.status(503).json({ error: 'Database unavailable. Start PostGIS and run npm run db:init.' });
  }
  console.error('[api error]', err);
  res.status(500).json({ error: 'Unexpected server error.' });
}

export const isUuid = (v: unknown): v is string =>
  typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);

export function idParam(req: Request, name = 'id'): string {
  const v = req.params[name];
  if (!isUuid(v)) throw new HttpError(400, 'Invalid identifier.');
  return v;
}
