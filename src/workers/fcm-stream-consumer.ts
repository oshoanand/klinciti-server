import os from "os";
import { z } from "zod";
import type { Redis } from "ioredis";
import type { MessagingTopicManagementResponse } from "firebase-admin/messaging";
import { db } from "../db/index.js";
import type { AppContext } from "../db/types.js";
import { messaging } from "../libs/firebase.js";
import { redis } from "../libs/redis.js";
import {
  FCM_CHANNELS,
  FCM_DISPATCH_STREAM,
  FCM_TOPICS,
  dispatchFcmJobNow,
  getUserTopic,
  normalizeAppContext,
  PermanentFcmDispatchError,
  type FcmDispatchJob,
} from "../services/notification.js";

// ============================================================================
// 1. CONFIGURATION & TOPIC MAP
// ============================================================================
const TOPIC_STREAM_KEY = "system_events";
const TOPIC_DLQ_STREAM_KEY = "system_events:dlq";
const TOPIC_CONSUMER_GROUP = "klinciti_fcm_topic_group";

const DISPATCH_STREAM_KEY = FCM_DISPATCH_STREAM;
const DISPATCH_DLQ_STREAM_KEY = `${FCM_DISPATCH_STREAM}:dlq`;
const DISPATCH_CONSUMER_GROUP = "klinciti_fcm_dispatch_group";

const CONSUMER_NAME = `fcm-worker-${os.hostname()}-${process.pid}`;

const TOPIC_BLOCK_MS = 5000;
const DISPATCH_BLOCK_MS = 2000; // Low-latency wakeup for push delivery
const TOPIC_BATCH_SIZE = 20;
const DISPATCH_BATCH_SIZE = 25;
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
  return (
    normalizeAppContext(raw.appContext) ??
    normalizeAppContext(raw.role) ??
    "CUSTOMER"
  );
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

const FcmDispatchPayloadSchema = z.object({
  userIds: z.array(z.string().trim().min(1)).min(1),
  appContext: z.string().nullable().optional(),
  notificationId: z.string().trim().min(1),
  title: z.string().min(1),
  body: z.string(),
  urgency: z.enum(["URGENT", "NORMAL"]).default("URGENT"),
  channelId: z.string().trim().min(1).default(FCM_CHANNELS.URGENT),
  ttlSeconds: z.number().int().min(0).max(2_419_200).default(3600),
  imageUrl: z.string().nullable().optional(),
  collapseKey: z.string().nullable().optional(),
  data: z.record(z.string(), z.string()).default({}),
  fallbackMobile: z.string().nullable().optional(),
  fallbackLegacyToken: z.string().nullable().optional(),
  fallbackLegacyRole: z.string().nullable().optional(),
  enqueuedAt: z.number().default(() => Date.now()),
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

function isNoGroupError(err: unknown): boolean {
  return getErrorMessage(err).includes("NOGROUP");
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
// 4. EVENT HANDLERS (APP-CONTEXT SCOPED & CONCURRENT)
// ============================================================================
async function handleFcmRegistered(rawPayload: unknown): Promise<void> {
  const data = FcmRegisteredPayloadSchema.parse(rawPayload);
  const appContext = resolveAppContext(data);
  const activeRoleTopic = getRoleTopic(appContext);
  const appScopedUserTopic = getUserTopic(data.mobile ?? null, appContext);

  const primaryOps: Array<Promise<{ deadToken: boolean }>> = [
    safeTopicOp("subscribe", data.token, activeRoleTopic, data.userId),
  ];
  if (appScopedUserTopic) {
    primaryOps.push(
      safeTopicOp("subscribe", data.token, appScopedUserTopic, data.userId),
    );
  }

  const primaryResults = await Promise.all(primaryOps);
  if (primaryResults.some((r) => r.deadToken)) return;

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

  await Promise.allSettled(
    Array.from(staleTopics).map((staleTopic) =>
      safeTopicOp("unsubscribe", data.token, staleTopic, data.userId, {
        bestEffort: true,
      }),
    ),
  );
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

  await Promise.allSettled(
    Array.from(topicsToRemove).map((topic) =>
      safeTopicOp("unsubscribe", data.token, topic, data.userId, {
        bestEffort: true,
      }),
    ),
  );
}

async function handleFcmDispatch(rawPayload: unknown): Promise<void> {
  const parsed = FcmDispatchPayloadSchema.parse(rawPayload);
  const job: FcmDispatchJob = {
    ...parsed,
    appContext: normalizeAppContext(parsed.appContext),
  };

  await dispatchFcmJobNow(job, { throwOnTransientError: true });
}

// ============================================================================
// 5. DUAL-STREAM CONSUMER LIFECYCLE CLASS (SELF-HEALING ON NOGROUP)
// ============================================================================
export class FcmStreamConsumer {
  private topicClient: Redis | null = null;
  private dispatchClient: Redis | null = null;
  private isRunning = false;
  private topicLoopPromise: Promise<void> | null = null;
  private dispatchLoopPromise: Promise<void> | null = null;
  private lastTopicClaimAt = 0;
  private lastDispatchClaimAt = 0;

  async start(): Promise<void> {
    if (this.isRunning) return;

    this.topicClient = redis.duplicate({
      maxRetriesPerRequest: null,
      enableReadyCheck: true,
    });
    this.dispatchClient = redis.duplicate({
      maxRetriesPerRequest: null,
      enableReadyCheck: true,
    });

    await Promise.all([
      this.ensureConsumerGroup(
        this.topicClient,
        TOPIC_STREAM_KEY,
        TOPIC_CONSUMER_GROUP,
      ),
      this.ensureConsumerGroup(
        this.dispatchClient,
        DISPATCH_STREAM_KEY,
        DISPATCH_CONSUMER_GROUP,
      ),
    ]);

    this.isRunning = true;
    this.topicLoopPromise = this.runTopicLoop();
    this.dispatchLoopPromise = this.runDispatchLoop();

    console.log(
      `🚀 FCM Stream Consumer started (${CONSUMER_NAME}) -> [${TOPIC_STREAM_KEY}, ${DISPATCH_STREAM_KEY}]`,
    );
  }

  async stop(): Promise<void> {
    if (!this.isRunning) return;
    this.isRunning = false;

    await Promise.allSettled([
      this.topicLoopPromise ?? Promise.resolve(),
      this.dispatchLoopPromise ?? Promise.resolve(),
    ]);
    this.topicLoopPromise = null;
    this.dispatchLoopPromise = null;

    await Promise.allSettled([
      this.topicClient?.quit().catch(() => this.topicClient?.disconnect()) ??
        Promise.resolve(),
      this.dispatchClient
        ?.quit()
        .catch(() => this.dispatchClient?.disconnect()) ?? Promise.resolve(),
    ]);
    this.topicClient = null;
    this.dispatchClient = null;

    console.log("🛑 FCM Stream Consumer stopped gracefully");
  }

  private async ensureConsumerGroup(
    client: Redis,
    streamKey: string,
    group: string,
  ): Promise<void> {
    try {
      await client.xgroup("CREATE", streamKey, group, "0", "MKSTREAM");
    } catch (err: unknown) {
      const msg = getErrorMessage(err);
      if (!msg.includes("BUSYGROUP")) {
        throw err;
      }
    }
  }

  // --------------------------------------------------------------------------
  // LOOP A: TOPIC SUBSCRIPTION MANAGEMENT (`system_events`)
  // --------------------------------------------------------------------------
  private async runTopicLoop(): Promise<void> {
    await this.reclaimStuckPending({
      client: this.topicClient,
      streamKey: TOPIC_STREAM_KEY,
      group: TOPIC_CONSUMER_GROUP,
      batchSize: TOPIC_BATCH_SIZE,
      processor: (entry) => this.processTopicEntry(entry),
      sequential: true,
    });
    this.lastTopicClaimAt = Date.now();

    while (this.isRunning && this.topicClient) {
      try {
        if (Date.now() - this.lastTopicClaimAt >= CLAIM_IDLE_MS) {
          await this.reclaimStuckPending({
            client: this.topicClient,
            streamKey: TOPIC_STREAM_KEY,
            group: TOPIC_CONSUMER_GROUP,
            batchSize: TOPIC_BATCH_SIZE,
            processor: (entry) => this.processTopicEntry(entry),
            sequential: true,
          });
          this.lastTopicClaimAt = Date.now();
        }

        const rawResponse = await this.topicClient.xreadgroup(
          "GROUP",
          TOPIC_CONSUMER_GROUP,
          CONSUMER_NAME,
          "COUNT",
          TOPIC_BATCH_SIZE,
          "BLOCK",
          TOPIC_BLOCK_MS,
          "STREAMS",
          TOPIC_STREAM_KEY,
          ">",
        );

        const streams = rawResponse as StreamReadResult | null;
        if (!streams || streams.length === 0) continue;

        for (const [, entries] of streams) {
          for (const entry of entries) {
            if (!this.isRunning) break;
            await this.processTopicEntry(entry);
          }
        }
      } catch (err: unknown) {
        if (!this.isRunning) break;
        if (isNoGroupError(err) && this.topicClient) {
          console.warn(
            `⚠️ Stream/group missing (${TOPIC_STREAM_KEY} / ${TOPIC_CONSUMER_GROUP}) — recreating...`,
          );
          try {
            await this.ensureConsumerGroup(
              this.topicClient,
              TOPIC_STREAM_KEY,
              TOPIC_CONSUMER_GROUP,
            );
          } catch (recreateErr: unknown) {
            console.error(
              "❌ Failed to recreate FCM topic group:",
              getErrorMessage(recreateErr),
            );
            await new Promise((resolve) => setTimeout(resolve, 2000));
          }
          continue;
        }
        console.error(
          "❌ FCM Topic Consumer loop error:",
          getErrorMessage(err),
        );
        await new Promise((resolve) => setTimeout(resolve, 2000));
      }
    }
  }

  // --------------------------------------------------------------------------
  // LOOP B: LOW-LATENCY PUSH DELIVERY (`klinciti:fcm:dispatch`)
  // --------------------------------------------------------------------------
  private async runDispatchLoop(): Promise<void> {
    await this.reclaimStuckPending({
      client: this.dispatchClient,
      streamKey: DISPATCH_STREAM_KEY,
      group: DISPATCH_CONSUMER_GROUP,
      batchSize: DISPATCH_BATCH_SIZE,
      processor: (entry) => this.processDispatchEntry(entry),
    });
    this.lastDispatchClaimAt = Date.now();

    while (this.isRunning && this.dispatchClient) {
      try {
        if (Date.now() - this.lastDispatchClaimAt >= CLAIM_IDLE_MS) {
          await this.reclaimStuckPending({
            client: this.dispatchClient,
            streamKey: DISPATCH_STREAM_KEY,
            group: DISPATCH_CONSUMER_GROUP,
            batchSize: DISPATCH_BATCH_SIZE,
            processor: (entry) => this.processDispatchEntry(entry),
          });
          this.lastDispatchClaimAt = Date.now();
        }

        const rawResponse = await this.dispatchClient.xreadgroup(
          "GROUP",
          DISPATCH_CONSUMER_GROUP,
          CONSUMER_NAME,
          "COUNT",
          DISPATCH_BATCH_SIZE,
          "BLOCK",
          DISPATCH_BLOCK_MS,
          "STREAMS",
          DISPATCH_STREAM_KEY,
          ">",
        );

        const streams = rawResponse as StreamReadResult | null;
        if (!streams || streams.length === 0) continue;

        for (const [, entries] of streams) {
          if (!this.isRunning) break;
          await Promise.allSettled(
            entries.map((entry) => this.processDispatchEntry(entry)),
          );
        }
      } catch (err: unknown) {
        if (!this.isRunning) break;
        if (isNoGroupError(err) && this.dispatchClient) {
          console.warn(
            `⚠️ Stream/group missing (${DISPATCH_STREAM_KEY} / ${DISPATCH_CONSUMER_GROUP}) — recreating...`,
          );
          try {
            await this.ensureConsumerGroup(
              this.dispatchClient,
              DISPATCH_STREAM_KEY,
              DISPATCH_CONSUMER_GROUP,
            );
          } catch (recreateErr: unknown) {
            console.error(
              "❌ Failed to recreate FCM dispatch group:",
              getErrorMessage(recreateErr),
            );
            await new Promise((resolve) => setTimeout(resolve, 1000));
          }
          continue;
        }
        console.error(
          "❌ FCM Dispatch Consumer loop error:",
          getErrorMessage(err),
        );
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
    }
  }

  // --------------------------------------------------------------------------
  // SHARED RECOVERY, DLQ & ENTRY PROCESSORS
  // --------------------------------------------------------------------------
  private async reclaimStuckPending(params: {
    client: Redis | null;
    streamKey: string;
    group: string;
    batchSize: number;
    processor: (entry: StreamEntry) => Promise<void>;
    sequential?: boolean;
  }): Promise<void> {
    const { client, streamKey, group, batchSize, processor } = params;
    if (!client) return;

    try {
      let startId = "0-0";
      while (this.isRunning) {
        const res = (await client.call(
          "XAUTOCLAIM",
          streamKey,
          group,
          CONSUMER_NAME,
          String(CLAIM_IDLE_MS),
          startId,
          "COUNT",
          String(batchSize),
        )) as [string, StreamEntry[], string[]];

        const [nextCursor, claimedEntries] = res;

        if (claimedEntries.length > 0) {
          if (params.sequential) {
            for (const entry of claimedEntries) {
              if (!this.isRunning) break;
              await processor(entry);
            }
          } else {
            await Promise.allSettled(claimedEntries.map((e) => processor(e)));
          }
        }

        if (nextCursor === "0-0" || claimedEntries.length === 0) {
          break;
        }
        startId = nextCursor;
      }
    } catch (err: unknown) {
      if (isNoGroupError(err)) {
        try {
          await this.ensureConsumerGroup(client, streamKey, group);
        } catch (recreateErr: unknown) {
          console.warn(
            `⚠️ Failed to recreate group during XAUTOCLAIM (${streamKey}):`,
            getErrorMessage(recreateErr),
          );
        }
        return;
      }
      console.warn(
        `⚠️ XAUTOCLAIM skipped on ${streamKey}:`,
        getErrorMessage(err),
      );
    }
  }

  private async safeAck(
    client: Redis,
    streamKey: string,
    group: string,
    entryId: string,
  ): Promise<void> {
    try {
      await client.xack(streamKey, group, entryId);
    } catch (err: unknown) {
      if (isNoGroupError(err)) {
        await this.ensureConsumerGroup(client, streamKey, group).catch(
          () => {},
        );
        return;
      }
      throw err;
    }
  }

  private async getDeliveryCount(
    client: Redis,
    streamKey: string,
    group: string,
    entryId: string,
  ): Promise<number> {
    try {
      const pending = (await client.xpending(
        streamKey,
        group,
        entryId,
        entryId,
        1,
      )) as Array<[string, string, number, number]>;
      return pending[0]?.[3] ?? 1;
    } catch {
      return 1;
    }
  }

  private async sendToDlq(params: {
    client: Redis;
    streamKey: string;
    dlqKey: string;
    group: string;
    entryId: string;
    fields: Record<string, string>;
    reason: string;
  }): Promise<void> {
    const { client, streamKey, dlqKey, group, entryId, fields, reason } =
      params;

    await client.xadd(
      dlqKey,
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

    await this.safeAck(client, streamKey, group, entryId);
  }

  private async processTopicEntry([
    entryId,
    rawFields,
  ]: StreamEntry): Promise<void> {
    const client = this.topicClient;
    if (!client) return;

    const fields = parseStreamFields(rawFields);
    const eventType = fields.event_type;

    if (
      eventType !== "FCM_TOKEN_REGISTERED" &&
      eventType !== "FCM_TOKEN_UNREGISTERED"
    ) {
      await this.safeAck(
        client,
        TOPIC_STREAM_KEY,
        TOPIC_CONSUMER_GROUP,
        entryId,
      );
      return;
    }

    let parsedPayload: unknown;
    try {
      parsedPayload = JSON.parse(fields.payload ?? "{}");
    } catch {
      await this.sendToDlq({
        client,
        streamKey: TOPIC_STREAM_KEY,
        dlqKey: TOPIC_DLQ_STREAM_KEY,
        group: TOPIC_CONSUMER_GROUP,
        entryId,
        fields,
        reason: "Malformed JSON payload",
      });
      return;
    }

    try {
      if (eventType === "FCM_TOKEN_REGISTERED") {
        await handleFcmRegistered(parsedPayload);
      } else {
        await handleFcmUnregistered(parsedPayload);
      }

      await this.safeAck(
        client,
        TOPIC_STREAM_KEY,
        TOPIC_CONSUMER_GROUP,
        entryId,
      );
    } catch (err: unknown) {
      const reason = getErrorMessage(err);

      if (err instanceof z.ZodError) {
        await this.sendToDlq({
          client,
          streamKey: TOPIC_STREAM_KEY,
          dlqKey: TOPIC_DLQ_STREAM_KEY,
          group: TOPIC_CONSUMER_GROUP,
          entryId,
          fields,
          reason: `Validation error: ${err.issues.map((i) => i.message).join(", ")}`,
        });
        return;
      }

      if (err instanceof PermanentFcmError) {
        console.error(
          `🚫 Permanent FCM config/IAM error for ${eventType} (${entryId}): ${reason}`,
        );
        await this.sendToDlq({
          client,
          streamKey: TOPIC_STREAM_KEY,
          dlqKey: TOPIC_DLQ_STREAM_KEY,
          group: TOPIC_CONSUMER_GROUP,
          entryId,
          fields,
          reason,
        });
        return;
      }

      const attempts = await this.getDeliveryCount(
        client,
        TOPIC_STREAM_KEY,
        TOPIC_CONSUMER_GROUP,
        entryId,
      );
      if (attempts >= MAX_DELIVERY_ATTEMPTS) {
        console.error(
          `☠️ Moving ${eventType} (${entryId}) to DLQ after ${attempts} attempts: ${reason}`,
        );
        await this.sendToDlq({
          client,
          streamKey: TOPIC_STREAM_KEY,
          dlqKey: TOPIC_DLQ_STREAM_KEY,
          group: TOPIC_CONSUMER_GROUP,
          entryId,
          fields,
          reason,
        });
      } else {
        console.warn(
          `⚠️ Transient topic failure for ${eventType} (${entryId}, attempt ${attempts}/${MAX_DELIVERY_ATTEMPTS}): ${reason}`,
        );
      }
    }
  }

  private async processDispatchEntry([
    entryId,
    rawFields,
  ]: StreamEntry): Promise<void> {
    const client = this.dispatchClient;
    if (!client) return;

    const fields = parseStreamFields(rawFields);
    let parsedPayload: unknown;

    try {
      parsedPayload = JSON.parse(fields.payload ?? "{}");
    } catch {
      await this.sendToDlq({
        client,
        streamKey: DISPATCH_STREAM_KEY,
        dlqKey: DISPATCH_DLQ_STREAM_KEY,
        group: DISPATCH_CONSUMER_GROUP,
        entryId,
        fields,
        reason: "Malformed FCM dispatch JSON payload",
      });
      return;
    }

    try {
      await handleFcmDispatch(parsedPayload);
      await this.safeAck(
        client,
        DISPATCH_STREAM_KEY,
        DISPATCH_CONSUMER_GROUP,
        entryId,
      );
    } catch (err: unknown) {
      const reason = getErrorMessage(err);

      if (err instanceof z.ZodError) {
        await this.sendToDlq({
          client,
          streamKey: DISPATCH_STREAM_KEY,
          dlqKey: DISPATCH_DLQ_STREAM_KEY,
          group: DISPATCH_CONSUMER_GROUP,
          entryId,
          fields,
          reason: `Dispatch validation error: ${err.issues.map((i) => i.message).join(", ")}`,
        });
        return;
      }

      if (err instanceof PermanentFcmDispatchError) {
        console.error(
          `🚫 Permanent FCM dispatch error (${entryId}): ${reason}`,
        );
        await this.sendToDlq({
          client,
          streamKey: DISPATCH_STREAM_KEY,
          dlqKey: DISPATCH_DLQ_STREAM_KEY,
          group: DISPATCH_CONSUMER_GROUP,
          entryId,
          fields,
          reason,
        });
        return;
      }

      const attempts = await this.getDeliveryCount(
        client,
        DISPATCH_STREAM_KEY,
        DISPATCH_CONSUMER_GROUP,
        entryId,
      );
      if (attempts >= MAX_DELIVERY_ATTEMPTS) {
        console.error(
          `☠️ Moving FCM dispatch (${entryId}) to DLQ after ${attempts} attempts: ${reason}`,
        );
        await this.sendToDlq({
          client,
          streamKey: DISPATCH_STREAM_KEY,
          dlqKey: DISPATCH_DLQ_STREAM_KEY,
          group: DISPATCH_CONSUMER_GROUP,
          entryId,
          fields,
          reason,
        });
      } else {
        console.warn(
          `⚠️ Transient FCM dispatch failure (${entryId}, attempt ${attempts}/${MAX_DELIVERY_ATTEMPTS}): ${reason}`,
        );
      }
    }
  }
}

export const fcmStreamConsumer = new FcmStreamConsumer();
