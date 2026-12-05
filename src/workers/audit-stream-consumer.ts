import os from "os";
import type { FastifyBaseLogger } from "fastify";
import type { Redis } from "ioredis";
import { db } from "../db/index.js";
import type { Json } from "../db/types.js";
import { redis } from "../libs/redis.js";
import {
  normalizeAppContext,
  notifyAdmins,
  notifyUser,
  type NotificationType,
  type NotificationUrgency,
} from "../services/notification.js";

// ============================================================================
// 1. CONFIGURATION
// ============================================================================
const STREAM_KEY = "system_events";
const DLQ_STREAM_KEY = "system_events:dlq";
const CONSUMER_GROUP = "klinciti_workers";
const CONSUMER_NAME = `audit-worker-${os.hostname()}-${process.pid}`;

const BLOCK_MS = 2500; // Fast shutdown responsiveness without CPU spin
const BATCH_SIZE = 20;
const CLAIM_IDLE_MS = 60_000;
const MAX_DELIVERY_ATTEMPTS = 5;

const VALID_NOTIFICATION_TYPES = new Set<NotificationType>([
  "INFO",
  "ALERT",
  "WARNING",
  "PROMO",
  "SYSTEM",
]);

type StreamEntry = [messageId: string, fields: string[]];
type RedisStreamResult = Array<
  [streamKey: string, entries: StreamEntry[]]
> | null;

// ============================================================================
// 2. HELPERS
// ============================================================================
function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isNoGroupError(error: unknown): boolean {
  return getErrorMessage(error).includes("NOGROUP");
}

function toSafeJson(value: unknown): Json {
  const serialized = JSON.stringify(value ?? {}, (_k, v: unknown) =>
    typeof v === "bigint" ? v.toString() : v,
  );
  return (serialized ? JSON.parse(serialized) : {}) as Json;
}

function normalizeNotificationType(raw: unknown): NotificationType {
  const upper = typeof raw === "string" ? raw.trim().toUpperCase() : "SYSTEM";
  if (VALID_NOTIFICATION_TYPES.has(upper as NotificationType)) {
    return upper as NotificationType;
  }
  return "INFO";
}

function normalizeUrgency(raw: unknown): NotificationUrgency {
  return typeof raw === "string" && raw.trim().toUpperCase() === "NORMAL"
    ? "NORMAL"
    : "URGENT";
}

function parseStreamFields(fields: string[]): Record<string, string> {
  const result: Record<string, string> = {};
  for (let i = 0; i < fields.length - 1; i += 2) {
    result[fields[i]] = fields[i + 1];
  }
  return result;
}

// ============================================================================
// 3. SELF-HEALING AUDIT & NOTIFICATION STREAM CONSUMER
// ============================================================================
export class AuditStreamConsumer {
  private streamClient: Redis | null = null;
  private logger: FastifyBaseLogger | null = null;
  private isRunning = false;
  private loopPromise: Promise<void> | null = null;
  private lastClaimAt = 0;

  private logInfo(msg: string): void {
    if (this.logger) {
      this.logger.info(msg);
    } else {
      console.log(msg);
    }
  }

  private logWarn(msg: string): void {
    if (this.logger) {
      this.logger.warn(msg);
    } else {
      console.warn(msg);
    }
  }

  private logError(msg: string): void {
    if (this.logger) {
      this.logger.error(msg);
    } else {
      console.error(msg);
    }
  }

  async start(logger?: FastifyBaseLogger): Promise<void> {
    if (this.isRunning) return;
    this.logger = logger ?? null;

    // Dedicated Redis connection so XREADGROUP BLOCK never blocks API/Socket calls
    this.streamClient = redis.duplicate({
      maxRetriesPerRequest: null,
      enableReadyCheck: true,
    });

    await this.ensureConsumerGroup();

    this.isRunning = true;
    this.loopPromise = this.runLoop();
    this.logInfo(
      `🚀 Audit Stream Consumer started (${CONSUMER_GROUP} / ${CONSUMER_NAME})`,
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

    this.logInfo("🛑 Audit Stream Consumer stopped gracefully");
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
      this.logInfo(
        `Created Consumer Group '${CONSUMER_GROUP}' on stream '${STREAM_KEY}'`,
      );
    } catch (err: unknown) {
      const msg = getErrorMessage(err);
      if (!msg.includes("BUSYGROUP")) {
        throw err;
      }
    }
  }

  private async safeAck(messageId: string): Promise<void> {
    if (!this.streamClient) return;
    try {
      await this.streamClient.xack(STREAM_KEY, CONSUMER_GROUP, messageId);
    } catch (err: unknown) {
      if (isNoGroupError(err)) {
        await this.ensureConsumerGroup().catch(() => {});
        return;
      }
      throw err;
    }
  }

  private async getDeliveryCount(messageId: string): Promise<number> {
    if (!this.streamClient) return 1;
    try {
      const pending = (await this.streamClient.xpending(
        STREAM_KEY,
        CONSUMER_GROUP,
        messageId,
        messageId,
        1,
      )) as Array<[string, string, number, number]>;
      return pending[0]?.[3] ?? 1;
    } catch {
      return 1;
    }
  }

  private async moveToDlq(
    messageId: string,
    fields: Record<string, string>,
    errorReason: string,
  ): Promise<void> {
    if (!this.streamClient) return;

    await this.streamClient.xadd(
      DLQ_STREAM_KEY,
      "MAXLEN",
      "~",
      "5000",
      "*",
      "original_id",
      messageId,
      "consumer_group",
      CONSUMER_GROUP,
      "event_type",
      fields.event_type ?? "UNKNOWN",
      "payload",
      fields.payload ?? "",
      "error",
      errorReason,
      "failed_at",
      new Date().toISOString(),
    );

    await this.safeAck(messageId);
  }

  private async runLoop(): Promise<void> {
    await this.reclaimStuckPending();

    while (this.isRunning && this.streamClient) {
      try {
        if (Date.now() - this.lastClaimAt >= CLAIM_IDLE_MS) {
          await this.reclaimStuckPending();
        }

        const results = (await this.streamClient.xreadgroup(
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
        )) as RedisStreamResult;

        if (!results || results.length === 0) continue;

        for (const [, entries] of results) {
          for (const entry of entries) {
            if (!this.isRunning) break;
            await this.processEntry(entry);
          }
        }
      } catch (err: unknown) {
        if (!this.isRunning) break;
        if (isNoGroupError(err)) {
          this.logWarn(
            `⚠️ Stream/group missing (${STREAM_KEY} / ${CONSUMER_GROUP}) — recreating...`,
          );
          try {
            await this.ensureConsumerGroup();
          } catch (recreateErr: unknown) {
            this.logError(
              `❌ Failed to recreate '${CONSUMER_GROUP}' group: ${getErrorMessage(recreateErr)}`,
            );
            await new Promise((resolve) => setTimeout(resolve, 2000));
          }
          continue;
        }

        this.logError(`❌ Audit stream read error: ${getErrorMessage(err)}`);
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
        const [nextCursor, claimed] = (await this.streamClient.call(
          "XAUTOCLAIM",
          STREAM_KEY,
          CONSUMER_GROUP,
          CONSUMER_NAME,
          String(CLAIM_IDLE_MS),
          startId,
          "COUNT",
          String(BATCH_SIZE),
        )) as [string, StreamEntry[], string[]];

        for (const entry of claimed) {
          if (!this.isRunning) break;
          await this.processEntry(entry);
        }

        if (nextCursor === "0-0" || claimed.length === 0) {
          break;
        }
        startId = nextCursor;
      }
    } catch (err: unknown) {
      if (isNoGroupError(err)) {
        await this.ensureConsumerGroup().catch(() => {});
        return;
      }
      this.logWarn(
        `⚠️ Audit stream XAUTOCLAIM skipped: ${getErrorMessage(err)}`,
      );
    }
  }

  private async processEntry([
    messageId,
    rawFields,
  ]: StreamEntry): Promise<void> {
    if (!this.streamClient) return;

    const fields = parseStreamFields(rawFields);
    const eventType = fields.event_type ?? "UNKNOWN";

    let payload: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(fields.payload ?? "{}");
      payload =
        typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
          ? (parsed as Record<string, unknown>)
          : { raw: parsed };
    } catch (parseErr: unknown) {
      this.logError(
        `Malformed JSON in message ${messageId} (${eventType}), moving to DLQ`,
      );
      await this.moveToDlq(
        messageId,
        fields,
        `JSON parse error: ${getErrorMessage(parseErr)}`,
      );
      return;
    }

    try {
      // 1. Centralized Audit Logging (skip transient push dispatches)
      if (eventType !== "DISPATCH_NOTIFICATION") {
        await db
          .insertInto("audit_logs")
          .values({
            event_type: eventType,
            payload: toSafeJson(payload),
          })
          .execute();
      }

      // 2. Asynchronous Push Notification Dispatch (app-context & urgency aware)
      if (eventType === "DISPATCH_NOTIFICATION") {
        const title =
          typeof payload.title === "string" && payload.title.trim().length > 0
            ? payload.title
            : "Уведомление";
        const body = typeof payload.body === "string" ? payload.body : "";
        const type = normalizeNotificationType(payload.type);
        const urgency = normalizeUrgency(payload.urgency);
        const saveToDb = payload.saveToDb === true;
        const data =
          typeof payload.data === "object" &&
          payload.data !== null &&
          !Array.isArray(payload.data)
            ? (payload.data as Record<string, unknown>)
            : {};

        const dedupeKey =
          typeof payload.dedupeKey === "string" && payload.dedupeKey.trim()
            ? payload.dedupeKey.trim()
            : `stream_dispatch:${messageId}`;

        if (typeof payload.userId === "string" && payload.userId.trim()) {
          const appContext = normalizeAppContext(
            (payload.appContext as string | null | undefined) ??
              (data.appContext as string | null | undefined) ??
              null,
          );

          await notifyUser({
            userId: payload.userId.trim(),
            appContext,
            title,
            body,
            type,
            urgency,
            dedupeKey,
            data,
            saveToDb,
          });
        } else if (payload.topic === "admin_alerts") {
          await notifyAdmins({
            title,
            body,
            type,
            urgency,
            dedupeKeyPrefix: dedupeKey,
            data,
            saveToDb,
          });
        }
      }

      // 3. Acknowledge message after successful processing
      await this.safeAck(messageId);
    } catch (processingError: unknown) {
      const reason = getErrorMessage(processingError);
      const attempts = await this.getDeliveryCount(messageId);

      if (attempts >= MAX_DELIVERY_ATTEMPTS) {
        this.logError(
          `☠️ Moving audit message ${messageId} (${eventType}) to DLQ after ${attempts} attempts: ${reason}`,
        );
        await this.moveToDlq(messageId, fields, reason);
      } else {
        this.logWarn(
          `⚠️ Audit message retry ${attempts}/${MAX_DELIVERY_ATTEMPTS} (${messageId} / ${eventType}): ${reason}`,
        );
      }
    }
  }
}

export const auditStreamConsumer = new AuditStreamConsumer();
