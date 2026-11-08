import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { BROKER_INFO, BROKERS, type BrokerName } from '@ct/shared';
import { audit, completeBrokerOAuth } from '@ct/engine';
import type { ApiDeps } from '../../deps.js';
import { ah } from '../../middleware/errors.js';
import { redirectUriFor } from '../accounts/routes.js';

/**
 * PUBLIC callback for broker browser logins (no app JWT: the broker redirects the browser here).
 * Authorization comes from the single-use, hashed, short-lived `state` created by
 * POST /accounts/:id/oauth/start for the logged-in user. Responds with a redirect back to /accounts.
 */
export function brokerAuthRoutes(deps: ApiDeps) {
  const r = Router();
  r.use(rateLimit({ windowMs: 60_000, limit: 30, standardHeaders: true, legacyHeaders: false, message: { error: { code: 'RATE_LIMITED', message: 'Too many requests' } } }));

  r.get(
    '/callback/:broker',
    ah(async (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Referrer-Policy', 'no-referrer');
      const broker = String(req.params.broker).toUpperCase() as BrokerName;
      const back = (q: Record<string, string>) => res.redirect(302, `/accounts?${new URLSearchParams(q).toString()}`);
      if (!(BROKERS as readonly string[]).includes(broker) || BROKER_INFO[broker].authType !== 'OAUTH') {
        return back({ broker_auth: 'error', message: 'Unknown broker callback' });
      }
      const query: Record<string, string> = {};
      for (const [k, v] of Object.entries(req.query)) if (typeof v === 'string') query[k] = v;
      const result = await completeBrokerOAuth(deps.db, deps.brokers, deps.ecfg, broker, query, redirectUriFor(deps.cfg, req, broker));
      if (result.ok) return back({ broker_auth: 'ok', account: result.accountId });
      if (!result.accountId) {
        await audit(deps.db, { actor: 'system', action: 'broker_auth.rejected_callback', entityType: 'broker', entityId: null, metadata: { broker, reason: result.message.slice(0, 120) } }).catch(() => undefined);
      }
      return back({ broker_auth: 'error', message: result.message.slice(0, 300), ...(result.accountId ? { account: result.accountId } : {}) });
    }),
  );
  return r;
}
