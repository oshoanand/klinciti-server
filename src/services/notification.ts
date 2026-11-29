import { randomUUID } from "crypto";
import { sql } from "kysely";
import { db } from "../db/index.js";
import type {
  AppContext,
  Json,
  NotificationType,
  TargetType,
} from "../db/types.js";
import { messaging } from "../libs/firebase.js";
import { redis } from "../libs/redis.js";
import { getIO, sendSystemNotification } from "../libs/socket.js";

export type { NotificationType };

// ==========================================
// CONSTANTS & TYPE DEFINITIONS
// ==========================================
export const FCM_TOPICS = {
  CUSTOMER: "klinciti_customers_topic",
  WORKER: "klinciti_workers_topic",
  ADMIN: "admin_alerts",
} as const;

const INVALID_TOKEN_CODES = new Set<string>([
  "messaging/invalid-registration-token",
  "messaging/registration-token-not-registered",
  "messaging/mismatched-credential",
]);

export interface NotifyUserProps {
  userId: string;
  title: string;
  body: string;
  type: NotificationType;
  /** Target app ('CUSTOMER' | 'WORKER' | 'ADMINISTRATOR'). Null/omitted delivers to all apps. */
  appContext?: AppContext | null;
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

export type BroadcastAudience = "ALL" | "CUSTOMER" | "WORKER" | "ADMIN";

export interface BroadcastNotificationProps {
  title: string;
  body: string;
  audience: BroadcastAudience;
  category?: "PROMO" | "GREETING" | "ANNOUNCEMENT";
  imageUrl?: string | null;
  deepLink?: string | null;
  saveToInApp?: boolean;
  /** Default true: uses FCM topics/conditions managed by fcm-stream-consumer */
  useTopic?: boolean;
  dedupeKey?: string;
}

export interface BroadcastResult {
  audience: BroadcastAudience;
  target: string;
  targetUsersCount: number;
  inAppSavedCount: number;
  fcmSuccessCount: number;
  fcmFailureCount: number;
  topicMessageId: string | null;
}

// ==========================================
// HELPERS
// ==========================================
function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function toSafeJson(data: Record<string, unknown>): Json {
  const serialized = JSON.stringify(data, (_key, value: unknown) =>
    typeof value === "bigint" ? value.toString() : value,
  );
  return (serialized ? JSON.parse(serialized) : {}) as Json;
}

/**
 * Normalizes a phone number into a personal Firebase Topic.
 * When `appContext` is provided, scopes the topic strictly per app
 * (e.g. `user_9898989898_worker`) so dual-role users never receive cross-app pushes.
 */
export const getUserTopic = (
  phone: string | null,
  appContext?: AppContext | null,
): string | null => {
  if (!phone) return null;

  const digits = phone.replace(/\D/g, "");
  const normalized =
    digits.length === 11 && (digits.startsWith("7") || digits.startsWith("8"))
      ? digits.slice(1)
      : digits;

  if (normalized.length === 0) return null;

  if (appContext) {
    return `user_${normalized}_${appContext.toLowerCase()}`;
  }
  return `user_${normalized}`;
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
    console.warn("⚠️ Notification dedupe check skipped:", getErrorMessage(err));
    return true;
  }
}

async function deactivateDeadTokens(
  tokens: string[],
  userId?: string,
): Promise<void> {
  if (tokens.length === 0) return;
  const now = new Date();

  let tableUpdate = db
    .updateTable("user_fcm_tokens")
    .set({ is_active: false, updated_at: now })
    .where("token", "in", tokens);

  if (userId) {
    tableUpdate = tableUpdate.where("user_id", "=", userId);
  }

  let legacyUpdate = db
    .updateTable("users")
    .set({ fcm_token: null, updated_at: now })
    .where("fcm_token", "in", tokens);

  if (userId) {
    legacyUpdate = legacyUpdate.where("id", "=", userId);
  }

  await Promise.allSettled([tableUpdate.execute(), legacyUpdate.execute()]);
}

function audienceToAppContext(audience: BroadcastAudience): AppContext | null {
  switch (audience) {
    case "CUSTOMER":
      return "CUSTOMER";
    case "WORKER":
      return "WORKER";
    case "ADMIN":
      return "ADMINISTRATOR";
    case "ALL":
      return null;
  }
}

// ==========================================
// MASTER DISPATCHERS
// ==========================================

/**
 * Dispatches a single deduplicated, app-scoped notification across:
 * 1. PostgreSQL (`notifications` with `app_context`)
 * 2. Socket.io (app-scoped room `user_${userId}_${appContext}`)
 * 3. Firebase Cloud Messaging (`user_fcm_tokens` multicast -> app-scoped topic fallback)
 */
export const notifyUser = async ({
  userId,
  title,
  body,
  type,
  appContext = null,
  data = {},
  saveToDb = true,
  dedupeKey,
  dedupeTtlSec = 86_400,
  channelId = "klinciti_high_priority",
}: NotifyUserProps): Promise<boolean> => {
  const target = appContext ? `${userId}:${appContext}` : userId;
  let currentTargetType: TargetType = "token";

  if (dedupeKey) {
    const acquired = await acquireDedupeLock(dedupeKey, dedupeTtlSec);
    if (!acquired) return true;
  }

  const notificationId =
    typeof data.notificationId === "string" && data.notificationId.length > 0
      ? data.notificationId
      : randomUUID();

  const enrichedData: Record<string, unknown> = {
    ...data,
    type,
    notificationId,
    ...(appContext ? { appContext } : {}),
  };

  const linkUrl =
    typeof enrichedData.url === "string" ? enrichedData.url : null;

  try {
    // 1. Fetch active user (exclude soft-deleted accounts)
    const user = await db
      .selectFrom("users")
      .where("id", "=", userId)
      .where("deleted_at", "is", null)
      .select(["mobile", "role", "fcm_token"])
      .executeTakeFirst();

    if (!user) return false;

    // 2. Save to Database (In-App Notification Bell scoped by app_context)
    if (saveToDb) {
      await db
        .insertInto("notifications")
        .values({
          id: notificationId,
          user_id: userId,
          app_context: appContext,
          title,
          message: body,
          type,
          data: toSafeJson(enrichedData),
          link: linkUrl,
        })
        .onConflict((oc) => oc.column("id").doNothing())
        .execute();
    }

    // 3. Emit Real-Time Socket Event strictly to the target app room
    try {
      const io = getIO();
      sendSystemNotification(
        io,
        userId,
        type,
        body,
        {
          id: notificationId,
          notificationId,
          title,
          ...enrichedData,
        },
        appContext,
      );
    } catch (socketError: unknown) {
      console.warn(
        "⚠️ Socket.io notification skipped:",
        getErrorMessage(socketError),
      );
    }

    // 4. Fetch active app-scoped tokens from `user_fcm_tokens`
    let tokenQuery = db
      .selectFrom("user_fcm_tokens")
      .select(["token"])
      .where("user_id", "=", userId)
      .where("is_active", "=", true);

    if (appContext) {
      tokenQuery = tokenQuery.where("app_context", "=", appContext);
    }

    const tokenRows = await tokenQuery.execute();
    const tokenSet = new Set<string>(
      tokenRows.map((r) => r.token.trim()).filter(Boolean),
    );

    // Legacy fallback ONLY if no row exists in user_fcm_tokens and appContext matches legacy user.role
    if (
      tokenSet.size === 0 &&
      user.fcm_token?.trim() &&
      (!appContext ||
        user.role === appContext ||
        (appContext === "ADMINISTRATOR" && user.role === "SUPPORT"))
    ) {
      tokenSet.add(user.fcm_token.trim());
    }

    const activeTokens = Array.from(tokenSet);

    // 5. Format FCM payload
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

    // 6. Delivery Strategy: Multicast across all active devices for target app -> app-scoped topic fallback
    if (activeTokens.length > 0) {
      currentTargetType = "token";
      try {
        const multicastRes = await messaging.sendEachForMulticast({
          tokens: activeTokens,
          ...baseFcmConfig,
        });

        const deadTokens: string[] = [];
        multicastRes.responses.forEach((resp, idx) => {
          if (resp.success && resp.messageId && !fcmResponseId) {
            fcmResponseId = resp.messageId;
          } else if (!resp.success && resp.error) {
            lastFcmError = resp.error.message;
            if (INVALID_TOKEN_CODES.has(resp.error.code)) {
              deadTokens.push(activeTokens[idx]);
            }
          }
        });

        if (deadTokens.length > 0) {
          await deactivateDeadTokens(deadTokens, userId);
        }
      } catch (err: unknown) {
        lastFcmError = getErrorMessage(err);
        console.error(
          `❌ Multicast push failed for user ${userId} (${appContext ?? "ANY"}):`,
          lastFcmError,
        );
      }
    }

    if (!fcmResponseId) {
      const topicName = getUserTopic(user.mobile, appContext);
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

    // 7. Audit Log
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
 * Queries `users.roles` so multi-role staff accounts are included.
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
      ? ["ADMINISTRATOR", "SUPPORT"]
      : ["ADMINISTRATOR"];

    const admins = await db
      .selectFrom("users")
      .where(sql<boolean>`users.roles && ${roles}::text[]`)
      .where("auth_status", "=", "ACTIVE")
      .where("deleted_at", "is", null)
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
          appContext: "ADMINISTRATOR",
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
// PUBLIC FCM BROADCAST (PROMOS / GREETINGS)
// ==========================================

export const broadcastPublicNotification = async (
  params: BroadcastNotificationProps,
): Promise<BroadcastResult> => {
  if (params.dedupeKey) {
    const acquired = await acquireDedupeLock(params.dedupeKey, 300);
    if (!acquired) {
      throw new Error("Рассылка с таким идентификатором уже отправлена");
    }
  }

  const useTopic = params.useTopic ?? true;
  const category = params.category ?? "ANNOUNCEMENT";
  const linkUrl = params.deepLink?.trim() || "/";
  const imageUrl = params.imageUrl?.trim() || undefined;
  const appContext = audienceToAppContext(params.audience);

  const payloadData: Record<string, unknown> = {
    type: "INFO",
    category,
    url: linkUrl,
    ...(appContext ? { appContext } : {}),
    ...(imageUrl ? { imageUrl } : {}),
  };

  // 1. Fetch active users matching audience via `users.roles` array
  const targetRoles =
    params.audience === "CUSTOMER"
      ? ["CUSTOMER"]
      : params.audience === "WORKER"
        ? ["WORKER"]
        : params.audience === "ADMIN"
          ? ["ADMINISTRATOR", "SUPPORT"]
          : ["CUSTOMER", "WORKER"];

  const users = await db
    .selectFrom("users")
    .select(["id"])
    .where("deleted_at", "is", null)
    .where("auth_status", "=", "ACTIVE")
    .where(sql<boolean>`users.roles && ${targetRoles}::text[]`)
    .execute();

  let inAppSavedCount = 0;

  // 2. Batch-save in-app notifications scoped by app_context (chunks of 500)
  if (params.saveToInApp !== false && users.length > 0) {
    const safeJson = toSafeJson(payloadData);
    for (let i = 0; i < users.length; i += 500) {
      const chunk = users.slice(i, i + 500);
      await db
        .insertInto("notifications")
        .values(
          chunk.map((u) => ({
            id: randomUUID(),
            user_id: u.id,
            app_context: appContext,
            title: params.title,
            message: params.body,
            type: "INFO" as NotificationType,
            data: safeJson,
            link: linkUrl,
          })),
        )
        .execute();
      inAppSavedCount += chunk.length;
    }

    try {
      const io = getIO();
      for (const u of users) {
        sendSystemNotification(
          io,
          u.id,
          "INFO",
          params.body,
          { title: params.title, ...payloadData },
          appContext,
        );
      }
    } catch {
      // Socket delivery is optional if not initialized
    }
  }

  const fcmData = stringifyDataPayload(payloadData);
  const fcmNotification = {
    title: params.title,
    body: params.body,
    ...(imageUrl ? { imageUrl } : {}),
  };

  const commonFcmOptions = {
    notification: fcmNotification,
    data: fcmData,
    android: {
      priority: "high" as const,
      notification: {
        channelId: "klinciti_high_priority",
        sound: "default",
        ...(imageUrl ? { imageUrl } : {}),
      },
    },
    apns: {
      payload: { aps: { sound: "default", mutableContent: true } },
      ...(imageUrl ? { fcmOptions: { imageUrl } } : {}),
    },
  };

  let topicMessageId: string | null = null;
  let fcmSuccessCount = 0;
  let fcmFailureCount = 0;
  let auditTarget = `broadcast:${params.audience}:${category}`;

  // 3A. Topic / Condition delivery (default — matches fcm-stream-consumer topics)
  if (useTopic) {
    try {
      if (params.audience === "ALL") {
        const condition = `'${FCM_TOPICS.CUSTOMER}' in topics || '${FCM_TOPICS.WORKER}' in topics`;
        auditTarget = condition;
        topicMessageId = await messaging.send({
          condition,
          ...commonFcmOptions,
        });
      } else {
        const topic = FCM_TOPICS[params.audience];
        auditTarget = topic;
        topicMessageId = await messaging.send({
          topic,
          ...commonFcmOptions,
        });
      }

      fcmSuccessCount = users.length;

      await db
        .insertInto("notification_logs")
        .values({
          title: params.title,
          body: params.body,
          target_type: "topic" as TargetType,
          target: auditTarget,
          status: "SUCCESS",
          message_id: topicMessageId,
          error_details: null,
        })
        .execute();
    } catch (err: unknown) {
      fcmFailureCount = users.length;
      await db
        .insertInto("notification_logs")
        .values({
          title: params.title,
          body: params.body,
          target_type: "topic" as TargetType,
          target: auditTarget,
          status: "FAILED",
          message_id: null,
          error_details: getErrorMessage(err),
        })
        .execute();
      throw err;
    }
  } else {
    // 3B. Direct Multicast fallback from app-scoped `user_fcm_tokens`
    const targetAppContexts: AppContext[] = appContext
      ? [appContext]
      : ["CUSTOMER", "WORKER"];

    const tokenRows = await db
      .selectFrom("user_fcm_tokens")
      .innerJoin("users", "users.id", "user_fcm_tokens.user_id")
      .select(["user_fcm_tokens.token"])
      .where("user_fcm_tokens.is_active", "=", true)
      .where("user_fcm_tokens.app_context", "in", targetAppContexts)
      .where("users.deleted_at", "is", null)
      .where("users.auth_status", "=", "ACTIVE")
      .execute();

    const uniqueTokens = Array.from(
      new Set(tokenRows.map((r) => r.token.trim()).filter(Boolean)),
    );

    const invalidTokens: string[] = [];

    for (let i = 0; i < uniqueTokens.length; i += 500) {
      const batch = uniqueTokens.slice(i, i + 500);
      try {
        const res = await messaging.sendEachForMulticast({
          tokens: batch,
          ...commonFcmOptions,
        });

        fcmSuccessCount += res.successCount;
        fcmFailureCount += res.failureCount;

        res.responses.forEach((r, idx) => {
          if (!r.success && r.error && INVALID_TOKEN_CODES.has(r.error.code)) {
            invalidTokens.push(batch[idx]);
          }
        });
      } catch (err: unknown) {
        fcmFailureCount += batch.length;
        console.error(
          "❌ Multicast broadcast batch failed:",
          getErrorMessage(err),
        );
      }
    }

    if (invalidTokens.length > 0) {
      await deactivateDeadTokens(invalidTokens);
    }

    await db
      .insertInto("notification_logs")
      .values({
        title: params.title,
        body: params.body,
        target_type: "token" as TargetType,
        target: auditTarget,
        status:
          fcmSuccessCount > 0 || uniqueTokens.length === 0
            ? "SUCCESS"
            : "FAILED",
        message_id: `multicast:${fcmSuccessCount}/${uniqueTokens.length}`,
        error_details:
          fcmFailureCount > 0 ? `Failed tokens: ${fcmFailureCount}` : null,
      })
      .execute();
  }

  return {
    audience: params.audience,
    target: auditTarget,
    targetUsersCount: users.length,
    inAppSavedCount,
    fcmSuccessCount,
    fcmFailureCount,
    topicMessageId,
  };
};

// ==========================================
// COMMISSION DUE & DEBT CAP HELPERS (STRICTLY WORKER APP)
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
    appContext: "WORKER",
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
    appContext: "WORKER",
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
    appContext: "WORKER",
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
