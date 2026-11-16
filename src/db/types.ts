import { ColumnType, Generated, JSONColumnType } from "kysely";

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

export type Json = JSONColumnType<any>;

export type UserRole = "ADMINISTRATOR" | "CUSTOMER" | "WORKER" | "SUPPORT";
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

export type NotificationType = "INFO" | "ALERT" | "PROMO" | "SYSTEM";
export type TargetType = "FCM" | "EMAIL" | "SMS";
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

export type PaymentStatus =
  | "PENDING"
  | "AUTHORIZED"
  | "CAPTURED"
  | "FAILED"
  | "CANCELED"
  | "PARTIALLY_REFUNDED"
  | "REFUNDED"
  | "PAID";

export type TransactionType =
  | "CHARGE"
  | "REFUND"
  | "PAYOUT"
  | "PLATFORM_FEE"
  | "ADJUSTMENT";
export type TransactionStatus = "PENDING" | "SUCCESS" | "FAILED";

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
  payments: PaymentTable;
  payment_transactions: PaymentTransactionTable;
  refunds: RefundTable;
  saved_payment_methods: SavedPaymentMethodTable;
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
  role: UserRole;

  email_verified: NullableTimestamp;
  mobile_verified: NullableTimestamp;
  terms_accepted: Generated<boolean>;

  auth_status: Generated<AuthStatus>;
  fcm_token: string | null;
  oauth_completed: Generated<boolean>;
  auth_provider: Generated<string>;
  deletionRequestedAt: NullableTimestamp;

  created_at: Generated<Timestamp>;
  updated_at: NullableTimestamp;
  deleted_at: NullableTimestamp;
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

  tax_id: string | null;
  payout_details: string | null;
  moderation_status: Generated<ModerationStatus>;
  rejection_reason: string | null;
  rating: Generated<number>;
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
  payment_status: Generated<PaymentStatus>;

  // Nullable, because it is null until the customer pays
  payment_method: string | null;

  created_at: Generated<Timestamp>;
  updated_at: Timestamp;
  completed_at: NullableTimestamp;
  last_broadcast_at: NullableTimestamp;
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
// NOTIFICATIONS
// ==========================================

export interface NotificationTable {
  id: Generated<string>;
  title: string;
  message: string;
  type: NotificationType;
  data: Json | null;
  link: string | null;
  is_read: Generated<boolean>;
  created_at: Generated<Timestamp>;
  user_id: string;
}

export interface NotificationLogTable {
  id: Generated<string>;
  title: string;
  body: string;
  target_type: TargetType;
  target: string;
  status: Generated<FCMStatus>;
  message_id: string | null;
  sent_at: Generated<Timestamp>;
  error_details: string | null;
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

// ==========================================
// PAYMENTS & BILLING
// ==========================================

export interface PaymentTable {
  id: Generated<string>;
  job_id: string; // FK to jobs
  customer_id: string;
  worker_id: string | null;

  amount: number;
  currency: Generated<string>;
  platform_fee: Generated<number>;
  net_amount: Generated<number>;

  status: Generated<PaymentStatus>;
  payment_method: string | null;

  provider: string;
  provider_tx_id: string | null;
  payment_url: string | null;

  error_code: string | null;
  error_message: string | null;
  metadata: Json | null;

  created_at: Generated<Timestamp>;
  updated_at: Timestamp;
}

export interface PaymentTransactionTable {
  id: Generated<string>;
  payment_id: string;
  type: TransactionType;
  amount: number;
  status: TransactionStatus;
  provider_tx_id: string | null;
  metadata: Json | null;
  created_at: Generated<Timestamp>;
}

export interface RefundTable {
  id: Generated<string>;
  payment_id: string;
  amount: number;
  reason: string;
  status: TransactionStatus;
  provider_refund_id: string | null;
  created_by: string;
  metadata: Json | null;
  created_at: Generated<Timestamp>;
  updated_at: Timestamp;
}

export interface SavedPaymentMethodTable {
  id: Generated<string>;
  customer_id: string;
  provider: string;
  token: string;
  card_mask: string;
  card_type: string | null;
  exp_date: string | null;
  is_default: Generated<boolean>;
  created_at: Generated<Timestamp>;
}
