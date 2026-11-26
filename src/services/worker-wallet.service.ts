import type { Transaction } from "kysely";
import { db } from "../db/index.js";
import type { Database, WalletLedgerEntryType } from "../db/types.js";
import { redis } from "../libs/redis.js";
import {
  notifyAdminsCommissionAlert,
  notifyWorkerCommissionDue,
} from "./notification.js";

import {
  cashSettingsService,
  type PlatformCashConfig,
} from "./cash-settings.service.js";

export type { WalletLedgerEntryType };

export interface GlobalCashSettings {
  cashEnabled: boolean;
  /** Basis points: 1500 = 15.00% */
  defaultCommissionBps: number;
  /** Non-positive integer in kopeks: -300000 = -3,000 RUB */
  defaultDebtLimitKopeks: number;
  /** Ratio between 0.1 and 0.99 (default 0.75 = 75%) */
  warningThresholdRatio: number;
}

export interface LedgerMutationInput {
  workerId: string;
  jobId?: string | null;
  entryType: WalletLedgerEntryType;
  /** Signed integer in kopeks: negative = debit, positive = credit */
  amountKopeks: number;
  idempotencyKey: string;
  createdBy?: string | null;
  note?: string | null;
  metadata?: Record<string, unknown>;
}

export interface WalletSnapshot {
  workerId: string;
  balanceKopeks: number;
  debtLimitKopeks: number;
  canAcceptCash: boolean;
  manualCashBan: boolean;
  debtBlockedAt: Date | null;
  alreadyProcessed: boolean;
  statusChanged: "BLOCKED" | "UNBLOCKED" | "UNCHANGED";
  warningTriggered: boolean;
  /** True when the block/unblock was caused by manualCashBan rather than debt cap */
  manualBanChanged?: boolean;
}

const STREAM_KEY = "system_events";
const STREAM_MAXLEN = "10000";
const GLOBAL_CASH_SETTINGS_KEY = "platform:cash:settings";

const DEFAULT_GLOBAL_SETTINGS: GlobalCashSettings = {
  cashEnabled: process.env.CASH_ENABLED !== "false",
  defaultCommissionBps: Number(process.env.CASH_COMMISSION_BPS || 1500),
  defaultDebtLimitKopeks: Number(
    process.env.CASH_DEFAULT_DEBT_LIMIT_KOPEKS || -300_000,
  ),
  warningThresholdRatio: Number(process.env.CASH_WARNING_RATIO || 0.75),
};

async function publishStreamEvent(
  eventType: string,
  payload: Record<string, unknown>,
): Promise<void> {
  try {
    await redis.xadd(
      STREAM_KEY,
      "MAXLEN",
      "~",
      STREAM_MAXLEN,
      "*",
      "event_type",
      eventType,
      "payload",
      JSON.stringify(payload),
    );
  } catch (err: unknown) {
    console.warn(`⚠️ Failed to publish ${eventType}:`, err);
  }
}

export class WorkerWalletService {
  // --------------------------------------------------------------------------
  // GLOBAL CASH SETTINGS (REDIS-BACKED WITH ENV FALLBACKS)
  // --------------------------------------------------------------------------
  async getGlobalCashSettings(): Promise<GlobalCashSettings> {
    try {
      const raw = await redis.get(GLOBAL_CASH_SETTINGS_KEY);
      if (!raw) return { ...DEFAULT_GLOBAL_SETTINGS };
      return { ...DEFAULT_GLOBAL_SETTINGS, ...JSON.parse(raw) };
    } catch {
      return { ...DEFAULT_GLOBAL_SETTINGS };
    }
  }

  async updateGlobalCashSettings(
    patch: Partial<GlobalCashSettings>,
  ): Promise<GlobalCashSettings> {
    const current = await this.getGlobalCashSettings();
    const next: GlobalCashSettings = { ...current, ...patch };
    await redis.set(GLOBAL_CASH_SETTINGS_KEY, JSON.stringify(next));
    return next;
  }

  /**
   * Computes commission in kopeks for a cash job using the live global commission rate.
   */
  async calculateCashCommissionKopeks(jobTotalKopeks: number): Promise<{
    commissionKopeks: number;
    commissionBps: number;
  }> {
    const { defaultCommissionBps } = await this.getGlobalCashSettings();
    const commissionKopeks = Math.round(
      (jobTotalKopeks * defaultCommissionBps) / 10_000,
    );
    return { commissionKopeks, commissionBps: defaultCommissionBps };
  }

  // --------------------------------------------------------------------------
  // INTERNAL WALLET LOCK & DEBT-LIMIT EVALUATION
  // --------------------------------------------------------------------------
  private isBalanceOverLimit(
    balanceKopeks: number,
    debtLimitKopeks: number,
  ): boolean {
    // Never block a worker with >= 0 balance even if debtLimitKopeks is 0
    return balanceKopeks < 0 && balanceKopeks <= debtLimitKopeks;
  }
  private async lockWallet(
    tx: Transaction<Database>,
    workerId: string,
    defaultDebtLimitKopeks: number,
  ) {
    await tx
      .insertInto("worker_wallets")
      .values({
        worker_id: workerId,
        debt_limit_kopeks: defaultDebtLimitKopeks,
      })
      .onConflict((oc) => oc.column("worker_id").doNothing())
      .execute();

    const wallet = await tx
      .selectFrom("worker_wallets")
      .selectAll()
      .where("worker_id", "=", workerId)
      .forUpdate()
      .executeTakeFirstOrThrow();

    return {
      workerId: wallet.worker_id,
      balanceKopeks: Number(wallet.balance_kopeks),
      debtLimitKopeks: Number(wallet.debt_limit_kopeks),
      canAcceptCash: wallet.can_accept_cash,
      manualCashBan: wallet.manual_cash_ban,
      debtBlockedAt: wallet.debt_blocked_at
        ? new Date(wallet.debt_blocked_at)
        : null,
      debtSince: wallet.debt_since ? new Date(wallet.debt_since) : null,
    };
  }

  /**
   * Atomically appends an immutable ledger entry, updates cached balance,
   * tracks `debt_since`, and evaluates both debt-cap and overdue-days blocks.
   * Pass pre-fetched `config` when calling from an outer transaction to avoid
   * nested pool queries on Redis cache misses.
   */
  async applyLedgerEntryInTx(
    tx: Transaction<Database>,
    input: LedgerMutationInput,
    config?: PlatformCashConfig,
  ): Promise<WalletSnapshot> {
    if (!Number.isInteger(input.amountKopeks) || input.amountKopeks === 0) {
      throw new Error("amountKopeks must be a non-zero integer");
    }

    const settings = config ?? (await cashSettingsService.getConfig());

    // 1. Acquire row-level lock first so concurrent requests serialize
    const wallet = await this.lockWallet(
      tx,
      input.workerId,
      settings.defaultDebtLimitKopeks,
    );

    // 2. Idempotency check under lock
    const existing = await tx
      .selectFrom("worker_wallet_ledger")
      .select(["id"])
      .where("idempotency_key", "=", input.idempotencyKey)
      .executeTakeFirst();

    if (existing) {
      return {
        workerId: wallet.workerId,
        balanceKopeks: wallet.balanceKopeks,
        debtLimitKopeks: wallet.debtLimitKopeks,
        canAcceptCash: wallet.canAcceptCash,
        manualCashBan: wallet.manualCashBan,
        debtBlockedAt: wallet.debtBlockedAt,
        alreadyProcessed: true,
        statusChanged: "UNCHANGED",
        warningTriggered: false,
      };
    }

    // 3. Compute new balance, debt_since clock, warning crossing, and block state
    const now = new Date();
    const balanceBefore = wallet.balanceKopeks;
    const balanceAfter = balanceBefore + input.amountKopeks;
    const remainingDebtKopeks = Math.max(0, -balanceAfter);

    // Start the overdue clock when balance drops below 0; reset once debt is cleared
    const nextDebtSince = balanceAfter < 0 ? (wallet.debtSince ?? now) : null;

    const isOverDebtLimit = this.isBalanceOverLimit(
      balanceAfter,
      wallet.debtLimitKopeks,
    );

    // Preserve overdue-days block until debt drops below overdueMinDebtKopeks
    const daysInDebt = nextDebtSince
      ? Math.floor((now.getTime() - nextDebtSince.getTime()) / 86_400_000)
      : 0;
    const isOverdueByDays =
      settings.autoBlockOverdueWorkers &&
      remainingDebtKopeks >= settings.overdueMinDebtKopeks &&
      daysInDebt >= settings.overdueCashBlockDays;

    const isDebtBlocked = isOverDebtLimit || isOverdueByDays;

    const warningThreshold = Math.round(
      wallet.debtLimitKopeks * settings.warningThresholdRatio,
    );
    const warningTriggered =
      !isDebtBlocked &&
      wallet.debtLimitKopeks < 0 &&
      balanceBefore > warningThreshold &&
      balanceAfter <= warningThreshold;

    const eligibleForCash = !wallet.manualCashBan && !isDebtBlocked;
    const nextCanAcceptCash =
      !wallet.canAcceptCash && !settings.autoUnblockOnSettlement
        ? false
        : eligibleForCash;

    const nextDebtBlockedAt = isDebtBlocked
      ? (wallet.debtBlockedAt ?? now)
      : null;

    let statusChanged: "BLOCKED" | "UNBLOCKED" | "UNCHANGED" = "UNCHANGED";
    if (wallet.canAcceptCash && !nextCanAcceptCash && isDebtBlocked) {
      statusChanged = "BLOCKED";
    } else if (!wallet.canAcceptCash && nextCanAcceptCash) {
      statusChanged = "UNBLOCKED";
    }

    // 4. Insert immutable ledger record
    await tx
      .insertInto("worker_wallet_ledger")
      .values({
        worker_id: input.workerId,
        job_id: input.jobId ?? null,
        entry_type: input.entryType,
        amount_kopeks: input.amountKopeks,
        balance_before_kopeks: balanceBefore,
        balance_after_kopeks: balanceAfter,
        idempotency_key: input.idempotencyKey,
        created_by: input.createdBy ?? null,
        note: input.note ?? null,
        metadata: JSON.stringify(input.metadata ?? {}),
      })
      .execute();

    // 5. Update cached wallet balance, overdue clock, and cash eligibility
    await tx
      .updateTable("worker_wallets")
      .set({
        balance_kopeks: balanceAfter,
        can_accept_cash: nextCanAcceptCash,
        debt_blocked_at: nextDebtBlockedAt,
        debt_since: nextDebtSince,
        updated_at: now,
      })
      .where("worker_id", "=", input.workerId)
      .execute();

    return {
      workerId: input.workerId,
      balanceKopeks: balanceAfter,
      debtLimitKopeks: wallet.debtLimitKopeks,
      canAcceptCash: nextCanAcceptCash,
      manualCashBan: wallet.manualCashBan,
      debtBlockedAt: nextDebtBlockedAt,
      alreadyProcessed: false,
      statusChanged,
      warningTriggered,
    };
  }

  /**
   * Standalone wrapper: fetches config BEFORE opening the PostgreSQL transaction.
   */
  async applyLedgerEntry(input: LedgerMutationInput): Promise<WalletSnapshot> {
    const config = await cashSettingsService.getConfig();
    const snapshot = await db
      .transaction()
      .execute((tx) => this.applyLedgerEntryInTx(tx, input, config));

    await this.publishPostCommitEvents(snapshot);
    return snapshot;
  }

  // --------------------------------------------------------------------------
  // ATOMIC LEDGER MUTATION
  // --------------------------------------------------------------------------

  /**
   * Publishes wallet transition events to Redis Streams AND dispatches
   * deduplicated FCM + in-app notifications. Always call AFTER commit.
   */
  async publishPostCommitEvents(
    snapshot: WalletSnapshot | null,
  ): Promise<void> {
    if (!snapshot || snapshot.alreadyProcessed || snapshot.manualBanChanged) {
      return;
    }

    if (snapshot.statusChanged === "BLOCKED") {
      await publishStreamEvent("WORKER_CASH_BLOCKED", {
        workerId: snapshot.workerId,
        balanceKopeks: snapshot.balanceKopeks,
        debtLimitKopeks: snapshot.debtLimitKopeks,
      });
    } else if (snapshot.statusChanged === "UNBLOCKED") {
      await publishStreamEvent("WORKER_CASH_UNBLOCKED", {
        workerId: snapshot.workerId,
        balanceKopeks: snapshot.balanceKopeks,
        debtLimitKopeks: snapshot.debtLimitKopeks,
      });
    } else if (snapshot.warningTriggered) {
      await publishStreamEvent("WORKER_CASH_WARNING", {
        workerId: snapshot.workerId,
        balanceKopeks: snapshot.balanceKopeks,
        debtLimitKopeks: snapshot.debtLimitKopeks,
      });
    }
  }
  // --------------------------------------------------------------------------
  // GUARD BEFORE ASSIGNING / ACCEPTING ANY CASH JOB
  // --------------------------------------------------------------------------
  async assertWorkerCanAcceptCash(
    workerId: string,
    projectedCommissionKopeks = 0,
  ): Promise<{ allowed: boolean; reason?: string }> {
    const [settings, wallet] = await Promise.all([
      this.getGlobalCashSettings(),
      db
        .selectFrom("worker_wallets")
        .selectAll()
        .where("worker_id", "=", workerId)
        .executeTakeFirst(),
    ]);

    if (!settings.cashEnabled) {
      return {
        allowed: false,
        reason: "Оплата наличными временно отключена администратором.",
      };
    }

    if (!wallet) return { allowed: true };

    if (wallet.manual_cash_ban) {
      return {
        allowed: false,
        reason: "Прием наличных отключен администратором.",
      };
    }

    const balance = Number(wallet.balance_kopeks);
    const limit = Number(wallet.debt_limit_kopeks);

    if (!wallet.can_accept_cash || this.isBalanceOverLimit(balance, limit)) {
      return {
        allowed: false,
        reason: `Превышен лимит долга по комиссии (${(Math.abs(balance) / 100).toFixed(0)} ₽). Погасите баланс для приема заказов за наличные.`,
      };
    }

    // Soft-guard: prevent a single large cash order from exceeding 1.5x the debt limit
    if (
      projectedCommissionKopeks > 0 &&
      limit < 0 &&
      balance - projectedCommissionKopeks < Math.round(limit * 1.5)
    ) {
      return {
        allowed: false,
        reason:
          "Текущий баланс не позволяет взять крупный заказ за наличные. Погасите часть комиссии.",
      };
    }

    return { allowed: true };
  }

  // --------------------------------------------------------------------------
  // UPDATE DEBT LIMIT OR MANUAL CASH BAN
  // --------------------------------------------------------------------------
  async updateWorkerCashPolicy(params: {
    workerId: string;
    debtLimitKopeks?: number;
    manualCashBan?: boolean;
    resetOverdueClock?: boolean;
  }): Promise<WalletSnapshot> {
    if (
      params.debtLimitKopeks !== undefined &&
      (!Number.isInteger(params.debtLimitKopeks) || params.debtLimitKopeks > 0)
    ) {
      throw new Error(
        "debtLimitKopeks must be a non-positive integer (e.g. -300000)",
      );
    }

    const settings = await cashSettingsService.getConfig();

    const snapshot = await db.transaction().execute(async (tx) => {
      const now = new Date();
      const wallet = await this.lockWallet(
        tx,
        params.workerId,
        settings.defaultDebtLimitKopeks,
      );

      const nextLimit = params.debtLimitKopeks ?? wallet.debtLimitKopeks;
      const nextBan = params.manualCashBan ?? wallet.manualCashBan;
      const nextDebtSince =
        params.resetOverdueClock && wallet.balanceKopeks < 0
          ? now
          : wallet.debtSince;

      const remainingDebtKopeks = Math.max(0, -wallet.balanceKopeks);
      const isOverDebtLimit = this.isBalanceOverLimit(
        wallet.balanceKopeks,
        nextLimit,
      );

      const daysInDebt = nextDebtSince
        ? Math.floor((now.getTime() - nextDebtSince.getTime()) / 86_400_000)
        : 0;
      const isOverdueByDays =
        settings.autoBlockOverdueWorkers &&
        remainingDebtKopeks >= settings.overdueMinDebtKopeks &&
        daysInDebt >= settings.overdueCashBlockDays;

      const isDebtBlocked = isOverDebtLimit || isOverdueByDays;
      const nextCanAcceptCash = !nextBan && !isDebtBlocked;
      const nextDebtBlockedAt = isDebtBlocked
        ? (wallet.debtBlockedAt ?? now)
        : null;

      await tx
        .updateTable("worker_wallets")
        .set({
          debt_limit_kopeks: nextLimit,
          manual_cash_ban: nextBan,
          can_accept_cash: nextCanAcceptCash,
          debt_blocked_at: nextDebtBlockedAt,
          debt_since: nextDebtSince,
          updated_at: now,
        })
        .where("worker_id", "=", params.workerId)
        .execute();

      return {
        workerId: params.workerId,
        balanceKopeks: wallet.balanceKopeks,
        debtLimitKopeks: nextLimit,
        canAcceptCash: nextCanAcceptCash,
        manualCashBan: nextBan,
        debtBlockedAt: nextDebtBlockedAt,
        alreadyProcessed: false,
        manualBanChanged:
          params.manualCashBan !== undefined &&
          params.manualCashBan !== wallet.manualCashBan,
        statusChanged:
          wallet.canAcceptCash === nextCanAcceptCash
            ? ("UNCHANGED" as const)
            : nextCanAcceptCash
              ? ("UNBLOCKED" as const)
              : ("BLOCKED" as const),
        warningTriggered: false,
      };
    });

    await this.publishPostCommitEvents(snapshot);
    return snapshot;
  }

  async getWithdrawableBalanceKopeks(workerId: string): Promise<number> {
    const wallet = await db
      .selectFrom("worker_wallets")
      .select(["balance_kopeks"])
      .where("worker_id", "=", workerId)
      .executeTakeFirst();

    return Math.max(0, Number(wallet?.balance_kopeks ?? 0));
  }
}

export const workerWalletService = new WorkerWalletService();
