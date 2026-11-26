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

    try {
      await this.client.xgroup(
        "CREATE",
        STREAM_KEY,
        CONSUMER_GROUP,
        "0",
        "MKSTREAM",
      );
    } catch (err: unknown) {
      if (!String(err).includes("BUSYGROUP")) throw err;
    }

    this.isRunning = true;
    this.loopPromise = this.runLoop();
    console.log(
      `🔔 Commission Notification Consumer started (${CONSUMER_NAME})`,
    );
  }

  async stop(): Promise<void> {
    this.isRunning = false;
    await this.loopPromise?.catch(() => {});
    await this.client?.quit().catch(() => this.client?.disconnect());
    this.client = null;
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
        console.error("❌ Commission Notification loop error:", err);
        await new Promise((r) => setTimeout(r, 2000));
      }
    }
  }

  private async reclaimStuckPending(): Promise<void> {
    if (!this.client) return;
    this.lastClaimAt = Date.now();
    try {
      const [, claimed] = (await this.client.call(
        "XAUTOCLAIM",
        STREAM_KEY,
        CONSUMER_GROUP,
        CONSUMER_NAME,
        String(CLAIM_IDLE_MS),
        "0-0",
        "COUNT",
        String(BATCH_SIZE),
      )) as [string, StreamEntry[], string[]];

      for (const entry of claimed) {
        if (!this.isRunning) break;
        await this.processEntry(entry);
      }
    } catch (err: unknown) {
      console.warn("⚠️ Commission Notification XAUTOCLAIM failed:", err);
    }
  }

  private async processEntry([entryId, rawFields]: StreamEntry): Promise<void> {
    if (!this.client) return;
    const fields = parseFields(rawFields);
    const eventType = fields.event_type ?? "";

    if (!HANDLED_EVENTS.has(eventType)) {
      await this.client.xack(STREAM_KEY, CONSUMER_GROUP, entryId);
      return;
    }

    try {
      const payload = JSON.parse(fields.payload ?? "{}") as unknown;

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
          title: "Подтвердите оплату наличными",
          body: `Исполнитель отметил получение ${amountRub} ₽ наличными. Подтвердите оплату или сообщите о проблеме.`,
          type: "INFO",
          dedupeKey: `cust_cash_confirm:${data.jobId}`,
          data: {
            url: `/jobs/${data.jobId}`,
            subType: "CUSTOMER_CASH_CONFIRM_REQUIRED",
            jobId: data.jobId,
            amountKopeks: data.amountKopeks,
          },
        });
      }

      await this.client.xack(STREAM_KEY, CONSUMER_GROUP, entryId);
    } catch (err: unknown) {
      const pending = (await this.client.xpending(
        STREAM_KEY,
        CONSUMER_GROUP,
        entryId,
        entryId,
        1,
      )) as Array<[string, string, number, number]>;
      const attempts = pending[0]?.[3] ?? 1;

      if (attempts >= MAX_ATTEMPTS) {
        await this.client.xadd(
          DLQ_STREAM_KEY,
          "MAXLEN",
          "~",
          "5000",
          "*",
          "original_id",
          entryId,
          "event_type",
          eventType,
          "payload",
          fields.payload ?? "",
          "error",
          String(err),
        );
        await this.client.xack(STREAM_KEY, CONSUMER_GROUP, entryId);
      } else {
        console.warn(
          `⚠️ Commission notif retry ${attempts}/${MAX_ATTEMPTS}:`,
          err,
        );
      }
    }
  }
}

export const commissionNotificationConsumer =
  new CommissionNotificationConsumer();
