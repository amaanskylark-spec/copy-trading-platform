import type { PrismaClient } from '@ct/database';
import type { BrokerRegistry, EngineConfig, Logger } from '@ct/engine';
import type { ApiConfig } from './config.js';

export interface ApiDeps {
  db: PrismaClient;
  cfg: ApiConfig;
  ecfg: EngineConfig;
  brokers: BrokerRegistry;
  log: Logger;
}
