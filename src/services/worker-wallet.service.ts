import type { Transaction } from "kysely";
import { db } from "../db/index.js";
import type { Database, WalletLedgerEntryType } from "../db/types.js";
import { redis } from "../libs/redis.js";
import {
  cashSettingsService,
  type PlatformCashConfig,
} from "./cash-settings.service.js";

export type { WalletLedgerEntryType };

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

function toFiniteNumber(raw: unknown, fallback = 0): number {
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : fallback;
}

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
  // COMMISSION CALCULATION (SINGLE SOURCE OF TRUTH VIA cashSettingsService)
  // --------------------------------------------------------------------------
  computeCashCommissionKopeksSync(
    jobTotalKopeks: number,
    settings: PlatformCashConfig,
  ): {
    commissionKopeks: number;
    commissionBps: number;
  } {
    const commissionBps = settings.cashCommissionBps;

    if (
      !Number.isFinite(jobTotalKopeks) ||
      jobTotalKopeks <= 0 ||
      commissionBps <= 0
    ) {
      return { commissionKopeks: 0, commissionBps };
    }

    const rawCommission = Math.round((jobTotalKopeks * commissionBps) / 10_000);
    const commissionKopeks = Math.min(
      Math.round(jobTotalKopeks),
      Math.max(settings.minCommissionKopeks, rawCommission),
    );

    return {
      commissionKopeks,
      commissionBps,
    };
  }

  async calculateCashCommissionKopeks(
    jobTotalKopeks: number,
    config?: PlatformCashConfig,
  ): Promise<{
    commissionKopeks: number;
    commissionBps: number;
  }> {
    const settings = config ?? (await cashSettingsService.getConfig());
    return this.computeCashCommissionKopeksSync(jobTotalKopeks, settings);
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

  private isOverdueByDays(params: {
    balanceKopeks: number;
    debtSince: Date | null;
    now: Date;
    settings: PlatformCashConfig;
  }): boolean {
    if (!params.settings.autoBlockOverdueWorkers || !params.debtSince) {
      return false;
    }
    const remainingDebtKopeks = Math.max(0, -params.balanceKopeks);
    if (remainingDebtKopeks < params.settings.overdueMinDebtKopeks) {
      return false;
    }
    const daysInDebt = Math.floor(
      (params.now.getTime() - params.debtSince.getTime()) / 86_400_000,
    );
    return daysInDebt >= params.settings.overdueCashBlockDays;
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
      balanceKopeks: toFiniteNumber(wallet.balance_kopeks, 0),
      debtLimitKopeks: toFiniteNumber(
        wallet.debt_limit_kopeks,
        defaultDebtLimitKopeks,
      ),
      canAcceptCash: wallet.can_accept_cash,
      manualCashBan: wallet.manual_cash_ban,
      debtBlockedAt: wallet.debt_blocked_at
        ? new Date(wallet.debt_blocked_at)
        : null,
      debtSince: wallet.debt_since ? new Date(wallet.debt_since) : null,
    };
  }

  // --------------------------------------------------------------------------
  // ATOMIC LEDGER MUTATION
  // --------------------------------------------------------------------------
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
    if (!Number.isSafeInteger(input.amountKopeks) || input.amountKopeks === 0) {
      throw new Error("amountKopeks must be a non-zero safe integer");
    }

    const settings = config ?? (await cashSettingsService.getConfig());

    // 1. Acquire row-level lock first so concurrent requests for this worker serialize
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

    const nextDebtSince = balanceAfter < 0 ? (wallet.debtSince ?? now) : null;

    const isOverDebtLimit = this.isBalanceOverLimit(
      balanceAfter,
      wallet.debtLimitKopeks,
    );
    const isOverdue = this.isOverdueByDays({
      balanceKopeks: balanceAfter,
      debtSince: nextDebtSince,
      now,
      settings,
    });
    const isDebtBlocked = isOverDebtLimit || isOverdue;

    const ratio = settings.warningThresholdRatio;
    const hasValidWarningRatio = ratio > 0 && ratio < 1;
    const warningThreshold = Math.round(wallet.debtLimitKopeks * ratio);
    const warningTriggered =
      hasValidWarningRatio &&
      !isDebtBlocked &&
      wallet.debtLimitKopeks < 0 &&
      balanceBefore > warningThreshold &&
      balanceAfter <= warningThreshold;

    const eligibleForCash = !wallet.manualCashBan && !isDebtBlocked;
    const nextCanAcceptCash =
      !wallet.canAcceptCash && !settings.autoUnblockOnSettlement
        ? false
        : eligibleForCash;

    // Preserve `debt_blocked_at` if cash access stays blocked awaiting manual unblock
    const nextDebtBlockedAt = isDebtBlocked
      ? (wallet.debtBlockedAt ?? now)
      : nextCanAcceptCash
        ? null
        : wallet.debtBlockedAt;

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

  /**
   * Publishes wallet transition events to Redis Streams. Always call AFTER commit.
   * (Notifications are dispatched by the stream consumer listening to `system_events`.)
   */
  async publishPostCommitEvents(
    snapshot: WalletSnapshot | null,
    options?: { emitOnManualBan?: boolean },
  ): Promise<void> {
    if (!snapshot || snapshot.alreadyProcessed) {
      return;
    }
    if (snapshot.manualBanChanged && !options?.emitOnManualBan) {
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
  // GUARD BEFORE ASSIGNING / ACCEPTING / SELECTING CASH FOR ANY JOB
  // --------------------------------------------------------------------------
  async assertWorkerCanAcceptCash(
    workerId: string,
    projectedCommissionKopeks = 0,
  ): Promise<{ allowed: boolean; reason?: string }> {
    const [settings, user, wallet] = await Promise.all([
      cashSettingsService.getConfig(),
      db
        .selectFrom("users")
        .select(["auth_status", "deleted_at"])
        .where("id", "=", workerId)
        .executeTakeFirst(),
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

    if (!user || user.deleted_at !== null) {
      return {
        allowed: false,
        reason: "Аккаунт исполнителя недоступен.",
      };
    }

    if (user.auth_status === "BLOCKED") {
      return {
        allowed: false,
        reason:
          "Прием наличных недоступен: аккаунт исполнителя временно приостановлен.",
      };
    }

    const balance = wallet ? toFiniteNumber(wallet.balance_kopeks, 0) : 0;
    const limit = wallet
      ? toFiniteNumber(
          wallet.debt_limit_kopeks,
          settings.defaultDebtLimitKopeks,
        )
      : settings.defaultDebtLimitKopeks;
    const debtSince = wallet?.debt_since ? new Date(wallet.debt_since) : null;

    if (wallet?.manual_cash_ban) {
      return {
        allowed: false,
        reason: "Прием наличных отключен администратором.",
      };
    }

    if (this.isBalanceOverLimit(balance, limit)) {
      return {
        allowed: false,
        reason: `Превышен лимит долга по комиссии (${(Math.abs(balance) / 100).toFixed(0)} ₽). Погасите баланс для приема заказов за наличные.`,
      };
    }

    if (
      this.isOverdueByDays({
        balanceKopeks: balance,
        debtSince,
        now: new Date(),
        settings,
      })
    ) {
      return {
        allowed: false,
        reason:
          "Истек срок погашения комиссии по прошлым заказам. Погасите задолженность для приема наличных.",
      };
    }

    if (wallet && !wallet.can_accept_cash) {
      return {
        allowed: false,
        reason:
          balance < 0
            ? `Прием наличных приостановлен (задолженность ${(Math.abs(balance) / 100).toFixed(0)} ₽). Погасите комиссию или обратитесь в поддержку.`
            : "Прием наличных временно приостановлен и ожидает разблокировки администратором.",
      };
    }

    if (projectedCommissionKopeks > 0) {
      // Prepaid-only limit (`limit === 0`): require balance to cover projected commission
      if (limit === 0 && balance < projectedCommissionKopeks) {
        return {
          allowed: false,
          reason:
            "Недостаточно средств на балансе кошелька для комиссии по этому наличному заказу. Пополните кошелёк.",
        };
      }

      if (
        limit < 0 &&
        balance - projectedCommissionKopeks < Math.round(limit * 1.5)
      ) {
        return {
          allowed: false,
          reason:
            "Текущий баланс не позволяет взять крупный заказ за наличные. Погасите часть комиссии или пополните кошелёк.",
        };
      }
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
    emitOnManualBan?: boolean;
  }): Promise<WalletSnapshot> {
    if (
      params.debtLimitKopeks !== undefined &&
      (!Number.isSafeInteger(params.debtLimitKopeks) ||
        params.debtLimitKopeks > 0)
    ) {
      throw new Error(
        "debtLimitKopeks must be a non-positive safe integer (e.g. -300000)",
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

      const isOverDebtLimit = this.isBalanceOverLimit(
        wallet.balanceKopeks,
        nextLimit,
      );
      const isOverdue = this.isOverdueByDays({
        balanceKopeks: wallet.balanceKopeks,
        debtSince: nextDebtSince,
        now,
        settings,
      });

      const isDebtBlocked = isOverDebtLimit || isOverdue;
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

    await this.publishPostCommitEvents(snapshot, {
      emitOnManualBan: params.emitOnManualBan,
    });
    return snapshot;
  }

  async getWithdrawableBalanceKopeks(workerId: string): Promise<number> {
    const wallet = await db
      .selectFrom("worker_wallets")
      .select(["balance_kopeks"])
      .where("worker_id", "=", workerId)
      .executeTakeFirst();

    return Math.max(0, toFiniteNumber(wallet?.balance_kopeks, 0));
  }
}

export const workerWalletService = new WorkerWalletService();
