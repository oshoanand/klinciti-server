import os from "os";
import { z } from "zod";
import type { Redis } from "ioredis";
import type { MessagingTopicManagementResponse } from "firebase-admin/messaging";
import { db } from "../db/index.js";
import type { AppContext } from "../db/types.js";
import { messaging } from "../libs/firebase.js";
import { redis } from "../libs/redis.js";
import { FCM_TOPICS, getUserTopic } from "../services/notification.js";

// ============================================================================
// 1. CONFIGURATION & TOPIC MAP
// ============================================================================
const STREAM_KEY = "system_events";
const DLQ_STREAM_KEY = "system_events:dlq";
const CONSUMER_GROUP = "klinciti_fcm_topic_group";
const CONSUMER_NAME = `fcm-worker-${os.hostname()}-${process.pid}`;

const BLOCK_MS = 5000;
const BATCH_SIZE = 20;
const CLAIM_IDLE_MS = 60_000; // Reclaim messages stuck longer than 60s
const MAX_DELIVERY_ATTEMPTS = 5;

const ALL_APP_CONTEXTS: readonly AppContext[] = [
  "CUSTOMER",
  "WORKER",
  "ADMINISTRATOR",
];

const ALL_ROLE_TOPICS: readonly string[] = [
  FCM_TOPICS.CUSTOMER,
  FCM_TOPICS.WORKER,
  FCM_TOPICS.ADMIN,
];

function resolveAppContext(raw: {
  appContext?: string | null;
  role?: string | null;
}): AppContext {
  const candidate = (raw.appContext ?? raw.role ?? "CUSTOMER")
    .trim()
    .toUpperCase();
  if (candidate === "WORKER") return "WORKER";
  if (candidate === "ADMINISTRATOR" || candidate === "SUPPORT") {
    return "ADMINISTRATOR";
  }
  return "CUSTOMER";
}

function getRoleTopic(appContext: AppContext): string {
  switch (appContext) {
    case "WORKER":
      return FCM_TOPICS.WORKER;
    case "ADMINISTRATOR":
      return FCM_TOPICS.ADMIN;
    default:
      return FCM_TOPICS.CUSTOMER;
  }
}

// ============================================================================
// 2. ZOD PAYLOAD SCHEMAS & ERRORS
// ============================================================================
const FcmRegisteredPayloadSchema = z.object({
  userId: z.string().trim().min(1),
  token: z.string().trim().min(10).max(512),
  mobile: z.string().nullable().optional(),
  appContext: z.string().nullable().optional(),
  role: z.string().default("CUSTOMER"),
  deviceType: z.enum(["ANDROID", "IOS", "WEB"]).optional(),
  platform: z.enum(["android", "ios", "web"]).optional(),
  registeredAt: z.string().optional(),
});

const FcmUnregisteredPayloadSchema = z.object({
  userId: z.string().trim().min(1),
  token: z.string().trim().min(10).max(512),
  mobile: z.string().nullable().optional(),
  appContext: z.string().nullable().optional(),
  role: z.string().default("CUSTOMER"),
  removedAt: z.string().optional(),
});

class PermanentFcmError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PermanentFcmError";
  }
}

type StreamEntry = [id: string, fields: string[]];
type StreamReadResult = Array<[streamKey: string, entries: StreamEntry[]]>;

// ============================================================================
// 3. HELPERS
// ============================================================================
function parseStreamFields(fields: string[]): Record<string, string> {
  const result: Record<string, string> = {};
  for (let i = 0; i < fields.length - 1; i += 2) {
    result[fields[i]] = fields[i + 1];
  }
  return result;
}

function getErrorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isPermanentTokenError(
  response: MessagingTopicManagementResponse,
): boolean {
  return response.errors.some((entry) => {
    const code = entry.error.code;
    return (
      code === "messaging/invalid-registration-token" ||
      code === "messaging/registration-token-not-registered" ||
      code === "messaging/mismatched-credential"
    );
  });
}

function isPermanentPermissionOrAuthError(
  response: MessagingTopicManagementResponse,
): boolean {
  return response.errors.some((entry) => {
    const code = entry.error.code ?? "";
    const msg = entry.error.message ?? "";
    return (
      code === "messaging/authentication-error" ||
      code === "messaging/third-party-auth-error" ||
      msg.includes("Permission 'cloudmessaging.") ||
      msg.includes("PERMISSION_DENIED")
    );
  });
}

async function clearDeadToken(userId: string, token: string): Promise<void> {
  const now = new Date();
  await Promise.allSettled([
    db
      .updateTable("user_fcm_tokens")
      .set({ is_active: false, updated_at: now })
      .where("user_id", "=", userId)
      .where("token", "=", token)
      .execute(),
    db
      .updateTable("users")
      .set({ fcm_token: null, updated_at: now })
      .where("id", "=", userId)
      .where("fcm_token", "=", token)
      .execute(),
  ]);
}

async function safeTopicOp(
  action: "subscribe" | "unsubscribe",
  token: string,
  topic: string,
  userId: string,
  options: { bestEffort?: boolean } = {},
): Promise<{ deadToken: boolean }> {
  const res =
    action === "subscribe"
      ? await messaging.subscribeToTopic(token, topic)
      : await messaging.unsubscribeFromTopic(token, topic);

  if (res.failureCount === 0) {
    return { deadToken: false };
  }

  if (isPermanentTokenError(res)) {
    await clearDeadToken(userId, token);
    return { deadToken: true };
  }

  const details = res.errors.map((e) => e.error.message).join("; ");

  if (options.bestEffort) {
    console.warn(
      `⚠️ Non-fatal FCM ${action} warning for topic ${topic}: ${details}`,
    );
    return { deadToken: false };
  }

  if (isPermanentPermissionOrAuthError(res)) {
    throw new PermanentFcmError(
      `FCM ${action} permission/auth error for topic ${topic}: ${details}`,
    );
  }

  throw new Error(`FCM ${action} failed for topic ${topic}: ${details}`);
}

// ============================================================================
// 4. EVENT HANDLERS (APP-CONTEXT SCOPED)
// ============================================================================
async function handleFcmRegistered(rawPayload: unknown): Promise<void> {
  const data = FcmRegisteredPayloadSchema.parse(rawPayload);
  const appContext = resolveAppContext(data);
  const activeRoleTopic = getRoleTopic(appContext);
  const appScopedUserTopic = getUserTopic(data.mobile ?? null, appContext);

  // 1. Subscribe to this app's role broadcast topic
  const roleRes = await safeTopicOp(
    "subscribe",
    data.token,
    activeRoleTopic,
    data.userId,
  );
  if (roleRes.deadToken) return;

  // 2. Subscribe to this app's personal fallback topic (e.g. user_9991234567_worker)
  if (appScopedUserTopic) {
    const userRes = await safeTopicOp(
      "subscribe",
      data.token,
      appScopedUserTopic,
      data.userId,
    );
    if (userRes.deadToken) return;
  }

  // 3. Best-effort cleanup of OTHER app topics and legacy unscoped personal topic
  const staleTopics = new Set<string>(
    ALL_ROLE_TOPICS.filter((t) => t !== activeRoleTopic),
  );

  if (data.mobile) {
    const legacyTopic = getUserTopic(data.mobile, null);
    if (legacyTopic) staleTopics.add(legacyTopic);

    for (const ctx of ALL_APP_CONTEXTS) {
      if (ctx === appContext) continue;
      const otherPersonal = getUserTopic(data.mobile, ctx);
      if (otherPersonal) staleTopics.add(otherPersonal);
    }
  }

  for (const staleTopic of staleTopics) {
    const { deadToken } = await safeTopicOp(
      "unsubscribe",
      data.token,
      staleTopic,
      data.userId,
      { bestEffort: true },
    );
    if (deadToken) return;
  }
}

async function handleFcmUnregistered(rawPayload: unknown): Promise<void> {
  const data = FcmUnregisteredPayloadSchema.parse(rawPayload);
  const appContext = resolveAppContext(data);

  const topicsToRemove = new Set<string>(ALL_ROLE_TOPICS);

  if (data.mobile) {
    const scopedTopic = getUserTopic(data.mobile, appContext);
    const legacyTopic = getUserTopic(data.mobile, null);
    if (scopedTopic) topicsToRemove.add(scopedTopic);
    if (legacyTopic) topicsToRemove.add(legacyTopic);
  }

  for (const topic of topicsToRemove) {
    const { deadToken } = await safeTopicOp(
      "unsubscribe",
      data.token,
      topic,
      data.userId,
      { bestEffort: true },
    );
    if (deadToken) return;
  }
}

// ============================================================================
// 5. CONSUMER LIFECYCLE CLASS
// ============================================================================
export class FcmStreamConsumer {
  private streamClient: Redis | null = null;
  private isRunning = false;
  private loopPromise: Promise<void> | null = null;
  private lastClaimAt = 0;

  async start(): Promise<void> {
    if (this.isRunning) return;

    this.streamClient = redis.duplicate({
      maxRetriesPerRequest: null,
      enableReadyCheck: true,
    });

    await this.ensureConsumerGroup();
    this.isRunning = true;
    this.loopPromise = this.runLoop();

    console.log(
      `🚀 FCM Stream Consumer started (${CONSUMER_GROUP} / ${CONSUMER_NAME})`,
    );
  }

  async stop(): Promise<void> {
    if (!this.isRunning) return;
    this.isRunning = false;

    if (this.loopPromise) {
      await this.loopPromise.catch(() => {});
      this.loopPromise = null;
    }

    if (this.streamClient) {
      await this.streamClient.quit().catch(() => {
        this.streamClient?.disconnect();
      });
      this.streamClient = null;
    }

    console.log("🛑 FCM Stream Consumer stopped gracefully");
  }

  private async ensureConsumerGroup(): Promise<void> {
    if (!this.streamClient) return;
    try {
      await this.streamClient.xgroup(
        "CREATE",
        STREAM_KEY,
        CONSUMER_GROUP,
        "0",
        "MKSTREAM",
      );
    } catch (err: unknown) {
      const msg = getErrorMessage(err);
      if (!msg.includes("BUSYGROUP")) {
        throw err;
      }
    }
  }

  private async runLoop(): Promise<void> {
    await this.reclaimStuckPending();

    while (this.isRunning && this.streamClient) {
      try {
        if (Date.now() - this.lastClaimAt >= CLAIM_IDLE_MS) {
          await this.reclaimStuckPending();
        }

        const rawResponse = await this.streamClient.xreadgroup(
          "GROUP",
          CONSUMER_GROUP,
          CONSUMER_NAME,
          "COUNT",
          BATCH_SIZE,
          "BLOCK",
          BLOCK_MS,
          "STREAMS",
          STREAM_KEY,
          ">",
        );

        const streams = rawResponse as StreamReadResult | null;
        if (!streams || streams.length === 0) continue;

        for (const [, entries] of streams) {
          for (const entry of entries) {
            if (!this.isRunning) break;
            await this.processEntry(entry);
          }
        }
      } catch (err: unknown) {
        if (!this.isRunning) break;
        console.error(
          "❌ FCM Stream Consumer loop error:",
          getErrorMessage(err),
        );
        await new Promise((resolve) => setTimeout(resolve, 2000));
      }
    }
  }

  private async reclaimStuckPending(): Promise<void> {
    if (!this.streamClient) return;
    this.lastClaimAt = Date.now();

    try {
      let startId = "0-0";
      while (this.isRunning) {
        const res = (await this.streamClient.call(
          "XAUTOCLAIM",
          STREAM_KEY,
          CONSUMER_GROUP,
          CONSUMER_NAME,
          String(CLAIM_IDLE_MS),
          startId,
          "COUNT",
          String(BATCH_SIZE),
        )) as [string, StreamEntry[], string[]];

        const [nextCursor, claimedEntries] = res;
        for (const entry of claimedEntries) {
          if (!this.isRunning) break;
          await this.processEntry(entry);
        }

        if (nextCursor === "0-0" || claimedEntries.length === 0) {
          break;
        }
        startId = nextCursor;
      }
    } catch (err: unknown) {
      console.warn("⚠️ XAUTOCLAIM skipped or failed:", getErrorMessage(err));
    }
  }

  private async getDeliveryCount(entryId: string): Promise<number> {
    if (!this.streamClient) return 1;
    try {
      const pending = (await this.streamClient.xpending(
        STREAM_KEY,
        CONSUMER_GROUP,
        entryId,
        entryId,
        1,
      )) as Array<[string, string, number, number]>;

      return pending[0]?.[3] ?? 1;
    } catch {
      return 1;
    }
  }

  private async sendToDlq(
    entryId: string,
    fields: Record<string, string>,
    reason: string,
  ): Promise<void> {
    if (!this.streamClient) return;

    await this.streamClient.xadd(
      DLQ_STREAM_KEY,
      "MAXLEN",
      "~",
      "5000",
      "*",
      "original_id",
      entryId,
      "event_type",
      fields.event_type ?? "UNKNOWN",
      "payload",
      fields.payload ?? "",
      "error",
      reason,
      "failed_at",
      new Date().toISOString(),
    );

    await this.streamClient.xack(STREAM_KEY, CONSUMER_GROUP, entryId);
  }

  private async processEntry([entryId, rawFields]: StreamEntry): Promise<void> {
    if (!this.streamClient) return;
    const fields = parseStreamFields(rawFields);
    const eventType = fields.event_type;

    if (
      eventType !== "FCM_TOKEN_REGISTERED" &&
      eventType !== "FCM_TOKEN_UNREGISTERED"
    ) {
      await this.streamClient.xack(STREAM_KEY, CONSUMER_GROUP, entryId);
      return;
    }

    let parsedPayload: unknown;
    try {
      parsedPayload = JSON.parse(fields.payload ?? "{}");
    } catch {
      await this.sendToDlq(entryId, fields, "Malformed JSON payload");
      return;
    }

    try {
      if (eventType === "FCM_TOKEN_REGISTERED") {
        await handleFcmRegistered(parsedPayload);
      } else {
        await handleFcmUnregistered(parsedPayload);
      }

      await this.streamClient.xack(STREAM_KEY, CONSUMER_GROUP, entryId);
    } catch (err: unknown) {
      const reason = getErrorMessage(err);

      if (err instanceof z.ZodError) {
        await this.sendToDlq(
          entryId,
          fields,
          `Validation error: ${err.issues.map((i) => i.message).join(", ")}`,
        );
        return;
      }

      if (err instanceof PermanentFcmError) {
        console.error(
          `🚫 Permanent FCM config/IAM error for ${eventType} (${entryId}): ${reason}`,
        );
        await this.sendToDlq(entryId, fields, reason);
        return;
      }

      const attempts = await this.getDeliveryCount(entryId);
      if (attempts >= MAX_DELIVERY_ATTEMPTS) {
        console.error(
          `☠️ Moving ${eventType} (${entryId}) to DLQ after ${attempts} attempts: ${reason}`,
        );
        await this.sendToDlq(entryId, fields, reason);
      } else {
        console.warn(
          `⚠️ Transient failure for ${eventType} (${entryId}, attempt ${attempts}/${MAX_DELIVERY_ATTEMPTS}): ${reason}`,
        );
      }
    }
  }
}

export const fcmStreamConsumer = new FcmStreamConsumer();
