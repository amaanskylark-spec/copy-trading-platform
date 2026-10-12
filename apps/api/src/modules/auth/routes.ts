import { Router, type Request, type Response } from 'express';
import bcrypt from 'bcrypt';
import { randomBytes, randomUUID, createHash } from 'node:crypto';
import rateLimit from 'express-rate-limit';
import { loginSchema, registerSchema } from '@ct/shared';
import { audit } from '@ct/engine';
import type { ApiDeps } from '../../deps.js';
import { ah, HttpError, parse } from '../../middleware/errors.js';
import { requireAuth, signAccessToken, uid } from '../../middleware/auth.js';

const COOKIE = 'ct_rt';
const hashToken = (t: string) => createHash('sha256').update(t).digest('hex');
// Constant-time-ish dummy hash so unknown emails take as long as wrong passwords.
const DUMMY_HASH = bcrypt.hashSync(randomBytes(16).toString('hex'), 12);

export function authRoutes(deps: ApiDeps) {
  const r = Router();
  const { db, cfg } = deps;
  const authLimiter = rateLimit({ windowMs: 60_000, limit: 20, standardHeaders: true, legacyHeaders: false, message: { error: { code: 'RATE_LIMITED', message: 'Too many attempts, try again shortly' } } });

  async function issue(res: Response, req: Request, user: { id: string; email: string; role: 'USER' | 'ADMIN' }, familyId: string = randomUUID()) {
    const refresh = randomBytes(48).toString('base64url');
    const expiresAt = new Date(Date.now() + cfg.REFRESH_TOKEN_TTL_DAYS * 86400_000);
    const row = await db.refreshToken.create({
      data: { userId: user.id, tokenHash: hashToken(refresh), familyId, expiresAt, userAgent: req.headers['user-agent']?.slice(0, 200), ip: req.ip },
    });
    res.cookie(COOKIE, refresh, { httpOnly: true, secure: cfg.COOKIE_SECURE, sameSite: 'strict', path: '/api/v1/auth', expires: expiresAt });
    const accessToken = signAccessToken(user, cfg.JWT_ACCESS_SECRET, cfg.JWT_ACCESS_TTL_SECONDS);
    return { accessToken, expiresIn: cfg.JWT_ACCESS_TTL_SECONDS, refreshId: row.id };
  }

  r.post(
    '/register',
    authLimiter,
    ah(async (req, res) => {
      if (!cfg.ALLOW_REGISTRATION) throw new HttpError(403, 'REGISTRATION_DISABLED', 'Registration is disabled on this server');
      const body = parse(registerSchema, req.body);
      const exists = await db.user.findUnique({ where: { email: body.email } });
      if (exists) throw new HttpError(409, 'EMAIL_TAKEN', 'An account with this email already exists');
      const user = await db.user.create({
        data: { email: body.email, passwordHash: await bcrypt.hash(body.password, 12), displayName: body.displayName, tradingControl: { create: {} } },
      });
      await audit(db, { userId: user.id, action: 'auth.registered', entityType: 'user', entityId: user.id });
      const t = await issue(res, req, { id: user.id, email: user.email, role: user.role });
      res.status(201).json({ data: { accessToken: t.accessToken, expiresIn: t.expiresIn, user: { id: user.id, email: user.email, displayName: user.displayName, role: user.role } } });
    }),
  );

  r.post(
    '/login',
    authLimiter,
    ah(async (req, res) => {
      const body = parse(loginSchema, req.body);
      const user = await db.user.findUnique({ where: { email: body.email } });
      const ok = await bcrypt.compare(body.password, user?.passwordHash ?? DUMMY_HASH);
      if (!user || !ok) {
        if (user) await audit(db, { userId: user.id, action: 'auth.login_failed', entityType: 'user', entityId: user.id, metadata: { ip: req.ip } });
        throw new HttpError(401, 'INVALID_CREDENTIALS', 'Invalid email or password');
      }
      await audit(db, { userId: user.id, action: 'auth.login', entityType: 'user', entityId: user.id, metadata: { ip: req.ip } });
      const t = await issue(res, req, { id: user.id, email: user.email, role: user.role });
      res.json({ data: { accessToken: t.accessToken, expiresIn: t.expiresIn, user: { id: user.id, email: user.email, displayName: user.displayName, role: user.role } } });
    }),
  );

  /** Rotating refresh tokens with reuse detection (a reused token revokes the whole family). */
  r.post(
    '/refresh',
    ah(async (req, res) => {
      const token = req.cookies?.[COOKIE] as string | undefined;
      if (!token) throw new HttpError(401, 'NO_REFRESH_TOKEN', 'Not signed in');
      const row = await db.refreshToken.findUnique({ where: { tokenHash: hashToken(token) }, include: { user: true } });
      if (!row) throw new HttpError(401, 'REFRESH_INVALID', 'Session expired');
      if (row.revokedAt) {
        await db.refreshToken.updateMany({ where: { familyId: row.familyId, revokedAt: null }, data: { revokedAt: new Date() } });
        await audit(db, { userId: row.userId, action: 'auth.refresh_reuse_detected', entityType: 'user', entityId: row.userId, metadata: { ip: req.ip } });
        res.clearCookie(COOKIE, { path: '/api/v1/auth' });
        throw new HttpError(401, 'REFRESH_REUSED', 'Session invalidated for security reasons. Please sign in again.');
      }
      if (row.expiresAt < new Date()) throw new HttpError(401, 'REFRESH_EXPIRED', 'Session expired');
      const u = row.user;
      const t = await issue(res, req, { id: u.id, email: u.email, role: u.role }, row.familyId);
      await db.refreshToken.update({ where: { id: row.id }, data: { revokedAt: new Date(), replacedBy: t.refreshId } });
      res.json({ data: { accessToken: t.accessToken, expiresIn: t.expiresIn, user: { id: u.id, email: u.email, displayName: u.displayName, role: u.role } } });
    }),
  );

  r.post(
    '/logout',
    ah(async (req, res) => {
      const token = req.cookies?.[COOKIE] as string | undefined;
      if (token) {
        const row = await db.refreshToken.findUnique({ where: { tokenHash: hashToken(token) } });
        if (row) {
          await db.refreshToken.updateMany({ where: { familyId: row.familyId, revokedAt: null }, data: { revokedAt: new Date() } });
          await audit(db, { userId: row.userId, action: 'auth.logout', entityType: 'user', entityId: row.userId });
        }
      }
      res.clearCookie(COOKIE, { path: '/api/v1/auth' });
      // Logging out never stops the backend worker: copying continues server-side.
      res.json({ data: { ok: true } });
    }),
  );

  r.get(
    '/me',
    requireAuth(cfg.JWT_ACCESS_SECRET),
    ah(async (req, res) => {
      const u = await db.user.findUniqueOrThrow({ where: { id: uid(req) } });
      res.json({ data: { id: u.id, email: u.email, displayName: u.displayName, role: u.role } });
    }),
  );

  return r;
}

export async function verifyPassword(deps: ApiDeps, userId: string, password: string | undefined): Promise<boolean> {
  if (!password) return false;
  const u = await deps.db.user.findUnique({ where: { id: userId } });
  return !!u && (await bcrypt.compare(password, u.passwordHash));
}
