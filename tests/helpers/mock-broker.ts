/**
 * Tiny local HTTP server standing in for broker APIs in tests. Parses JSON and form bodies and
 * routes on "METHOD /path" (query string excluded). No test ever reaches a real broker.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';

export interface SeenRequest {
  method: string;
  path: string;
  query: Record<string, string>;
  headers: http.IncomingHttpHeaders;
  body: Record<string, unknown>;
  rawBody: string;
}
export type MockReply = { status?: number; json?: unknown; raw?: string; delayMs?: number };
export type MockRoute = (req: SeenRequest) => MockReply;

export class MockBroker {
  readonly seen: SeenRequest[] = [];
  routes = new Map<string, MockRoute>();
  private server!: http.Server;
  base = '';

  on(key: string, route: MockRoute | MockReply) {
    this.routes.set(key, typeof route === 'function' ? route : () => route);
    return this;
  }

  reset() {
    this.seen.length = 0;
    this.routes.clear();
  }

  last(key?: string) {
    const list = key ? this.seen.filter((s) => `${s.method} ${s.path}` === key) : this.seen;
    return list[list.length - 1];
  }

  async start() {
    this.server = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => (raw += c));
      req.on('end', () => {
        const url = new URL(req.url!, 'http://x');
        const ct = String(req.headers['content-type'] ?? '');
        let body: Record<string, unknown> = {};
        if (raw) {
          if (ct.includes('application/x-www-form-urlencoded')) body = Object.fromEntries(new URLSearchParams(raw));
          else {
            try {
              body = JSON.parse(raw);
            } catch {
              body = { _raw: raw };
            }
          }
        }
        const s: SeenRequest = { method: req.method!, path: url.pathname, query: Object.fromEntries(url.searchParams), headers: req.headers, body, rawBody: raw };
        this.seen.push(s);
        const route = this.routes.get(`${s.method} ${s.path}`);
        const r: MockReply = route ? route(s) : { status: 404, json: { message: `no mock for ${s.method} ${s.path}` } };
        setTimeout(() => {
          res.statusCode = r.status ?? 200;
          res.setHeader('content-type', 'application/json');
          res.end(r.raw ?? JSON.stringify(r.json ?? {}));
        }, r.delayMs ?? 0);
      });
    });
    await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', r));
    this.base = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    return this;
  }

  stop() {
    return new Promise<void>((r) => this.server.close(() => r()));
  }
}
