import { z } from 'zod';

const bool = z.union([z.boolean(), z.string()]).transform((v) => (typeof v === 'boolean' ? v : ['1', 'true', 'yes', 'on'].includes(v.toLowerCase())));

const schema = z.object({
  NODE_ENV: z.string().default('development'),
  API_PORT: z.coerce.number().int().default(4000),
  API_HOST: z.string().default('0.0.0.0'),
  CORS_ORIGINS: z.string().default('http://localhost:5173'),
  JWT_ACCESS_SECRET: z.string().min(32, 'JWT_ACCESS_SECRET must be at least 32 characters'),
  JWT_ACCESS_TTL_SECONDS: z.coerce.number().int().min(60).default(900),
  REFRESH_TOKEN_TTL_DAYS: z.coerce.number().int().min(1).default(14),
  COOKIE_SECURE: bool.default(false),
  ALLOW_REGISTRATION: bool.default(true),
  WORKER_HEARTBEAT_SECONDS: z.coerce.number().int().default(5),
  /** Optional: serve the built web app (apps/web/dist) from the API on the same origin. Production uses Nginx instead. */
  WEB_DIST_DIR: z.string().trim().optional().transform((v) => v || undefined),
  /** Optional: origins allowed to embed the app in a frame (CSP frame-ancestors), e.g. a dev preview host. Unset = same-origin only. */
  FRAME_ANCESTORS: z.string().trim().optional().transform((v) => v || undefined),
  /**
   * Public URL of this app as seen by the user's browser, e.g. https://copy.example.com. Broker login
   * redirect URLs (Zerodha/Upstox/Fyers) are built from it and must be registered on each broker app.
   * Unset = derived from the request (fine for local use).
   */
  PUBLIC_BASE_URL: z
    .string()
    .trim()
    .optional()
    .transform((v) => (v ? v.replace(/\/+$/, '') : undefined))
    .refine((v) => !v || /^https?:\/\/[^/]+$/.test(v), 'PUBLIC_BASE_URL must be an origin like https://copy.example.com (no path)'),
});

export type ApiConfig = z.infer<typeof schema>;

export function loadApiConfig(overrides: Record<string, unknown> = {}): ApiConfig {
  const r = schema.safeParse({ ...process.env, ...overrides });
  if (!r.success) throw new Error('Invalid API configuration: ' + r.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '));
  return r.data;
}
