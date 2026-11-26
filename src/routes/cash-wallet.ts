import { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { sql } from "kysely";
import { z } from "zod";
import { db } from "../db/index.js";
import type { UserRole } from "../db/types.js";
import { verifyAuth } from "../middlewares/auth.js";
import { redis, invalidateKeys, invalidatePattern } from "../libs/redis.js";
import { notifyUser } from "../services/notification.js";
import { workerWalletService } from "../services/worker-wallet.service.js";

// ============================================================================
// 1. CONSTANTS, VALIDATION SCHEMAS & HELPERS
// ============================================================================

const MAX_CASH_ORDER_KOPEKS = 1_000_000; // 10,000.00 RUB cap for cash orders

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

const CustomerConfirmCashSchema = z.object({
  confirmed: z.boolean(),
  disputeReason: z.string().trim().min(5).max(500).optional(),
});

const AdminSettleDebtSchema = z.object({
  amountRub: z.number().positive().max(1_000_000),
  reference: z.string().trim().min(3).max(120),
  note: z.string().trim().max(300).optional(),
});

const AdminUpdatePolicySchema = z
  .object({
    debtLimitRub: z.number().max(0).min(-100_000).optional(),
    manualCashBan: z.boolean().optional(),
  })
  .refine(
    (v) => v.debtLimitRub !== undefined || v.manualCashBan !== undefined,
    { message: "Укажите debtLimitRub или manualCashBan" },
  );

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

const publishEvent = async (
  eventType: string,
  payload: Record<string, unknown>,
  req: FastifyRequest,
): Promise<void> => {
  try {
    await redis.xadd(
      "system_events",
      "MAXLEN",
      "~",
      "10000",
      "*",
      "event_type",
      eventType,
      "payload",
      JSON.stringify(payload),
    );
  } catch (err: unknown) {
    req.log.warn(err, `Failed to publish ${eventType}`);
  }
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

// ============================================================================
// 2. FASTIFY ROUTES
// ============================================================================

export default async function cashWalletRoutes(
  fastify: FastifyInstance,
): Promise<void> {
  // // --------------------------------------------------------------------------
  // // 1. CUSTOMER: Select CASH payment after worker completes the job
  // // --------------------------------------------------------------------------
  // fastify.post(
  //   "/jobs/:id/select-cash-payment",
  //   { preHandler: [verifyAuth] },
  //   async (req: FastifyRequest, reply: FastifyReply) => {
  //     try {
  //       assertRole(req, ["CUSTOMER"]);
  //       const customerId = getSafeUserId(req);
  //       const { id: jobId } = JobIdParams.parse(req.params);

  //       const result = await db.transaction().execute(async (tx) => {
  //         const job = await tx
  //           .selectFrom("jobs")
  //           .select([
  //             "id",
  //             "customer_id",
  //             "worker_id",
  //             "status",
  //             "budget",
  //             "payment_status",
  //             "total_amount_kopeks",
  //             "platform_commission_kopeks",
  //           ])
  //           .where("id", "=", jobId)
  //           .forUpdate()
  //           .executeTakeFirst();

  //         if (!job) throw new HttpError(404, "Заказ не найден");
  //         if (job.customer_id !== customerId) {
  //           throw new HttpError(403, "Нет доступа");
  //         }
  //         if (job.status !== "COMPLETED") {
  //           throw new HttpError(
  //             400,
  //             "Выбор оплаты доступен после завершения работы",
  //           );
  //         }
  //         if (
  //           job.payment_status === "PAID" ||
  //           job.payment_status === "CAPTURED" ||
  //           job.payment_status === "CASH_CONFIRMED"
  //         ) {
  //           throw new HttpError(400, "Заказ уже оплачен");
  //         }

  //         const totalKopeks =
  //           Number(job.total_amount_kopeks) > 0
  //             ? Number(job.total_amount_kopeks)
  //             : Math.round(job.budget * 100);

  //         if (totalKopeks <= 0) {
  //           throw new HttpError(400, "Сумма заказа не указана");
  //         }

  //         if (totalKopeks > MAX_CASH_ORDER_KOPEKS) {
  //           throw new HttpError(
  //             400,
  //             "Оплата наличными доступна только для заказов до 10 000 ₽. Оплатите картой.",
  //           );
  //         }

  //         let commissionKopeks = Number(job.platform_commission_kopeks);
  //         if (commissionKopeks <= 0) {
  //           const settings = await tx
  //             .selectFrom("platform_finance_settings")
  //             .select(["default_commission_bps"])
  //             .where("id", "=", 1)
  //             .executeTakeFirst();

  //           const bps = settings?.default_commission_bps ?? 1000;
  //           commissionKopeks = Math.round((totalKopeks * bps) / 10_000);
  //         }

  //         // Verify assigned worker is eligible to accept cash
  //         if (job.worker_id) {
  //           const cashCheck =
  //             await workerWalletService.assertWorkerCanAcceptCash(
  //               job.worker_id,
  //               commissionKopeks,
  //             );
  //           if (!cashCheck.allowed) {
  //             throw new HttpError(
  //               403,
  //               "Оплата наличными недоступна для этого исполнителя. Пожалуйста, оплатите картой.",
  //             );
  //           }
  //         }

  //         await tx
  //           .updateTable("jobs")
  //           .set({
  //             payment_method: "CASH",
  //             payment_status: "CASH_DUE",
  //             total_amount_kopeks: totalKopeks,
  //             platform_commission_kopeks: commissionKopeks,
  //             updated_at: new Date(),
  //           })
  //           .where("id", "=", job.id)
  //           .execute();

  //         return {
  //           jobId: job.id,
  //           customerId: job.customer_id,
  //           workerId: job.worker_id,
  //           totalKopeks,
  //         };
  //       });

  //       await invalidateJobCaches({
  //         customerId: result.customerId,
  //         workerId: result.workerId,
  //       });

  //       if (result.workerId) {
  //         await notifyUser({
  //           userId: result.workerId,
  //           title: "Клиент выбрал оплату наличными",
  //           body: `Заказ #${result.jobId.slice(0, 8)}: получите ${(result.totalKopeks / 100).toFixed(0)} ₽ наличными и нажмите «Наличные получены».`,
  //           type: "ALERT",
  //           dedupeKey: `worker_cash_selected:${result.jobId}`,
  //           data: {
  //             jobId: result.jobId,
  //             url: `/jobs/${result.jobId}`,
  //             subType: "WORKER_CASH_COLLECTION_REQUIRED",
  //           },
  //         });
  //       }

  //       return reply.status(200).send({
  //         paymentMethod: "CASH",
  //         paymentStatus: "CASH_DUE",
  //       });
  //     } catch (error: unknown) {
  //       return handleRouteError(
  //         error,
  //         req,
  //         reply,
  //         "Customer Select Cash Payment Error",
  //       );
  //     }
  //   },
  // );

  // // --------------------------------------------------------------------------
  // // 2. WORKER: Confirm cash received -> atomically debit platform commission
  // // --------------------------------------------------------------------------
  // fastify.post(
  //   "/jobs/:id/worker-confirm-cash",
  //   { preHandler: [verifyAuth] },
  //   async (req: FastifyRequest, reply: FastifyReply) => {
  //     try {
  //       assertRole(req, ["WORKER"]);
  //       const workerId = getSafeUserId(req);
  //       const { id: jobId } = JobIdParams.parse(req.params);

  //       const outcome = await db.transaction().execute(async (tx) => {
  //         const job = await tx
  //           .selectFrom("jobs")
  //           .select([
  //             "id",
  //             "worker_id",
  //             "customer_id",
  //             "status",
  //             "payment_method",
  //             "payment_status",
  //             "budget",
  //             "total_amount_kopeks",
  //             "platform_commission_kopeks",
  //             "worker_cash_confirmed_at",
  //           ])
  //           .where("id", "=", jobId)
  //           .forUpdate()
  //           .executeTakeFirst();

  //         if (!job) throw new HttpError(404, "Заказ не найден");
  //         if (job.worker_id !== workerId) {
  //           throw new HttpError(403, "Нет доступа к этому заказу");
  //         }
  //         if (job.payment_method !== "CASH") {
  //           throw new HttpError(400, "Заказ не предполагает оплату наличными");
  //         }
  //         if (job.status !== "COMPLETED") {
  //           throw new HttpError(400, "Сначала завершите выполнение заказа");
  //         }

  //         let totalKopeks = Number(job.total_amount_kopeks);
  //         let commissionKopeks = Number(job.platform_commission_kopeks);

  //         if (totalKopeks <= 0 && job.budget > 0) {
  //           totalKopeks = Math.round(job.budget * 100);
  //         }

  //         if (commissionKopeks <= 0 && totalKopeks > 0) {
  //           const settings = await tx
  //             .selectFrom("platform_finance_settings")
  //             .select(["default_commission_bps"])
  //             .where("id", "=", 1)
  //             .executeTakeFirst();

  //           const bps = settings?.default_commission_bps ?? 1000;
  //           commissionKopeks = Math.round((totalKopeks * bps) / 10_000);
  //         }

  //         const walletSnapshot =
  //           commissionKopeks > 0
  //             ? await workerWalletService.applyLedgerEntryInTx(tx, {
  //                 workerId,
  //                 jobId: job.id,
  //                 entryType: "CASH_COMMISSION_DEBIT",
  //                 amountKopeks: -commissionKopeks,
  //                 idempotencyKey: `cash_comm:${job.id}`,
  //                 createdBy: workerId,
  //                 note: `Комиссия платформы за наличный заказ #${job.id.slice(0, 8)}`,
  //                 metadata: { totalAmountKopeks: totalKopeks },
  //               })
  //             : null;

  //         const firstConfirmation = !job.worker_cash_confirmed_at;
  //         if (firstConfirmation) {
  //           await tx
  //             .updateTable("jobs")
  //             .set({
  //               total_amount_kopeks: totalKopeks,
  //               platform_commission_kopeks: commissionKopeks,
  //               worker_cash_confirmed_at: new Date(),
  //               payment_status:
  //                 job.payment_status === "CASH_CONFIRMED"
  //                   ? "CASH_CONFIRMED"
  //                   : "CASH_DUE",
  //               updated_at: new Date(),
  //             })
  //             .where("id", "=", job.id)
  //             .execute();
  //         }

  //         return {
  //           jobId: job.id,
  //           customerId: job.customer_id,
  //           totalKopeks,
  //           firstConfirmation,
  //           walletSnapshot,
  //         };
  //       });

  //       await invalidateJobCaches({
  //         customerId: outcome.customerId,
  //         workerId,
  //       });

  //       await workerWalletService.publishPostCommitEvents(
  //         outcome.walletSnapshot,
  //       );

  //       if (outcome.firstConfirmation) {
  //         await publishEvent(
  //           "CUSTOMER_CASH_CONFIRM_REQUIRED",
  //           {
  //             jobId: outcome.jobId,
  //             customerId: outcome.customerId,
  //             amountKopeks: outcome.totalKopeks,
  //           },
  //           req,
  //         );
  //       }

  //       return reply.status(200).send({
  //         message: "Оплата наличными зафиксирована",
  //         wallet: outcome.walletSnapshot,
  //       });
  //     } catch (error: unknown) {
  //       return handleRouteError(error, req, reply, "Worker Confirm Cash Error");
  //     }
  //   },
  // );

  // // --------------------------------------------------------------------------
  // // 3. CUSTOMER: Confirm cash paid OR open dispute
  // // --------------------------------------------------------------------------
  // fastify.post(
  //   "/jobs/:id/customer-confirm-cash",
  //   { preHandler: [verifyAuth] },
  //   async (req: FastifyRequest, reply: FastifyReply) => {
  //     try {
  //       assertRole(req, ["CUSTOMER"]);
  //       const customerId = getSafeUserId(req);
  //       const { id: jobId } = JobIdParams.parse(req.params);
  //       const { confirmed, disputeReason } = CustomerConfirmCashSchema.parse(
  //         req.body,
  //       );

  //       const job = await db
  //         .selectFrom("jobs")
  //         .select([
  //           "id",
  //           "customer_id",
  //           "worker_id",
  //           "payment_method",
  //           "payment_status",
  //         ])
  //         .where("id", "=", jobId)
  //         .executeTakeFirst();

  //       if (!job) throw new HttpError(404, "Заказ не найден");
  //       if (job.customer_id !== customerId) {
  //         throw new HttpError(403, "Нет доступа");
  //       }
  //       if (job.payment_method !== "CASH") {
  //         throw new HttpError(400, "Заказ не является наличным");
  //       }

  //       if (confirmed) {
  //         await db
  //           .updateTable("jobs")
  //           .set({
  //             payment_status: "CASH_CONFIRMED",
  //             customer_cash_confirmed_at: new Date(),
  //             updated_at: new Date(),
  //           })
  //           .where("id", "=", jobId)
  //           .execute();

  //         await invalidateJobCaches({
  //           customerId,
  //           workerId: job.worker_id,
  //         });

  //         return reply.status(200).send({ status: "CASH_CONFIRMED" });
  //       }

  //       const reason = disputeReason ?? "Спор по оплате наличными";

  //       await db
  //         .updateTable("jobs")
  //         .set({
  //           payment_status: "DISPUTED",
  //           cash_dispute_reason: reason,
  //           updated_at: new Date(),
  //         })
  //         .where("id", "=", jobId)
  //         .execute();

  //       await invalidateJobCaches({
  //         customerId,
  //         workerId: job.worker_id,
  //       });

  //       await publishEvent(
  //         "ADMIN_CASH_DISPUTE",
  //         {
  //           jobId,
  //           customerId,
  //           workerId: job.worker_id,
  //           reason,
  //         },
  //         req,
  //       );

  //       return reply.status(200).send({ status: "DISPUTED" });
  //     } catch (error: unknown) {
  //       return handleRouteError(
  //         error,
  //         req,
  //         reply,
  //         "Customer Confirm Cash Error",
  //       );
  //     }
  //   },
  // );

  // --------------------------------------------------------------------------
  // 4. ADMIN: Cash & Debt Overview Dashboard
  // --------------------------------------------------------------------------
  fastify.get(
    "/admin/cash/overview",
    { preHandler: [verifyAuth] },
    async (req: FastifyRequest, reply: FastifyReply) => {
      try {
        assertRole(req, ["ADMINISTRATOR", "SUPPORT"]);

        const [summary, debtors, openDisputes] = await Promise.all([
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
            .selectFrom("worker_wallets as w")
            .innerJoin("users as u", "u.id", "w.worker_id")
            .select([
              "w.worker_id",
              "u.name",
              "u.mobile",
              "w.balance_kopeks",
              "w.debt_limit_kopeks",
              "w.can_accept_cash",
              "w.manual_cash_ban",
              "w.debt_blocked_at",
            ])
            .where("w.balance_kopeks", "<", "0")
            .orderBy("w.balance_kopeks", "asc")
            .limit(100)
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

        return reply.status(200).send({
          summary: {
            totalDebtKopeks: Number(summary.total_debt_kopeks),
            debtorCount: Number(summary.debtor_count),
            blockedWorkersCount: Number(summary.blocked_workers_count),
            openDisputesCount: openDisputes.length,
          },
          debtors,
          openDisputes,
        });
      } catch (error: unknown) {
        return handleRouteError(error, req, reply, "Admin Cash Overview Error");
      }
    },
  );

  // --------------------------------------------------------------------------
  // 5. ADMIN: Record Offline / SBP Debt Settlement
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
        const amountKopeks = Math.round(body.amountRub * 100);

        const snapshot = await workerWalletService.applyLedgerEntry({
          workerId,
          entryType: "DEBT_SETTLEMENT",
          amountKopeks,
          idempotencyKey: `settlement:${workerId}:${body.reference}`,
          createdBy: adminId,
          note: body.note ?? `Погашение комиссии (${body.reference})`,
          metadata: { reference: body.reference },
        });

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
  // 6. ADMIN: Update Debt Cap or Manual Cash Ban
  // --------------------------------------------------------------------------
  fastify.patch(
    "/admin/workers/:workerId/cash-policy",
    { preHandler: [verifyAuth] },
    async (req: FastifyRequest, reply: FastifyReply) => {
      try {
        assertRole(req, ["ADMINISTRATOR"]);
        const { workerId } = WorkerIdParams.parse(req.params);
        const body = AdminUpdatePolicySchema.parse(req.body);

        const snapshot = await workerWalletService.updateWorkerCashPolicy({
          workerId,
          debtLimitKopeks:
            body.debtLimitRub !== undefined
              ? Math.round(body.debtLimitRub * 100)
              : undefined,
          manualCashBan: body.manualCashBan,
        });

        return reply.status(200).send({ wallet: snapshot });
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
  // 7. ADMIN: Resolve Cash Dispute (Confirm Paid OR Reverse Commission)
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

          let snapshot = null;

          if (
            resolution === "REVERSE_COMMISSION" &&
            job.worker_id &&
            Number(job.platform_commission_kopeks) > 0
          ) {
            snapshot = await workerWalletService.applyLedgerEntryInTx(tx, {
              workerId: job.worker_id,
              jobId: job.id,
              entryType: "DISPUTE_REVERSAL",
              amountKopeks: Number(job.platform_commission_kopeks),
              idempotencyKey: `dispute_rev:${job.id}`,
              createdBy: adminId,
              note: `Возврат комиссии по спору #${job.id.slice(0, 8)}: ${note}`,
            });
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
  // 8. ADMIN / WORKER: Immutable Ledger History
  // --------------------------------------------------------------------------
  // fastify.get(
  //   "/workers/:workerId/ledger",
  //   { preHandler: [verifyAuth] },
  //   async (req: FastifyRequest, reply: FastifyReply) => {
  //     try {
  //       const requesterId = getSafeUserId(req);
  //       const { workerId } = WorkerIdParams.parse(req.params);
  //       const isAdmin =
  //         req.userRole === "ADMINISTRATOR" || req.userRole === "SUPPORT";

  //       if (!isAdmin && requesterId !== workerId) {
  //         throw new HttpError(403, "Forbidden");
  //       }

  //       const [wallet, entries] = await Promise.all([
  //         db
  //           .selectFrom("worker_wallets")
  //           .selectAll()
  //           .where("worker_id", "=", workerId)
  //           .executeTakeFirst(),
  //         db
  //           .selectFrom("worker_wallet_ledger")
  //           .selectAll()
  //           .where("worker_id", "=", workerId)
  //           .orderBy("created_at", "desc")
  //           .limit(100)
  //           .execute(),
  //       ]);

  //       return reply.status(200).send({
  //         wallet: wallet ?? {
  //           worker_id: workerId,
  //           balance_kopeks: "0",
  //           debt_limit_kopeks: "-300000",
  //           can_accept_cash: true,
  //           manual_cash_ban: false,
  //           debt_blocked_at: null,
  //         },
  //         entries,
  //       });
  //     } catch (error: unknown) {
  //       return handleRouteError(error, req, reply, "Get Worker Ledger Error");
  //     }
  //   },
  // );
}
