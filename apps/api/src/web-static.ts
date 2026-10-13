import fs from 'node:fs';
import path from 'node:path';
import express, { type Express, type RequestHandler } from 'express';
import helmet from 'helmet';
import type { ApiDeps } from './deps.js';
import type { ApiConfig } from './config.js';

/**
 * Helmet with two opt-in relaxations:
 *  - FRAME_ANCESTORS: allow the app to be embedded by the listed origins (dev preview). X-Frame-Options is
 *    dropped in that case because it cannot express an allowlist; CSP frame-ancestors supersedes it.
 *  - upgrade-insecure-requests only when cookies are secure (HTTPS deployments), so plain-http local use works.
 */
export function securityHeaders(cfg: Pick<ApiConfig, 'FRAME_ANCESTORS' | 'COOKIE_SECURE'>): RequestHandler {
  const ancestors = cfg.FRAME_ANCESTORS?.split(/[\s,]+/).filter(Boolean);
  return helmet({
    contentSecurityPolicy: {
      directives: {
        'frame-ancestors': ancestors?.length ? ancestors : ["'self'"],
        'upgrade-insecure-requests': cfg.COOKIE_SECURE ? [] : null,
      },
    },
    frameguard: ancestors?.length ? false : { action: 'sameorigin' },
  });
}

/** Serve the built SPA: hashed assets cached long-term, index.html for client-side routes. Never shadows /api or /socket.io. */
export function serveWebApp(app: Express, dir: string, log: ApiDeps['log']) {
  const root = path.resolve(dir);
  const index = path.join(root, 'index.html');
  if (!fs.existsSync(index)) {
    log.warn('WEB_DIST_DIR has no index.html; run `pnpm --filter @ct/web build`. Web app not served.', { root });
    return;
  }
  app.use('/assets', express.static(path.join(root, 'assets'), { immutable: true, maxAge: '1y' }));
  // A missing hashed asset (e.g. stale tab after a deploy) must 404, never fall back to index.html.
  app.use('/assets', (_req, res) => res.status(404).type('text/plain').send('Not found'));
  app.use(express.static(root, { index: false, maxAge: 0 }));
  app.get(/^(?!\/(api|socket\.io)(\/|$)).*/, (_req, res) => {
    res.setHeader('Cache-Control', 'no-cache');
    res.sendFile(index);
  });
  log.info('serving web app', { root });
}
