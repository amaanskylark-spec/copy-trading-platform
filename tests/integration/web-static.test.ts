/**
 * Optional same-origin hosting of the built SPA by the API (WEB_DIST_DIR) and frame-embedding headers.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { makeEngine } from '../helpers/harness';
import { makeApi } from '../helpers/api';

let dist: string;
beforeAll(() => {
  dist = fs.mkdtempSync(path.join(os.tmpdir(), 'ct-web-'));
  fs.mkdirSync(path.join(dist, 'assets'));
  fs.writeFileSync(path.join(dist, 'index.html'), '<!doctype html><title>Copy Desk</title><div id="root"></div>');
  fs.writeFileSync(path.join(dist, 'assets', 'app-abc123.js'), 'console.log(1)');
});

describe('serving the web app from the API (WEB_DIST_DIR)', () => {
  it('serves index.html for client routes and hashed assets, without shadowing /api', async () => {
    const { agent } = makeApi(makeEngine(), { WEB_DIST_DIR: dist });
    const root = await agent.get('/');
    expect(root.status).toBe(200);
    expect(root.text).toContain('<title>Copy Desk</title>');
    expect((await agent.get('/configurations/123')).text).toContain('id="root"');
    const asset = await agent.get('/assets/app-abc123.js');
    expect(asset.status).toBe(200);
    expect(asset.headers['cache-control']).toContain('immutable');
    expect((await agent.get('/assets/missing.js')).status).toBe(404); // never index.html for a missing asset
    const api404 = await agent.get('/api/nope');
    expect(api404.status).toBe(404);
    expect(api404.body.error.code).toBe('NOT_FOUND');
    const unauth = await agent.get('/api/v1/accounts'); // API errors stay JSON, never the SPA shell
    expect(unauth.status).toBe(401);
    expect(unauth.headers['content-type']).toContain('application/json');
    expect((await agent.get('/api/v1/health')).body.status).toBe('ok');
  });

  it('is off by default', async () => {
    const { agent } = makeApi(makeEngine());
    expect((await agent.get('/')).status).toBe(404);
  });
});

describe('frame-embedding headers', () => {
  it('default: same-origin framing only', async () => {
    const res = await makeApi(makeEngine()).agent.get('/api/v1/health');
    expect(res.headers['x-frame-options']).toBe('SAMEORIGIN');
    expect(res.headers['content-security-policy']).toContain("frame-ancestors 'self'");
    expect(res.headers['content-security-policy']).not.toContain('upgrade-insecure-requests');
  });

  it('FRAME_ANCESTORS allowlists embedders via CSP and drops X-Frame-Options', async () => {
    const res = await makeApi(makeEngine(), { FRAME_ANCESTORS: 'https://preview.example.com, https://*.example.org' }).agent.get('/api/v1/health');
    expect(res.headers['x-frame-options']).toBeUndefined();
    expect(res.headers['content-security-policy']).toContain('frame-ancestors https://preview.example.com https://*.example.org');
  });

  it('HTTPS deployments (COOKIE_SECURE) keep upgrade-insecure-requests', async () => {
    const res = await makeApi(makeEngine(), { COOKIE_SECURE: true }).agent.get('/api/v1/health');
    expect(res.headers['content-security-policy']).toContain('upgrade-insecure-requests');
  });
});
