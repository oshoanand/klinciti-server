import type { Transaction } from "kysely";
import { db } from "../db/index.js";
import type { Database, WalletLedgerEntryType } from "../db/types.js";
import { redis } from "../libs/redis.js";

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
}

const STREAM_KEY = "system_events";
const STREAM_MAXLEN = "10000";
const WARNING_THRESHOLD_RATIO = 0.75;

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
  /**
   * Ensures a wallet row exists and locks it with SELECT ... FOR UPDATE.
   * Must be called inside an active DB transaction.
   */
  private async lockWallet(tx: Transaction<Database>, workerId: string) {
    await tx
      .insertInto("worker_wallets")
      .values({ worker_id: workerId })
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
    };
  }

  /**
   * Atomically appends an immutable ledger entry, updates the cached balance,
   * and evaluates the worker's cash debt cap.
   * Call `publishPostCommitEvents(snapshot)` AFTER the transaction commits.
   */
  async applyLedgerEntryInTx(
    tx: Transaction<Database>,
    input: LedgerMutationInput,
  ): Promise<WalletSnapshot> {
    if (!Number.isInteger(input.amountKopeks) || input.amountKopeks === 0) {
      throw new Error("amountKopeks must be a non-zero integer");
    }

    // 1. Acquire row-level lock first so concurrent requests serialize
    const wallet = await this.lockWallet(tx, input.workerId);

    // 2. Idempotency check under lock
    const existing = await tx
      .selectFrom("worker_wallet_ledger")
      .select(["id"])
      .where("idempotency_key", "=", input.idempotencyKey)
      .executeTakeFirst();

    if (existing) {
      return {
        ...wallet,
        alreadyProcessed: true,
        statusChanged: "UNCHANGED",
        warningTriggered: false,
      };
    }

    // 3. Compute new balance, 75% warning crossing, and hard debt-cap state
    const balanceBefore = wallet.balanceKopeks;
    const balanceAfter = balanceBefore + input.amountKopeks;
    const isOverDebtLimit = balanceAfter <= wallet.debtLimitKopeks;

    const warningThreshold = Math.round(
      wallet.debtLimitKopeks * WARNING_THRESHOLD_RATIO,
    );
    const warningTriggered =
      !isOverDebtLimit &&
      wallet.debtLimitKopeks < 0 &&
      balanceBefore > warningThreshold &&
      balanceAfter <= warningThreshold;

    const nextCanAcceptCash = !wallet.manualCashBan && !isOverDebtLimit;
    const nextDebtBlockedAt = isOverDebtLimit
      ? (wallet.debtBlockedAt ?? new Date())
      : null;

    let statusChanged: "BLOCKED" | "UNBLOCKED" | "UNCHANGED" = "UNCHANGED";
    if (wallet.canAcceptCash && !nextCanAcceptCash && isOverDebtLimit) {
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

    // 5. Update cached wallet balance and cash eligibility
    await tx
      .updateTable("worker_wallets")
      .set({
        balance_kopeks: balanceAfter,
        can_accept_cash: nextCanAcceptCash,
        debt_blocked_at: nextDebtBlockedAt,
        updated_at: new Date(),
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
   * Publishes wallet state-transition events to Redis Streams.
   * Always call outside/after the DB transaction so rolled-back writes never emit events.
   */
  async publishPostCommitEvents(
    snapshot: WalletSnapshot | null,
  ): Promise<void> {
    if (!snapshot || snapshot.alreadyProcessed) return;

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

  /**
   * Standalone wrapper for single ledger operations (settlements, adjustments, card credits).
   */
  async applyLedgerEntry(input: LedgerMutationInput): Promise<WalletSnapshot> {
    const snapshot = await db
      .transaction()
      .execute((tx) => this.applyLedgerEntryInTx(tx, input));

    await this.publishPostCommitEvents(snapshot);
    return snapshot;
  }

  /**
   * Guard to call BEFORE assigning/accepting any CASH job.
   */
  async assertWorkerCanAcceptCash(
    workerId: string,
    projectedCommissionKopeks = 0,
  ): Promise<{ allowed: boolean; reason?: string }> {
    const wallet = await db
      .selectFrom("worker_wallets")
      .selectAll()
      .where("worker_id", "=", workerId)
      .executeTakeFirst();

    if (!wallet) return { allowed: true };

    if (wallet.manual_cash_ban) {
      return {
        allowed: false,
        reason: "Прием наличных отключен администратором.",
      };
    }

    const balance = Number(wallet.balance_kopeks);
    const limit = Number(wallet.debt_limit_kopeks);

    if (!wallet.can_accept_cash || balance <= limit) {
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

  /**
   * Updates debt limit or manual cash ban and re-evaluates eligibility atomically.
   */
  async updateWorkerCashPolicy(params: {
    workerId: string;
    debtLimitKopeks?: number;
    manualCashBan?: boolean;
  }): Promise<WalletSnapshot> {
    if (
      params.debtLimitKopeks !== undefined &&
      (!Number.isInteger(params.debtLimitKopeks) || params.debtLimitKopeks > 0)
    ) {
      throw new Error(
        "debtLimitKopeks must be a non-positive integer (e.g. -300000)",
      );
    }

    const snapshot = await db.transaction().execute(async (tx) => {
      const wallet = await this.lockWallet(tx, params.workerId);
      const nextLimit = params.debtLimitKopeks ?? wallet.debtLimitKopeks;
      const nextBan = params.manualCashBan ?? wallet.manualCashBan;
      const isOverLimit = wallet.balanceKopeks <= nextLimit;
      const nextCanAcceptCash = !nextBan && !isOverLimit;
      const nextDebtBlockedAt = isOverLimit
        ? (wallet.debtBlockedAt ?? new Date())
        : null;

      await tx
        .updateTable("worker_wallets")
        .set({
          debt_limit_kopeks: nextLimit,
          manual_cash_ban: nextBan,
          can_accept_cash: nextCanAcceptCash,
          debt_blocked_at: nextDebtBlockedAt,
          updated_at: new Date(),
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

  /**
   * Returns net withdrawable amount in kopeks (automatic netting of negative balance).
   */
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
