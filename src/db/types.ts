import {
  ColumnType,
  Generated,
  Insertable,
  Selectable,
  Updateable,
} from "kysely";

/** PostgreSQL BIGINT: returned as string by `pg`, accepts number/string/bigint on write */
export type BigIntColumn = ColumnType<
  string,
  number | string | bigint,
  number | string | bigint
>;

/** Nullable PostgreSQL BIGINT: returned as string | null by `pg`, accepts number/string/bigint/null on write */
export type NullableBigIntColumn = ColumnType<
  string | null,
  number | string | bigint | null | undefined,
  number | string | bigint | null
>;

export type NullableColumn<T> = ColumnType<
  T | null,
  T | null | undefined,
  T | null
>;

export type DateColumn = ColumnType<
  Date | string,
  Date | string,
  Date | string
>;

export type Timestamp = ColumnType<
  Date | string,
  Date | string | undefined,
  Date | string
>;

export type NullableTimestamp = ColumnType<
  Date | string | null,
  Date | string | null | undefined,
  Date | string | null
>;

export type NumericColumn = ColumnType<
  string,
  string | number,
  string | number
>;
export interface JobClientMeta {
  platform: "android" | "ios" | "web" | "unknown";
  model?: string;
  osVersion?: string;
  appVersion?: string;
  appContext?: string;
  userAgent?: string;
}

/** PostgreSQL BIGINT with a DB DEFAULT (optional on INSERT) */
export type BigIntDefaultColumn = ColumnType<
  string,
  number | string | bigint | undefined,
  number | string | bigint
>;

export type PaymentMethod = "CARD" | "SBP" | "CASH" | "BANK" | "B2B_INVOICE";

export type JsonPrimitive = string | number | boolean | null;
export type JsonArray = JsonValue[];
export type JsonObject = { [key: string]: JsonValue };
export type JsonValue = JsonPrimitive | JsonObject | JsonArray;
export type Json = JsonValue;

// Allows omitting nullable columns on INSERT while keeping `T | null` on SELECT/UPDATE

export type UserRole = "ADMINISTRATOR" | "CUSTOMER" | "WORKER" | "SUPPORT";
export type AppContext = "CUSTOMER" | "WORKER" | "ADMINISTRATOR";
export type DevicePlatform = "android" | "ios" | "web";
export type Gender = "MALE" | "FEMALE" | "OTHER";
export type AuthStatus = "PENDING" | "ACTIVE" | "BLOCKED" | "DELETED";
export type ModerationStatus =
  | "INCOMPLETE"
  | "PENDING"
  | "APPROVED"
  | "REJECTED";

export type JobStatus =
  | "PENDING"
  | "ACCEPTED"
  | "ONGOING"
  | "COMPLETED"
  | "CANCELLED"
  | "REFUSED"
  | "DISPUTED";

export type NotificationType =
  | "INFO"
  | "ALERT"
  | "WARNING"
  | "PROMO"
  | "SYSTEM"
  | "JOB"
  | "CHAT_FCM";

export type ReviewDirection = "CUSTOMER_TO_WORKER" | "WORKER_TO_CUSTOMER";
export type ReviewStatus =
  | "PENDING_MODERATION"
  | "PUBLISHED"
  | "HIDDEN"
  | "REJECTED";
export type ReviewAppealStatus = "NONE" | "PENDING" | "UPHELD" | "DISMISSED";

export type TargetType = "token" | "topic" | "FCM" | "EMAIL" | "SMS";

export type FCMStatus = "SUCCESS" | "FAILED" | "PENDING";

export type JobTiming = "asap" | "today" | "week" | "flexible";

export type TicketStatus =
  | "OPEN"
  | "IN_PROGRESS"
  | "WAITING_ON_CUSTOMER"
  | "RESOLVED"
  | "CLOSED";

export type TicketPriority = "LOW" | "NORMAL" | "HIGH" | "URGENT";

export type TicketType =
  | "BUG_REPORT"
  | "FEATURE_REQUEST"
  | "BILLING"
  | "TECHNICAL_SUPPORT"
  | "GENERAL_INQUIRY"
  | "OTHER";

export type TransactionType =
  | "CHARGE"
  | "REFUND"
  | "PAYOUT"
  | "PLATFORM_FEE"
  | "ADJUSTMENT";
export type TransactionStatus = "PENDING" | "SUCCESS" | "FAILED";
export type PaymentStatus =
  | "PENDING"
  | "AUTHORIZED"
  | "CAPTURED"
  | "FAILED"
  | "CANCELED"
  | "PARTIALLY_REFUNDED"
  | "REFUNDED"
  | "PAID"
  | "CASH_DUE"
  | "CASH_CONFIRMED"
  | "DISPUTED";

export type PayoutStatus =
  | "NOT_INITIATED"
  | "AWAITING_CARD"
  | "PROCESSING"
  | "PAID_OUT"
  | "FAILED";

export type WorkerWalletTopupStatus =
  | "PENDING"
  | "CONFIRMED"
  | "FAILED"
  | "CANCELED";

export type WalletLedgerEntryType =
  | "CASH_COMMISSION_DEBIT"
  | "DEBT_SETTLEMENT"
  | "WALLET_TOPUP"
  | "ONLINE_OFFSET"
  | "PAYOUT_OFFSET"
  | "PAYOUT_OFFSET_REVERSAL"
  | "DISPUTE_REVERSAL"
  | "MANUAL_ADJUSTMENT";

export type PayoutCycle =
  | "INSTANT"
  | "DAILY"
  | "WEEKLY"
  | "BIWEEKLY"
  | "MONTHLY";

export type PaymentMethodType = "CARD" | "SBP" | "B2B_INVOICE" | "CASH";

export type PaymentProvider =
  | "TINKOFF_EACQ"
  | "TINKOFF_E2C"
  | "TINKOFF_BUSINESS";

export type PaymentTransactionType =
  | "AUTHORIZE"
  | "CAPTURE"
  | "PAYOUT"
  | "COMMISSION"
  | "REFUND"
  | "B2B_INVOICE_ISSUED"
  | "B2B_INVOICE_PAID";

export type RefundStatus = "PENDING" | "PROCESSING" | "SUCCEEDED" | "FAILED";

export type CardRoleContext = "CUSTOMER" | "WORKER";

export type LegalEntityType = "IP" | "OOO";

export type CleaningPackagePeriodType = "WEEKLY" | "MONTHLY";

export type CleaningOrderStatus =
  | "PENDING_PAYMENT"
  | "ACTIVE"
  | "COMPLETED"
  | "PARTIALLY_REFUNDED"
  | "CANCELLED"
  | "PAYMENT_FAILED";

export type RosterVisitStatus =
  | "SCHEDULED"
  | "ASSIGNED"
  | "IN_PROGRESS"
  | "AWAITING_APPROVAL"
  | "COMPLETED"
  | "DISPUTED"
  | "CANCELLED"
  | "REFUNDED";

export type RosterVisitPayoutStatus =
  | "PENDING"
  | "AWAITING_CARD"
  | "PROCESSING"
  | "PAID_OUT"
  | "FAILED"
  | "CANCELLED";

export type RosterNotificationRecipientRole = "CUSTOMER" | "WORKER" | "ADMIN";

export interface CleaningScopeItem {
  code: string;
  label: string;
  visitNumbers?: number[];
}

export interface RosterChecklistItem {
  code: string;
  label: string;
  completed: boolean;
}

export interface GarbageDisposerDatabase {
  users: UsersTable;
  customers: CustomerProfileTable;
  workers: WorkerProfileTable;
  admins: AdminProfileTable;
  jobs: JobsTable;
  audit_logs: AuditLogsTable;
  categories: CategoryTable;

  // Junction Tables for Many-to-Many Relationships
  worker_categories: WorkerCategoryTable;
  job_categories: JobCategoryTable;

  // Auth & Infra
  accounts: AccountTable;
  sessions: SessionTable;
  verification_tokens: VerificationTokenTable;
  user_fcm_tokens: UserFcmTokensTable;

  // Job Review
  review_settings: ReviewSettingsTable;
  job_reviews: JobReviewsTable;
  review_audit_logs: ReviewAuditLogsTable;

  // Chat
  chat_sessions: ChatSessionTable;
  chat_messages: ChatMessageTable;

  // Notifications
  notifications: NotificationTable;
  notification_logs: NotificationLogTable;

  // Support
  support_tickets: SupportTicketTable;
  support_messages: SupportMessageTable;

  // Payments
  payments: PaymentsTable;
  payment_transactions: PaymentTransactionsTable;
  refunds: RefundsTable;
  saved_payment_methods: SavedPaymentMethodsTable;
  worker_wallet_topups: WorkerWalletTopupsTable;

  platform_finance_settings: PlatformFinanceSettingsTable;

  worker_wallets: WorkerWalletsTable;
  worker_wallet_ledger: WorkerWalletLedgerTable;
  system_settings: SystemSettingsTable;

  // Prepaid Multi-Visit Cleaning Packages & Rosters
  cleaning_packages: CleaningPackagesTable;
  customer_cleaning_orders: CustomerCleaningOrdersTable;
  cleaning_roster_visits: CleaningRosterVisitsTable;
  roster_notification_logs: RosterNotificationLogsTable;
}

export type Database = GarbageDisposerDatabase;

// ==========================================
// CORE ENTITIES
// ==========================================

export interface UsersTable {
  id: Generated<string>;
  email: string | null;
  mobile: string | null;
  name: string | null;
  password: string | null;
  image: string | null;
  /** Legacy primary role (kept for backwards compatibility) */
  role: UserRole;
  /** Unified multi-role capabilities: e.g. ["CUSTOMER", "WORKER"] */
  roles: ColumnType<UserRole[], UserRole[] | undefined, UserRole[]>;

  customer_rating: Generated<string>;
  customer_reviews_count: Generated<number>;

  email_verified: NullableTimestamp;
  mobile_verified: NullableTimestamp;
  terms_accepted: Generated<boolean>;

  auth_status: Generated<AuthStatus>;
  /** Legacy single token (superseded by user_fcm_tokens per app_context) */
  fcm_token: string | null;
  oauth_completed: Generated<boolean>;
  auth_provider: Generated<string>;
  deletionRequestedAt: NullableTimestamp;

  created_at: Generated<Timestamp>;
  updated_at: NullableTimestamp;
  deleted_at: NullableTimestamp;
}

export interface UserFcmTokensTable {
  id: Generated<string>;
  user_id: string; // FK to users.id
  app_context: AppContext; // 'CUSTOMER' | 'WORKER' | 'ADMINISTRATOR'
  token: string;
  platform: NullableColumn<DevicePlatform>;
  device_id: NullableColumn<string>;
  is_active: Generated<boolean>;
  last_used_at: Timestamp;
  created_at: Timestamp;
  updated_at: Timestamp;
}

export interface CustomerProfileTable {
  id: Generated<string>;
  user_id: string; // FK to users.id
  first_name: string | null;
  middle_name: string | null;
  last_name: string | null;
  city: string | null;
  address: string | null;
  description: string | null;
  background_image: string | null;
  date_of_birth: NullableTimestamp;
  gender: Gender | null;
  default_payment_method: Generated<"CARD" | "CASH">;
}

export interface WorkerProfileTable {
  id: Generated<string>;
  user_id: string; // FK to users.id

  first_name: string | null;
  middle_name: string | null;
  last_name: string | null;
  city: string | null;
  address: string | null;
  background_image: string | null;

  // Vehicle & Experience Fields
  has_vehicle: Generated<boolean>;
  vehicle_model: string | null;
  vehicle_number: string | null;
  passport_number: string | null;
  experience: string | null;
  description: string | null;

  // Document URLs
  id_document_front_url: string | null;
  id_document_back_url: string | null;
  selfie_with_id_url: string | null;
  drivers_license_url: string | null;

  date_of_birth: NullableTimestamp;
  gender: Gender | null;

  // Legal Identity fields
  legal_type: string | null; // 'SELF_EMPLOYED', 'IP', 'OOO'
  inn: string | null; // 10 or 12 digits
  company_name: string | null;

  // Banking & Financial fields
  bank_name: string | null;
  bank_bik: string | null; // 9 digits
  checking_account: string | null; // 20 digits
  correspondent_account: string | null; // 20 digits

  rating: Generated<string>;
  reviews_count: Generated<number>;

  tax_id: string | null;
  payout_details: string | null;
  moderation_status: Generated<ModerationStatus>;
  /** True once the worker finishes initial onboarding (independent of admin KYC approval) */
  onboarding_completed: Generated<boolean>;
  onboarding_completed_at: NullableTimestamp;
  rejection_reason: string | null;

  payout_blocked: Generated<boolean>;
  payout_block_reason: NullableColumn<string>;
  payout_blocked_at: NullableTimestamp;
  payout_blocked_by: NullableColumn<string>;
  custom_payout_cycle: NullableColumn<PayoutCycle>;
}

export interface AdminProfileTable {
  id: Generated<string>;
  user_id: string; // FK to users.id
  first_name: string | null;
  middle_name: string | null;
  last_name: string | null;
  access_level: Generated<string>;
}

export interface JobsTable {
  id: Generated<string>;
  customer_id: string; // FK to users.id
  worker_id: string | null; // FK to users.id

  category_id: string; // FK to categories.id
  subcategory_ids: string[]; // FK to categories.id

  description: string;
  jobs_photos: string[] | null;
  completion_photos: string[] | null;

  budget: number;

  worker_comment: string | null;
  completion_comment: string | null; // Added during the completion process

  pickup_address: string;
  city: string;
  timing: Generated<JobTiming>;

  status: Generated<JobStatus>;

  payment_method: Generated<PaymentMethod>;
  payment_status: Generated<PaymentStatus>;
  total_amount_kopeks: BigIntDefaultColumn;
  platform_commission_kopeks: BigIntDefaultColumn;
  worker_cash_confirmed_at: ColumnType<
    Date | null,
    Date | string | null | undefined,
    Date | string | null
  >;
  customer_cash_confirmed_at: ColumnType<
    Date | null,
    Date | string | null | undefined,
    Date | string | null
  >;
  cash_dispute_reason: NullableColumn<string>;
  created_at: Generated<Timestamp>;
  updated_at: Timestamp;
  completed_at: NullableTimestamp;
  last_broadcast_at: NullableTimestamp;
  client_meta: ColumnType<
    JobClientMeta | null,
    string | null | undefined,
    string | null | undefined
  >;
}

export interface ReviewSettingsTable {
  id: Generated<number>;
  is_enabled: Generated<boolean>;
  allow_customer_to_worker: Generated<boolean>;
  allow_worker_to_customer: Generated<boolean>;
  require_full_payment: Generated<boolean>;
  double_blind_enabled: Generated<boolean>;
  pre_moderation_enabled: Generated<boolean>;
  review_window_days: Generated<number>;
  auto_flag_max_rating: Generated<number>;
  require_comment_on_low_rating: Generated<boolean>;
  allow_worker_reply: Generated<boolean>;
  allow_appeals: Generated<boolean>;
  updated_by: string | null;
  updated_at: Timestamp;
}

export interface JobReviewsTable {
  id: Generated<string>;
  job_id: string;
  reviewer_id: string;
  reviewee_id: string;
  direction: ReviewDirection;
  rating: number;
  tags: Generated<string[]>;
  comment: string | null;
  status: Generated<ReviewStatus>;
  is_revealed: Generated<boolean>;
  reveal_at: Timestamp | null;
  exclude_from_rating: Generated<boolean>;
  is_flagged: Generated<boolean>;
  is_pinned: Generated<boolean>;
  reply_text: string | null;
  replied_at: Timestamp | null;
  reply_hidden: Generated<boolean>;
  appeal_status: Generated<ReviewAppealStatus>;
  appeal_reason: string | null;
  appeal_details: string | null;
  appealed_by: string | null;
  appealed_at: Timestamp | null;
  appeal_resolved_by: string | null;
  appeal_resolved_at: Timestamp | null;
  appeal_resolution_note: string | null;
  admin_note: string | null;
  moderated_by: string | null;
  moderated_at: Timestamp | null;
  created_at: Timestamp;
  updated_at: Timestamp;
  is_edited: Generated<boolean>;
  edited_at: Timestamp | null;
  deleted_at: Timestamp | null;
  deleted_by: string | null;
  admin_reply_text: string | null;
  admin_replied_at: Timestamp | null;
  admin_replied_by: string | null;
}

export interface ReviewAuditLogsTable {
  id: Generated<string>;
  review_id: string | null;
  actor_id: string;
  action: string;
  details: Generated<Json>;
  created_at: Generated<Timestamp>;
}

export interface CategoryTable {
  id: Generated<string>;
  name: string;
  slug: string;
  icon: string | null;
  image: string | null;
  parent_id: string | null; // Self-referencing FK for multi-level nesting
  is_active: Generated<boolean>;
  created_at: Generated<Timestamp>;
}

// ------------------------------------------
// JUNCTION TABLES (Many-to-Many)
// ------------------------------------------

export interface WorkerCategoryTable {
  worker_id: string; // FK to users.id
  category_id: string; // FK to categories.id
}

export interface JobCategoryTable {
  job_id: string; // FK to jobs.id
  category_id: string; // FK to categories.id
}

// ------------------------------------------
// SYSTEM LOGS
// ------------------------------------------

export interface AuditLogsTable {
  id: Generated<string>;
  event_type: string;
  payload: Json | null;
  created_at: Generated<Timestamp>;
}

// ==========================================
// AUTH & INFRASTRUCTURE
// ==========================================

export interface AccountTable {
  id: Generated<string>;
  user_id: string;
  type: string;
  provider: string;
  provider_account_id: string;
  refresh_token: string | null;
  access_token: string | null;
  expires_at: number | null;
  token_type: string | null;
  scope: string | null;
  id_token: string | null;
  session_state: string | null;
}

export interface SessionTable {
  id: Generated<string>;
  session_token: string;
  user_id: string;
  expires: Timestamp;
}

export interface VerificationTokenTable {
  identifier: string;
  token: string;
  expires: Timestamp;
}

// ==========================================
// CHAT
// ==========================================

export interface ChatSessionTable {
  id: Generated<string>;
  status: Generated<string>;
  created_at: Generated<Timestamp>;
  updated_at: Generated<Timestamp>;
  user1_id: string;
  user2_id: string;
}

export interface ChatMessageTable {
  id: Generated<string>;
  text: string | null;
  image_url: string | null;
  is_read: Generated<boolean>;
  read_at: Timestamp | null;
  created_at: Generated<Timestamp>;
  chat_session_id: string;
  reply_to_id: string | null;
  sender_id: string;
}

// ==========================================
// NOTIFICATIONS TABLES
// ==========================================
export interface NotificationTable {
  id: Generated<string>;
  user_id: string;
  /** Target app inbox ('CUSTOMER' | 'WORKER' | 'ADMINISTRATOR'); null = visible in all */
  app_context: NullableColumn<AppContext>;
  title: string;
  message: string;
  type: NotificationType;
  data: NullableColumn<Json>;
  link: NullableColumn<string>;
  is_read: Generated<boolean>;
  created_at: Generated<Timestamp>;
}

export interface NotificationLogTable {
  id: Generated<string>;
  title: string;
  body: string;
  target_type: TargetType;
  target: string;
  status: Generated<FCMStatus>;
  message_id: NullableColumn<string>;
  sent_at: Generated<Timestamp>;
  error_details: NullableColumn<string>;
}

// ==========================================
// SUPPORT TICKETS
// ==========================================

export interface SupportTicketTable {
  id: Generated<string>;
  ticket_number: Generated<number>; // Autoincrement
  subject: string;
  description: string;
  type: Generated<TicketType>;
  priority: Generated<TicketPriority>;
  status: Generated<TicketStatus>;
  attachments: Generated<string[]>;

  requester_id: string | null;
  contact_mobile: string | null;
  contact_email: string | null;

  assigned_manager_id: string | null;
  chat_id: string | null;

  created_at: Generated<Timestamp>;
  updated_at: Timestamp;
  first_response_at: Timestamp | null;
  resolved_at: Timestamp | null;
  closed_at: Timestamp | null;
}

export interface SupportMessageTable {
  id: Generated<string>;
  ticket_id: string; // FK to support_tickets
  sender_id: string | null;
  is_from_admin: Generated<boolean>;
  text: string;
  created_at: Generated<Timestamp>;
}

// ========================================================
// PAYMENTS & BILLING TABLES
// ========================================================
export interface PaymentsTable {
  id: Generated<string>;
  job_id: string;
  customer_id: string;
  worker_id: NullableColumn<string>;

  // Monetary values in RUB (numeric(12, 2))
  amount: NumericColumn;
  currency: Generated<string>; // Default 'RUB'
  platform_fee: ColumnType<
    string,
    string | number | undefined,
    string | number
  >;
  net_amount: ColumnType<string, string | number | undefined, string | number>;
  commission_rate_bps: Generated<number>; // Default 1000 (10.00%)

  status: ColumnType<PaymentStatus, PaymentStatus | undefined, PaymentStatus>;
  payment_method: NullableColumn<PaymentMethodType>;
  provider: PaymentProvider;
  provider_tx_id: NullableColumn<string>; // T-Bank Acquiring PaymentId
  payment_url: NullableColumn<string>;

  // T-Bank Safe Deal (Nominal Account) & E2C Worker Payout
  deal_id: NullableColumn<string>; // T-Bank SpAccumulationId
  payout_status: ColumnType<
    PayoutStatus,
    PayoutStatus | undefined,
    PayoutStatus
  >;
  payout_tx_id: NullableColumn<string>; // T-Bank E2C Payout PaymentId
  payout_card_id: NullableColumn<string>; // Worker's linked E2C CardId

  payout_blocked: Generated<boolean>;
  payout_block_reason: NullableColumn<string>;
  payout_scheduled_for: NullableTimestamp;

  debt_offset_kopeks: Generated<number>;
  actual_payout_kopeks: NullableColumn<number>;
  payout_attempt_count: Generated<number>;

  // B2B Invoice fields for IP / OOO customers
  invoice_number: NullableColumn<string>;
  invoice_id: NullableColumn<string>;
  invoice_pdf_url: NullableColumn<string>;
  payer_legal_type: NullableColumn<LegalEntityType>;
  payer_name: NullableColumn<string>;
  payer_inn: NullableColumn<string>;
  payer_kpp: NullableColumn<string>;

  idempotency_key: NullableColumn<string>;
  error_code: NullableColumn<string>;
  error_message: NullableColumn<string>;
  metadata: NullableColumn<JsonObject>;

  created_at: Timestamp;
  updated_at: Timestamp;
}

export interface PaymentTransactionsTable {
  id: Generated<string>;
  payment_id: string;
  type: PaymentTransactionType;
  amount: NumericColumn;
  status: string;
  provider_tx_id: NullableColumn<string>;
  idempotency_key: NullableColumn<string>;
  error_code: NullableColumn<string>;
  error_message: NullableColumn<string>;
  metadata: NullableColumn<JsonObject>;
  created_at: Timestamp;
}

export interface RefundsTable {
  id: Generated<string>;
  payment_id: string;
  amount: NumericColumn;
  reason: string;
  status: RefundStatus;
  provider_refund_id: NullableColumn<string>;
  created_by: string;
  metadata: NullableColumn<JsonObject>;
  created_at: Timestamp;
  updated_at: Timestamp;
}

export interface SavedPaymentMethodsTable {
  id: Generated<string>;
  user_id: string;
  role_context: CardRoleContext; // 'CUSTOMER' (EACQ) | 'WORKER' (E2C primary + silent EACQ pair)
  provider: PaymentProvider;
  provider_customer_key: string; // T-Bank CustomerKey
  rebill_id: NullableColumn<string>;
  token: string; // T-Bank CardId
  card_mask: string; // e.g. "430000******0777"
  card_type: NullableColumn<string>; // e.g. "MIR", "VISA", "MASTERCARD"
  exp_date: NullableColumn<string>; // e.g. "1228"
  is_default: Generated<boolean>;
  is_active: Generated<boolean>;
  created_at: Timestamp;
  updated_at: Timestamp;
}

export interface WorkerWalletTopupsTable {
  id: Generated<string>;
  worker_id: string;
  amount_kopeks: number;
  provider: Generated<PaymentProvider>;
  provider_tx_id: string;
  order_id: string;
  saved_card_id: NullableColumn<string>;
  payment_url: NullableColumn<string>;
  save_card: Generated<boolean>;
  status: Generated<WorkerWalletTopupStatus>;
  debt_deducted_kopeks: Generated<number>;
  net_credited_kopeks: Generated<number>;
  idempotency_key: string;
  error_code: NullableColumn<string>;
  error_message: NullableColumn<string>;
  paid_at: NullableTimestamp;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}

export interface PlatformFinanceSettingsTable {
  /** Singleton row ID (always 1) */
  id: Generated<number>;
  payout_cycle: Generated<PayoutCycle>;
  /** 1 (Monday) .. 7 (Sunday) */
  payout_day_of_week: Generated<number>;
  /** 1 .. 28 */
  payout_day_of_month: Generated<number>;
  /** 0 .. 23 (Moscow Time, MSK) */
  payout_hour_msk: Generated<number>;
  /** Minimum hours after job completion before payout is eligible */
  min_payout_hold_hours: Generated<number>;
  /** Default platform commission in basis points (e.g., 1000 = 10.00%) */
  default_commission_bps: Generated<number>;
  /** Global kill switch for automated payouts */
  auto_payouts_enabled: Generated<boolean>;
  updated_by: NullableColumn<string>;
  updated_at: Timestamp;
}

export interface WorkerWalletsTable {
  worker_id: string;
  balance_kopeks: BigIntDefaultColumn;
  debt_limit_kopeks: BigIntDefaultColumn;
  can_accept_cash: Generated<boolean>;
  manual_cash_ban: Generated<boolean>;
  debt_blocked_at: ColumnType<
    Date | null,
    Date | string | null | undefined,
    Date | string | null
  >;
  updated_at: ColumnType<Date, Date | string | undefined, Date | string>;
  debt_since: ColumnType<
    Date | null,
    Date | string | null | undefined,
    Date | string | null
  >;
}

export interface WorkerWalletLedgerTable {
  id: Generated<string>;
  worker_id: string;
  job_id: NullableColumn<string>;
  entry_type: WalletLedgerEntryType;
  amount_kopeks: BigIntColumn;
  balance_before_kopeks: BigIntColumn;
  balance_after_kopeks: BigIntColumn;
  idempotency_key: string;
  created_by: NullableColumn<string>;
  note: NullableColumn<string>;
  metadata: ColumnType<Json, Json | string | undefined, Json | string>;
  created_at: ColumnType<Date, Date | string | undefined, never>;
}

export interface SystemSettingsTable {
  key: string;
  value: ColumnType<Json, Json | string, Json | string>;
  updated_by: NullableColumn<string>;
  updated_at: ColumnType<Date, Date | string | undefined, Date | string>;
}

// ========================================================
// PREPAID CLEANING PACKAGES & ROSTERS
// ========================================================

export interface CleaningPackagesTable {
  id: Generated<string>;
  category_id: string;
  city: NullableColumn<string>;

  name: string;
  description: NullableColumn<string>;
  badge_text: NullableColumn<string>;

  period_type: CleaningPackagePeriodType;
  period_days: number;
  total_visits: number;

  base_price_kopeks: BigIntColumn;
  discounted_price_kopeks: BigIntColumn;
  commission_bps: Generated<number>;

  service_scope: ColumnType<
    CleaningScopeItem[],
    CleaningScopeItem[] | string | undefined,
    CleaningScopeItem[] | string
  >;
  default_weekdays: ColumnType<number[], number[] | undefined, number[]>;
  allowed_time_slots: ColumnType<string[], string[] | undefined, string[]>;

  reschedule_cutoff_hours: Generated<number>;
  max_reschedules: Generated<number>;
  auto_accept_hours: Generated<number>;
  sla_unassigned_alert_hours: Generated<number>;

  version: Generated<number>;
  idempotency_key: NullableColumn<string>;

  is_featured: Generated<boolean>;
  is_active: Generated<boolean>;
  sort_order: Generated<number>;

  created_by: NullableColumn<string>;
  updated_by: NullableColumn<string>;
  created_at: Generated<Timestamp>;
  updated_at: Timestamp;
}

export interface CustomerCleaningOrdersTable {
  id: Generated<string>;
  package_id: string;
  customer_id: string;
  preferred_worker_id: NullableColumn<string>;

  /** Enforced CARD-only at DB CHECK constraint level */
  payment_method: ColumnType<"CARD", "CARD" | undefined, "CARD">;
  status: ColumnType<
    CleaningOrderStatus,
    CleaningOrderStatus | undefined,
    CleaningOrderStatus
  >;

  order_id: string;
  tbank_payment_id: NullableColumn<string>;
  tbank_deal_id: NullableColumn<string>;
  payment_url: NullableColumn<string>;
  saved_card_id: NullableColumn<string>;
  idempotency_key: string;

  package_name: string;
  period_type: CleaningPackagePeriodType;
  total_visits: number;
  base_price_kopeks: BigIntColumn;
  paid_amount_kopeks: BigIntColumn;
  total_commission_kopeks: BigIntColumn;
  total_worker_pool_kopeks: BigIntColumn;
  commission_bps: number;
  refunded_amount_kopeks: BigIntDefaultColumn;

  city: string;
  pickup_address: string;
  customer_notes: NullableColumn<string>;
  selected_weekdays: number[];
  preferred_time_slot: string;
  start_date: DateColumn;
  valid_until: DateColumn;
  reschedule_cutoff_hours: number;
  max_reschedules: number;
  auto_accept_hours: number;

  paid_at: NullableTimestamp;
  roster_generated_at: NullableTimestamp;
  deal_closed_at: NullableTimestamp;
  cancelled_at: NullableTimestamp;
  cancel_reason: NullableColumn<string>;

  created_at: Generated<Timestamp>;
  updated_at: Timestamp;
}

export interface CleaningRosterVisitsTable {
  id: Generated<string>;
  cleaning_order_id: string;
  visit_number: number;

  scheduled_date: DateColumn;
  time_slot: string;
  scheduled_start_at: Timestamp;

  service_checklist: ColumnType<
    RosterChecklistItem[],
    RosterChecklistItem[] | string | undefined,
    RosterChecklistItem[] | string
  >;

  worker_id: NullableColumn<string>;
  job_id: NullableColumn<string>;

  status: ColumnType<
    RosterVisitStatus,
    RosterVisitStatus | undefined,
    RosterVisitStatus
  >;

  gross_kopeks: BigIntColumn;
  commission_kopeks: BigIntColumn;
  worker_net_kopeks: BigIntColumn;

  payout_status: ColumnType<
    RosterVisitPayoutStatus,
    RosterVisitPayoutStatus | undefined,
    RosterVisitPayoutStatus
  >;
  payout_tx_id: NullableColumn<string>;
  is_final_deal_payout: Generated<boolean>;
  debt_offset_kopeks: BigIntDefaultColumn;
  actual_payout_kopeks: NullableBigIntColumn;
  payout_attempt_count: Generated<number>;
  error_code: NullableColumn<string>;
  error_message: NullableColumn<string>;

  completion_photos: NullableColumn<string[]>;
  completion_comment: NullableColumn<string>;
  completed_at: NullableTimestamp;
  customer_accepted_at: NullableTimestamp;
  dispute_reason: NullableColumn<string>;
  reschedule_count: Generated<number>;

  created_at: Generated<Timestamp>;
  updated_at: Timestamp;
}

export interface RosterNotificationLogsTable {
  id: Generated<string>;
  cleaning_order_id: string;
  visit_id: NullableColumn<string>;
  recipient_role: RosterNotificationRecipientRole;
  recipient_user_id: NullableColumn<string>;
  event_type: string;
  dedupe_key: string;
  sent_at: Generated<Timestamp>;
}

// ========================================================
// CONVENIENCE ENTITY TYPES
// ========================================================
export type User = Selectable<UsersTable>;
export type NewUser = Insertable<UsersTable>;
export type UserUpdate = Updateable<UsersTable>;

export type UserFcmToken = Selectable<UserFcmTokensTable>;
export type NewUserFcmToken = Insertable<UserFcmTokensTable>;
export type UserFcmTokenUpdate = Updateable<UserFcmTokensTable>;

export type CustomerProfile = Selectable<CustomerProfileTable>;
export type NewCustomerProfile = Insertable<CustomerProfileTable>;
export type CustomerProfileUpdate = Updateable<CustomerProfileTable>;

export type WorkerProfile = Selectable<WorkerProfileTable>;
export type NewWorkerProfile = Insertable<WorkerProfileTable>;
export type WorkerProfileUpdate = Updateable<WorkerProfileTable>;

export type Payment = Selectable<PaymentsTable>;
export type NewPayment = Insertable<PaymentsTable>;
export type PaymentUpdate = Updateable<PaymentsTable>;

export type PaymentTransaction = Selectable<PaymentTransactionsTable>;
export type NewPaymentTransaction = Insertable<PaymentTransactionsTable>;

export type Refund = Selectable<RefundsTable>;
export type NewRefund = Insertable<RefundsTable>;
export type RefundUpdate = Updateable<RefundsTable>;

export type SavedPaymentMethod = Selectable<SavedPaymentMethodsTable>;
export type NewSavedPaymentMethod = Insertable<SavedPaymentMethodsTable>;
export type SavedPaymentMethodUpdate = Updateable<SavedPaymentMethodsTable>;

export type Notification = Selectable<NotificationTable>;
export type NewNotification = Insertable<NotificationTable>;
export type NotificationUpdate = Updateable<NotificationTable>;

export type NotificationLog = Selectable<NotificationLogTable>;
export type NewNotificationLog = Insertable<NotificationLogTable>;
export type NotificationLogUpdate = Updateable<NotificationLogTable>;

export type PlatformFinanceSettings = Selectable<PlatformFinanceSettingsTable>;
export type NewPlatformFinanceSettings =
  Insertable<PlatformFinanceSettingsTable>;
export type PlatformFinanceSettingsUpdate =
  Updateable<PlatformFinanceSettingsTable>;

export type WorkerWallet = Selectable<WorkerWalletsTable>;
export type NewWorkerWallet = Insertable<WorkerWalletsTable>;
export type WorkerWalletUpdate = Updateable<WorkerWalletsTable>;

export type WorkerWalletLedgerEntry = Selectable<WorkerWalletLedgerTable>;
export type NewWorkerWalletLedgerEntry = Insertable<WorkerWalletLedgerTable>;

export type WorkerWalletTopup = Selectable<WorkerWalletTopupsTable>;
export type NewWorkerWalletTopup = Insertable<WorkerWalletTopupsTable>;
export type WorkerWalletTopupUpdate = Updateable<WorkerWalletTopupsTable>;

export type CleaningPackage = Selectable<CleaningPackagesTable>;
export type NewCleaningPackage = Insertable<CleaningPackagesTable>;
export type CleaningPackageUpdate = Updateable<CleaningPackagesTable>;

export type CustomerCleaningOrder = Selectable<CustomerCleaningOrdersTable>;
export type NewCustomerCleaningOrder = Insertable<CustomerCleaningOrdersTable>;
export type CustomerCleaningOrderUpdate =
  Updateable<CustomerCleaningOrdersTable>;

export type CleaningRosterVisit = Selectable<CleaningRosterVisitsTable>;
export type NewCleaningRosterVisit = Insertable<CleaningRosterVisitsTable>;
export type CleaningRosterVisitUpdate = Updateable<CleaningRosterVisitsTable>;

export type RosterNotificationLog = Selectable<RosterNotificationLogsTable>;
export type NewRosterNotificationLog = Insertable<RosterNotificationLogsTable>;
