import { z } from 'zod';
import {
  ACCOUNT_ROLES,
  BROKERS,
  COPY_TRIGGERS,
  EXECUTION_MODES,
  MARKET_ORDER_POLICIES,
  QUANTITY_MODES,
  RECIPIENT_SCOPES,
  TASK_STATUSES,
  TRADING_MODES,
  ORDER_SIDES,
} from './enums.js';
import { credentialProblems } from './brokers.js';

const uuid = z.string().uuid();
const positiveInt = z.coerce.number().int().positive();
const positiveDecimal = z.coerce.number().positive().max(1000);
const money = z.coerce.number().positive().max(1e12);

export const passwordSchema = z
  .string()
  .min(10, 'At least 10 characters')
  .max(128)
  .regex(/[A-Za-z]/, 'Must contain a letter')
  .regex(/[0-9]/, 'Must contain a number');

export const registerSchema = z.object({
  email: z.string().email().max(254).transform((s) => s.toLowerCase().trim()),
  password: passwordSchema,
  displayName: z.string().trim().min(1).max(80).optional(),
});

export const loginSchema = z.object({
  email: z.string().email().transform((s) => s.toLowerCase().trim()),
  password: z.string().min(1).max(128),
});

// ─── Accounts ───

const optSecret = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .optional()
    .or(z.literal('').transform(() => undefined));

/**
 * Union of every credential field any broker uses. Which fields are required depends on the broker
 * and is enforced by `credentialProblems()` (see brokers.ts) so the UI and API share one rule set.
 */
export const brokerCredentialsSchema = z.object({
  apiKey: optSecret(128),
  apiSecret: optSecret(256),
  /** Angel: trading PIN/MPIN. Dhan: login PIN. Fyers: PIN used to redeem the refresh token. */
  pin: optSecret(16),
  /** Optional base32 TOTP secret. If omitted, a TOTP must be entered on every (daily) connect. */
  totpSecret: z
    .string()
    .trim()
    .regex(/^[A-Z2-7=\s]+$/i, 'Must be a base32 secret')
    .max(128)
    .optional()
    .or(z.literal('').transform(() => undefined)),
  /** Dhan only: a pasted 24-hour access token (alternative to PIN + TOTP). */
  accessToken: optSecret(4096),
});

const optionalName = z
  .string()
  .trim()
  .max(80)
  .optional()
  .nullable()
  .transform((v) => (v ? v : undefined));

export const createAccountSchema = z
  .object({
    broker: z.enum(BROKERS),
    accountRole: z.enum(ACCOUNT_ROLES),
    clientCode: z.string().trim().min(2).max(32).regex(/^[A-Za-z0-9_-]+$/),
    /** Optional. When omitted the name is taken from the broker profile on first connect. */
    displayName: optionalName,
    automationEligible: z.boolean().optional().default(false),
    credentials: brokerCredentialsSchema.optional(),
  })
  .superRefine((v, ctx) => {
    for (const message of credentialProblems(v.broker, v.credentials)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['credentials'], message });
    }
  });

export const updateAccountSchema = z
  .object({
    /** Setting a name pins it (source USER): broker profile names never overwrite it. */
    displayName: z.string().trim().min(1).max(80).optional(),
    /** Switch back to the name from the broker profile (source BROKER). */
    useBrokerName: z.literal(true).optional(),
    copyEnabled: z.boolean().optional(),
    automationEligible: z.boolean().optional(),
    blocked: z.boolean().optional(),
    blockedReason: z.string().trim().max(200).nullable().optional(),
    quantityModeOverride: z.enum(QUANTITY_MODES).nullable().optional(),
    multiplierOverride: positiveDecimal.nullable().optional(),
    fixedQuantityOverride: positiveInt.nullable().optional(),
    maxOrderQuantity: positiveInt.nullable().optional(),
    maxOpenExposure: money.nullable().optional(),
    maxDailyLoss: money.nullable().optional(),
    credentials: brokerCredentialsSchema.optional(),
  })
  .refine((v) => !(v.displayName && v.useBrokerName), { message: 'Send either displayName or useBrokerName, not both', path: ['useBrokerName'] });

export const reconnectAccountSchema = z.object({
  /** One-time TOTP code, required when no TOTP secret is stored (Angel One, Dhan). */
  totp: z.string().regex(/^\d{6}$/).optional(),
});

// ─── Groups ───

const groupSettings = {
  description: z.string().trim().max(500).nullable().optional(),
  masterAccountId: uuid.nullable().optional(),
  enabled: z.boolean().optional(),
  defaultQuantityMode: z.enum(QUANTITY_MODES).optional(),
  defaultMultiplier: positiveDecimal.optional(),
  defaultFixedQuantity: positiveInt.nullable().optional(),
  maxOrderQuantity: positiveInt.nullable().optional(),
  maxOpenExposure: money.nullable().optional(),
  allowedExchanges: z.array(z.string().trim().toUpperCase().min(2).max(8)).max(10).optional(),
  allowedProductTypes: z.array(z.string().trim().toUpperCase().min(2).max(16)).max(10).optional(),
  priority: z.coerce.number().int().min(0).max(10000).optional(),
};

export const createGroupSchema = z
  .object({
    name: z.string().trim().min(1).max(80),
    ...groupSettings,
    memberAccountIds: z.array(uuid).max(500).optional().default([]),
  })
  .superRefine((v, ctx) => {
    if (v.defaultQuantityMode === 'FIXED' && !v.defaultFixedQuantity) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['defaultFixedQuantity'], message: 'Required when quantity mode is FIXED' });
    }
  });

export const updateGroupSchema = z.object({ name: z.string().trim().min(1).max(80).optional(), ...groupSettings });

export const addMembersSchema = z.object({ accountIds: z.array(uuid).min(1).max(500) });

export const updateMemberSchema = z.object({
  enabled: z.boolean().optional(),
  quantityModeOverride: z.enum(QUANTITY_MODES).nullable().optional(),
  multiplierOverride: positiveDecimal.nullable().optional(),
  fixedQuantityOverride: positiveInt.nullable().optional(),
  maxQuantityOverride: positiveInt.nullable().optional(),
});

// ─── Copy configurations ───

export const createConfigurationSchema = z.object({
  name: z.string().trim().min(1).max(80),
  masterAccountId: uuid,
  tradingMode: z.enum(TRADING_MODES).optional().default('MANUAL'),
  recipientScope: z.enum(RECIPIENT_SCOPES).optional().default('SELECTED'),
  copyTrigger: z.enum(COPY_TRIGGERS).optional(),
  marketOrderPolicy: z.enum(MARKET_ORDER_POLICIES).optional(),
  limitPriceBufferPct: z.coerce.number().min(0).max(10).optional(),
  copyModifications: z.boolean().optional(),
  copyCancellations: z.boolean().optional(),
});

/** Non-safety-critical settings. Mode, scope, enabled and execution mode have dedicated, confirmed endpoints. */
export const updateConfigurationSchema = z.object({
  expectedVersion: z.number().int().positive(),
  name: z.string().trim().min(1).max(80).optional(),
  copyTrigger: z.enum(COPY_TRIGGERS).optional(),
  marketOrderPolicy: z.enum(MARKET_ORDER_POLICIES).optional(),
  limitPriceBufferPct: z.coerce.number().min(0).max(10).optional(),
  copyModifications: z.boolean().optional(),
  copyCancellations: z.boolean().optional(),
  autoResumeOnRestart: z.boolean().optional(),
});

export const sampleOrderSchema = z.object({
  symbol: z.string().trim().min(1).max(40).default('SAMPLE'),
  exchange: z.string().trim().toUpperCase().min(2).max(8).default('NSE'),
  quantity: positiveInt.default(1),
  lotSize: positiveInt.default(1),
  price: z.coerce.number().positive().nullable().optional(),
  productType: z.string().trim().toUpperCase().max(16).optional(),
});

export const previewRecipientsSchema = z.object({
  /** Preview a hypothetical mode/scope before switching. Defaults to the persisted values. */
  tradingMode: z.enum(TRADING_MODES).optional(),
  recipientScope: z.enum(RECIPIENT_SCOPES).optional(),
  executionMode: z.enum(EXECUTION_MODES).optional(),
  sampleOrder: sampleOrderSchema.optional(),
});

export const setModeSchema = z.object({
  tradingMode: z.enum(TRADING_MODES),
  recipientScope: z.enum(RECIPIENT_SCOPES).optional(),
  expectedVersion: z.number().int().positive(),
  /** Hash from the preview the user confirmed. Rejected (409) if recipients changed since. */
  recipientHash: z.string().min(8).max(128),
  confirm: z.literal(true),
});

export const activateSchema = z.object({
  expectedVersion: z.number().int().positive(),
  recipientHash: z.string().min(8).max(128),
  confirm: z.literal(true),
  executionMode: z.enum(EXECUTION_MODES).default('PAPER'),
  /** Required for LIVE: the user's account password (re-authentication). */
  password: z.string().max(128).optional(),
  /** Required for LIVE: must equal "ENABLE LIVE TRADING". */
  confirmationPhrase: z.string().max(64).optional(),
});

export const LIVE_CONFIRMATION_PHRASE = 'ENABLE LIVE TRADING';

export const pauseSchema = z.object({ reason: z.string().trim().max(200).optional() });

export const selectedAccountsSchema = z.object({
  scope: z.enum(['AUTOMATION', 'MANUAL']).default('MANUAL'),
  accountIds: z.array(uuid).max(500),
  expectedVersion: z.number().int().positive(),
});

export const selectedGroupsSchema = z.object({
  scope: z.enum(['AUTOMATION', 'MANUAL']),
  groupIds: z.array(uuid).max(200),
  expectedVersion: z.number().int().positive(),
});

// ─── Risk & controls ───

export const riskSettingsSchema = z
  .object({
    configurationId: uuid.optional(),
    groupId: uuid.optional(),
    maxOrderQuantity: positiveInt.nullable().optional(),
    maxDailyLoss: money.nullable().optional(),
    maxOpenExposure: money.nullable().optional(),
    maxOrderValue: money.nullable().optional(),
    allowedExchanges: z.array(z.string().trim().toUpperCase().min(2).max(8)).max(10).optional(),
    enabled: z.boolean().optional(),
  })
  .refine((v) => !!v.configurationId !== !!v.groupId, { message: 'Provide exactly one of configurationId or groupId' });

export const killSwitchSchema = z.object({
  active: z.boolean(),
  reason: z.string().trim().max(200).optional(),
  /** Deactivating requires re-authentication. */
  password: z.string().max(128).optional(),
});

// ─── Simulation (paper) ───

export const simulateMasterOrderSchema = z.object({
  masterAccountId: uuid,
  action: z.enum(['NEW', 'MODIFY', 'CANCEL', 'FILL']).default('NEW'),
  brokerOrderId: z.string().trim().max(40).optional(),
  symbol: z.string().trim().toUpperCase().min(1).max(40).default('SBIN-EQ'),
  symbolToken: z.string().trim().max(20).optional(),
  exchange: z.string().trim().toUpperCase().min(2).max(8).default('NSE'),
  side: z.enum(ORDER_SIDES).default('BUY'),
  orderType: z.enum(['MARKET', 'LIMIT', 'STOPLOSS_LIMIT', 'STOPLOSS_MARKET']).default('LIMIT'),
  productType: z.string().trim().toUpperCase().max(16).default('INTRADAY'),
  quantity: positiveInt.default(1),
  lotSize: positiveInt.default(1),
  price: z.coerce.number().positive().optional(),
  triggerPrice: z.coerce.number().positive().optional(),
});

// ─── Pagination / filters ───

export const paginationSchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(50),
});

export const taskFilterSchema = paginationSchema.extend({
  status: z.enum(TASK_STATUSES).optional(),
  accountId: uuid.optional(),
  configurationId: uuid.optional(),
  groupId: uuid.optional(),
  symbol: z.string().trim().max(40).optional(),
  from: z.coerce.date().optional(),
  to: z.coerce.date().optional(),
});

export type RegisterInput = z.infer<typeof registerSchema>;
export type CreateAccountInput = z.infer<typeof createAccountSchema>;
export type UpdateAccountInput = z.infer<typeof updateAccountSchema>;
export type CreateGroupInput = z.infer<typeof createGroupSchema>;
export type UpdateGroupInput = z.infer<typeof updateGroupSchema>;
export type UpdateMemberInput = z.infer<typeof updateMemberSchema>;
export type CreateConfigurationInput = z.infer<typeof createConfigurationSchema>;
export type SampleOrder = z.infer<typeof sampleOrderSchema>;
export type SimulateMasterOrderInput = z.infer<typeof simulateMasterOrderSchema>;
