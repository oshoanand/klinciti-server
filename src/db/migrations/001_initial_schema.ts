import { Kysely, sql } from "kysely";

export async function up(db: Kysely<any>): Promise<void> {
  // ==========================================
  // 1. CORE ENTITIES
  // ==========================================

  await db.schema
    .createTable("users")
    .addColumn("id", "uuid", (col) =>
      col.primaryKey().defaultTo(sql`gen_random_uuid()`),
    )
    .addColumn("email", "varchar(255)", (col) => col.unique())
    .addColumn("mobile", "varchar(20)", (col) => col.unique())
    .addColumn("name", "varchar(255)")
    .addColumn("password", "varchar(255)")
    .addColumn("image", "text")
    .addColumn("role", "varchar(50)", (col) => col.notNull()) // ADMINISTRATOR, CUSTOMER, WORKER, SUPPORT
    .addColumn("email_verified", "timestamp")
    .addColumn("mobile_verified", "timestamp")
    .addColumn("terms_accepted", "boolean", (col) =>
      col.notNull().defaultTo(false),
    )
    .addColumn("auth_status", "varchar(50)", (col) =>
      col.notNull().defaultTo("PENDING"),
    )
    .addColumn("fcm_token", "text")
    .addColumn("oauth_completed", "boolean", (col) =>
      col.notNull().defaultTo(false),
    )
    .addColumn("auth_provider", "varchar(50)", (col) =>
      col.notNull().defaultTo("LOCAL"),
    )
    .addColumn("deletionRequestedAt", "timestamp")
    .addColumn("created_at", "timestamp", (col) =>
      col.notNull().defaultTo(sql`now()`),
    )
    .addColumn("updated_at", "timestamp")
    .addColumn("deleted_at", "timestamp")
    .execute();

  await db.schema
    .createTable("customers")
    .addColumn("id", "uuid", (col) =>
      col.primaryKey().defaultTo(sql`gen_random_uuid()`),
    )
    .addColumn("user_id", "uuid", (col) =>
      col.references("users.id").onDelete("cascade").notNull().unique(),
    )
    .addColumn("first_name", "varchar(255)")
    .addColumn("middle_name", "varchar(255)")
    .addColumn("last_name", "varchar(255)")
    .addColumn("city", "varchar(255)")
    .addColumn("address", "text")
    .addColumn("description", "text")
    .addColumn("background_image", "text")
    .addColumn("date_of_birth", "timestamp")
    .addColumn("gender", "varchar(20)")
    .execute();

  await db.schema
    .createTable("workers")
    .addColumn("id", "uuid", (col) =>
      col.primaryKey().defaultTo(sql`gen_random_uuid()`),
    )
    .addColumn("user_id", "uuid", (col) =>
      col.references("users.id").onDelete("cascade").notNull().unique(),
    )
    .addColumn("first_name", "varchar(255)")
    .addColumn("middle_name", "varchar(255)")
    .addColumn("last_name", "varchar(255)")
    .addColumn("city", "varchar(255)")
    .addColumn("address", "text")
    .addColumn("background_image", "text")
    .addColumn("has_vehicle", "boolean", (col) =>
      col.notNull().defaultTo(false),
    )
    .addColumn("vehicle_model", "varchar(255)")
    .addColumn("vehicle_number", "varchar(50)")
    .addColumn("passport_number", "varchar(50)")
    .addColumn("experience", sql`text[]`)
    .addColumn("id_document_front_url", "text")
    .addColumn("id_document_back_url", "text")
    .addColumn("selfie_with_id_url", "text")
    .addColumn("drivers_license_url", "text")
    .addColumn("date_of_birth", "timestamp")
    .addColumn("gender", "varchar(20)")
    .addColumn("tax_id", "varchar(50)")
    .addColumn("payout_details", "text")
    .addColumn("moderation_status", "varchar(50)", (col) =>
      col.notNull().defaultTo("INCOMPLETE"),
    )
    .addColumn("rejection_reason", "text")
    .addColumn("rating", "numeric(3, 2)", (col) => col.notNull().defaultTo(5.0))
    .execute();

  await db.schema
    .createTable("admins")
    .addColumn("id", "uuid", (col) =>
      col.primaryKey().defaultTo(sql`gen_random_uuid()`),
    )
    .addColumn("user_id", "uuid", (col) =>
      col.references("users.id").onDelete("cascade").notNull().unique(),
    )
    .addColumn("first_name", "varchar(255)")
    .addColumn("middle_name", "varchar(255)")
    .addColumn("last_name", "varchar(255)")
    .addColumn("access_level", "varchar(50)", (col) =>
      col.notNull().defaultTo("FULL_ACCESS"),
    )
    .execute();

  await db.schema
    .createTable("categories")
    .addColumn("id", "uuid", (col) =>
      col.primaryKey().defaultTo(sql`gen_random_uuid()`),
    )
    .addColumn("name", "varchar(255)", (col) => col.notNull())
    .addColumn("slug", "varchar(255)", (col) => col.notNull().unique())
    .addColumn("icon", "text")
    .addColumn("image", "text")
    .addColumn("parent_id", "uuid", (col) =>
      col.references("categories.id").onDelete("cascade"),
    )
    .addColumn("is_active", "boolean", (col) => col.notNull().defaultTo(true))
    .addColumn("created_at", "timestamp", (col) =>
      col.notNull().defaultTo(sql`now()`),
    )
    .execute();

  await db.schema
    .createTable("jobs")
    .addColumn("id", "uuid", (col) =>
      col.primaryKey().defaultTo(sql`gen_random_uuid()`),
    )
    .addColumn("customer_id", "uuid", (col) =>
      col.references("users.id").onDelete("cascade").notNull(),
    )
    .addColumn("worker_id", "uuid", (col) =>
      col.references("users.id").onDelete("set null"),
    )
    .addColumn("category_id", "uuid", (col) =>
      col.references("categories.id").onDelete("restrict").notNull(),
    )
    .addColumn("subcategory_ids", sql`uuid[]`, (col) =>
      col.notNull().defaultTo(sql`'{}'`),
    )
    .addColumn("description", "text", (col) => col.notNull())
    .addColumn("jobs_photos", sql`text[]`, (col) =>
      col.notNull().defaultTo(sql`'{}'`),
    )
    .addColumn("completion_photos", sql`text[]`, (col) =>
      col.notNull().defaultTo(sql`'{}'`),
    )
    .addColumn("budget", "numeric(12, 2)", (col) => col.notNull())
    .addColumn("worker_comment", "text")
    .addColumn("completion_comment", "text")
    .addColumn("pickup_address", "text", (col) => col.notNull())
    .addColumn("city", "varchar(255)", (col) => col.notNull())
    .addColumn("timing", "varchar(50)", (col) =>
      col.notNull().defaultTo("flexible"),
    )
    .addColumn("status", "varchar(50)", (col) =>
      col.notNull().defaultTo("PENDING"),
    )
    .addColumn("payment_status", "varchar(50)", (col) =>
      col.notNull().defaultTo("PENDING"),
    )
    .addColumn("payment_method", "varchar(50)")
    .addColumn("created_at", "timestamp", (col) =>
      col.notNull().defaultTo(sql`now()`),
    )
    .addColumn("updated_at", "timestamp", (col) =>
      col.notNull().defaultTo(sql`now()`),
    )
    .execute();

  // ==========================================
  // 2. JUNCTION TABLES
  // ==========================================

  await db.schema
    .createTable("worker_categories")
    .addColumn("worker_id", "uuid", (col) =>
      col.references("users.id").onDelete("cascade").notNull(),
    )
    .addColumn("category_id", "uuid", (col) =>
      col.references("categories.id").onDelete("cascade").notNull(),
    )
    .addPrimaryKeyConstraint("worker_categories_pk", [
      "worker_id",
      "category_id",
    ])
    .execute();

  await db.schema
    .createTable("job_categories")
    .addColumn("job_id", "uuid", (col) =>
      col.references("jobs.id").onDelete("cascade").notNull(),
    )
    .addColumn("category_id", "uuid", (col) =>
      col.references("categories.id").onDelete("cascade").notNull(),
    )
    .addPrimaryKeyConstraint("job_categories_pk", ["job_id", "category_id"])
    .execute();

  // ==========================================
  // 3. SYSTEM LOGS
  // ==========================================

  await db.schema
    .createTable("audit_logs")
    .addColumn("id", "uuid", (col) =>
      col.primaryKey().defaultTo(sql`gen_random_uuid()`),
    )
    .addColumn("event_type", "varchar(255)", (col) => col.notNull())
    .addColumn("payload", "jsonb")
    .addColumn("created_at", "timestamp", (col) =>
      col.notNull().defaultTo(sql`now()`),
    )
    .execute();

  // ==========================================
  // 4. AUTH & INFRASTRUCTURE
  // ==========================================

  await db.schema
    .createTable("accounts")
    .addColumn("id", "uuid", (col) =>
      col.primaryKey().defaultTo(sql`gen_random_uuid()`),
    )
    .addColumn("user_id", "uuid", (col) =>
      col.references("users.id").onDelete("cascade").notNull(),
    )
    .addColumn("type", "varchar(255)", (col) => col.notNull())
    .addColumn("provider", "varchar(255)", (col) => col.notNull())
    .addColumn("provider_account_id", "varchar(255)", (col) => col.notNull())
    .addColumn("refresh_token", "text")
    .addColumn("access_token", "text")
    .addColumn("expires_at", "integer")
    .addColumn("token_type", "varchar(255)")
    .addColumn("scope", "text")
    .addColumn("id_token", "text")
    .addColumn("session_state", "text")
    .execute();

  await db.schema
    .createTable("sessions")
    .addColumn("id", "uuid", (col) =>
      col.primaryKey().defaultTo(sql`gen_random_uuid()`),
    )
    .addColumn("session_token", "text", (col) => col.notNull().unique())
    .addColumn("user_id", "uuid", (col) =>
      col.references("users.id").onDelete("cascade").notNull(),
    )
    .addColumn("expires", "timestamp", (col) => col.notNull())
    .execute();

  await db.schema
    .createTable("verification_tokens")
    .addColumn("identifier", "varchar(255)", (col) => col.notNull())
    .addColumn("token", "text", (col) => col.notNull().unique())
    .addColumn("expires", "timestamp", (col) => col.notNull())
    .addPrimaryKeyConstraint("verification_tokens_pk", ["identifier", "token"])
    .execute();

  // ==========================================
  // 5. CHAT
  // ==========================================

  await db.schema
    .createTable("chat_sessions")
    .addColumn("id", "uuid", (col) =>
      col.primaryKey().defaultTo(sql`gen_random_uuid()`),
    )
    .addColumn("status", "varchar(50)", (col) =>
      col.notNull().defaultTo("OPEN"),
    )
    .addColumn("created_at", "timestamp", (col) =>
      col.notNull().defaultTo(sql`now()`),
    )
    .addColumn("updated_at", "timestamp", (col) =>
      col.notNull().defaultTo(sql`now()`),
    )
    .addColumn("user1_id", "uuid", (col) =>
      col.references("users.id").onDelete("cascade").notNull(),
    )
    .addColumn("user2_id", "uuid", (col) =>
      col.references("users.id").onDelete("cascade").notNull(),
    )
    .execute();

  await db.schema
    .createTable("chat_messages")
    .addColumn("id", "uuid", (col) =>
      col.primaryKey().defaultTo(sql`gen_random_uuid()`),
    )
    .addColumn("text", "text")
    .addColumn("image_url", "text")
    .addColumn("is_read", "boolean", (col) => col.notNull().defaultTo(false))
    .addColumn("read_at", "timestamp")
    .addColumn("created_at", "timestamp", (col) =>
      col.notNull().defaultTo(sql`now()`),
    )
    .addColumn("chat_session_id", "uuid", (col) =>
      col.references("chat_sessions.id").onDelete("cascade").notNull(),
    )
    .addColumn("reply_to_id", "uuid", (col) =>
      col.references("chat_messages.id").onDelete("set null"),
    )
    .addColumn("sender_id", "uuid", (col) =>
      col.references("users.id").onDelete("cascade").notNull(),
    )
    .execute();

  // ==========================================
  // 6. NOTIFICATIONS
  // ==========================================

  await db.schema
    .createTable("notifications")
    .addColumn("id", "uuid", (col) =>
      col.primaryKey().defaultTo(sql`gen_random_uuid()`),
    )
    .addColumn("title", "varchar(255)", (col) => col.notNull())
    .addColumn("message", "text", (col) => col.notNull())
    .addColumn("type", "varchar(50)", (col) => col.notNull())
    .addColumn("data", "jsonb")
    .addColumn("link", "text")
    .addColumn("is_read", "boolean", (col) => col.notNull().defaultTo(false))
    .addColumn("created_at", "timestamp", (col) =>
      col.notNull().defaultTo(sql`now()`),
    )
    .addColumn("user_id", "uuid", (col) =>
      col.references("users.id").onDelete("cascade").notNull(),
    )
    .execute();

  await db.schema
    .createTable("notification_logs")
    .addColumn("id", "uuid", (col) =>
      col.primaryKey().defaultTo(sql`gen_random_uuid()`),
    )
    .addColumn("title", "varchar(255)", (col) => col.notNull())
    .addColumn("body", "text", (col) => col.notNull())
    .addColumn("target_type", "varchar(50)", (col) => col.notNull())
    .addColumn("target", "text", (col) => col.notNull())
    .addColumn("status", "varchar(50)", (col) =>
      col.notNull().defaultTo("PENDING"),
    )
    .addColumn("message_id", "text")
    .addColumn("sent_at", "timestamp", (col) =>
      col.notNull().defaultTo(sql`now()`),
    )
    .addColumn("error_details", "text")
    .execute();

  // ==========================================
  // 7. SUPPORT TICKETS
  // ==========================================

  await db.schema
    .createTable("support_tickets")
    .addColumn("id", "uuid", (col) =>
      col.primaryKey().defaultTo(sql`gen_random_uuid()`),
    )
    .addColumn("ticket_number", "serial", (col) => col.notNull().unique())
    .addColumn("subject", "varchar(255)", (col) => col.notNull())
    .addColumn("description", "text", (col) => col.notNull())
    .addColumn("type", "varchar(50)", (col) => col.notNull().defaultTo("OTHER"))
    .addColumn("priority", "varchar(50)", (col) =>
      col.notNull().defaultTo("NORMAL"),
    )
    .addColumn("status", "varchar(50)", (col) =>
      col.notNull().defaultTo("OPEN"),
    )
    .addColumn("attachments", sql`text[]`, (col) =>
      col.notNull().defaultTo(sql`'{}'`),
    )
    .addColumn("requester_id", "uuid", (col) =>
      col.references("users.id").onDelete("set null"),
    )
    .addColumn("contact_mobile", "varchar(20)")
    .addColumn("contact_email", "varchar(255)")
    .addColumn("assigned_manager_id", "uuid", (col) =>
      col.references("users.id").onDelete("set null"),
    )
    .addColumn("chat_id", "uuid", (col) =>
      col.references("chat_sessions.id").onDelete("set null"),
    )
    .addColumn("created_at", "timestamp", (col) =>
      col.notNull().defaultTo(sql`now()`),
    )
    .addColumn("updated_at", "timestamp", (col) =>
      col.notNull().defaultTo(sql`now()`),
    )
    .addColumn("first_response_at", "timestamp")
    .addColumn("resolved_at", "timestamp")
    .addColumn("closed_at", "timestamp")
    .execute();

  await db.schema
    .createTable("support_messages")
    .addColumn("id", "uuid", (col) =>
      col.primaryKey().defaultTo(sql`gen_random_uuid()`),
    )
    .addColumn("ticket_id", "uuid", (col) =>
      col.references("support_tickets.id").onDelete("cascade").notNull(),
    )
    .addColumn("sender_id", "uuid", (col) =>
      col.references("users.id").onDelete("set null"),
    )
    .addColumn("is_from_admin", "boolean", (col) =>
      col.notNull().defaultTo(false),
    )
    .addColumn("text", "text", (col) => col.notNull())
    .addColumn("created_at", "timestamp", (col) =>
      col.notNull().defaultTo(sql`now()`),
    )
    .execute();

  // ==========================================
  // 8. PAYMENTS & BILLING
  // ==========================================

  await db.schema
    .createTable("payments")
    .addColumn("id", "uuid", (col) =>
      col.primaryKey().defaultTo(sql`gen_random_uuid()`),
    )
    .addColumn("job_id", "uuid", (col) =>
      col.references("jobs.id").onDelete("cascade").notNull(),
    )
    .addColumn("customer_id", "uuid", (col) =>
      col.references("users.id").onDelete("cascade").notNull(),
    )
    .addColumn("worker_id", "uuid", (col) =>
      col.references("users.id").onDelete("set null"),
    )
    .addColumn("amount", "numeric(12, 2)", (col) => col.notNull())
    .addColumn("currency", "varchar(10)", (col) =>
      col.notNull().defaultTo("RUB"),
    )
    .addColumn("platform_fee", "numeric(12, 2)", (col) =>
      col.notNull().defaultTo(0.0),
    )
    .addColumn("net_amount", "numeric(12, 2)", (col) =>
      col.notNull().defaultTo(0.0),
    )
    .addColumn("status", "varchar(50)", (col) =>
      col.notNull().defaultTo("PENDING"),
    )
    .addColumn("payment_method", "varchar(50)")
    .addColumn("provider", "varchar(100)", (col) => col.notNull())
    .addColumn("provider_tx_id", "varchar(255)")
    .addColumn("payment_url", "text")
    .addColumn("error_code", "varchar(100)")
    .addColumn("error_message", "text")
    .addColumn("metadata", "jsonb")
    .addColumn("created_at", "timestamp", (col) =>
      col.notNull().defaultTo(sql`now()`),
    )
    .addColumn("updated_at", "timestamp", (col) =>
      col.notNull().defaultTo(sql`now()`),
    )
    .execute();

  await db.schema
    .createTable("payment_transactions")
    .addColumn("id", "uuid", (col) =>
      col.primaryKey().defaultTo(sql`gen_random_uuid()`),
    )
    .addColumn("payment_id", "uuid", (col) =>
      col.references("payments.id").onDelete("cascade").notNull(),
    )
    .addColumn("type", "varchar(50)", (col) => col.notNull())
    .addColumn("amount", "numeric(12, 2)", (col) => col.notNull())
    .addColumn("status", "varchar(50)", (col) => col.notNull())
    .addColumn("provider_tx_id", "varchar(255)")
    .addColumn("metadata", "jsonb")
    .addColumn("created_at", "timestamp", (col) =>
      col.notNull().defaultTo(sql`now()`),
    )
    .execute();

  await db.schema
    .createTable("refunds")
    .addColumn("id", "uuid", (col) =>
      col.primaryKey().defaultTo(sql`gen_random_uuid()`),
    )
    .addColumn("payment_id", "uuid", (col) =>
      col.references("payments.id").onDelete("cascade").notNull(),
    )
    .addColumn("amount", "numeric(12, 2)", (col) => col.notNull())
    .addColumn("reason", "text", (col) => col.notNull())
    .addColumn("status", "varchar(50)", (col) => col.notNull())
    .addColumn("provider_refund_id", "varchar(255)")
    .addColumn("created_by", "uuid", (col) =>
      col.references("users.id").onDelete("restrict").notNull(),
    )
    .addColumn("metadata", "jsonb")
    .addColumn("created_at", "timestamp", (col) =>
      col.notNull().defaultTo(sql`now()`),
    )
    .addColumn("updated_at", "timestamp", (col) =>
      col.notNull().defaultTo(sql`now()`),
    )
    .execute();

  await db.schema
    .createTable("saved_payment_methods")
    .addColumn("id", "uuid", (col) =>
      col.primaryKey().defaultTo(sql`gen_random_uuid()`),
    )
    .addColumn("customer_id", "uuid", (col) =>
      col.references("users.id").onDelete("cascade").notNull(),
    )
    .addColumn("provider", "varchar(100)", (col) => col.notNull())
    .addColumn("token", "varchar(255)", (col) => col.notNull())
    .addColumn("card_mask", "varchar(20)", (col) => col.notNull())
    .addColumn("card_type", "varchar(50)")
    .addColumn("exp_date", "varchar(10)")
    .addColumn("is_default", "boolean", (col) => col.notNull().defaultTo(false))
    .addColumn("created_at", "timestamp", (col) =>
      col.notNull().defaultTo(sql`now()`),
    )
    .execute();
}

export async function down(db: Kysely<any>): Promise<void> {
  const tables = [
    "saved_payment_methods",
    "refunds",
    "payment_transactions",
    "payments",
    "support_messages",
    "support_tickets",
    "notification_logs",
    "notifications",
    "chat_messages",
    "chat_sessions",
    "verification_tokens",
    "sessions",
    "accounts",
    "audit_logs",
    "job_categories",
    "worker_categories",
    "jobs",
    "categories",
    "admins",
    "workers",
    "customers",
    "users",
  ];

  for (const table of tables) {
    await db.schema.dropTable(table).ifExists().execute();
  }
}
