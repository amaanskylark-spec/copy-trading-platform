// String-literal mirrors of the Prisma enums so that the browser bundle never imports Prisma.

export const TRADING_MODES = ['AUTOMATE', 'MANUAL'] as const;
export type TradingMode = (typeof TRADING_MODES)[number];

export const RECIPIENT_SCOPES = ['ALL_ENABLED', 'SELECTED'] as const;
export type RecipientScope = (typeof RECIPIENT_SCOPES)[number];

export const SELECTION_SCOPES = ['AUTOMATION', 'MANUAL'] as const;
export type SelectionScope = (typeof SELECTION_SCOPES)[number];

export const EXECUTION_MODES = ['PAPER', 'LIVE'] as const;
export type ExecutionMode = (typeof EXECUTION_MODES)[number];

export const QUANTITY_MODES = ['FIXED', 'MULTIPLIER'] as const;
export type QuantityMode = (typeof QUANTITY_MODES)[number];

export const COPY_TRIGGERS = ['ON_MASTER_ACCEPTED', 'ON_MASTER_FILLED'] as const;
export type CopyTrigger = (typeof COPY_TRIGGERS)[number];

export const MARKET_ORDER_POLICIES = ['BLOCK', 'CONVERT_TO_LIMIT'] as const;
export type MarketOrderPolicy = (typeof MARKET_ORDER_POLICIES)[number];

export const BROKERS = ['ANGEL_ONE', 'ZERODHA', 'UPSTOX', 'FYERS', 'DHAN', 'PAPER'] as const;
export type BrokerName = (typeof BROKERS)[number];

/** USER = the name was typed by the user and is never overwritten; BROKER = follow the broker profile name. */
export const DISPLAY_NAME_SOURCES = ['USER', 'BROKER'] as const;
export type DisplayNameSource = (typeof DISPLAY_NAME_SOURCES)[number];

export const ACCOUNT_ROLES = ['MASTER', 'CHILD'] as const;
export type AccountRole = (typeof ACCOUNT_ROLES)[number];

export const CONNECTION_STATUSES = ['NOT_VERIFIED', 'CONNECTED', 'DISCONNECTED', 'EXPIRED', 'ERROR'] as const;
export type ConnectionStatus = (typeof CONNECTION_STATUSES)[number];

export const TASK_STATUSES = [
  'RECEIVED',
  'VALIDATED',
  'QUEUED',
  'SUBMITTING',
  'ACKNOWLEDGED',
  'PARTIALLY_FILLED',
  'FILLED',
  'REJECTED',
  'CANCELLED',
  'EXPIRED',
  'FAILED',
  'UNKNOWN',
  'BLOCKED',
] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

export const TASK_ACTIONS = ['PLACE', 'MODIFY', 'CANCEL'] as const;
export type TaskAction = (typeof TASK_ACTIONS)[number];

export const ORDER_STATUSES = [
  'PENDING',
  'OPEN',
  'TRIGGER_PENDING',
  'PARTIALLY_FILLED',
  'FILLED',
  'CANCELLED',
  'REJECTED',
  'EXPIRED',
  'UNKNOWN',
] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];

export const COPY_EVENT_TYPES = ['NEW', 'MODIFY', 'CANCEL'] as const;
export type CopyEventType = (typeof COPY_EVENT_TYPES)[number];

export const COPY_EVENT_STATUSES = ['RECEIVED', 'PROCESSING', 'PROCESSED', 'IGNORED', 'FAILED'] as const;
export type CopyEventStatus = (typeof COPY_EVENT_STATUSES)[number];

export const ORDER_SIDES = ['BUY', 'SELL'] as const;
export type OrderSide = (typeof ORDER_SIDES)[number];
