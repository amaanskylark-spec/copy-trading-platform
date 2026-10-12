/**
 * Test environment. Loads .env, then FORCES the database to TEST_DATABASE_URL and disables live
 * trading, so automated tests can never touch the development database or a real broker.
 */
import { config } from 'dotenv';
import path from 'node:path';

config({ path: path.resolve(__dirname, '../.env') });

const testUrl = process.env.TEST_DATABASE_URL;
if (!testUrl) throw new Error('TEST_DATABASE_URL must be set for tests (it is truncated by the test suite).');
if (!process.env.CT_TEST_ENV_APPLIED) {
  if (testUrl === process.env.DATABASE_URL) throw new Error('TEST_DATABASE_URL must differ from DATABASE_URL.');
  process.env.CT_TEST_ENV_APPLIED = '1';
}
process.env.DATABASE_URL = testUrl;
process.env.NODE_ENV = 'test';
process.env.LIVE_TRADING_ALLOWED = 'false';
process.env.LOG_LEVEL = process.env.TEST_LOG_LEVEL ?? 'error';
process.env.CORS_ORIGINS = 'http://localhost:5173';
process.env.JWT_ACCESS_SECRET ??= 'test-secret-test-secret-test-secret-0123456789';
process.env.CREDENTIALS_ENCRYPTION_KEY ||= Buffer.alloc(32, 7).toString('base64');
