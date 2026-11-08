import type {
  AccountRole,
  BrokerName,
  ConnectionStatus,
  CopyEventType,
  ExecutionMode,
  OrderSide,
  OrderStatus,
  QuantityMode,
  RecipientScope,
  TradingMode,
} from './enums.js';
import type { RuleSource } from './quantity.js';

/** Broker-agnostic snapshot of an order as observed at the broker. */
export interface NormalizedOrder {
  brokerOrderId: string;
  clientCode: string;
  symbol: string;
  symbolToken?: string | null;
  exchange: string;
  side: OrderSide;
  /** MARKET | LIMIT | STOPLOSS_LIMIT | STOPLOSS_MARKET */
  orderType: string;
  /** e.g. DELIVERY | INTRADAY | CARRYFORWARD | MARGIN */
  productType?: string | null;
  /** e.g. NORMAL | STOPLOSS | AMO */
  variety?: string | null;
  /** DAY | IOC */
  duration?: string | null;
  price?: number | null;
  triggerPrice?: number | null;
  quantity: number;
  filledQuantity: number;
  averagePrice?: number | null;
  lotSize?: number | null;
  status: OrderStatus;
  rawStatus?: string | null;
  orderTag?: string | null;
  rejectionReason?: string | null;
  updatedAt?: string | null;
  /** Broker that produced this order (set by the adapter). Lets child adapters translate instruments. */
  sourceBroker?: BrokerName | null;
  /** Broker-native instrument id (Zerodha tradingsymbol, Upstox instrument_key, Fyers ticker, Dhan securityId). */
  brokerSymbol?: string | null;
}

/** What the engine asks an adapter to place. */
export interface PlaceOrderRequest {
  symbol: string;
  symbolToken?: string | null;
  exchange: string;
  side: OrderSide;
  orderType: string;
  productType?: string | null;
  variety?: string | null;
  duration?: string | null;
  price?: number | null;
  triggerPrice?: number | null;
  quantity: number;
  /** Deterministic idempotency/reconciliation tag (≤ 20 chars). */
  orderTag: string;
  /**
   * Broker of the MASTER order this copy came from. `symbol`/`symbolToken` use the canonical
   * vocabulary (exchange NSE/BSE/NFO/BFO + exchange token); when the child is at another broker the
   * adapter resolves its own instrument id from the broker instrument master.
   */
  sourceBroker?: BrokerName | null;
  brokerSymbol?: string | null;
}

export interface ModifyOrderRequest {
  brokerOrderId: string;
  symbol: string;
  symbolToken?: string | null;
  exchange: string;
  orderType: string;
  productType?: string | null;
  variety?: string | null;
  duration?: string | null;
  price?: number | null;
  triggerPrice?: number | null;
  quantity: number;
  sourceBroker?: BrokerName | null;
  brokerSymbol?: string | null;
}

export interface CancelOrderRequest {
  brokerOrderId: string;
  variety?: string | null;
}

// ─── Recipient preview (single source: engine/recipient-resolution) ───

export type ExclusionReason =
  | 'CONFIG_DISABLED'
  | 'KILL_SWITCH'
  | 'ACCOUNT_COPY_DISABLED'
  | 'ACCOUNT_BLOCKED'
  | 'ACCOUNT_DISCONNECTED'
  | 'ACCOUNT_DELETED'
  | 'NOT_AUTOMATION_ELIGIBLE'
  | 'NOT_A_CHILD_ACCOUNT'
  | 'IS_MASTER_ACCOUNT'
  | 'CROSS_USER'
  | 'GROUP_DISABLED'
  | 'MEMBER_DISABLED'
  | 'EXCHANGE_NOT_ALLOWED'
  | 'PRODUCT_NOT_ALLOWED'
  | 'QTY_ZERO_AFTER_ROUNDING'
  | 'QTY_ABOVE_MAX'
  | 'ORDER_VALUE_ABOVE_MAX'
  | 'EXPOSURE_LIMIT'
  | 'DAILY_LOSS_LIMIT'
  | 'INVALID_MASTER_QTY'
  | 'INVALID_LOT_SIZE'
  | 'MARKET_ORDER_BLOCKED'
  | 'LIVE_NOT_SUPPORTED_FOR_BROKER';

export interface RecipientEntry {
  accountId: string;
  displayName: string;
  clientCodeMasked: string;
  broker: BrokerName;
  connectionStatus: ConnectionStatus;
  /** How the account entered the candidate set. */
  via: Array<{ kind: 'GROUP'; groupId: string; groupName: string } | { kind: 'ACCOUNT' } | { kind: 'ALL_ENABLED' }>;
  primaryGroupId: string | null;
  primaryGroupName: string | null;
  rule: { mode: QuantityMode; multiplier: number | null; fixedLots: number | null; source: RuleSource };
  /** Present when the preview is computed for a sample/real order. */
  calculatedQuantity: number | null;
  maxQuantity: number | null;
  eligible: boolean;
  exclusionReasons: ExclusionReason[];
  exclusionDetail?: string;
  /** True if the account is reachable through more than one selected group. */
  overlapping: boolean;
}

export interface RecipientPreview {
  configurationId: string;
  configurationName: string;
  configVersion: number;
  tradingMode: TradingMode;
  recipientScope: RecipientScope;
  executionMode: ExecutionMode;
  configEnabled: boolean;
  killSwitchActive: boolean;
  masterAccount: { id: string; displayName: string; clientCodeMasked: string; connectionStatus: ConnectionStatus } | null;
  recipients: RecipientEntry[];
  eligibleCount: number;
  excludedCount: number;
  overlapWarnings: Array<{ accountId: string; displayName: string; groups: string[] }>;
  warnings: string[];
  /** Stable hash of (mode, scope, eligible account ids + quantities). The client echoes it back on confirm. */
  recipientHash: string;
  sampleOrder: { symbol: string; exchange: string; quantity: number; lotSize: number; price: number | null } | null;
  generatedAt: string;
}

export interface MasterEventPayload {
  order: NormalizedOrder;
  previous?: NormalizedOrder | null;
}

export interface AccountSummary {
  id: string;
  broker: BrokerName;
  accountRole: AccountRole;
  clientCodeMasked: string;
  displayName: string;
  connectionStatus: ConnectionStatus;
}

export type { CopyEventType };
