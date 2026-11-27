import { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { sql } from "kysely";
import { z } from "zod";
import { db } from "../db/index.js";
import type {
  AuthStatus,
  UserRole,
  WalletLedgerEntryType,
} from "../db/types.js";
import { invalidateKeys, invalidatePattern, redis } from "../libs/redis.js";
import { verifyAuth } from "../middlewares/auth.js";
import {
  cashSettingsService,
  type PlatformCashConfig,
} from "../services/cash-settings.service.js";
import {
  notifyUser,
  notifyWorkerCommissionDue,
  notifyWorkerManualCashPolicy,
  notifyWorkerSettlementReceived,
} from "../services/notification.js";
import { workerWalletService } from "../services/worker-wallet.service.js";

// ============================================================================
// 1. CONSTANTS, VALIDATION SCHEMAS & HELPERS
// ============================================================================

class HttpError extends Error {
  constructor(
    public readonly statusCode: number,
    message: string,
  ) {
    super(message);
  }
}

const JobIdParams = z.object({ id: z.string().uuid() });
const WorkerIdParams = z.object({ workerId: z.string().uuid() });

const UpdateCashSettingsSchema = z.object({
  cashEnabled: z.boolean().optional(),
  maxCashOrderRub: z.number().min(500).max(500_000).optional(),
  cashCommissionPercent: z.number().min(0).max(50).optional(),
  cardCommissionPercent: z.number().min(0).max(50).optional(),
  minCommissionRub: z.number().min(0).max(10_000).optional(),
  defaultDebtLimitRub: z.number().max(0).min(-100_000).optional(),
  warningThresholdPercent: z.number().int().min(10).max(99).optional(),
  autoUnblockOnSettlement: z.boolean().optional(),
  autoBlockOverdueWorkers: z.boolean().optional(),
  overdueMinDebtRub: z.number().min(0).max(50_000).optional(),
  overdueWarningDays: z.number().int().min(1).max(60).optional(),
  overdueCashBlockDays: z.number().int().min(1).max(90).optional(),
  overdueAccountSuspendDays: z.number().int().min(0).max(180).optional(),
  autoRemindersEnabled: z.boolean().optional(),
  reminderCooldownHours: z.number().int().min(1).max(168).optional(),
});

const BulkApplyLimitSchema = z
  .object({
    /** If true, overwrites custom limits too; if false, requires previousDefaultLimitRub */
    overwriteCustomLimits: z.boolean().default(false),
    previousDefaultLimitRub: z.number().max(0).min(-100_000).optional(),
  })
  .refine(
    (v) => v.overwriteCustomLimits || v.previousDefaultLimitRub !== undefined,
    {
      message:
        "Укажите previousDefaultLimitRub или включите overwriteCustomLimits",
    },
  );

const RunOverdueCheckSchema = z.object({
  dryRun: z.boolean().default(false),
});

const UnsuspendWorkerBody = z.object({
  /** Resets debt_since to now() so the worker gets a fresh grace period to pay */
  grantGracePeriod: z.boolean().default(true),
  note: z.string().trim().max(300).optional(),
});

const AdminOverviewQuerySchema = z.object({
  filter: z
    .enum(["DEBTORS", "OVER_LIMIT", "BLOCKED", "SUSPENDED", "ALL"])
    .default("DEBTORS"),
  search: z.string().trim().max(100).optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});

const LedgerQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});

const AdminSettleDebtSchema = z.object({
  amountRub: z.number().positive().max(1_000_000),
  reference: z.string().trim().min(3).max(120),
  paymentChannel: z
    .enum(["CASH_HANDOVER", "SBP", "BANK_TRANSFER"])
    .default("CASH_HANDOVER"),
  note: z.string().trim().max(300).optional(),
});

const AdminAdjustWalletSchema = z.object({
  /** Positive = credit (reduces debt / waiver), Negative = debit (adds charge) */
  amountRub: z
    .number()
    .min(-1_000_000)
    .max(1_000_000)
    .refine((v) => v !== 0, "Сумма не может быть равна 0"),
  reference: z.string().trim().min(3).max(120),
  note: z.string().trim().min(3).max(300),
  entryType: z
    .enum(["MANUAL_ADJUSTMENT", "DISPUTE_REVERSAL", "DEBT_SETTLEMENT"])
    .default("MANUAL_ADJUSTMENT"),
});

const AdminUpdatePolicySchema = z
  .object({
    /** Non-positive ruble cap (e.g. -5000 means block at 5,000 ₽ debt) */
    debtLimitRub: z.number().max(0).min(-100_000).optional(),
    manualCashBan: z.boolean().optional(),
    /** Optional: resets debt_since to now() to grant a fresh overdue grace period */
    resetOverdueClock: z.boolean().optional(),
    reason: z.string().trim().max(300).optional(),
  })
  .refine(
    (v) =>
      v.debtLimitRub !== undefined ||
      v.manualCashBan !== undefined ||
      v.resetOverdueClock === true,
    { message: "Укажите debtLimitRub, manualCashBan или resetOverdueClock" },
  );

const AdminRemindSchema = z.object({
  customMessage: z.string().trim().max(300).optional(),
});

const AdminResolveDisputeSchema = z.object({
  resolution: z.enum(["CONFIRM_PAID", "REVERSE_COMMISSION"]),
  note: z.string().trim().min(3).max(400),
});

const getSafeUserId = (req: FastifyRequest): string => {
  if (!req.userId) throw new HttpError(401, "Unauthorized");
  return String(req.userId);
};

const assertRole = (req: FastifyRequest, allowed: UserRole[]): void => {
  const role = req.userRole as UserRole | undefined;
  if (!role || !allowed.includes(role)) {
    throw new HttpError(403, "Недостаточно прав для выполнения операции");
  }
};

const assertWorkerExists = async (workerId: string) => {
  const user = await db
    .selectFrom("users")
    .select(["id", "name", "mobile", "role"])
    .where("id", "=", workerId)
    .where("deleted_at", "is", null)
    .executeTakeFirst();

  if (!user) throw new HttpError(404, "Исполнитель не найден");
  return user;
};

const handleRouteError = (
  error: unknown,
  req: FastifyRequest,
  reply: FastifyReply,
  context: string,
) => {
  if (error instanceof HttpError) {
    return reply.status(error.statusCode).send({ error: error.message });
  }
  if (error instanceof z.ZodError) {
    return reply.status(400).send({
      error: "Validation Error",
      details: error.issues.map((i) => i.message).join(", "),
    });
  }
  req.log.error(error, context);
  return reply.status(500).send({ error: "Internal server error" });
};

const invalidateJobCaches = async (params: {
  customerId?: string | null;
  workerId?: string | null;
}): Promise<void> => {
  const tasks: Promise<unknown>[] = [invalidatePattern("jobs:admin:*")];

  if (params.customerId) {
    tasks.push(
      invalidateKeys(`jobs:customer:${params.customerId}`),
      invalidatePattern(`jobs:customer:${params.customerId}:*`),
    );
  }

  if (params.workerId) {
    tasks.push(
      invalidateKeys(`jobs:worker:${params.workerId}`),
      invalidatePattern(`jobs:worker:${params.workerId}:*`),
    );
  }

  await Promise.allSettled(tasks);
};

function serializeSettingsForUi(cfg: PlatformCashConfig) {
  return {
    cashEnabled: cfg.cashEnabled,
    maxCashOrderKopeks: cfg.maxCashOrderKopeks,
    maxCashOrderRub: cfg.maxCashOrderKopeks / 100,
    cashCommissionBps: cfg.cashCommissionBps,
    cashCommissionPercent: cfg.cashCommissionBps / 100,
    cardCommissionBps: cfg.cardCommissionBps,
    cardCommissionPercent: cfg.cardCommissionBps / 100,
    minCommissionKopeks: cfg.minCommissionKopeks,
    minCommissionRub: cfg.minCommissionKopeks / 100,
    defaultDebtLimitKopeks: cfg.defaultDebtLimitKopeks,
    defaultDebtLimitRub: cfg.defaultDebtLimitKopeks / 100,
    warningThresholdRatio: cfg.warningThresholdRatio,
    warningThresholdPercent: Math.round(cfg.warningThresholdRatio * 100),
    autoUnblockOnSettlement: cfg.autoUnblockOnSettlement,
    autoBlockOverdueWorkers: cfg.autoBlockOverdueWorkers,
    overdueMinDebtKopeks: cfg.overdueMinDebtKopeks,
    overdueMinDebtRub: cfg.overdueMinDebtKopeks / 100,
    overdueWarningDays: cfg.overdueWarningDays,
    overdueCashBlockDays: cfg.overdueCashBlockDays,
    overdueAccountSuspendDays: cfg.overdueAccountSuspendDays,
    autoRemindersEnabled: cfg.autoRemindersEnabled,
    reminderCooldownHours: cfg.reminderCooldownHours,
  };
}

// ============================================================================
// 2. FASTIFY ROUTES
// ============================================================================

export default async function cashWalletRoutes(
  fastify: FastifyInstance,
): Promise<void> {
  // --------------------------------------------------------------------------
  //  ADMIN: Cash & Debt Overview Dashboard (Filterable + Searchable + KPIs)
  // --------------------------------------------------------------------------
  fastify.get(
    "/admin/cash/overview",
    { preHandler: [verifyAuth] },
    async (req: FastifyRequest, reply: FastifyReply) => {
      try {
        assertRole(req, ["ADMINISTRATOR", "SUPPORT"]);
        const { filter, search, page, limit } = AdminOverviewQuerySchema.parse(
          req.query,
        );
        const offset = (page - 1) * limit;

        let workersQuery = db
          .selectFrom("worker_wallets as w")
          .innerJoin("users as u", "u.id", "w.worker_id")
          .select([
            "w.worker_id",
            "u.name",
            "u.mobile",
            "u.image",
            "u.auth_status",
            "w.balance_kopeks",
            "w.debt_limit_kopeks",
            "w.can_accept_cash",
            "w.manual_cash_ban",
            "w.debt_blocked_at",
            "w.debt_since",
            "w.updated_at",
          ])
          .where("u.deleted_at", "is", null);

        if (filter === "DEBTORS") {
          workersQuery = workersQuery.where("w.balance_kopeks", "<", "0");
        } else if (filter === "BLOCKED") {
          workersQuery = workersQuery.where("w.can_accept_cash", "=", false);
        } else if (filter === "OVER_LIMIT") {
          workersQuery = workersQuery.where(
            sql<boolean>`w.balance_kopeks < 0 AND w.balance_kopeks <= w.debt_limit_kopeks`,
          );
        } else if (filter === "SUSPENDED") {
          workersQuery = workersQuery.where(
            "u.auth_status",
            "=",
            "SUSPENDED" as AuthStatus,
          );
        }

        if (search) {
          const pattern = `%${search}%`;
          workersQuery = workersQuery.where((eb) =>
            eb.or([
              eb("u.name", "ilike", pattern),
              eb("u.mobile", "ilike", pattern),
            ]),
          );
        }

        const [settings, summary, collectedSummary, debtors, openDisputes] =
          await Promise.all([
            cashSettingsService.getConfig(),

            db
              .selectFrom("worker_wallets")
              .select([
                sql<string>`COALESCE(SUM(CASE WHEN balance_kopeks < 0 THEN ABS(balance_kopeks) ELSE 0 END), 0)`.as(
                  "total_debt_kopeks",
                ),
                sql<string>`COUNT(*) FILTER (WHERE balance_kopeks < 0)`.as(
                  "debtor_count",
                ),
                sql<string>`COUNT(*) FILTER (WHERE can_accept_cash = FALSE)`.as(
                  "blocked_workers_count",
                ),
              ])
              .executeTakeFirstOrThrow(),

            db
              .selectFrom("worker_wallet_ledger")
              .select([
                sql<string>`COALESCE(SUM(CASE WHEN entry_type = 'DEBT_SETTLEMENT' THEN amount_kopeks ELSE 0 END), 0)`.as(
                  "total_settled_kopeks",
                ),
              ])
              .executeTakeFirstOrThrow(),

            workersQuery
              .orderBy("w.balance_kopeks", "asc")
              .limit(limit)
              .offset(offset)
              .execute(),

            db
              .selectFrom("jobs")
              .select([
                "id",
                "worker_id",
                "customer_id",
                "total_amount_kopeks",
                "platform_commission_kopeks",
                "cash_dispute_reason",
                "updated_at",
              ])
              .where("payment_status", "=", "DISPUTED")
              .orderBy("updated_at", "desc")
              .limit(50)
              .execute(),
          ]);

        const nowMs = Date.now();

        return reply.status(200).send({
          settings: serializeSettingsForUi(settings),
          summary: {
            totalDebtKopeks: Number(summary.total_debt_kopeks),
            totalSettledKopeks: Number(collectedSummary.total_settled_kopeks),
            debtorCount: Number(summary.debtor_count),
            blockedWorkersCount: Number(summary.blocked_workers_count),
            openDisputesCount: openDisputes.length,
          },
          debtors: debtors.map((d) => {
            const balanceKopeks = Number(d.balance_kopeks);
            const debtSince = d.debt_since ? new Date(d.debt_since) : null;
            const daysInDebt =
              balanceKopeks < 0 && debtSince
                ? Math.max(
                    0,
                    Math.floor((nowMs - debtSince.getTime()) / 86_400_000),
                  )
                : 0;

            return {
              worker_id: d.worker_id,
              name: d.name,
              mobile: d.mobile,
              image: d.image,
              auth_status: d.auth_status,
              balance_kopeks: balanceKopeks,
              due_kopeks: Math.max(0, -balanceKopeks),
              debt_limit_kopeks: Number(d.debt_limit_kopeks),
              can_accept_cash: d.can_accept_cash,
              manual_cash_ban: d.manual_cash_ban,
              debt_blocked_at: d.debt_blocked_at,
              debt_since: d.debt_since,
              days_in_debt: daysInDebt,
              updated_at: d.updated_at,
            };
          }),
          openDisputes: openDisputes.map((dispute) => ({
            ...dispute,
            total_amount_kopeks: Number(dispute.total_amount_kopeks),
            platform_commission_kopeks: Number(
              dispute.platform_commission_kopeks,
            ),
          })),
          page,
          limit,
        });
      } catch (error: unknown) {
        return handleRouteError(error, req, reply, "Admin Cash Overview Error");
      }
    },
  );

  // --------------------------------------------------------------------------
  //  ADMIN: GET Current Commission, Debt Cap & Overdue Settings
  // --------------------------------------------------------------------------
  fastify.get(
    "/admin/cash/settings",
    { preHandler: [verifyAuth] },
    async (req: FastifyRequest, reply: FastifyReply) => {
      try {
        assertRole(req, ["ADMINISTRATOR", "SUPPORT"]);
        const env = await cashSettingsService.getConfigWithMeta();

        return reply.status(200).send({
          settings: serializeSettingsForUi(env.config),
          meta: {
            updatedBy: env.updatedBy,
            updatedByName: env.updatedByName,
            updatedAt: env.updatedAt,
          },
        });
      } catch (error: unknown) {
        return handleRouteError(error, req, reply, "Get Cash Settings Error");
      }
    },
  );

  // --------------------------------------------------------------------------
  //  ADMIN: PATCH Commission, Debt Cap, Overdue Days & Notification Settings
  // --------------------------------------------------------------------------
  fastify.patch(
    "/admin/cash/settings",
    { preHandler: [verifyAuth] },
    async (req: FastifyRequest, reply: FastifyReply) => {
      try {
        assertRole(req, ["ADMINISTRATOR"]);
        const adminId = getSafeUserId(req);
        const body = UpdateCashSettingsSchema.parse(req.body);

        const current = await cashSettingsService.getConfig();
        const nextWarnDays =
          body.overdueWarningDays ?? current.overdueWarningDays;
        const nextBlockDays =
          body.overdueCashBlockDays ?? current.overdueCashBlockDays;
        const nextSuspendDays =
          body.overdueAccountSuspendDays ?? current.overdueAccountSuspendDays;

        if (nextBlockDays < nextWarnDays) {
          throw new HttpError(
            400,
            "overdueCashBlockDays не может быть меньше overdueWarningDays",
          );
        }
        if (nextSuspendDays > 0 && nextSuspendDays < nextBlockDays) {
          throw new HttpError(
            400,
            "overdueAccountSuspendDays не может быть меньше overdueCashBlockDays",
          );
        }

        const patch: Partial<PlatformCashConfig> = {
          ...(body.cashEnabled !== undefined && {
            cashEnabled: body.cashEnabled,
          }),
          ...(body.maxCashOrderRub !== undefined && {
            maxCashOrderKopeks: Math.round(body.maxCashOrderRub * 100),
          }),
          ...(body.cashCommissionPercent !== undefined && {
            cashCommissionBps: Math.round(body.cashCommissionPercent * 100),
          }),
          ...(body.cardCommissionPercent !== undefined && {
            cardCommissionBps: Math.round(body.cardCommissionPercent * 100),
          }),
          ...(body.minCommissionRub !== undefined && {
            minCommissionKopeks: Math.round(body.minCommissionRub * 100),
          }),
          ...(body.defaultDebtLimitRub !== undefined && {
            defaultDebtLimitKopeks: Math.round(body.defaultDebtLimitRub * 100),
          }),
          ...(body.warningThresholdPercent !== undefined && {
            warningThresholdRatio: body.warningThresholdPercent / 100,
          }),
          ...(body.autoUnblockOnSettlement !== undefined && {
            autoUnblockOnSettlement: body.autoUnblockOnSettlement,
          }),
          ...(body.autoBlockOverdueWorkers !== undefined && {
            autoBlockOverdueWorkers: body.autoBlockOverdueWorkers,
          }),
          ...(body.overdueMinDebtRub !== undefined && {
            overdueMinDebtKopeks: Math.round(body.overdueMinDebtRub * 100),
          }),
          ...(body.overdueWarningDays !== undefined && {
            overdueWarningDays: body.overdueWarningDays,
          }),
          ...(body.overdueCashBlockDays !== undefined && {
            overdueCashBlockDays: body.overdueCashBlockDays,
          }),
          ...(body.overdueAccountSuspendDays !== undefined && {
            overdueAccountSuspendDays: body.overdueAccountSuspendDays,
          }),
          ...(body.autoRemindersEnabled !== undefined && {
            autoRemindersEnabled: body.autoRemindersEnabled,
          }),
          ...(body.reminderCooldownHours !== undefined && {
            reminderCooldownHours: body.reminderCooldownHours,
          }),
        };

        const env = await cashSettingsService.updateConfig(adminId, patch);

        return reply.status(200).send({
          message: "Настройки комиссий и блокировок сохранены",
          settings: serializeSettingsForUi(env.config),
          meta: {
            updatedBy: env.updatedBy,
            updatedByName: env.updatedByName,
            updatedAt: env.updatedAt,
          },
        });
      } catch (error: unknown) {
        return handleRouteError(
          error,
          req,
          reply,
          "Update Cash Settings Error",
        );
      }
    },
  );

  // --------------------------------------------------------------------------
  //  ADMIN: Bulk-Apply Default Debt Limit (Preserves Overdue-Day Blocks)
  // --------------------------------------------------------------------------
  fastify.post(
    "/admin/cash/settings/apply-default-limit",
    { preHandler: [verifyAuth] },
    async (req: FastifyRequest, reply: FastifyReply) => {
      try {
        assertRole(req, ["ADMINISTRATOR"]);
        const { overwriteCustomLimits, previousDefaultLimitRub } =
          BulkApplyLimitSchema.parse(req.body ?? {});
        const cfg = await cashSettingsService.getConfig();
        const newLimit = cfg.defaultDebtLimitKopeks;
        const overdueCutoff = new Date(
          Date.now() - cfg.overdueCashBlockDays * 86_400_000,
        );
        const minOverdueDebt = -cfg.overdueMinDebtKopeks;

        // Keep overdue-blocked workers blocked even if their ruble cap was raised
        const isOverdueExpr = cfg.autoBlockOverdueWorkers
          ? sql<boolean>`(balance_kopeks <= ${minOverdueDebt} AND debt_since IS NOT NULL AND debt_since <= ${overdueCutoff})`
          : sql<boolean>`FALSE`;

        let query = db.updateTable("worker_wallets").set({
          debt_limit_kopeks: newLimit,
          can_accept_cash: sql<boolean>`NOT manual_cash_ban AND NOT ((balance_kopeks < 0 AND balance_kopeks <= ${newLimit}) OR ${isOverdueExpr})`,
          debt_blocked_at: sql<Date | null>`CASE WHEN (balance_kopeks < 0 AND balance_kopeks <= ${newLimit}) OR ${isOverdueExpr} THEN COALESCE(debt_blocked_at, now()) ELSE NULL END`,
          updated_at: new Date(),
        });

        if (!overwriteCustomLimits && previousDefaultLimitRub !== undefined) {
          query = query.where(
            "debt_limit_kopeks",
            "=",
            String(Math.round(previousDefaultLimitRub * 100)),
          );
        }

        const result = await query.executeTakeFirst();
        const updatedCount = Number(result.numUpdatedRows ?? 0);

        return reply.status(200).send({
          message: `Новый лимит применен к ${updatedCount} кошелькам`,
          updatedCount,
          appliedDebtLimitRub: newLimit / 100,
        });
      } catch (error: unknown) {
        return handleRouteError(
          error,
          req,
          reply,
          "Apply Default Debt Limit Error",
        );
      }
    },
  );

  // --------------------------------------------------------------------------
  //  ADMIN: Preview (dryRun: true) or Execute Overdue Enforcement Immediately
  // --------------------------------------------------------------------------
  fastify.post(
    "/admin/cash/settings/run-overdue-check",
    { preHandler: [verifyAuth] },
    async (req: FastifyRequest, reply: FastifyReply) => {
      try {
        assertRole(req, ["ADMINISTRATOR"]);
        const { dryRun } = RunOverdueCheckSchema.parse(req.body ?? {});
        const report = await cashSettingsService.runOverdueDebtEnforcement({
          dryRun,
        });

        return reply.status(200).send({
          message: dryRun
            ? "Предварительный расчет просроченных задолженностей выполнен"
            : "Проверка просроченных задолженностей выполнена",
          report,
        });
      } catch (error: unknown) {
        return handleRouteError(
          error,
          req,
          reply,
          "Run Overdue Debt Check Error",
        );
      }
    },
  );

  // --------------------------------------------------------------------------
  //  ADMIN: Record Offline / SBP Debt Settlement (+ FCM & In-App Receipt)
  // --------------------------------------------------------------------------
  fastify.post(
    "/admin/workers/:workerId/settle-debt",
    { preHandler: [verifyAuth] },
    async (req: FastifyRequest, reply: FastifyReply) => {
      try {
        assertRole(req, ["ADMINISTRATOR"]);
        const adminId = getSafeUserId(req);
        const { workerId } = WorkerIdParams.parse(req.params);
        const body = AdminSettleDebtSchema.parse(req.body);

        await assertWorkerExists(workerId);

        const amountKopeks = Math.round(body.amountRub * 100);

        const snapshot = await workerWalletService.applyLedgerEntry({
          workerId,
          entryType: "DEBT_SETTLEMENT",
          amountKopeks,
          idempotencyKey: `settlement:${workerId}:${body.reference}`,
          createdBy: adminId,
          note: body.note ?? `Погашение комиссии (${body.reference})`,
          metadata: {
            reference: body.reference,
            paymentChannel: body.paymentChannel,
          },
        });

        if (!snapshot.alreadyProcessed) {
          await notifyWorkerSettlementReceived({
            workerId,
            amountKopeks,
            newBalanceKopeks: snapshot.balanceKopeks,
            reference: body.reference,
          });
        }

        return reply.status(200).send({
          message: snapshot.alreadyProcessed
            ? "Платеж с таким номером уже учтен"
            : "Баланс исполнителя обновлен",
          wallet: snapshot,
        });
      } catch (error: unknown) {
        return handleRouteError(error, req, reply, "Admin Settle Debt Error");
      }
    },
  );

  // --------------------------------------------------------------------------
  //  ADMIN: Manual Wallet Adjustment (Waiver / Credit / Penalty Debit)
  // --------------------------------------------------------------------------
  fastify.post(
    "/admin/workers/:workerId/adjust",
    { preHandler: [verifyAuth] },
    async (req: FastifyRequest, reply: FastifyReply) => {
      try {
        assertRole(req, ["ADMINISTRATOR"]);
        const adminId = getSafeUserId(req);
        const { workerId } = WorkerIdParams.parse(req.params);
        const body = AdminAdjustWalletSchema.parse(req.body);

        await assertWorkerExists(workerId);

        const amountKopeks = Math.round(body.amountRub * 100);

        const snapshot = await workerWalletService.applyLedgerEntry({
          workerId,
          entryType: body.entryType as WalletLedgerEntryType,
          amountKopeks,
          idempotencyKey: `adjust:${workerId}:${body.reference}`,
          createdBy: adminId,
          note: body.note,
          metadata: { reference: body.reference },
        });

        if (!snapshot.alreadyProcessed) {
          const remainingDebt = Math.max(0, -snapshot.balanceKopeks);
          await notifyUser({
            userId: workerId,
            title: "Корректировка баланса кошелька",
            body: `${body.note}. Текущий долг по комиссии: ${(remainingDebt / 100).toFixed(0)} ₽.`,
            type: "SYSTEM",
            dedupeKey: `adjust_notif:${workerId}:${body.reference}`,
            data: {
              url: "/wallet",
              subType: "WALLET_ADJUSTED",
              amountKopeks,
              balanceKopeks: snapshot.balanceKopeks,
            },
          });
        }

        return reply.status(200).send({
          message: snapshot.alreadyProcessed
            ? "Корректировка с таким номером уже учтена"
            : "Корректировка баланса выполнена",
          wallet: snapshot,
        });
      } catch (error: unknown) {
        return handleRouteError(error, req, reply, "Admin Adjust Wallet Error");
      }
    },
  );

  // --------------------------------------------------------------------------
  //  ADMIN: Update Debt Cap, Manual Cash Ban, or Overdue Grace Period
  // --------------------------------------------------------------------------
  fastify.patch(
    "/admin/workers/:workerId/cash-policy",
    { preHandler: [verifyAuth] },
    async (req: FastifyRequest, reply: FastifyReply) => {
      try {
        assertRole(req, ["ADMINISTRATOR"]);
        const { workerId } = WorkerIdParams.parse(req.params);
        const body = AdminUpdatePolicySchema.parse(req.body);

        await assertWorkerExists(workerId);

        const snapshot = await workerWalletService.updateWorkerCashPolicy({
          workerId,
          debtLimitKopeks:
            body.debtLimitRub !== undefined
              ? Math.round(body.debtLimitRub * 100)
              : undefined,
          manualCashBan: body.manualCashBan,
          resetOverdueClock: body.resetOverdueClock,
        });

        if (snapshot.manualBanChanged) {
          await notifyWorkerManualCashPolicy({
            workerId,
            manualCashBan: snapshot.manualCashBan,
            canAcceptCash: snapshot.canAcceptCash,
            reason: body.reason,
          });
        }

        return reply.status(200).send({
          message: "Политика наличных обновлена",
          wallet: snapshot,
        });
      } catch (error: unknown) {
        return handleRouteError(
          error,
          req,
          reply,
          "Admin Update Cash Policy Error",
        );
      }
    },
  );

  // --------------------------------------------------------------------------
  //  ADMIN: Send Due-Commission Reminder to Single Worker (FCM + In-App)
  // --------------------------------------------------------------------------
  fastify.post(
    "/admin/workers/:workerId/remind-due",
    { preHandler: [verifyAuth] },
    async (req: FastifyRequest, reply: FastifyReply) => {
      try {
        assertRole(req, ["ADMINISTRATOR", "SUPPORT"]);
        const { workerId } = WorkerIdParams.parse(req.params);
        const { customMessage } = AdminRemindSchema.parse(req.body ?? {});

        await assertWorkerExists(workerId);

        // 1-hour anti-spam cooldown per worker for manual reminders
        const cooldownKey = `cash_remind_cooldown:${workerId}`;
        const ttl = await redis.ttl(cooldownKey);
        if (ttl > 0) {
          return reply.status(429).send({
            error: `Напоминание уже отправлено. Повторно через ${Math.ceil(ttl / 60)} мин.`,
            retryAfter: ttl,
          });
        }

        const [cfg, wallet] = await Promise.all([
          cashSettingsService.getConfig(),
          db
            .selectFrom("worker_wallets")
            .select(["balance_kopeks", "debt_limit_kopeks"])
            .where("worker_id", "=", workerId)
            .executeTakeFirst(),
        ]);

        const balanceKopeks = Number(wallet?.balance_kopeks ?? 0);
        if (balanceKopeks >= 0) {
          return reply
            .status(400)
            .send({ error: "У исполнителя нет задолженности по комиссии" });
        }

        await redis.set(cooldownKey, "1", "EX", 3600);

        const sent = await notifyWorkerCommissionDue({
          workerId,
          event: "REMINDER",
          balanceKopeks,
          debtLimitKopeks: Number(
            wallet?.debt_limit_kopeks ?? cfg.defaultDebtLimitKopeks,
          ),
          customBody: customMessage,
          dedupeKey: `manual_remind:${workerId}:${Math.floor(Date.now() / 3_600_000)}`,
          dedupeTtlSec: 3600,
        });

        return reply.status(200).send({
          message: "Напоминание отправлено исполнителю",
          sent,
        });
      } catch (error: unknown) {
        return handleRouteError(
          error,
          req,
          reply,
          "Admin Remind Worker Due Error",
        );
      }
    },
  );

  // --------------------------------------------------------------------------
  //  ADMIN: Bulk-Remind All Overdue / High-Debt Workers (FCM + In-App)
  // --------------------------------------------------------------------------
  fastify.post(
    "/admin/cash/remind-overdue",
    { preHandler: [verifyAuth] },
    async (req: FastifyRequest, reply: FastifyReply) => {
      try {
        assertRole(req, ["ADMINISTRATOR"]);
        const settings = await cashSettingsService.getConfig();

        const overdueWallets = await db
          .selectFrom("worker_wallets as w")
          .innerJoin("users as u", "u.id", "w.worker_id")
          .select(["w.worker_id", "w.balance_kopeks", "w.debt_limit_kopeks"])
          .where("u.deleted_at", "is", null)
          .where("w.balance_kopeks", "<", "0")
          .where(
            sql<boolean>`w.balance_kopeks <= (w.debt_limit_kopeks * ${settings.warningThresholdRatio})`,
          )
          .execute();

        let sentCount = 0;
        let skippedCooldown = 0;

        for (const w of overdueWallets) {
          const cooldownKey = `cash_remind_cooldown:${w.worker_id}`;
          const acquired = await redis.set(cooldownKey, "1", "EX", 3600, "NX");
          if (!acquired) {
            skippedCooldown++;
            continue;
          }

          await notifyWorkerCommissionDue({
            workerId: w.worker_id,
            event: "REMINDER",
            balanceKopeks: Number(w.balance_kopeks),
            debtLimitKopeks: Number(w.debt_limit_kopeks),
            dedupeKey: `bulk_remind:${w.worker_id}:${Math.floor(Date.now() / 3_600_000)}`,
            dedupeTtlSec: 3600,
          });
          sentCount++;
        }

        return reply.status(200).send({
          message: `Отправлено напоминаний: ${sentCount}`,
          sentCount,
          skippedCooldown,
          totalEligible: overdueWallets.length,
        });
      } catch (error: unknown) {
        return handleRouteError(
          error,
          req,
          reply,
          "Admin Bulk Remind Overdue Error",
        );
      }
    },
  );

  // --------------------------------------------------------------------------
  //  ADMIN: Unsuspend Overdue Worker Account (+ Optional Grace Period Reset)
  // --------------------------------------------------------------------------
  fastify.post(
    "/admin/workers/:workerId/unsuspend",
    { preHandler: [verifyAuth] },
    async (req: FastifyRequest, reply: FastifyReply) => {
      try {
        assertRole(req, ["ADMINISTRATOR"]);
        const { workerId } = WorkerIdParams.parse(req.params);
        const { grantGracePeriod, note } = UnsuspendWorkerBody.parse(
          req.body ?? {},
        );

        await db.transaction().execute(async (tx) => {
          const updatedUser = await tx
            .updateTable("users")
            .set({
              auth_status: "ACTIVE" as AuthStatus,
              updated_at: new Date(),
            })
            .where("id", "=", workerId)
            .where("deleted_at", "is", null)
            .returning(["id"])
            .executeTakeFirst();

          if (!updatedUser) {
            throw new HttpError(404, "Исполнитель не найден");
          }

          if (grantGracePeriod) {
            // Reset overdue clock and restore cash eligibility if not manually banned or over ruble cap
            await tx
              .updateTable("worker_wallets")
              .set({
                debt_since: sql<Date | null>`CASE WHEN balance_kopeks < 0 THEN now() ELSE NULL END`,
                can_accept_cash: sql<boolean>`NOT manual_cash_ban AND NOT (balance_kopeks < 0 AND balance_kopeks <= debt_limit_kopeks)`,
                debt_blocked_at: sql<Date | null>`CASE WHEN balance_kopeks < 0 AND balance_kopeks <= debt_limit_kopeks THEN COALESCE(debt_blocked_at, now()) ELSE NULL END`,
                updated_at: new Date(),
              })
              .where("worker_id", "=", workerId)
              .execute();
          }
        });

        await notifyUser({
          userId: workerId,
          title: "Доступ к аккаунту восстановлен",
          body:
            note ||
            "Администратор снял блокировку аккаунта. Пожалуйста, погасите оставшуюся комиссию вовремя.",
          type: "SYSTEM",
          data: { url: "/wallet", subType: "ACCOUNT_UNSUSPENDED" },
        });

        return reply.status(200).send({
          message: "Аккаунт исполнителя разблокирован",
        });
      } catch (error: unknown) {
        return handleRouteError(
          error,
          req,
          reply,
          "Admin Unsuspend Worker Error",
        );
      }
    },
  );

  // --------------------------------------------------------------------------
  //  ADMIN: Resolve Cash Dispute (Confirm Paid OR Reverse Commission)
  // --------------------------------------------------------------------------
  fastify.post(
    "/admin/jobs/:id/resolve-cash-dispute",
    { preHandler: [verifyAuth] },
    async (req: FastifyRequest, reply: FastifyReply) => {
      try {
        assertRole(req, ["ADMINISTRATOR"]);
        const adminId = getSafeUserId(req);
        const { id: jobId } = JobIdParams.parse(req.params);
        const { resolution, note } = AdminResolveDisputeSchema.parse(req.body);

        // Pre-fetch config outside the DB transaction to avoid nested pool queries
        const cashConfig = await cashSettingsService.getConfig();

        const outcome = await db.transaction().execute(async (tx) => {
          const job = await tx
            .selectFrom("jobs")
            .select([
              "id",
              "customer_id",
              "worker_id",
              "payment_method",
              "payment_status",
              "platform_commission_kopeks",
            ])
            .where("id", "=", jobId)
            .forUpdate()
            .executeTakeFirst();

          if (!job) throw new HttpError(404, "Заказ не найден");
          if (job.payment_method !== "CASH") {
            throw new HttpError(400, "Заказ не является наличным");
          }
          if (job.payment_status !== "DISPUTED") {
            throw new HttpError(
              409,
              "Спор по этому заказу уже закрыт или не открыт",
            );
          }

          let snapshot = null;

          if (
            resolution === "REVERSE_COMMISSION" &&
            job.worker_id &&
            Number(job.platform_commission_kopeks) > 0
          ) {
            snapshot = await workerWalletService.applyLedgerEntryInTx(
              tx,
              {
                workerId: job.worker_id,
                jobId: job.id,
                entryType: "DISPUTE_REVERSAL",
                amountKopeks: Number(job.platform_commission_kopeks),
                idempotencyKey: `dispute_rev:${job.id}`,
                createdBy: adminId,
                note: `Возврат комиссии по спору #${job.id.slice(0, 8)}: ${note}`,
              },
              cashConfig,
            );
          }

          await tx
            .updateTable("jobs")
            .set({
              payment_status:
                resolution === "CONFIRM_PAID" ? "CASH_CONFIRMED" : "CANCELED",
              cash_dispute_reason: note,
              updated_at: new Date(),
            })
            .where("id", "=", job.id)
            .execute();

          return {
            customerId: job.customer_id,
            workerId: job.worker_id,
            walletSnapshot: snapshot,
          };
        });

        await invalidateJobCaches({
          customerId: outcome.customerId,
          workerId: outcome.workerId,
        });

        await workerWalletService.publishPostCommitEvents(
          outcome.walletSnapshot,
        );

        if (outcome.workerId) {
          await notifyUser({
            userId: outcome.workerId,
            title: "Спор по наличной оплате решен",
            body:
              resolution === "REVERSE_COMMISSION"
                ? `Комиссия по заказу #${jobId.slice(0, 8)} возвращена на баланс. Комментарий: ${note}`
                : `Оплата по заказу #${jobId.slice(0, 8)} подтверждена администратором. Комментарий: ${note}`,
            type: "SYSTEM",
            dedupeKey: `dispute_resolved:${jobId}`,
            data: { url: "/wallet", jobId, resolution },
          });
        }

        return reply.status(200).send({
          message: "Спор по наличной оплате закрыт",
          wallet: outcome.walletSnapshot,
        });
      } catch (error: unknown) {
        return handleRouteError(
          error,
          req,
          reply,
          "Admin Resolve Cash Dispute Error",
        );
      }
    },
  );

  // --------------------------------------------------------------------------
  //  ADMIN / WORKER: Immutable Ledger History (Paginated + Admin Name)
  // --------------------------------------------------------------------------
  fastify.get(
    "/admin/workers/:workerId/ledger",
    { preHandler: [verifyAuth] },
    async (req: FastifyRequest, reply: FastifyReply) => {
      try {
        const requesterId = getSafeUserId(req);
        const { workerId } = WorkerIdParams.parse(req.params);
        const { limit, offset } = LedgerQuerySchema.parse(req.query);
        const isAdmin =
          req.userRole === "ADMINISTRATOR" || req.userRole === "SUPPORT";

        if (!isAdmin && requesterId !== workerId) {
          throw new HttpError(403, "Forbidden");
        }

        const [settings, wallet, entries] = await Promise.all([
          cashSettingsService.getConfig(),
          db
            .selectFrom("worker_wallets")
            .selectAll()
            .where("worker_id", "=", workerId)
            .executeTakeFirst(),
          db
            .selectFrom("worker_wallet_ledger as l")
            .leftJoin("users as admin", "admin.id", "l.created_by")
            .select([
              "l.id",
              "l.worker_id",
              "l.job_id",
              "l.entry_type",
              "l.amount_kopeks",
              "l.balance_before_kopeks",
              "l.balance_after_kopeks",
              "l.idempotency_key",
              "l.created_by",
              "l.note",
              "l.metadata",
              "l.created_at",
              "admin.name as created_by_name",
            ])
            .where("l.worker_id", "=", workerId)
            .orderBy("l.created_at", "desc")
            .limit(limit)
            .offset(offset)
            .execute(),
        ]);

        const normalizedWallet = wallet
          ? {
              worker_id: wallet.worker_id,
              balance_kopeks: Number(wallet.balance_kopeks),
              debt_limit_kopeks: Number(wallet.debt_limit_kopeks),
              can_accept_cash: wallet.can_accept_cash,
              manual_cash_ban: wallet.manual_cash_ban,
              debt_blocked_at: wallet.debt_blocked_at,
              debt_since: wallet.debt_since,
            }
          : {
              worker_id: workerId,
              balance_kopeks: 0,
              debt_limit_kopeks: settings.defaultDebtLimitKopeks,
              can_accept_cash: true,
              manual_cash_ban: false,
              debt_blocked_at: null,
              debt_since: null,
            };

        return reply.status(200).send({
          wallet: normalizedWallet,
          entries: entries.map((e) => ({
            ...e,
            amount_kopeks: Number(e.amount_kopeks),
            balance_before_kopeks: Number(e.balance_before_kopeks),
            balance_after_kopeks: Number(e.balance_after_kopeks),
          })),
        });
      } catch (error: unknown) {
        return handleRouteError(error, req, reply, "Get Worker Ledger Error");
      }
    },
  );
}
