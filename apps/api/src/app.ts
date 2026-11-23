import express from 'express';
import cors from 'cors';
import cookieParser from 'cookie-parser';
import rateLimit from 'express-rate-limit';
import type { ApiDeps } from './deps.js';
import { errorHandler, ah } from './middleware/errors.js';
import { requireAuth } from './middleware/auth.js';
import { authRoutes } from './modules/auth/routes.js';
import { accountRoutes } from './modules/accounts/routes.js';
import { brokerAuthRoutes } from './modules/broker-auth/routes.js';
import { groupRoutes } from './modules/groups/routes.js';
import { configurationRoutes } from './modules/copy-configurations/routes.js';
import { tradingDataRoutes } from './modules/orders/routes.js';
import { riskRoutes } from './modules/risk/routes.js';
import { auditRoutes } from './modules/audit/routes.js';
import { dashboardRoutes, workerStatus } from './modules/dashboard/routes.js';
import { marketRuntime } from './modules/market-data/runtime.js';
import { MarketDataHealthService } from './modules/market-data/health.service.js';
import { marketDataRoutes } from './modules/market-data/market-data.routes.js';
import { paperPnlRoutes } from './modules/paper-pnl/routes.js';
import { marketRoutes } from './modules/market-data/routes.js';
import { watchlistRoutes } from './modules/market-data/watchlists.routes.js';
import { marketAlertRoutes } from './modules/market-data/alerts.routes.js';
import { securityHeaders, serveWebApp } from './web-static.js';

export function createApp(deps: ApiDeps) {
  const app = express();
  app.set('trust proxy', 1); // behind Nginx
  app.disable('x-powered-by');
  app.use(securityHeaders(deps.cfg));
  const origins = deps.cfg.CORS_ORIGINS.split(',').map((s) => s.trim()).filter(Boolean);
  app.use(cors({ origin: origins, credentials: true }));
  app.use(express.json({ limit: '200kb' }));
  app.use(cookieParser());

  const api = express.Router();

  // Liveness / readiness (unauthenticated, no sensitive data)
  api.get('/health', (_req, res) => res.json({ status: 'ok', time: new Date().toISOString() }));
  api.get(
    '/readiness',
    ah(async (_req, res) => {
      let db = false;
      try {
        await deps.db.$queryRaw`SELECT 1`;
        db = true;
      } catch {
        db = false;
      }
      const worker = db ? await workerStatus(deps) : { healthy: false, lastSeen: null };
      const ready = db && worker.healthy;
      res.status(ready ? 200 : 503).json({ status: ready ? 'ready' : 'degraded', database: db, worker: { healthy: worker.healthy, lastSeen: worker.lastSeen } });
    }),
  );

  api.use('/auth', authRoutes(deps));
  api.use('/broker-auth', brokerAuthRoutes(deps));

  const authed = express.Router();
  authed.use(requireAuth(deps.cfg.JWT_ACCESS_SECRET));
  authed.use(rateLimit({ windowMs: 60_000, limit: 600, standardHeaders: true, legacyHeaders: false, keyGenerator: (req) => req.user?.id ?? req.ip ?? 'anon', message: { error: { code: 'RATE_LIMITED', message: 'Too many requests' } } }));
  authed.use('/accounts', accountRoutes(deps));
  authed.use('/groups', groupRoutes(deps));
  authed.use('/copy-configurations', configurationRoutes(deps));
  authed.use(tradingDataRoutes(deps));
  authed.use(riskRoutes(deps));
  authed.use(auditRoutes(deps));
  authed.use(dashboardRoutes(deps));
  // Market data (read-only, informational; independent of the copy-trading engine).
  const rt = marketRuntime(deps);
  const market = rt.svc;
  authed.use(marketDataRoutes(deps, rt, new MarketDataHealthService(deps.db, rt, deps.ecfg.BROKER_RATE_LIMITS)));
  authed.use(marketRoutes(deps, market));
  authed.use(watchlistRoutes(deps, market));
  authed.use(marketAlertRoutes(deps, market));
  // Paper P&L read models (valuation runs in the market-data worker).
  authed.use(paperPnlRoutes(deps, rt.pnl));
  api.use(authed);

  app.use('/api/v1', api);
  app.use('/api', (_req, res) => res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Route not found' } }));
  if (deps.cfg.WEB_DIST_DIR) serveWebApp(app, deps.cfg.WEB_DIST_DIR, deps.log);
  app.use(errorHandler(deps.log));
  return app;
}
