import type { PrismaClient } from '@ct/database';
import type { BrokerRegistry, EngineConfig, Logger } from '@ct/engine';
import type { ApiConfig } from './config.js';
import type { MarketServiceOptions } from './modules/market-data/service.js';

export interface ApiDeps {
  db: PrismaClient;
  cfg: ApiConfig;
  ecfg: EngineConfig;
  brokers: BrokerRegistry;
  log: Logger;
  /** Market-data module options (test seams). */
  market?: MarketServiceOptions;
}
