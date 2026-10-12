import type { NextFunction, Request, Response } from 'express';
import jwt from 'jsonwebtoken';
import { HttpError } from './errors.js';

export interface AuthUser {
  id: string;
  role: 'USER' | 'ADMIN';
  email: string;
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      user?: AuthUser;
    }
  }
}

export function signAccessToken(user: AuthUser, secret: string, ttlSeconds: number): string {
  return jwt.sign({ sub: user.id, role: user.role, email: user.email }, secret, { algorithm: 'HS256', expiresIn: ttlSeconds, issuer: 'copy-trader' });
}

export function verifyAccessToken(token: string, secret: string): AuthUser {
  const p = jwt.verify(token, secret, { algorithms: ['HS256'], issuer: 'copy-trader' }) as jwt.JwtPayload;
  return { id: String(p.sub), role: p.role === 'ADMIN' ? 'ADMIN' : 'USER', email: String(p.email ?? '') };
}

export function requireAuth(secret: string) {
  return (req: Request, _res: Response, next: NextFunction) => {
    const h = req.headers.authorization;
    if (!h?.startsWith('Bearer ')) return next(new HttpError(401, 'UNAUTHENTICATED', 'Authentication required'));
    try {
      req.user = verifyAccessToken(h.slice(7), secret);
      next();
    } catch {
      next(new HttpError(401, 'TOKEN_INVALID', 'Access token invalid or expired'));
    }
  };
}

export function uid(req: Request): string {
  if (!req.user) throw new HttpError(401, 'UNAUTHENTICATED', 'Authentication required');
  return req.user.id;
}
