import os from "os";
import type { Redis } from "ioredis";
import { z } from "zod";
import { db } from "../db/index.js";
import { redis } from "../libs/redis.js";
import {
  notifyAdminsCommissionAlert,
  notifyUser,
  notifyWorkerCommissionDue,
} from "../services/notification.js";

const STREAM_KEY = "system_events";
const DLQ_STREAM_KEY = "system_events:commission_notif_dlq";
const CONSUMER_GROUP = "klinciti_commission_notif_group";
const CONSUMER_NAME = `comm-notif-${os.hostname()}-${process.pid}`;

const BLOCK_MS = 5000;
const BATCH_SIZE = 20;
const CLAIM_IDLE_MS = 60_000;
const MAX_ATTEMPTS = 5;

const HANDLED_EVENTS = new Set([
  "WORKER_CASH_WARNING",
  "WORKER_CASH_BLOCKED",
  "WORKER_CASH_UNBLOCKED",
  "ADMIN_CASH_DISPUTE",
  "CUSTOMER_CASH_CONFIRM_REQUIRED",
]);

const WorkerDebtEventSchema = z.object({
  workerId: z.string().uuid(),
  balanceKopeks: z.number().int(),
  debtLimitKopeks: z.number().int().optional(),
});

const DisputeEventSchema = z.object({
  jobId: z.string().uuid(),
  customerId: z.string().uuid(),
  workerId: z.string().uuid().nullable(),
  reason: z.string(),
});

const CustomerConfirmEventSchema = z.object({
  jobId: z.string().uuid(),
  customerId: z.string().uuid(),
  amountKopeks: z.number().int().nonnegative(),
});

type StreamEntry = [id: string, fields: string[]];
type StreamReadResult = Array<[streamKey: string, entries: StreamEntry[]]>;

function parseFields(fields: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < fields.length - 1; i += 2) {
    out[fields[i]] = fields[i + 1];
  }
  return out;
}

function getErrorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isNoGroupError(err: unknown): boolean {
  return getErrorMessage(err).includes("NOGROUP");
}

export class CommissionNotificationConsumer {
  private client: Redis | null = null;
  private isRunning = false;
  private loopPromise: Promise<void> | null = null;
  private lastClaimAt = 0;

  async start(): Promise<void> {
    if (this.isRunning) return;

    this.client = redis.duplicate({
      maxRetriesPerRequest: null,
      enableReadyCheck: true,
    });

    await this.ensureConsumerGroup();

    this.isRunning = true;
    this.loopPromise = this.runLoop();
    console.log(
      `🔔 Commission Notification Consumer started (${CONSUMER_NAME})`,
    );
  }

  async stop(): Promise<void> {
    if (!this.isRunning) return;
    this.isRunning = false;

    if (this.loopPromise) {
      await this.loopPromise.catch(() => {});
      this.loopPromise = null;
    }

    if (this.client) {
      await this.client.quit().catch(() => this.client?.disconnect());
      this.client = null;
    }

    console.log("🛑 Commission Notification Consumer stopped gracefully");
  }

  private async ensureConsumerGroup(): Promise<void> {
    if (!this.client) return;
    try {
      await this.client.xgroup(
        "CREATE",
        STREAM_KEY,
        CONSUMER_GROUP,
        "0",
        "MKSTREAM",
      );
    } catch (err: unknown) {
      if (!getErrorMessage(err).includes("BUSYGROUP")) {
        throw err;
      }
    }
  }

  private async safeAck(entryId: string): Promise<void> {
    if (!this.client) return;
    try {
      await this.client.xack(STREAM_KEY, CONSUMER_GROUP, entryId);
    } catch (err: unknown) {
      if (isNoGroupError(err)) {
        await this.ensureConsumerGroup().catch(() => {});
        return;
      }
      throw err;
    }
  }

  private async getDeliveryCount(entryId: string): Promise<number> {
    if (!this.client) return 1;
    try {
      const pending = (await this.client.xpending(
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
    eventType: string,
    rawPayload: string,
    reason: string,
  ): Promise<void> {
    if (!this.client) return;

    await this.client.xadd(
      DLQ_STREAM_KEY,
      "MAXLEN",
      "~",
      "5000",
      "*",
      "original_id",
      entryId,
      "event_type",
      eventType || "UNKNOWN",
      "payload",
      rawPayload,
      "error",
      reason,
      "failed_at",
      new Date().toISOString(),
    );

    await this.safeAck(entryId);
  }

  private async runLoop(): Promise<void> {
    await this.reclaimStuckPending();

    while (this.isRunning && this.client) {
      try {
        if (Date.now() - this.lastClaimAt >= CLAIM_IDLE_MS) {
          await this.reclaimStuckPending();
        }

        const raw = (await this.client.xreadgroup(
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
        )) as StreamReadResult | null;

        if (!raw) continue;
        for (const [, entries] of raw) {
          for (const entry of entries) {
            if (!this.isRunning) break;
            await this.processEntry(entry);
          }
        }
      } catch (err: unknown) {
        if (!this.isRunning) break;
        if (isNoGroupError(err)) {
          console.warn(
            `⚠️ Stream/group missing (${STREAM_KEY} / ${CONSUMER_GROUP}) — recreating...`,
          );
          try {
            await this.ensureConsumerGroup();
          } catch (recreateErr: unknown) {
            console.error(
              "❌ Failed to recreate commission notification group:",
              getErrorMessage(recreateErr),
            );
            await new Promise((r) => setTimeout(r, 2000));
          }
          continue;
        }
        console.error(
          "❌ Commission Notification loop error:",
          getErrorMessage(err),
        );
        await new Promise((r) => setTimeout(r, 2000));
      }
    }
  }

  private async reclaimStuckPending(): Promise<void> {
    if (!this.client) return;
    this.lastClaimAt = Date.now();

    try {
      let startId = "0-0";
      while (this.isRunning) {
        const [nextCursor, claimed] = (await this.client.call(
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
      console.warn(
        "⚠️ Commission Notification XAUTOCLAIM failed:",
        getErrorMessage(err),
      );
    }
  }

  private async processEntry([entryId, rawFields]: StreamEntry): Promise<void> {
    if (!this.client) return;
    const fields = parseFields(rawFields);
    const eventType = fields.event_type ?? "";

    if (!HANDLED_EVENTS.has(eventType)) {
      await this.safeAck(entryId);
      return;
    }

    let payload: unknown;
    try {
      payload = JSON.parse(fields.payload ?? "{}");
    } catch {
      await this.sendToDlq(
        entryId,
        eventType,
        fields.payload ?? "",
        "Malformed JSON payload",
      );
      return;
    }

    try {
      if (eventType === "WORKER_CASH_WARNING") {
        const data = WorkerDebtEventSchema.parse(payload);
        await notifyWorkerCommissionDue({
          workerId: data.workerId,
          event: "WARNING",
          balanceKopeks: data.balanceKopeks,
          debtLimitKopeks: data.debtLimitKopeks,
          dedupeKey: `warn:${entryId}`,
          type: "WARNING",
        });
      } else if (eventType === "WORKER_CASH_BLOCKED") {
        const data = WorkerDebtEventSchema.parse(payload);
        const worker = await db
          .selectFrom("users")
          .select(["name", "mobile"])
          .where("id", "=", data.workerId)
          .executeTakeFirst();

        await Promise.all([
          notifyWorkerCommissionDue({
            workerId: data.workerId,
            event: "BLOCKED",
            balanceKopeks: data.balanceKopeks,
            debtLimitKopeks: data.debtLimitKopeks,
            dedupeKey: `blocked_worker:${entryId}`,
            type: "ALERT",
          }),
          notifyAdminsCommissionAlert({
            event: "WORKER_BLOCKED",
            workerId: data.workerId,
            workerName: worker?.name,
            workerMobile: worker?.mobile,
            balanceKopeks: data.balanceKopeks,
            dedupeKeyPrefix: `blocked_admin:${entryId}`,
            type: "ALERT",
          }),
        ]);
      } else if (eventType === "WORKER_CASH_UNBLOCKED") {
        const data = WorkerDebtEventSchema.parse(payload);
        await notifyWorkerCommissionDue({
          workerId: data.workerId,
          event: "UNBLOCKED",
          balanceKopeks: data.balanceKopeks,
          debtLimitKopeks: data.debtLimitKopeks,
          dedupeKey: `unblocked:${entryId}`,
          type: "INFO",
        });
      } else if (eventType === "ADMIN_CASH_DISPUTE") {
        const data = DisputeEventSchema.parse(payload);
        await notifyAdminsCommissionAlert({
          event: "CASH_DISPUTE",
          jobId: data.jobId,
          workerId: data.workerId,
          reason: data.reason,
          dedupeKeyPrefix: `dispute:${entryId}`,
          type: "ALERT",
        });
      } else if (eventType === "CUSTOMER_CASH_CONFIRM_REQUIRED") {
        const data = CustomerConfirmEventSchema.parse(payload);
        const amountRub = (data.amountKopeks / 100).toFixed(0);
        await notifyUser({
          userId: data.customerId,
          appContext: "CUSTOMER",
          title: "Подтвердите оплату наличными",
          body: `Исполнитель отметил получение ${amountRub} ₽ наличными. Подтвердите оплату или сообщите о проблеме.`,
          type: "INFO",
          urgency: "URGENT",
          dedupeKey: `cust_cash_confirm:${data.jobId}`,
          data: {
            url: `/jobs/detail/${data.jobId}`,
            subType: "CUSTOMER_CASH_CONFIRM_REQUIRED",
            jobId: data.jobId,
            amountKopeks: data.amountKopeks,
          },
        });
      }

      await this.safeAck(entryId);
    } catch (err: unknown) {
      const reason = getErrorMessage(err);

      if (err instanceof z.ZodError) {
        await this.sendToDlq(
          entryId,
          eventType,
          fields.payload ?? "",
          `Validation error: ${err.issues.map((i) => i.message).join(", ")}`,
        );
        return;
      }

      const attempts = await this.getDeliveryCount(entryId);
      if (attempts >= MAX_ATTEMPTS) {
        console.error(
          `☠️ Moving commission notif ${eventType} (${entryId}) to DLQ after ${attempts} attempts: ${reason}`,
        );
        await this.sendToDlq(entryId, eventType, fields.payload ?? "", reason);
      } else {
        console.warn(
          `⚠️ Commission notif retry ${attempts}/${MAX_ATTEMPTS} (${eventType}): ${reason}`,
        );
      }
    }
  }
}

export const commissionNotificationConsumer =
  new CommissionNotificationConsumer();
