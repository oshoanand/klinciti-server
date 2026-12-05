import { db } from "../db/index.js";

export type AuditTone =
  | "success"
  | "danger"
  | "warning"
  | "info"
  | "accent"
  | "neutral";

export interface AuditDetailLine {
  label: string;
  value: string;
  tone?: AuditTone;
}

export interface PresentedAuditLog {
  id: string;
  event_type: string;
  payload: Record<string, unknown>;
  created_at: Date | string;
  display_title: string;
  display_tone: AuditTone;
  display_details: AuditDetailLine[];
}

interface AuditEventMeta {
  title: string;
  tone: AuditTone;
}

// ============================================================================
// SINGLE SOURCE OF TRUTH FOR ALL AUDIT EVENTS
// Adding a new event here updates Admin / Customer / Worker apps immediately.
// ============================================================================
export const AUDIT_EVENT_CATALOG = {
  // Job Lifecycle
  JOB_CREATED: { title: "Заказ создан клиентом", tone: "neutral" },
  JOB_CREATED_BY_CUSTOMER: { title: "Заказ создан клиентом", tone: "neutral" },
  JOB_CREATED_BY_ADMIN: {
    title: "Заказ создан администратором",
    tone: "neutral",
  },
  JOB_UPDATED_BY_CUSTOMER: {
    title: "Заказ отредактирован клиентом",
    tone: "accent",
  },
  JOB_UPDATED_BY_ADMIN: {
    title: "Заказ отредактирован администратором",
    tone: "accent",
  },
  JOB_STATUS_CHANGED_BY_ADMIN: {
    title: "Статус изменен администратором",
    tone: "accent",
  },
  JOB_PRICE_NEGOTIATED_BY_ADMIN: {
    title: "Стоимость изменена администратором",
    tone: "accent",
  },
  JOB_BUDGET_UPDATED_BY_WORKER: {
    title: "Стоимость согласована мастером",
    tone: "accent",
  },
  JOB_BROADCAST_SENT_BY_ADMIN: {
    title: "Отправлена Push-рассылка мастерам",
    tone: "info",
  },
  JOB_SLA_BROADCAST_SENT: {
    title: "Автоматическая рассылка заказа мастерам",
    tone: "info",
  },

  // Worker Assignment & Execution
  WORKER_ASSIGNED_BY_ADMIN: {
    title: "Назначен исполнитель администратором",
    tone: "info",
  },
  WORKER_UNASSIGNED_BY_ADMIN: {
    title: "Исполнитель снят администратором",
    tone: "warning",
  },
  WORKER_REVOKED_BY_ADMIN: {
    title: "Исполнитель снят администратором",
    tone: "warning",
  },
  JOB_ACCEPTED_BY_WORKER: {
    title: "Заказ принят мастером в работу",
    tone: "info",
  },
  JOB_STARTED_BY_WORKER: {
    title: "Мастер приступил к выполнению заказа",
    tone: "accent",
  },
  JOB_REJECTED_BY_WORKER: {
    title: "Мастер отказался от заказа",
    tone: "danger",
  },
  JOB_COMPLETED_BY_WORKER: {
    title: "Работа завершена мастером (загружен фотоотчет)",
    tone: "success",
  },

  // Cancellation & Disputes
  JOB_CANCELLED_BY_CUSTOMER: {
    title: "Заказ отменен клиентом",
    tone: "danger",
  },
  JOB_CANCELLED_BY_ADMIN: {
    title: "Заказ отменен администратором",
    tone: "danger",
  },
  JOB_DISPUTED_BY_CUSTOMER: {
    title: "Клиент открыл спор по заказу",
    tone: "warning",
  },
  JOB_DISPUTED_BY_WORKER: {
    title: "Мастер открыл спор по заказу",
    tone: "warning",
  },
  JOB_DISPUTE_RESOLVED_BY_ADMIN: {
    title: "Спор по заказу урегулирован администратором",
    tone: "success",
  },

  // Card, B2B & Refund Payments
  PAYMENT_INITIATED: {
    title: "Инициирована онлайн-оплата картой",
    tone: "info",
  },
  JOB_PAID_BY_CUSTOMER: {
    title: "Онлайн-оплата успешно подтверждена",
    tone: "success",
  },
  PAYMENT_CONFIRMED: {
    title: "Онлайн-оплата успешно подтверждена",
    tone: "success",
  },
  PAYMENT_FAILED: { title: "Ошибка при оплате картой", tone: "danger" },
  JOB_PAYMENT_REVERTED_BY_ADMIN: {
    title: "Статус оплаты возвращен в ожидание администратором",
    tone: "warning",
  },
  ADMIN_PAYMENT_REFUNDED: {
    title: "Администратор оформил возврат средств клиенту",
    tone: "danger",
  },
  B2B_INVOICE_CREATED: {
    title: "Выставлен счет на оплату (B2B)",
    tone: "info",
  },
  B2B_INVOICE_PAID: {
    title: "Счет на оплату (B2B) оплачен",
    tone: "success",
  },

  // Cash Payments & Commission
  CUSTOMER_SELECTED_CASH_PAYMENT: {
    title: "Клиент выбрал оплату наличными",
    tone: "info",
  },
  WORKER_CONFIRMED_CASH_RECEIVED: {
    title: "Мастер подтвердил получение наличных",
    tone: "info",
  },
  CUSTOMER_CASH_CONFIRM_REQUIRED: {
    title: "Запрошено подтверждение оплаты наличными у клиента",
    tone: "warning",
  },
  CUSTOMER_CONFIRMED_CASH_PAYMENT: {
    title: "Клиент подтвердил передачу наличных",
    tone: "success",
  },
  CASH_CONFIRMED: {
    title: "Оплата наличными подтверждена",
    tone: "success",
  },
  CUSTOMER_OPENED_CASH_DISPUTE: {
    title: "Клиент открыл спор по оплате наличными",
    tone: "warning",
  },
  ADMIN_CASH_DISPUTE: {
    title: "Клиент открыл спор по оплате наличными",
    tone: "warning",
  },
  ADMIN_RESOLVED_CASH_DISPUTE: {
    title: "Спор по наличной оплате решен администратором",
    tone: "success",
  },

  // Reviews
  REVIEW_SUBMITTED: { title: "Оставлен отзыв по заказу", tone: "info" },
  REVIEW_EDITED: { title: "Отзыв отредактирован автором", tone: "accent" },
  REVIEW_SOFT_DELETED: { title: "Отзыв удален автором", tone: "warning" },
  REVIEW_REPLIED_BY_WORKER: { title: "Мастер ответил на отзыв", tone: "info" },
  REVIEW_REPLIED_BY_ADMIN: {
    title: "Опубликован официальный ответ Klinciti",
    tone: "info",
  },
  REVIEW_APPEALED: { title: "Подана жалоба на отзыв", tone: "warning" },
  REVIEW_APPEAL_RESOLVED: {
    title: "Жалоба на отзыв рассмотрена администратором",
    tone: "success",
  },
} as const satisfies Record<string, AuditEventMeta>;

export type AuditEventType = keyof typeof AUDIT_EVENT_CATALOG;

// ============================================================================
// STATUS / RESOLUTION DICTIONARIES FOR DETAIL LINES
// ============================================================================
const JOB_STATUS_RU: Record<string, string> = {
  PENDING: "Поиск мастера",
  ACCEPTED: "Назначен",
  ONGOING: "В работе",
  COMPLETED: "Выполнен",
  DISPUTED: "Спор",
  CANCELLED: "Отменен",
  CANCELED: "Отменен",
  REFUSED: "Отказ",
};

const PAYMENT_STATUS_RU: Record<string, string> = {
  PENDING: "Ожидает оплаты",
  AUTHORIZED: "Заморожено (холд)",
  PAID: "Оплачен картой",
  CAPTURED: "Оплачен картой",
  CASH_DUE: "Ожидает наличные",
  CASH_CONFIRMED: "Оплачен наличными",
  DISPUTED: "Спор по оплате",
  REFUNDED: "Возвращен",
  FAILED: "Ошибка оплаты",
  CANCELED: "Отменен",
};

const RESOLUTION_RU: Record<string, string> = {
  CONFIRM_PAID: "Оплата наличными подтверждена",
  REVERSE_COMMISSION: "Комиссия возвращена мастеру",
  UPHOLD_HIDE: "Жалоба удовлетворена — отзыв скрыт",
  UPHOLD_EXCLUDE_RATING: "Жалоба удовлетворена — исключен из рейтинга",
  DISMISS_KEEP: "Жалоба отклонена — отзыв оставлен",
};

function safeJsonStringify(payload: Record<string, unknown>): string {
  return JSON.stringify(payload, (_k, value: unknown) =>
    typeof value === "bigint" ? value.toString() : value,
  );
}

function parsePayload(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  if (typeof raw === "string" && raw.trim().length > 0) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // Ignore malformed payload
    }
  }
  return {};
}

function formatRublesFromPayload(
  payload: Record<string, unknown>,
): string | null {
  const rub =
    payload.newBudget ??
    payload.agreedBudget ??
    payload.refundAmount ??
    payload.amountRub ??
    payload.amount;
  if (rub !== undefined && rub !== null && String(rub).trim() !== "") {
    const n = Number(rub);
    if (Number.isFinite(n)) {
      return `${Number.isInteger(n) ? n.toFixed(0) : n.toFixed(2)} ₽`;
    }
  }

  const kopeksRaw = payload.amountKopeks ?? payload.refundAmountKopeks;
  if (kopeksRaw !== undefined && kopeksRaw !== null) {
    const k = Number(kopeksRaw);
    if (Number.isFinite(k) && k > 0) {
      const r = k / 100;
      return `${k % 100 === 0 ? r.toFixed(0) : r.toFixed(2)} ₽`;
    }
  }
  return null;
}

function buildDetailLines(
  eventType: string,
  payload: Record<string, unknown>,
): AuditDetailLine[] {
  const lines: AuditDetailLine[] = [];

  const oldStatus = payload.oldStatus
    ? String(payload.oldStatus).toUpperCase()
    : null;
  const newStatus = payload.newStatus
    ? String(payload.newStatus).toUpperCase()
    : null;

  if (oldStatus && newStatus) {
    lines.push({
      label: "Статус",
      value: `${JOB_STATUS_RU[oldStatus] ?? oldStatus} → ${JOB_STATUS_RU[newStatus] ?? newStatus}`,
    });
  } else if (newStatus) {
    lines.push({
      label: "Новый статус",
      value: JOB_STATUS_RU[newStatus] ?? newStatus,
    });
  }

  const payStatus =
    (payload.newPaymentStatus ?? payload.paymentStatus)
      ? String(payload.newPaymentStatus ?? payload.paymentStatus).toUpperCase()
      : null;
  if (payStatus) {
    lines.push({
      label: "Статус оплаты",
      value: PAYMENT_STATUS_RU[payStatus] ?? payStatus,
    });
  }

  const amount = formatRublesFromPayload(payload);
  if (amount) {
    const isRefund = eventType.includes("REFUND");
    lines.push({
      label: isRefund ? "Сумма возврата" : "Сумма",
      value: amount,
      tone: isRefund ? "danger" : "neutral",
    });
  }

  if (payload.resolution) {
    const resKey = String(payload.resolution).toUpperCase();
    lines.push({
      label: "Решение",
      value: RESOLUTION_RU[resKey] ?? resKey,
    });
  }

  const reason = String(
    payload.reason ?? payload.disputeReason ?? payload.cashDisputeReason ?? "",
  ).trim();
  if (reason) {
    lines.push({ label: "Причина", value: reason, tone: "warning" });
  }

  const note = String(
    payload.note ?? payload.commentary ?? payload.comment ?? "",
  ).trim();
  if (note && note !== reason) {
    lines.push({ label: "Комментарий", value: note });
  }

  if (payload.sentCount !== undefined && payload.sentCount !== null) {
    lines.push({
      label: "Охвачено мастеров",
      value: `${payload.sentCount} чел.`,
      tone: "info",
    });
  }

  if (
    payload.completionPhotosCount !== undefined &&
    payload.completionPhotosCount !== null
  ) {
    lines.push({
      label: "Прикреплено фото ПОСЛЕ",
      value: `${payload.completionPhotosCount} шт.`,
      tone: "success",
    });
  }

  return lines;
}

// ============================================================================
// WRITE & READ-TIME ENRICHMENT
// ============================================================================
export async function logAuditEvent(
  eventType: AuditEventType | (string & {}),
  payload: Record<string, unknown>,
): Promise<void> {
  try {
    await db
      .insertInto("audit_logs")
      .values({
        event_type: eventType,
        payload: safeJsonStringify(payload),
      })
      .execute();
  } catch (error) {
    // Audit logging failure must never break the main user transaction
    console.error(`[Audit Log Error] Failed to log ${eventType}:`, error);
  }
}

export function presentAuditLog(row: {
  id: string;
  event_type: string;
  payload: unknown;
  created_at: Date | string;
}): PresentedAuditLog {
  const key = row.event_type.trim().toUpperCase();
  const payload = parsePayload(row.payload);
  const meta = (AUDIT_EVENT_CATALOG as Record<string, AuditEventMeta>)[key];

  // Allow newStatus to refine tone for generic admin status changes
  const newStatus = payload.newStatus
    ? String(payload.newStatus).toUpperCase()
    : null;
  let tone: AuditTone = meta?.tone ?? "neutral";
  if (key === "JOB_STATUS_CHANGED_BY_ADMIN" && newStatus) {
    if (newStatus === "COMPLETED") tone = "success";
    else if (newStatus === "CANCELLED" || newStatus === "REFUSED")
      tone = "danger";
    else if (newStatus === "DISPUTED") tone = "warning";
    else if (newStatus === "ACCEPTED") tone = "info";
  }

  return {
    id: row.id,
    event_type: row.event_type,
    payload,
    created_at: row.created_at,
    display_title: meta?.title ?? `Системное событие (${key})`,
    display_tone: tone,
    display_details: buildDetailLines(key, payload),
  };
}
