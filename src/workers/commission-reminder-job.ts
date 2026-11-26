import { db } from "../db/index.js";
import { redis } from "../libs/redis.js";
import {
  notifyAdminsCommissionAlert,
  notifyWorkerCommissionDue,
} from "../services/notification.js";

const LOCK_KEY = "lock:commission_due_sweeper";
const LOCK_TTL_SEC = 300;
const INTERVAL_MS = 6 * 60 * 60 * 1000; // Every 6 hours
const MIN_REMINDER_DEBT_KOPEKS = -50_000; // Remind when debt >= 500 RUB
const ADMIN_ESCALATION_HOURS = 48;

function todayKey(): string {
  return new Date().toISOString().slice(0, 10); // YYYY-MM-DD
}

export class CommissionReminderSweeper {
  private timer: NodeJS.Timeout | null = null;

  start(): void {
    if (this.timer) return;
    void this.runOnce();
    this.timer = setInterval(() => void this.runOnce(), INTERVAL_MS);
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async runOnce(): Promise<void> {
    const acquired = await redis.set(LOCK_KEY, "1", "EX", LOCK_TTL_SEC, "NX");
    if (!acquired) return;

    const dateStamp = todayKey();
    const escalationCutoff = new Date(
      Date.now() - ADMIN_ESCALATION_HOURS * 60 * 60 * 1000,
    );

    try {
      const debtors = await db
        .selectFrom("worker_wallets as w")
        .innerJoin("users as u", "u.id", "w.worker_id")
        .select([
          "w.worker_id",
          "w.balance_kopeks",
          "w.debt_limit_kopeks",
          "w.debt_blocked_at",
          "u.name",
          "u.mobile",
        ])
        .where("w.balance_kopeks", "<=", String(MIN_REMINDER_DEBT_KOPEKS))
        .where("u.auth_status", "=", "ACTIVE")
        .execute();

      for (const row of debtors) {
        const balanceKopeks = Number(row.balance_kopeks);
        const debtLimitKopeks = Number(row.debt_limit_kopeks);

        await notifyWorkerCommissionDue({
          workerId: row.worker_id,
          event: "REMINDER",
          balanceKopeks,
          debtLimitKopeks,
          dedupeKey: `comm_due_rem:${row.worker_id}:${dateStamp}`,
          type: "WARNING",
        });

        const blockedAt = row.debt_blocked_at
          ? new Date(row.debt_blocked_at)
          : null;

        if (blockedAt && blockedAt <= escalationCutoff) {
          await notifyAdminsCommissionAlert({
            event: "WORKER_OVERDUE",
            workerId: row.worker_id,
            workerName: row.name,
            workerMobile: row.mobile,
            balanceKopeks,
            dedupeKeyPrefix: `admin_overdue:${row.worker_id}:${dateStamp}`,
            type: "WARNING",
          });
        }
      }
    } catch (err: unknown) {
      console.error("❌ CommissionReminderSweeper failed:", err);
    }
  }
}

export const commissionReminderSweeper = new CommissionReminderSweeper();
