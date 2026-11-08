import type { BrokerAuthType, BrokerName, ConnectionStatus, RecipientPreview, TaskStatus } from '@ct/shared';
export type { RecipientPreview, RecipientEntry, TaskStatus, ConnectionStatus } from '@ct/shared';

export interface Account {
  id: string;
  broker: BrokerName;
  accountRole: 'MASTER' | 'CHILD';
  clientCodeMasked: string;
  displayName: string;
  /** USER = typed by you (never overwritten); BROKER = follows the broker profile name. */
  displayNameSource: 'USER' | 'BROKER';
  brokerProfileName: string | null;
  authType: BrokerAuthType;
  connectionStatus: ConnectionStatus;
  connectionMessage: string | null;
  copyEnabled: boolean;
  automationEligible: boolean;
  blocked: boolean;
  blockedReason: string | null;
  quantityModeOverride: 'FIXED' | 'MULTIPLIER' | null;
  multiplierOverride: number | null;
  fixedQuantityOverride: number | null;
  maxOrderQuantity: number | null;
  maxOpenExposure: number | null;
  maxDailyLoss: number | null;
  hasCredentials: boolean;
  lastSuccessfulSyncAt: string | null;
  groupCount: number;
  copyEligible: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface GroupMember {
  id: string;
  accountId: string;
  displayName: string;
  clientCodeMasked: string;
  broker: string;
  connectionStatus: ConnectionStatus;
  accountCopyEnabled: boolean;
  accountBlocked: boolean;
  enabled: boolean;
  quantityModeOverride: 'FIXED' | 'MULTIPLIER' | null;
  multiplierOverride: number | null;
  fixedQuantityOverride: number | null;
  maxQuantityOverride: number | null;
}

export interface Group {
  id: string;
  name: string;
  description: string | null;
  enabled: boolean;
  masterAccountId: string | null;
  masterAccountName: string | null;
  defaultQuantityMode: 'FIXED' | 'MULTIPLIER';
  defaultMultiplier: number;
  defaultFixedQuantity: number | null;
  maxOrderQuantity: number | null;
  maxOpenExposure: number | null;
  allowedExchanges: string[];
  allowedProductTypes: string[];
  priority: number;
  memberCount: number;
  eligibleMemberCount: number;
  members: GroupMember[];
  activeConfigurations: Array<{ id: string; name: string }>;
  createdAt: string;
  updatedAt: string;
}

export interface GroupDetail extends Group {
  configurations: Array<{ id: string; name: string; enabled: boolean; tradingMode: string; scope: string }>;
  recentTasks: Task[];
  activity: Array<{ id: string; action: string; metadata: Record<string, unknown> | null; createdAt: string }>;
}

export interface Configuration {
  id: string;
  name: string;
  tradingMode: 'AUTOMATE' | 'MANUAL';
  recipientScope: 'ALL_ENABLED' | 'SELECTED';
  executionMode: 'PAPER' | 'LIVE';
  enabled: boolean;
  copyTrigger: 'ON_MASTER_ACCEPTED' | 'ON_MASTER_FILLED';
  marketOrderPolicy: 'BLOCK' | 'CONVERT_TO_LIMIT';
  limitPriceBufferPct: number;
  copyModifications: boolean;
  copyCancellations: boolean;
  autoResumeOnRestart: boolean;
  version: number;
  activatedAt: string | null;
  pausedAt: string | null;
  pausedReason: string | null;
  masterAccount: { id: string; displayName: string; clientCodeMasked: string; broker: string; connectionStatus: ConnectionStatus };
  selections: Record<'AUTOMATION' | 'MANUAL', { groups: Array<{ id: string; name: string; enabled: boolean }>; accounts: Array<{ id: string; displayName: string; connectionStatus: ConnectionStatus }> }>;
  createdAt: string;
  updatedAt: string;
}

export interface Task {
  id: string;
  action: 'PLACE' | 'MODIFY' | 'CANCEL';
  status: TaskStatus;
  account: { id: string; displayName: string; clientCodeMasked: string; broker: string };
  configuration: { id: string; name: string };
  eventId: string;
  eventType: string;
  masterOrderId: string;
  masterQuantity: number | null;
  masterPrice: number | null;
  symbol: string;
  exchange: string;
  side: 'BUY' | 'SELL';
  orderType: string;
  price: number | null;
  group: string | null;
  rule: { mode: string; multiplier: number | null; fixedLots: number | null; source: string } | null;
  requestedQuantity: number;
  acknowledgedQuantity: number;
  filledQuantity: number;
  rejectedQuantity: number;
  brokerOrderId: string | null;
  orderTag: string;
  childOrderStatus: string | null;
  averageFillPrice: number | null;
  lastErrorCode: string | null;
  lastErrorMessage: string | null;
  attemptCount: number;
  latencyMs: number | null;
  masterReceivedAt: string | null;
  createdAt: string;
  submittedAt: string | null;
  acknowledgedAt: string | null;
  completedAt: string | null;
}

export interface TaskDetail {
  id: string;
  status: TaskStatus;
  action: string;
  orderTag: string;
  requestedQuantity: number;
  filledQuantity: number;
  brokerOrderId: string | null;
  attemptCount: number;
  lastErrorCode: string | null;
  lastErrorMessage: string | null;
  resolution: Record<string, unknown>;
  request: Record<string, unknown>;
  transitions: Array<{ id: string; fromStatus: string | null; toStatus: string; reason: string | null; createdAt: string }>;
  childAccount: { displayName: string };
  createdAt: string;
}

export interface CopyEvent {
  id: string;
  configurationId: string;
  configurationName: string;
  sourceOrderKey: string;
  eventType: 'NEW' | 'MODIFY' | 'CANCEL';
  status: 'RECEIVED' | 'PROCESSED' | 'IGNORED' | 'FAILED';
  decision: string | null;
  configVersion: number | null;
  tradingModeAtAccept: string | null;
  executionModeAtAccept: string | null;
  symbol: string;
  side: string;
  quantity: number;
  orderType: string;
  price: number | null;
  taskCounts: Record<string, number>;
  receivedAt: string;
  processedAt: string | null;
}

export interface Order {
  id: string;
  accountId: string;
  brokerOrderId: string;
  isMaster: boolean;
  isPaper: boolean;
  symbol: string;
  exchange: string;
  side: 'BUY' | 'SELL';
  orderType: string;
  productType: string | null;
  price: number | null;
  requestedQuantity: number;
  filledQuantity: number;
  averageFillPrice: number | null;
  status: string;
  orderTag: string | null;
  rejectionReason: string | null;
  createdAt: string;
  updatedAt: string;
  account: { displayName: string; clientCodeMasked: string; accountRole: string };
  masterOrderReference: string | null;
}

export interface Alert {
  id: string;
  severity: 'INFO' | 'WARNING' | 'CRITICAL';
  code: string;
  message: string;
  entityType: string | null;
  entityId: string | null;
  acknowledgedAt: string | null;
  createdAt: string;
}

export interface AuditLog {
  id: string;
  actor: string;
  action: string;
  entityType: string | null;
  entityId: string | null;
  sanitizedMetadata: Record<string, unknown> | null;
  createdAt: string;
}

export interface DashboardSummary {
  killSwitch: { active: boolean; reason: string | null; at: string | null };
  worker: { healthy: boolean; lastSeen: string | null; workers: Array<{ workerId: string; hostname: string; lastSeen: string; healthy?: boolean }> };
  masters: Array<{ id: string; displayName: string; connectionStatus: ConnectionStatus; broker: string; copyEnabled: boolean; blocked: boolean }>;
  accountStats: { total: number; children: number; connected: number; disconnected: number; copyEligible: number };
  groupStats: { total: number; enabled: number; groups: Array<{ id: string; name: string; enabled: boolean; members: number }> };
  configurations: Array<{
    id: string;
    name: string;
    tradingMode: 'AUTOMATE' | 'MANUAL';
    recipientScope: string;
    executionMode: 'PAPER' | 'LIVE';
    enabled: boolean;
    version: number;
    pausedReason: string | null;
    activatedAt: string | null;
    masterAccount: { id: string; displayName: string; connectionStatus: ConnectionStatus };
    eligibleCount: number;
    excludedCount: number;
    warnings: string[];
  }>;
  today: { events: number; tasks: Record<string, number>; pending: number };
  recentActivity: Array<{ id: string; account: string; configuration: string; eventType: string; action: string; masterOrderId: string; symbol: string; side: string; quantity: number; filled: number; status: TaskStatus; error: string | null; updatedAt: string }>;
  alerts: Alert[];
}

export type Preview = RecipientPreview;

export interface RiskSetting {
  id: string;
  configurationId: string | null;
  groupId: string | null;
  maxOrderQuantity: number | null;
  maxDailyLoss: number | null;
  maxOpenExposure: number | null;
  maxOrderValue: number | null;
  allowedExchanges: string[];
  enabled: boolean;
}

export interface PaperOrder {
  brokerOrderId: string;
  symbol: string;
  exchange: string;
  side: 'BUY' | 'SELL';
  orderType: string;
  productType: string | null;
  price: number | null;
  triggerPrice: number | null;
  quantity: number;
  filledQuantity: number;
  averagePrice: number | null;
  status: string;
  updatedAt: string | null;
}

export interface PositionsBlock {
  accountId: string;
  displayName: string;
  broker: string;
  accountRole: string;
  source: string;
  positions: Array<{ symbol: string; exchange: string; productType: string | null; netQuantity: number; averagePrice?: number | null; pnl?: number | null }>;
  error: string | null;
}

export interface BrokerAuthInfo {
  publicBaseUrl: string;
  publicBaseUrlConfigured: boolean;
  redirectUris: Partial<Record<BrokerName, string>>;
}
