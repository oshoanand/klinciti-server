import { randomUUID } from "crypto";
import { sql } from "kysely";
import { db } from "../db/index.js";
import type { AuthStatus } from "../db/types.js";
import { redis } from "../libs/redis.js";
import {
  notifyAdminsCommissionAlert,
  notifyUser,
  notifyWorkerCommissionDue,
} from "./notification.js";

const SETTINGS_DB_KEY = "cash_and_commission";
const SETTINGS_CACHE_KEY = "platform:settings:cash_and_commission";
const SETTINGS_CACHE_TTL_SEC = 300;
const OVERDUE_LOCK_KEY = "lock:cash:overdue_enforcement";
const OVERDUE_LOCK_TTL_SEC = 120;

// Lua script for atomic ownership-verified lock release
const RELEASE_LOCK_LUA = `
  if redis.call("get", KEYS[1]) == ARGV[1] then
    return redis.call("del", KEYS[1])
  else
    return 0
  end
`;

export interface PlatformCashConfig {
  // 1. Global Cash Controls
  cashEnabled: boolean;
  maxCashOrderKopeks: number; // Cap on single cash order (e.g. 1_500_000 = 15,000 ₽)

  // 2. Commission Rates
  cashCommissionBps: number; // 1500 = 15.00%
  cardCommissionBps: number; // 1200 = 12.00%
  minCommissionKopeks: number; // Minimum commission per order (e.g. 10_000 = 100 ₽)

  // 3. Debt Amount Caps
  defaultDebtLimitKopeks: number; // Non-positive: -300_000 = -3,000 ₽
  warningThresholdRatio: number; // 0.75 = warn at 75% of debt limit
  autoUnblockOnSettlement: boolean; // Auto-restore cash & ACTIVE status once debt clears

  // 4. Overdue-Days Blocking Policy
  autoBlockOverdueWorkers: boolean;
  overdueMinDebtKopeks: number; // Ignore dust debt below this amount (e.g. 10_000 = 100 ₽)
  overdueWarningDays: number; // Days in debt before sending overdue warning (e.g. 2)
  overdueCashBlockDays: number; // Days in debt before blocking cash orders (e.g. 3)
  overdueAccountSuspendDays: number; // Days in debt before suspending worker account (e.g. 7; 0 = disabled)

  // 5. Reminders & Notifications
  autoRemindersEnabled: boolean;
  reminderCooldownHours: number; // Min hours between automated/manual reminders (e.g. 24)
}

export interface PlatformCashConfigEnvelope {
  config: PlatformCashConfig;
  updatedBy: string | null;
  updatedByName: string | null;
  updatedAt: string | null;
}

export const DEFAULT_PLATFORM_CASH_CONFIG: PlatformCashConfig = {
  cashEnabled: process.env.CASH_ENABLED !== "false",
  maxCashOrderKopeks: 1_500_000,
  cashCommissionBps: Number(process.env.CASH_COMMISSION_BPS || 1500),
  cardCommissionBps: Number(process.env.CARD_COMMISSION_BPS || 1200),
  minCommissionKopeks: 0,
  defaultDebtLimitKopeks: Number(
    process.env.CASH_DEFAULT_DEBT_LIMIT_KOPEKS || -300_000,
  ),
  warningThresholdRatio: 0.75,
  autoUnblockOnSettlement: true,
  autoBlockOverdueWorkers: true,
  overdueMinDebtKopeks: 10_000,
  overdueWarningDays: 2,
  overdueCashBlockDays: 3,
  overdueAccountSuspendDays: 7,
  autoRemindersEnabled: true,
  reminderCooldownHours: 24,
};

export interface OverdueEnforcementReport {
  dryRun: boolean;
  skippedDueToLock: boolean;
  evaluatedCount: number;
  warned: Array<{
    workerId: string;
    name: string | null;
    daysInDebt: number;
    debtKopeks: number;
  }>;
  cashBlocked: Array<{
    workerId: string;
    name: string | null;
    daysInDebt: number;
    debtKopeks: number;
  }>;
  accountSuspended: Array<{
    workerId: string;
    name: string | null;
    daysInDebt: number;
    debtKopeks: number;
  }>;
}

export class CashSettingsService {
  // --------------------------------------------------------------------------
  // READ SETTINGS (REDIS CACHE -> POSTGRESQL -> ENV DEFAULTS)
  // --------------------------------------------------------------------------
  async getConfig(): Promise<PlatformCashConfig> {
    try {
      const cached = await redis.get(SETTINGS_CACHE_KEY);
      if (cached) {
        return { ...DEFAULT_PLATFORM_CASH_CONFIG, ...JSON.parse(cached) };
      }
    } catch {
      // Fall through to PostgreSQL
    }

    const row = await db
      .selectFrom("system_settings")
      .select(["value"])
      .where("key", "=", SETTINGS_DB_KEY)
      .executeTakeFirst();

    const parsed =
      row?.value && typeof row.value === "object"
        ? (row.value as Partial<PlatformCashConfig>)
        : {};

    const merged: PlatformCashConfig = {
      ...DEFAULT_PLATFORM_CASH_CONFIG,
      ...parsed,
    };

    await redis
      .set(
        SETTINGS_CACHE_KEY,
        JSON.stringify(merged),
        "EX",
        SETTINGS_CACHE_TTL_SEC,
      )
      .catch(() => {});

    return merged;
  }

  async getConfigWithMeta(): Promise<PlatformCashConfigEnvelope> {
    const row = await db
      .selectFrom("system_settings as s")
      .leftJoin("users as u", "u.id", "s.updated_by")
      .select([
        "s.value",
        "s.updated_by",
        "s.updated_at",
        "u.name as admin_name",
      ])
      .where("s.key", "=", SETTINGS_DB_KEY)
      .executeTakeFirst();

    const parsed =
      row?.value && typeof row.value === "object"
        ? (row.value as Partial<PlatformCashConfig>)
        : {};

    return {
      config: { ...DEFAULT_PLATFORM_CASH_CONFIG, ...parsed },
      updatedBy: row?.updated_by ?? null,
      updatedByName: row?.admin_name ?? null,
      updatedAt: row?.updated_at
        ? new Date(row.updated_at).toISOString()
        : null,
    };
  }

  // --------------------------------------------------------------------------
  // UPDATE SETTINGS (PERSIST TO POSTGRESQL + REFRESH REDIS CACHE)
  // --------------------------------------------------------------------------
  async updateConfig(
    adminId: string,
    patch: Partial<PlatformCashConfig>,
  ): Promise<PlatformCashConfigEnvelope> {
    const current = await this.getConfig();
    const next: PlatformCashConfig = { ...current, ...patch };

    // Cross-field invariant checks
    if (next.overdueCashBlockDays < next.overdueWarningDays) {
      throw new Error(
        "overdueCashBlockDays не может быть меньше overdueWarningDays",
      );
    }
    if (
      next.overdueAccountSuspendDays > 0 &&
      next.overdueAccountSuspendDays < next.overdueCashBlockDays
    ) {
      throw new Error(
        "overdueAccountSuspendDays не может быть меньше overdueCashBlockDays",
      );
    }

    const now = new Date();
    const serialized = JSON.stringify(next);

    await db
      .insertInto("system_settings")
      .values({
        key: SETTINGS_DB_KEY,
        value: serialized,
        updated_by: adminId,
        updated_at: now,
      })
      .onConflict((oc) =>
        oc.column("key").doUpdateSet({
          value: serialized,
          updated_by: adminId,
          updated_at: now,
        }),
      )
      .execute();

    await redis
      .set(SETTINGS_CACHE_KEY, serialized, "EX", SETTINGS_CACHE_TTL_SEC)
      .catch(() => {});

    return this.getConfigWithMeta();
  }

  // --------------------------------------------------------------------------
  // COMMISSION CALCULATOR HELPER (USED BY JOB CREATION / COMPLETION)
  // --------------------------------------------------------------------------
  async calculateCommissionKopeks(
    jobTotalKopeks: number,
    paymentMethod: "CASH" | "CARD",
  ): Promise<{ commissionKopeks: number; commissionBps: number }> {
    const cfg = await this.getConfig();
    const bps =
      paymentMethod === "CASH" ? cfg.cashCommissionBps : cfg.cardCommissionBps;
    const raw = Math.round((jobTotalKopeks * bps) / 10_000);
    const commissionKopeks = Math.min(
      jobTotalKopeks,
      Math.max(raw, cfg.minCommissionKopeks),
    );
    return { commissionKopeks, commissionBps: bps };
  }

  // --------------------------------------------------------------------------
  // OVERDUE DEBT ENFORCEMENT SWEEPER (DISTRIBUTED-LOCKED + DRY-RUN SUPPORT)
  // --------------------------------------------------------------------------
  async runOverdueDebtEnforcement(options?: {
    dryRun?: boolean;
  }): Promise<OverdueEnforcementReport> {
    const dryRun = options?.dryRun ?? false;
    const lockToken = randomUUID();

    if (!dryRun) {
      const acquired = await redis.set(
        OVERDUE_LOCK_KEY,
        lockToken,
        "EX",
        OVERDUE_LOCK_TTL_SEC,
        "NX",
      );
      if (acquired !== "OK") {
        return {
          dryRun,
          skippedDueToLock: true,
          evaluatedCount: 0,
          warned: [],
          cashBlocked: [],
          accountSuspended: [],
        };
      }
    }

    try {
      const cfg = await this.getConfig();
      const report: OverdueEnforcementReport = {
        dryRun,
        skippedDueToLock: false,
        evaluatedCount: 0,
        warned: [],
        cashBlocked: [],
        accountSuspended: [],
      };

      if (!cfg.autoBlockOverdueWorkers && !cfg.autoRemindersEnabled) {
        return report;
      }

      const debtors = await db
        .selectFrom("worker_wallets as w")
        .innerJoin("users as u", "u.id", "w.worker_id")
        .select([
          "w.worker_id",
          "w.balance_kopeks",
          "w.debt_limit_kopeks",
          "w.can_accept_cash",
          "w.debt_since",
          "w.updated_at",
          "u.name",
          "u.mobile",
          "u.auth_status",
        ])
        .where("u.deleted_at", "is", null)
        .where("w.balance_kopeks", "<=", String(-cfg.overdueMinDebtKopeks))
        .execute();

      report.evaluatedCount = debtors.length;
      const nowMs = Date.now();
      const dayBucket = new Date().toISOString().slice(0, 10);
      const cooldownSec = cfg.reminderCooldownHours * 3600;

      for (const d of debtors) {
        const balanceKopeks = Number(d.balance_kopeks);
        const debtKopeks = Math.abs(balanceKopeks);
        const debtStart = d.debt_since
          ? new Date(d.debt_since)
          : new Date(d.updated_at);
        const daysInDebt = Math.floor(
          (nowMs - debtStart.getTime()) / 86_400_000,
        );

        const item = {
          workerId: d.worker_id,
          name: d.name,
          daysInDebt,
          debtKopeks,
        };

        // STAGE 3: Full account suspension after N overdue days
        if (
          cfg.autoBlockOverdueWorkers &&
          cfg.overdueAccountSuspendDays > 0 &&
          daysInDebt >= cfg.overdueAccountSuspendDays &&
          d.auth_status === "ACTIVE"
        ) {
          report.accountSuspended.push(item);
          if (!dryRun) {
            await db.transaction().execute(async (tx) => {
              await tx
                .updateTable("users")
                .set({
                  auth_status: "SUSPENDED" as AuthStatus,
                  updated_at: new Date(),
                })
                .where("id", "=", d.worker_id)
                .execute();

              await tx
                .updateTable("worker_wallets")
                .set({
                  can_accept_cash: false,
                  debt_blocked_at: sql`COALESCE(debt_blocked_at, now())`,
                  updated_at: new Date(),
                })
                .where("worker_id", "=", d.worker_id)
                .execute();
            });

            await Promise.allSettled([
              notifyUser({
                userId: d.worker_id,
                title: "Аккаунт временно заблокирован",
                body: `Задолженность по комиссии (${(debtKopeks / 100).toFixed(0)} ₽) не погашена более ${cfg.overdueAccountSuspendDays} дн. Погасите долг для восстановления доступа.`,
                type: "SYSTEM",
                dedupeKey: `overdue_suspend:${d.worker_id}:${dayBucket}`,
                data: { url: "/wallet", subType: "ACCOUNT_SUSPENDED_DEBT" },
              }),
              notifyAdminsCommissionAlert({
                event: "WORKER_OVERDUE",
                workerId: d.worker_id,
                workerName: d.name,
                workerMobile: d.mobile,
                balanceKopeks,
                dedupeKeyPrefix: `admin_overdue_suspend:${d.worker_id}:${dayBucket}`,
              }),
            ]);
          }
          continue;
        }

        // STAGE 2: Block cash acceptance after M overdue days
        if (
          cfg.autoBlockOverdueWorkers &&
          daysInDebt >= cfg.overdueCashBlockDays &&
          d.can_accept_cash
        ) {
          report.cashBlocked.push(item);
          if (!dryRun) {
            await db
              .updateTable("worker_wallets")
              .set({
                can_accept_cash: false,
                debt_blocked_at: sql`COALESCE(debt_blocked_at, now())`,
                updated_at: new Date(),
              })
              .where("worker_id", "=", d.worker_id)
              .execute();

            await Promise.allSettled([
              notifyWorkerCommissionDue({
                workerId: d.worker_id,
                event: "BLOCKED",
                balanceKopeks,
                debtLimitKopeks: Number(d.debt_limit_kopeks),
                dedupeKey: `overdue_cash_block:${d.worker_id}:${dayBucket}`,
                dedupeTtlSec: cooldownSec,
              }),
              notifyAdminsCommissionAlert({
                event: "WORKER_OVERDUE",
                workerId: d.worker_id,
                workerName: d.name,
                workerMobile: d.mobile,
                balanceKopeks,
                dedupeKeyPrefix: `admin_overdue_block:${d.worker_id}:${dayBucket}`,
              }),
            ]);
          }
          continue;
        }

        // STAGE 1: Send overdue reminder after K days
        if (cfg.autoRemindersEnabled && daysInDebt >= cfg.overdueWarningDays) {
          report.warned.push(item);
          if (!dryRun) {
            await notifyWorkerCommissionDue({
              workerId: d.worker_id,
              event: "REMINDER",
              balanceKopeks,
              debtLimitKopeks: Number(d.debt_limit_kopeks),
              dedupeKey: `overdue_warn:${d.worker_id}:${dayBucket}`,
              dedupeTtlSec: cooldownSec,
              customBody: `Комиссия ${(debtKopeks / 100).toFixed(0)} ₽ не оплачена уже ${daysInDebt} дн. Погасите долг, чтобы избежать блокировки аккаунта.`,
            });
          }
        }
      }

      return report;
    } finally {
      if (!dryRun) {
        // Atomic check-and-delete so we never release another instance's lock
        await redis
          .eval(RELEASE_LOCK_LUA, 1, OVERDUE_LOCK_KEY, lockToken)
          .catch(() => {});
      }
    }
  }
}

export const cashSettingsService = new CashSettingsService();
