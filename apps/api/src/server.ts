import { createServer } from 'node:http';
import { getPrisma, disconnectPrisma } from '@ct/database';
import { createBrokerRegistry, createLogger, loadEngineConfig } from '@ct/engine';
import { loadApiConfig } from './config.js';
import { createApp } from './app.js';
import { attachRealtime } from './realtime/socket.js';
import { attachMarketRealtime } from './modules/market-data/realtime.js';

const log = createLogger('api');

async function main() {
  const cfg = loadApiConfig();
  const ecfg = loadEngineConfig();
  if (!ecfg.CREDENTIALS_ENCRYPTION_KEY) log.warn('CREDENTIALS_ENCRYPTION_KEY is not set — Angel One accounts cannot be added');
  const db = getPrisma();
  await db.$queryRaw`SELECT 1`;
  const brokers = createBrokerRegistry(ecfg, db);
  const app = createApp({ db, cfg, ecfg, brokers, log });
  const http = createServer(app);
  const rt = attachRealtime(http, {
    databaseUrl: ecfg.DATABASE_URL,
    jwtSecret: cfg.JWT_ACCESS_SECRET,
    corsOrigins: cfg.CORS_ORIGINS.split(','),
    log,
    onIo: ecfg.MARKET_DATA_ENABLED ? (io) => attachMarketRealtime(io, db, log) : undefined,
  });

  http.listen(cfg.API_PORT, cfg.API_HOST, () => log.info(`API listening on http://${cfg.API_HOST}:${cfg.API_PORT}/api/v1`, { liveTradingAllowed: ecfg.LIVE_TRADING_ALLOWED }));

  const shutdown = async (sig: string) => {
    log.info(`received ${sig}, shutting down API`);
    http.close();
    await rt.close();
    await disconnectPrisma();
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}

main().catch((e) => {
  log.error('API failed to start', { err: (e as Error).message });
  process.exit(1);
});
