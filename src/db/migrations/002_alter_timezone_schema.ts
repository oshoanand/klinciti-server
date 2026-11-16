import { Kysely } from "kysely";

export async function up(db: Kysely<any>): Promise<void> {
  const tableColumns: Record<string, string[]> = {
    users: [
      "email_verified",
      "mobile_verified",
      "deletionRequestedAt",
      "created_at",
      "updated_at",
      "deleted_at",
    ],
    customers: ["date_of_birth"],
    workers: ["date_of_birth"],
    categories: ["created_at"],
    jobs: ["created_at", "updated_at"],
    audit_logs: ["created_at"],
    sessions: ["expires"],
    verification_tokens: ["expires"],
    chat_sessions: ["created_at", "updated_at"],
    chat_messages: ["read_at", "created_at"],
    notifications: ["created_at"],
    notification_logs: ["sent_at"],
    support_tickets: [
      "created_at",
      "updated_at",
      "first_response_at",
      "resolved_at",
      "closed_at",
    ],
    support_messages: ["created_at"],
    payments: ["created_at", "updated_at"],
    payment_transactions: ["created_at"],
    refunds: ["created_at", "updated_at"],
    saved_payment_methods: ["created_at"],
  };

  // ✅ FIX: Await each column alteration individually to avoid Kysely builder type mismatches
  for (const [tableName, columns] of Object.entries(tableColumns)) {
    for (const columnName of columns) {
      await db.schema
        .alterTable(tableName)
        .alterColumn(columnName, (col) => col.setDataType("timestamptz" as any))
        .execute();
    }
  }
}

export async function down(db: Kysely<any>): Promise<void> {
  const tableColumns: Record<string, string[]> = {
    users: [
      "email_verified",
      "mobile_verified",
      "deletionRequestedAt",
      "created_at",
      "updated_at",
      "deleted_at",
    ],
    customers: ["date_of_birth"],
    workers: ["date_of_birth"],
    categories: ["created_at"],
    jobs: ["created_at", "updated_at"],
    audit_logs: ["created_at"],
    sessions: ["expires"],
    verification_tokens: ["expires"],
    chat_sessions: ["created_at", "updated_at"],
    chat_messages: ["read_at", "created_at"],
    notifications: ["created_at"],
    notification_logs: ["sent_at"],
    support_tickets: [
      "created_at",
      "updated_at",
      "first_response_at",
      "resolved_at",
      "closed_at",
    ],
    support_messages: ["created_at"],
    payments: ["created_at", "updated_at"],
    payment_transactions: ["created_at"],
    refunds: ["created_at", "updated_at"],
    saved_payment_methods: ["created_at"],
  };

  for (const [tableName, columns] of Object.entries(tableColumns)) {
    for (const columnName of columns) {
      await db.schema
        .alterTable(tableName)
        .alterColumn(columnName, (col) => col.setDataType("timestamp"))
        .execute();
    }
  }
}
