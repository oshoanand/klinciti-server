import { randomUUID } from "crypto";
import { db } from "../db/index.js";
import type { Json, NotificationType, TargetType } from "../db/types.js";
import { messaging } from "../libs/firebase.js";
import { redis } from "../libs/redis.js";
import { getIO, sendSystemNotification } from "../libs/socket.js";

export type { NotificationType };

// ==========================================
// TYPE DEFINITIONS
// ==========================================
export interface NotifyUserProps {
  userId: string;
  title: string;
  body: string;
  type: NotificationType;
  data?: Record<string, unknown>;
  saveToDb?: boolean;
  /** Optional idempotency key (e.g. `comm_due:${workerId}:2026-11-23`) */
  dedupeKey?: string;
  /** Deduplication window in seconds (default: 24 hours) */
  dedupeTtlSec?: number;
  /** Override Android notification channel if needed */
  channelId?: string;
}

export interface NotifyAdminsProps {
  title: string;
  body: string;
  type?: NotificationType;
  data?: Record<string, unknown>;
  saveToDb?: boolean;
  includeSupport?: boolean;
  /** Optional idempotency prefix; scoped per admin automatically */
  dedupeKeyPrefix?: string;
  dedupeTtlSec?: number;
}

// ==========================================
// HELPERS
// ==========================================
function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function getFirebaseErrorCode(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

function toSafeJson(data: Record<string, unknown>): Json {
  const serialized = JSON.stringify(data, (_key, value: unknown) =>
    typeof value === "bigint" ? value.toString() : value,
  );
  return (serialized ? JSON.parse(serialized) : {}) as Json;
}

/**
 * Normalizes a phone number into a Firebase Topic.
 * Converts "+79898989898" or "8 (989) 898-98-98" -> "user_9898989898"
 */
export const getUserTopic = (phone: string | null): string | null => {
  if (!phone) return null;

  const digits = phone.replace(/\D/g, "");
  if (
    digits.length === 11 &&
    (digits.startsWith("7") || digits.startsWith("8"))
  ) {
    return `user_${digits.slice(1)}`;
  }

  return digits.length > 0 ? `user_${digits}` : null;
};

const stringifyDataPayload = (
  data: Record<string, unknown>,
): Record<string, string> => {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(data)) {
    if (value !== undefined && value !== null) {
      result[key] =
        typeof value === "string"
          ? value
          : typeof value === "bigint"
            ? value.toString()
            : JSON.stringify(value);
    }
  }
  return result;
};

async function acquireDedupeLock(
  dedupeKey: string,
  ttlSec: number,
): Promise<boolean> {
  try {
    const res = await redis.set(
      `notif:dedupe:${dedupeKey}`,
      "1",
      "EX",
      ttlSec,
      "NX",
    );
    return res === "OK";
  } catch (err: unknown) {
    // Fail open if Redis is briefly unavailable so critical alerts still send
    console.warn("⚠️ Notification dedupe check skipped:", getErrorMessage(err));
    return true;
  }
}

// ==========================================
// MASTER DISPATCHERS
// ==========================================

/**
 * Dispatches a single deduplicated notification across:
 * 1. PostgreSQL (`notifications`)
 * 2. Socket.io (real-time foreground delivery)
 * 3. Firebase Cloud Messaging (Direct Token -> Topic fallback)
 */
export const notifyUser = async ({
  userId,
  title,
  body,
  type,
  data = {},
  saveToDb = true,
  dedupeKey,
  dedupeTtlSec = 86_400,
  channelId = "klinciti_high_priority",
}: NotifyUserProps): Promise<boolean> => {
  const target = userId;
  let currentTargetType: TargetType = "token";

  if (dedupeKey) {
    const acquired = await acquireDedupeLock(dedupeKey, dedupeTtlSec);
    if (!acquired) return true; // Already dispatched within window
  }

  const notificationId =
    typeof data.notificationId === "string" && data.notificationId.length > 0
      ? data.notificationId
      : randomUUID();

  const enrichedData: Record<string, unknown> = {
    ...data,
    type,
    notificationId,
  };

  const linkUrl =
    typeof enrichedData.url === "string" ? enrichedData.url : null;

  try {
    // 1. Fetch user first so we never write/emit for a non-existent user
    const user = await db
      .selectFrom("users")
      .where("id", "=", userId)
      .select(["mobile", "fcm_token"])
      .executeTakeFirst();

    if (!user) return false;

    // 2. Save to Database (In-App Notification Bell)
    if (saveToDb) {
      await db
        .insertInto("notifications")
        .values({
          id: notificationId,
          user_id: userId,
          title,
          message: body,
          type,
          data: toSafeJson(enrichedData),
          link: linkUrl,
        })
        .onConflict((oc) => oc.column("id").doNothing())
        .execute();
    }

    // 3. Emit Real-Time Socket Event (with shared notificationId + title)
    try {
      const io = getIO();
      sendSystemNotification(io, userId, type, body, {
        id: notificationId,
        notificationId,
        title,
        ...enrichedData,
      });
    } catch (socketError: unknown) {
      console.warn(
        "⚠️ Socket.io notification skipped:",
        getErrorMessage(socketError),
      );
    }

    // 4. Format FCM payload (now always carries `type` and `notificationId`)
    let fcmResponseId: string | null = null;
    let lastFcmError: string | null = null;

    const fcmData = stringifyDataPayload({
      url: linkUrl ?? "/",
      ...enrichedData,
    });

    const baseFcmConfig = {
      notification: { title, body },
      data: fcmData,
      android: {
        priority: "high" as const,
        notification: {
          channelId,
          sound: "default",
          defaultSound: true,
          defaultVibrateTimings: true,
        },
      },
      apns: {
        payload: { aps: { sound: "default", badge: 1 } },
      },
    };

    // 5. Delivery Strategy: Prioritize Direct Token, Fallback to Topic
    if (user.fcm_token) {
      currentTargetType = "token";
      try {
        fcmResponseId = await messaging.send({
          ...baseFcmConfig,
          token: user.fcm_token,
        });
      } catch (err: unknown) {
        lastFcmError = getErrorMessage(err);
        console.error(`❌ Token push failed for user ${userId}:`, lastFcmError);

        const errCode = getFirebaseErrorCode(err);
        if (
          errCode === "messaging/invalid-registration-token" ||
          errCode === "messaging/registration-token-not-registered" ||
          errCode === "messaging/mismatched-credential"
        ) {
          // Only clear if the token hasn't been replaced by a newer login
          await db
            .updateTable("users")
            .set({ fcm_token: null, updated_at: new Date() })
            .where("id", "=", userId)
            .where("fcm_token", "=", user.fcm_token)
            .execute();
        }
      }
    }

    if (!fcmResponseId) {
      const topicName = getUserTopic(user.mobile);
      if (topicName) {
        currentTargetType = "topic";
        try {
          fcmResponseId = await messaging.send({
            ...baseFcmConfig,
            topic: topicName,
          });
        } catch (err: unknown) {
          lastFcmError = getErrorMessage(err);
          console.error(`❌ Topic push failed for ${topicName}:`, lastFcmError);
        }
      }
    }

    // 6. Audit Log (records both SUCCESS and FCM-level FAILED deliveries)
    if (fcmResponseId) {
      await db
        .insertInto("notification_logs")
        .values({
          title,
          body,
          target_type: currentTargetType,
          target,
          status: "SUCCESS",
          message_id: fcmResponseId,
          error_details: null,
        })
        .execute();
    } else if (lastFcmError) {
      await db
        .insertInto("notification_logs")
        .values({
          title,
          body,
          target_type: currentTargetType,
          target,
          status: "FAILED",
          message_id: null,
          error_details: lastFcmError,
        })
        .execute();
    }

    return true;
  } catch (error: unknown) {
    const errMsg = getErrorMessage(error);
    console.error("❌ Notification Dispatcher Error:", errMsg);

    try {
      await db
        .insertInto("notification_logs")
        .values({
          title,
          body,
          target_type: currentTargetType,
          target,
          status: "FAILED",
          message_id: null,
          error_details: errMsg,
        })
        .execute();
    } catch {
      console.error("Failed to write notification error log to DB");
    }

    return false;
  }
};

/**
 * Fan-out dispatcher for active System Administrators (and optionally Support).
 */
export const notifyAdmins = async ({
  title,
  body,
  type = "SYSTEM",
  data = {},
  saveToDb = true,
  includeSupport = true,
  dedupeKeyPrefix,
  dedupeTtlSec = 86_400,
}: NotifyAdminsProps): Promise<boolean> => {
  try {
    const roles = includeSupport
      ? (["ADMINISTRATOR", "SUPPORT"] as const)
      : (["ADMINISTRATOR"] as const);

    const admins = await db
      .selectFrom("users")
      .where("role", "in", roles)
      .where("auth_status", "=", "ACTIVE")
      .select(["id"])
      .execute();

    if (admins.length === 0) {
      console.warn("⚠️ No active administrators found to notify.");
      return false;
    }

    const results = await Promise.allSettled(
      admins.map((admin) =>
        notifyUser({
          userId: admin.id,
          title,
          body,
          type,
          data,
          saveToDb,
          dedupeKey: dedupeKeyPrefix
            ? `${dedupeKeyPrefix}:${admin.id}`
            : undefined,
          dedupeTtlSec,
        }),
      ),
    );

    return results.some((r) => r.status === "fulfilled" && r.value === true);
  } catch (error: unknown) {
    console.error("❌ Notify Admins Error:", getErrorMessage(error));
    return false;
  }
};

// ==========================================
// COMMISSION DUE & DEBT CAP HELPERS
// ==========================================

function formatRub(kopeks: number): string {
  const abs = Math.abs(kopeks);
  const rubles = abs / 100;
  return abs % 100 === 0 ? `${rubles.toFixed(0)} ₽` : `${rubles.toFixed(2)} ₽`;
}

export const notifyWorkerCommissionDue = async (params: {
  workerId: string;
  event: "WARNING" | "BLOCKED" | "UNBLOCKED" | "REMINDER";
  balanceKopeks: number;
  debtLimitKopeks?: number;
  dedupeKey: string;
  dedupeTtlSec?: number;
  customBody?: string;
  type?: NotificationType;
}): Promise<boolean> => {
  const debtStr = formatRub(params.balanceKopeks);
  const limitStr = formatRub(params.debtLimitKopeks ?? -300_000);

  const templates = {
    WARNING: {
      title: "Приближается лимит по комиссии",
      body: `Текущая задолженность ${debtStr} из ${limitStr}. Погасите комиссию, чтобы прием наличных заказов не был приостановлен.`,
    },
    BLOCKED: {
      title: "Прием наличных заказов приостановлен",
      body: `Долг по комиссии достиг ${debtStr}. Оплатите комиссию или выполните онлайн-заказы для разблокировки.`,
    },
    UNBLOCKED: {
      title: "Доступ к наличным заказам восстановлен",
      body: "Комиссия зачтена. Вы снова можете принимать заказы с оплатой наличными.",
    },
    REMINDER: {
      title: "Напоминание об оплате комиссии",
      body:
        params.customBody ||
        `У вас есть непогашенная комиссия ${debtStr}. Пожалуйста, внесите оплату в ближайшее время.`,
    },
  }[params.event];

  return notifyUser({
    userId: params.workerId,
    title: templates.title,
    body: templates.body,
    type: params.type ?? "SYSTEM",
    dedupeKey: params.dedupeKey,
    dedupeTtlSec: params.dedupeTtlSec ?? 86_400,
    data: {
      url: "/wallet",
      subType: `COMMISSION_${params.event}`,
      balanceKopeks: params.balanceKopeks,
    },
  });
};

export const notifyWorkerSettlementReceived = async (params: {
  workerId: string;
  amountKopeks: number;
  newBalanceKopeks: number;
  reference: string;
  type?: NotificationType;
}): Promise<boolean> => {
  const paidStr = formatRub(params.amountKopeks);
  const remainingDebt = Math.max(0, -params.newBalanceKopeks);
  const balanceText =
    remainingDebt > 0
      ? `Остаток долга: ${formatRub(remainingDebt)}.`
      : "Задолженность полностью погашена.";

  return notifyUser({
    userId: params.workerId,
    title: "Оплата комиссии принята",
    body: `Зачислено ${paidStr} (${params.reference}). ${balanceText}`,
    type: params.type ?? "SYSTEM",
    dedupeKey: `settlement_notif:${params.workerId}:${params.reference}`,
    dedupeTtlSec: 86_400,
    data: {
      url: "/wallet",
      subType: "COMMISSION_SETTLED",
      amountKopeks: params.amountKopeks,
      balanceKopeks: params.newBalanceKopeks,
      reference: params.reference,
    },
  });
};

export const notifyWorkerManualCashPolicy = async (params: {
  workerId: string;
  manualCashBan: boolean;
  canAcceptCash: boolean;
  reason?: string;
  type?: NotificationType;
}): Promise<boolean> => {
  const title = params.manualCashBan
    ? "Наличные заказы отключены администратором"
    : "Ограничение на наличные заказы снято";

  const body = params.manualCashBan
    ? params.reason ||
      "Администратор временно ограничил прием наличных заказов. Свяжитесь с поддержкой."
    : params.canAcceptCash
      ? "Вы снова можете принимать заказы с оплатой наличными."
      : "Ручное ограничение снято, но для приема наличных необходимо погасить задолженность по комиссии.";

  return notifyUser({
    userId: params.workerId,
    title,
    body,
    type: params.type ?? "SYSTEM",
    data: {
      url: "/wallet",
      subType: params.manualCashBan ? "CASH_MANUAL_BAN" : "CASH_MANUAL_UNBAN",
    },
  });
};

export const notifyAdminsCommissionAlert = async (params: {
  event: "WORKER_BLOCKED" | "WORKER_OVERDUE" | "CASH_DISPUTE";
  workerId?: string | null;
  workerName?: string | null;
  workerMobile?: string | null;
  balanceKopeks?: number;
  jobId?: string;
  reason?: string;
  dedupeKeyPrefix: string;
  type?: NotificationType;
}): Promise<boolean> => {
  const workerLabel = `${params.workerName ?? "Исполнитель"} (${params.workerMobile ?? "—"})`;
  const debtStr = formatRub(params.balanceKopeks ?? 0);

  const templates = {
    WORKER_BLOCKED: {
      title: "Исполнитель достиг лимита долга",
      body: `${workerLabel} заблокирован для наличных заказов. Долг: ${debtStr}.`,
    },
    WORKER_OVERDUE: {
      title: "Просроченная задолженность исполнителя",
      body: `${workerLabel} не погашает долг ${debtStr} более 48 часов.`,
    },
    CASH_DISPUTE: {
      title: "Спор по оплате наличными",
      body: `Заказ #${(params.jobId ?? "").slice(0, 8)}: ${params.reason ?? "Требуется проверка"}`,
    },
  }[params.event];

  return notifyAdmins({
    title: templates.title,
    body: templates.body,
    type: params.type ?? "SYSTEM",
    dedupeKeyPrefix: params.dedupeKeyPrefix,
    data: {
      url: "/admin/cash-monitor",
      subType: `ADMIN_${params.event}`,
      workerId: params.workerId ?? undefined,
      jobId: params.jobId ?? undefined,
      balanceKopeks: params.balanceKopeks ?? undefined,
    },
  });
};
