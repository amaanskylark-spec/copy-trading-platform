import winston from 'winston';
import { sanitize } from '@ct/shared';

/** Redact secret-looking keys IN PLACE (winston relies on symbol keys on the same object). */
const redact = winston.format((info) => {
  for (const key of Object.keys(info)) {
    if (key === 'level' || key === 'message') continue;
    (info as Record<string, unknown>)[key] = sanitize({ [key]: (info as Record<string, unknown>)[key] })[key];
  }
  return info;
});

export function createLogger(service: string) {
  return winston.createLogger({
    level: process.env.LOG_LEVEL ?? 'info',
    defaultMeta: { service },
    format: winston.format.combine(
      redact(),
      winston.format.timestamp(),
      process.env.NODE_ENV === 'production' ? winston.format.json() : winston.format.combine(winston.format.colorize(), winston.format.simple()),
    ),
    transports: [new winston.transports.Console({ silent: process.env.LOG_SILENT === '1' })],
  });
}

export type Logger = winston.Logger;
