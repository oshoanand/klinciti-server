import { randomUUID } from "crypto";
import type { AndroidConfig, ApnsConfig, Aps } from "firebase-admin/messaging";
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

export type { AppContext, NotificationType };

export class PermanentFcmDispatchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PermanentFcmDispatchError";
  }
}

// ==========================================
// CONSTANTS & TYPE DEFINITIONS
// ==========================================
const PERMANENT_AUTH_CODES = new Set<string>([
  "messaging/authentication-error",
  "messaging/third-party-auth-error",
  "messaging/invalid-argument",
]);

const RESERVED_FCM_DATA_KEYS = new Set([
  "from",
  "gcm",
  "notification",
  "message_type",
  "collapse_key",
]);

export const FCM_TOPICS = {
  CUSTOMER: "klinciti_customers_topic",
  WORKER: "klinciti_workers_topic",
  ADMIN: "admin_alerts",
} as const;

export const FCM_CHANNELS = {
  URGENT: "klinciti_high_priority",
  NORMAL: "klinciti_general",
} as const;

export const FCM_DISPATCH_STREAM = "klinciti:fcm:dispatch";

const MULTICAST_CHUNK_SIZE = 100; // Safer than 500 for firebase-admin HTTP/2 stability

const INVALID_TOKEN_CODES = new Set<string>([
  "messaging/invalid-registration-token",
  "messaging/registration-token-not-registered",
  "messaging/mismatched-credential",
]);

export type NotificationUrgency = "URGENT" | "NORMAL";
export type AppContextInput =
  | AppContext
  | "ADMIN"
  | "SUPPORT"
  | "SUPER_ADMIN"
  | null
  | undefined;

export interface FcmDispatchJob {
  userIds: string[];
  appContext: AppContext | null;
  notificationId: string;
  title: string;
  body: string;
  urgency: NotificationUrgency;
  channelId: string;
  ttlSeconds: number;
  imageUrl?: string | null;
  collapseKey?: string | null;
  data: Record<string, string>;
  /** Single-user fallback metadata for app-scoped personal topic */
  fallbackMobile?: string | null;
  fallbackLegacyToken?: string | null;
  fallbackLegacyRole?: string | null;
  enqueuedAt: number;
}

export interface NotifyUserProps {
  userId: string;
  title: string;
  body: string;
  type: NotificationType;
  /** Target app ('CUSTOMER' | 'WORKER' | 'ADMINISTRATOR' | 'ADMIN'). Null delivers to all apps. */
  appContext?: AppContextInput;
  data?: Record<string, unknown>;
  saveToDb?: boolean;
  /** Optional idempotency key (e.g. `comm_due:${workerId}:2026-11-23`) */
  dedupeKey?: string;
  /** Deduplication window in seconds (default: 24 hours) */
  dedupeTtlSec?: number;
  /** URGENT = Doze high-priority + time-sensitive; NORMAL = promos/digests */
  urgency?: NotificationUrgency;
  /** Override Android notification channel if needed */
  channelId?: string;
  /** FCM message TTL in seconds (default: 3600s urgent, 86400s normal) */
  ttlSeconds?: number;
  imageUrl?: string | null;
  collapseKey?: string | null;
  /** Default true: offloads FCM HTTP calls to Redis Streams for sub-10ms route latency */
  asyncFcm?: boolean;
}

export interface NotifyUsersBulkProps {
  userIds: string[];
  title: string;
  body: string;
  type: NotificationType;
  appContext?: AppContextInput;
  data?: Record<string, unknown>;
  saveToDb?: boolean;
  urgency?: NotificationUrgency;
  channelId?: string;
  ttlSeconds?: number;
  imageUrl?: string | null;
  collapseKey?: string | null;
}

export interface NotifyAdminsProps {
  title: string;
  body: string;
  type?: NotificationType;
  data?: Record<string, unknown>;
  saveToDb?: boolean;
  includeSupport?: boolean;
  urgency?: NotificationUrgency;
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
  urgency?: NotificationUrgency;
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
 * Normalizes any app context alias ('ADMIN', 'SUPER_ADMIN', 'SUPPORT') into the
 * canonical database `AppContext` enum ('CUSTOMER' | 'WORKER' | 'ADMINISTRATOR').
 */
export function normalizeAppContext(
  raw: AppContextInput | string,
): AppContext | null {
  if (!raw) return null;
  const upper = raw.toString().trim().toUpperCase();
  if (!upper) return null;
  if (upper === "WORKER") return "WORKER";
  if (upper === "CUSTOMER") return "CUSTOMER";
  if (
    upper === "ADMINISTRATOR" ||
    upper === "ADMIN" ||
    upper === "SUPER_ADMIN" ||
    upper === "SUPPORT"
  ) {
    return "ADMINISTRATOR";
  }
  return null;
}

/**
 * Normalizes a phone number into a personal Firebase Topic.
 * When `appContext` is provided, scopes the topic strictly per app
 * (e.g. `user_9898989898_worker`) so dual-role users never receive cross-app pushes.
 */
export const getUserTopic = (
  phone: string | null,
  appContext?: AppContextInput,
): string | null => {
  if (!phone) return null;

  const digits = phone.replace(/\D/g, "");
  const normalized =
    digits.length === 11 && (digits.startsWith("7") || digits.startsWith("8"))
      ? digits.slice(1)
      : digits;

  if (normalized.length === 0) return null;

  const ctx = normalizeAppContext(appContext);
  if (ctx) {
    return `user_${normalized}_${ctx.toLowerCase()}`;
  }
  return `user_${normalized}`;
};

const stringifyDataPayload = (
  data: Record<string, unknown>,
): Record<string, string> => {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(data)) {
    if (value === undefined || value === null) continue;
    const lower = key.toLowerCase();
    if (
      RESERVED_FCM_DATA_KEYS.has(lower) ||
      lower.startsWith("google.") ||
      lower.startsWith("gcm.")
    ) {
      continue;
    }
    result[key] =
      typeof value === "string"
        ? value
        : typeof value === "bigint"
          ? value.toString()
          : JSON.stringify(value);
  }
  return result;
};

function buildPlatformFcmConfig(params: {
  urgency: NotificationUrgency;
  channelId: string;
  ttlSeconds: number;
  tag?: string | null;
  imageUrl?: string | null;
  collapseKey?: string | null;
}): { android: AndroidConfig; apns: ApnsConfig } {
  const isUrgent = params.urgency === "URGENT";
  const clampedTtlSec = Math.max(
    0,
    Math.min(Math.floor(params.ttlSeconds || 3600), 2_419_200),
  );
  const apnsExpiration = String(Math.floor(Date.now() / 1000) + clampedTtlSec);

  const cleanTag = params.tag?.trim() || undefined;
  const cleanCollapseKey = params.collapseKey?.trim() || undefined;
  const rawApnsCollapse = cleanCollapseKey ?? cleanTag;
  const apnsCollapseId =
    rawApnsCollapse && Buffer.byteLength(rawApnsCollapse, "utf8") <= 64
      ? rawApnsCollapse
      : undefined;

  const android: AndroidConfig = {
    priority: isUrgent ? "high" : "normal",
    ttl: clampedTtlSec * 1000,
    directBootOk: isUrgent,
    ...(cleanCollapseKey ? { collapseKey: cleanCollapseKey } : {}),
    notification: {
      channelId: params.channelId,
      // Omit `icon` & `color` so each app uses its own AndroidManifest default
      ...(cleanTag ? { tag: cleanTag } : {}),
      ...(isUrgent ? { sound: "default", defaultVibrateTimings: true } : {}),
      priority: isUrgent ? "max" : "default",
      visibility: "private",
      ...(params.imageUrl ? { imageUrl: params.imageUrl } : {}),
    },
  };

  const aps: Aps & { "interruption-level"?: string } = {
    ...(isUrgent ? { sound: "default", badge: 1 } : {}),
    ...(params.imageUrl ? { mutableContent: true } : {}),
    "interruption-level": isUrgent ? "time-sensitive" : "active",
  };

  const apns: ApnsConfig = {
    headers: {
      "apns-push-type": "alert",
      "apns-priority": isUrgent ? "10" : "5",
      "apns-expiration": apnsExpiration,
      ...(apnsCollapseId ? { "apns-collapse-id": apnsCollapseId } : {}),
    },
    payload: { aps },
    ...(params.imageUrl ? { fcmOptions: { imageUrl: params.imageUrl } } : {}),
  };

  return { android, apns };
}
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

export async function deactivateDeadTokens(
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

/**
 * 60-day token hygiene job (call from your daily cron alongside overdue checks).
 */
export async function pruneStaleFcmTokens(days = 60): Promise<number> {
  const cutoff = new Date(Date.now() - days * 86_400_000);
  const res = await db
    .deleteFrom("user_fcm_tokens")
    .where("updated_at", "<", cutoff)
    .executeTakeFirst();

  return Number(res.numDeletedRows ?? 0);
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
// CORE FCM DISPATCHER (CALLED BY WORKER OR DIRECT FALLBACK)
// ==========================================

export async function dispatchFcmJobNow(
  job: FcmDispatchJob,
  options: { throwOnTransientError?: boolean } = {},
): Promise<void> {
  const uniqueUserIds = Array.from(
    new Set(job.userIds.map((id) => id.trim()).filter(Boolean)),
  );
  if (uniqueUserIds.length === 0) return;

  const isSingleUser = uniqueUserIds.length === 1;
  const singleUserId = isSingleUser ? uniqueUserIds[0] : undefined;
  const target = isSingleUser
    ? job.appContext
      ? `${singleUserId}:${job.appContext}`
      : singleUserId!
    : `bulk:${uniqueUserIds.length}:${job.appContext ?? "ANY"}`;

  let currentTargetType: TargetType = "token";

  let tokenQuery = db
    .selectFrom("user_fcm_tokens")
    .select(["token"])
    .where("user_id", "in", uniqueUserIds)
    .where("is_active", "=", true);

  if (job.appContext) {
    tokenQuery = tokenQuery.where("app_context", "=", job.appContext);
  }

  const tokenRows = await tokenQuery.execute();
  const tokenSet = new Set<string>(
    tokenRows.map((r) => r.token.trim()).filter(Boolean),
  );

  if (
    isSingleUser &&
    tokenSet.size === 0 &&
    job.fallbackLegacyToken?.trim() &&
    (!job.appContext ||
      job.fallbackLegacyRole === job.appContext ||
      (job.appContext === "ADMINISTRATOR" &&
        job.fallbackLegacyRole === "SUPPORT"))
  ) {
    tokenSet.add(job.fallbackLegacyToken.trim());
  }

  const activeTokens = Array.from(tokenSet);
  const { android, apns } = buildPlatformFcmConfig({
    urgency: job.urgency,
    channelId: job.channelId,
    ttlSeconds: job.ttlSeconds,
    tag: job.notificationId,
    imageUrl: job.imageUrl,
    collapseKey: job.collapseKey,
  });

  const basePayload = {
    notification: {
      title: job.title,
      body: job.body,
      ...(job.imageUrl ? { imageUrl: job.imageUrl } : {}),
    },
    data: job.data,
    android,
    apns,
  };

  let fcmResponseId: string | null = null;
  let lastFcmError: string | null = null;
  let hasTransientError = false;
  let permanentAuthError: string | null = null;
  let successCount = 0;
  let failureCount = 0;

  // 2. Chunked multicast across all active devices for target app
  if (activeTokens.length > 0) {
    currentTargetType = "token";
    const deadTokens: string[] = [];

    for (let i = 0; i < activeTokens.length; i += MULTICAST_CHUNK_SIZE) {
      const chunk = activeTokens.slice(i, i + MULTICAST_CHUNK_SIZE);
      try {
        const multicastRes = await messaging.sendEachForMulticast({
          tokens: chunk,
          ...basePayload,
        });

        successCount += multicastRes.successCount;
        failureCount += multicastRes.failureCount;

        multicastRes.responses.forEach((resp, idx) => {
          if (resp.success && resp.messageId && !fcmResponseId) {
            fcmResponseId = resp.messageId;
          } else if (!resp.success && resp.error) {
            lastFcmError = resp.error.message;
            if (INVALID_TOKEN_CODES.has(resp.error.code)) {
              deadTokens.push(chunk[idx]);
            } else if (PERMANENT_AUTH_CODES.has(resp.error.code)) {
              permanentAuthError = resp.error.message;
            } else {
              hasTransientError = true;
            }
          }
        });
      } catch (err: unknown) {
        failureCount += chunk.length;
        lastFcmError = getErrorMessage(err);
        hasTransientError = true;
        console.error(`❌ Multicast push failed (${target}):`, lastFcmError);
      }
    }

    if (deadTokens.length > 0) {
      await deactivateDeadTokens(deadTokens, singleUserId);
    }
  }

  // 3. Single-user app-scoped topic fallback only when no tokens were valid (skip during transient FCM outages)
  if (
    isSingleUser &&
    !fcmResponseId &&
    !hasTransientError &&
    !permanentAuthError
  ) {
    const topicName = getUserTopic(job.fallbackMobile ?? null, job.appContext);
    if (topicName) {
      currentTargetType = "topic";
      try {
        fcmResponseId = await messaging.send({
          ...basePayload,
          topic: topicName,
        });
        successCount = 1;
      } catch (err: unknown) {
        lastFcmError = getErrorMessage(err);
        const code =
          typeof err === "object" && err !== null && "code" in err
            ? String((err as { code?: unknown }).code)
            : "";
        if (PERMANENT_AUTH_CODES.has(code)) {
          permanentAuthError = lastFcmError;
        } else {
          hasTransientError = true;
        }
        console.error(`❌ Topic push failed for ${topicName}:`, lastFcmError);
      }
    }
  }

  // Let FcmStreamConsumer retry transient outages or DLQ permanent auth errors
  if (options.throwOnTransientError && successCount === 0) {
    if (permanentAuthError) {
      throw new PermanentFcmDispatchError(permanentAuthError);
    }
    if (hasTransientError) {
      throw new Error(lastFcmError ?? "Transient FCM dispatch failure");
    }
  }

  // 4. Write audit log
  try {
    if (fcmResponseId || successCount > 0) {
      await db
        .insertInto("notification_logs")
        .values({
          title: job.title,
          body: job.body,
          target_type: currentTargetType,
          target,
          status: "SUCCESS",
          message_id:
            fcmResponseId ?? `multicast:${successCount}/${activeTokens.length}`,
          error_details:
            failureCount > 0 ? `Partial failures: ${failureCount}` : null,
        })
        .execute();
    } else if (lastFcmError) {
      await db
        .insertInto("notification_logs")
        .values({
          title: job.title,
          body: job.body,
          target_type: currentTargetType,
          target,
          status: "FAILED",
          message_id: null,
          error_details: lastFcmError,
        })
        .execute();
    }
  } catch (logErr: unknown) {
    console.warn(
      "⚠️ Failed to write notification_logs:",
      getErrorMessage(logErr),
    );
  }
}

async function enqueueFcmDispatch(job: FcmDispatchJob): Promise<void> {
  try {
    await redis.xadd(
      FCM_DISPATCH_STREAM,
      "MAXLEN",
      "~",
      "50000",
      "*",
      "event_type",
      "FCM_PUSH_DISPATCH",
      "payload",
      JSON.stringify(job),
    );
  } catch (err: unknown) {
    console.warn(
      "⚠️ Redis FCM queue unavailable, falling back to direct dispatch:",
      getErrorMessage(err),
    );
    await dispatchFcmJobNow(job);
  }
}

// ==========================================
// MASTER DISPATCHERS
// ==========================================

/**
 * High-speed dual-path dispatcher:
 * 1. PostgreSQL (`notifications` scoped by `app_context`)
 * 2. Socket.io immediate foreground emit (`user_${userId}_${appContext}`)
 * 3. Non-blocking Redis Stream -> `FcmStreamConsumer` -> FCM HTTP v1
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
  urgency = "URGENT",
  channelId,
  ttlSeconds,
  imageUrl = null,
  collapseKey = null,
  asyncFcm = true,
}: NotifyUserProps): Promise<boolean> => {
  const normalizedContext = normalizeAppContext(appContext);
  const resolvedChannelId =
    channelId ??
    (urgency === "URGENT" ? FCM_CHANNELS.URGENT : FCM_CHANNELS.NORMAL);
  const resolvedTtl = ttlSeconds ?? (urgency === "URGENT" ? 3600 : 86_400);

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
    urgency,
    ...(normalizedContext ? { appContext: normalizedContext } : {}),
    ...(imageUrl ? { imageUrl } : {}),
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
          app_context: normalizedContext,
          title,
          message: body,
          type,
          data: toSafeJson(enrichedData),
          link: linkUrl,
        })
        .onConflict((oc) => oc.column("id").doNothing())
        .execute();
    }

    // 3. Emit Real-Time Socket Event strictly to the target app room (~2ms)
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
        normalizedContext,
      );
    } catch (socketError: unknown) {
      console.warn(
        "⚠️ Socket.io notification skipped:",
        getErrorMessage(socketError),
      );
    }

    // 4. Enqueue (or directly execute) FCM HTTP v1 delivery
    const fcmJob: FcmDispatchJob = {
      userIds: [userId],
      appContext: normalizedContext,
      notificationId,
      title,
      body,
      urgency,
      channelId: resolvedChannelId,
      ttlSeconds: resolvedTtl,
      imageUrl,
      collapseKey,
      data: stringifyDataPayload({
        url: linkUrl ?? "/",
        ...enrichedData,
      }),
      fallbackMobile: user.mobile,
      fallbackLegacyToken: user.fcm_token,
      fallbackLegacyRole: user.role,
      enqueuedAt: Date.now(),
    };

    if (asyncFcm) {
      await enqueueFcmDispatch(fcmJob);
    } else {
      await dispatchFcmJobNow(fcmJob);
    }

    return true;
  } catch (error: unknown) {
    console.error("❌ Notification Dispatcher Error:", getErrorMessage(error));
    return false;
  }
};

/**
 * Bulk notification for SLA job broadcasts or targeted multi-user alerts
 * without N+1 DB writes or blocking HTTP responses.
 */
export const notifyUsersBulk = async ({
  userIds,
  title,
  body,
  type,
  appContext = null,
  data = {},
  saveToDb = true,
  urgency = "URGENT",
  channelId,
  ttlSeconds,
  imageUrl = null,
  collapseKey = null,
}: NotifyUsersBulkProps): Promise<number> => {
  const uniqueIds = Array.from(
    new Set(userIds.map((id) => id.trim()).filter(Boolean)),
  );
  if (uniqueIds.length === 0) return 0;

  const normalizedContext = normalizeAppContext(appContext);
  const resolvedChannelId =
    channelId ??
    (urgency === "URGENT" ? FCM_CHANNELS.URGENT : FCM_CHANNELS.NORMAL);
  const resolvedTtl = ttlSeconds ?? (urgency === "URGENT" ? 1800 : 86_400);
  const batchNotificationId =
    typeof data.notificationId === "string" && data.notificationId.length > 0
      ? data.notificationId
      : randomUUID();

  const enrichedData: Record<string, unknown> = {
    ...data,
    type,
    notificationId: batchNotificationId,
    urgency,
    ...(normalizedContext ? { appContext: normalizedContext } : {}),
    ...(imageUrl ? { imageUrl } : {}),
  };

  const linkUrl =
    typeof enrichedData.url === "string" ? enrichedData.url : null;

  if (saveToDb) {
    const safeJson = toSafeJson(enrichedData);
    for (let i = 0; i < uniqueIds.length; i += 500) {
      const chunk = uniqueIds.slice(i, i + 500);
      await db
        .insertInto("notifications")
        .values(
          chunk.map((uid) => ({
            id: randomUUID(),
            user_id: uid,
            app_context: normalizedContext,
            title,
            message: body,
            type,
            data: safeJson,
            link: linkUrl,
          })),
        )
        .execute();
    }
  }

  // Immediate foreground Socket.io fan-out
  try {
    const io = getIO();
    for (const uid of uniqueIds) {
      sendSystemNotification(
        io,
        uid,
        type,
        body,
        {
          id: batchNotificationId,
          notificationId: batchNotificationId,
          title,
          ...enrichedData,
        },
        normalizedContext,
      );
    }
  } catch {
    // Socket optional if running outside API process
  }

  await enqueueFcmDispatch({
    userIds: uniqueIds,
    appContext: normalizedContext,
    notificationId: batchNotificationId,
    title,
    body,
    urgency,
    channelId: resolvedChannelId,
    ttlSeconds: resolvedTtl,
    imageUrl,
    collapseKey,
    data: stringifyDataPayload({
      url: linkUrl ?? "/",
      ...enrichedData,
    }),
    enqueuedAt: Date.now(),
  });

  return uniqueIds.length;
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
  urgency = "URGENT",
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
          urgency,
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
  const urgency: NotificationUrgency =
    params.urgency ?? (category === "ANNOUNCEMENT" ? "URGENT" : "NORMAL");
  const channelId =
    urgency === "URGENT" ? FCM_CHANNELS.URGENT : FCM_CHANNELS.NORMAL;
  const linkUrl = params.deepLink?.trim() || "/";
  const imageUrl = params.imageUrl?.trim() || undefined;
  const appContext = audienceToAppContext(params.audience);
  const broadcastId = randomUUID();

  const payloadData: Record<string, unknown> = {
    notificationId: broadcastId,
    type: "INFO",
    category,
    urgency,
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
          { id: broadcastId, title: params.title, ...payloadData },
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

  const { android, apns } = buildPlatformFcmConfig({
    urgency,
    channelId,
    ttlSeconds: urgency === "URGENT" ? 3600 : 86_400,
    tag: broadcastId,
    imageUrl,
  });

  const commonFcmOptions = {
    notification: fcmNotification,
    data: fcmData,
    android,
    apns,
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
    // 3B. Direct Multicast fallback from app-scoped `user_fcm_tokens` (100-token chunks)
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

    for (let i = 0; i < uniqueTokens.length; i += MULTICAST_CHUNK_SIZE) {
      const batch = uniqueTokens.slice(i, i + MULTICAST_CHUNK_SIZE);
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
    urgency: "URGENT",
    dedupeKey: params.dedupeKey,
    dedupeTtlSec: params.dedupeTtlSec ?? 86_400,
    collapseKey: `worker_commission_${params.workerId}`,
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
    urgency: "URGENT",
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
    urgency: "URGENT",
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
    urgency: "URGENT",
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
