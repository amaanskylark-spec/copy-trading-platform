import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { ZodError, type ZodTypeAny, type z } from 'zod';
import { Prisma } from '@ct/database';
import { DomainError, NotFoundError, InvalidTransitionError } from '../engine-exports.js';
import type { Logger } from '@ct/engine';

export class HttpError extends Error {
  constructor(public status: number, public code: string, message: string, public details?: unknown) {
    super(message);
  }
}

export const notFound = (what = 'Resource') => new HttpError(404, 'NOT_FOUND', `${what} not found`);

/** Express 4 does not catch async errors — wrap every async handler. */
export const ah =
  (fn: (req: Request, res: Response, next: NextFunction) => Promise<unknown>): RequestHandler =>
  (req, res, next) => {
    fn(req, res, next).catch(next);
  };

export function parse<S extends ZodTypeAny>(schema: S, value: unknown): z.infer<S> {
  return schema.parse(value);
}

export function errorHandler(log: Logger) {
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  return (err: unknown, req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof ZodError) {
      return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Invalid request', details: err.issues.map((i) => ({ path: i.path.join('.'), message: i.message })) } });
    }
    if (err instanceof HttpError || err instanceof DomainError) {
      return res.status(err.status).json({ error: { code: err.code, message: err.message, details: err.details } });
    }
    if (err instanceof NotFoundError) return res.status(404).json({ error: { code: 'NOT_FOUND', message: err.message } });
    if (err instanceof InvalidTransitionError) return res.status(409).json({ error: { code: 'INVALID_TRANSITION', message: err.message } });
    if (err instanceof Prisma.PrismaClientKnownRequestError) {
      if (err.code === 'P2002') return res.status(409).json({ error: { code: 'CONFLICT', message: 'A record with these values already exists' } });
      if (err.code === 'P2025') return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Record not found' } });
    }
    const msg = (err as Error)?.message ?? '';
    // Integrity triggers (see migration): surface as validation errors
    const trig = /(MASTER_AS_CHILD|CROSS_USER_MEMBER|NOT_A_CHILD_ACCOUNT)/.exec(msg);
    if (trig) return res.status(422).json({ error: { code: trig[1], message: msg.split('\n').pop()?.trim() ?? trig[1] } });
    if ((err as { type?: string })?.type === 'entity.parse.failed') return res.status(400).json({ error: { code: 'BAD_JSON', message: 'Malformed JSON body' } });
    log.error('unhandled error', { path: req.path, err: msg, stack: (err as Error)?.stack });
    return res.status(500).json({ error: { code: 'INTERNAL', message: 'Internal server error' } });
  };
}
