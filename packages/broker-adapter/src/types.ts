import type {
  BrokerAuthType,
  BrokerName,
  CancelOrderRequest,
  ModifyOrderRequest,
  NormalizedOrder,
  PlaceOrderRequest,
} from '@ct/shared';

/** Decrypted credentials. Only ever held in worker/API memory, never logged. */
export interface BrokerCredentials {
  clientCode: string;
  apiKey?: string;
  /** Zerodha / Upstox API secret, Fyers secret id. */
  apiSecret?: string;
  pin?: string;
  totpSecret?: string;
  /** Dhan: pasted 24-hour access token. */
  accessToken?: string;
}

export interface BrokerSessionTokens {
  /** Session access token (Angel JWT, Kite access_token, Upstox/Fyers/Dhan access token). */
  jwtToken: string;
  refreshToken?: string;
  feedToken?: string;
  expiresAt: Date;
  /**
   * Identity returned by the login itself (Kite/Upstox token exchange, Dhan token API). Used for the
   * client-code check and the display name; never persisted with the session secrets.
   */
  profileHint?: { clientCode?: string; name?: string };
}

export interface BrokerContext {
  clientCode: string;
  credentials: BrokerCredentials;
  tokens?: BrokerSessionTokens;
}

export interface PlaceOrderResult {
  brokerOrderId: string;
  /** Some brokers return a secondary unique id (Angel: uniqueorderid). */
  uniqueOrderId?: string;
  raw?: unknown;
}

export interface NormalizedPosition {
  symbol: string;
  symbolToken?: string | null;
  exchange: string;
  productType?: string | null;
  netQuantity: number;
  averagePrice?: number | null;
  ltp?: number | null;
  realizedPnl?: number | null;
  unrealizedPnl?: number | null;
}

export type OrderUpdateListener = (order: NormalizedOrder, raw: unknown) => void;
export type StreamStateListener = (state: 'connected' | 'disconnected' | 'error', detail?: string) => void;

export interface OrderStream {
  close(): void;
}

/**
 * Broker adapter contract. The copy engine only talks to brokers through this interface.
 *
 * Error contract: every method throws `BrokerError`. For order-mutating calls,
 * `BrokerError.definitelyNotAccepted` tells the engine whether it is provably safe to retry.
 */
export interface BrokerAdapter {
  readonly broker: BrokerName;
  /** Whether this adapter can place real orders. The paper adapter returns false. */
  readonly supportsLive: boolean;
  /** PASSWORD_TOTP → server-side login(); OAUTH → getLoginUrl() + exchangeAuthCode(); NONE → paper. */
  readonly authType: BrokerAuthType;

  /** OAuth brokers: URL of the broker's login page. `state` must come back on the redirect. */
  getLoginUrl?(credentials: BrokerCredentials, state: string, redirectUri: string): string;
  /** OAuth brokers: the `state` value from callback query params (Kite returns it via redirect_params). */
  exchangeAuthCode?(credentials: BrokerCredentials, query: Record<string, string>, redirectUri: string): Promise<BrokerSessionTokens>;

  login(credentials: BrokerCredentials, opts?: { totp?: string }): Promise<BrokerSessionTokens>;
  refreshSession?(ctx: BrokerContext): Promise<BrokerSessionTokens>;
  getProfile(ctx: BrokerContext): Promise<{ clientCode: string; name?: string }>;

  placeOrder(ctx: BrokerContext, req: PlaceOrderRequest): Promise<PlaceOrderResult>;
  modifyOrder(ctx: BrokerContext, req: ModifyOrderRequest): Promise<{ brokerOrderId: string }>;
  cancelOrder(ctx: BrokerContext, req: CancelOrderRequest): Promise<{ brokerOrderId: string }>;

  getOrderBook(ctx: BrokerContext): Promise<NormalizedOrder[]>;
  getPositions(ctx: BrokerContext): Promise<NormalizedPosition[]>;

  /** Optional push stream of order updates for the given account. */
  subscribeOrderUpdates?(ctx: BrokerContext, onUpdate: OrderUpdateListener, onState?: StreamStateListener): OrderStream;
}
