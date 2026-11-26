import { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { db } from "../db/index.js";
import { sql, type Updateable } from "kysely";
import type { WorkerProfileTable } from "../db/types.js";
import { verifyAuth } from "../middlewares/auth.js";
import { logAuditEvent } from "../services/audit.js";
import { notifyUser } from "../services/notification.js";
import { initiateRefund } from "../services/payment-orchestrator.js";
// import { runScheduledPayoutsBatch } from "../services/payout-scheduler.js";

// ============================================================================
// 1. ZOD VALIDATION SCHEMAS
// ============================================================================
const PayoutCycleEnum = z.enum([
  "INSTANT",
  "DAILY",
  "WEEKLY",
  "BIWEEKLY",
  "MONTHLY",
]);

const PaymentStatusEnum = z.enum([
  "ALL",
  "PENDING",
  "PAID",
  "FAILED",
  "REFUNDED",
  "PARTIALLY_REFUNDED",
]);

const PayoutStatusEnum = z.enum([
  "ALL",
  "NOT_INITIATED",
  "SCHEDULED",
  "BLOCKED",
  "PROCESSING",
  "PAID_OUT",
  "FAILED",
]);

const ListPaymentsQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  status: z.preprocess(
    (v) => (typeof v === "string" ? v.trim().toUpperCase() : v),
    PaymentStatusEnum.optional(),
  ),
  payoutStatus: z.preprocess(
    (v) => (typeof v === "string" ? v.trim().toUpperCase() : v),
    PayoutStatusEnum.optional(),
  ),
  search: z.string().trim().max(120).optional(),
});

const UpdateSettingsSchema = z.object({
  payoutCycle: PayoutCycleEnum.optional(),
  payoutDayOfWeek: z.number().int().min(1).max(7).optional(),
  payoutDayOfMonth: z.number().int().min(1).max(28).optional(),
  payoutHourMsk: z.number().int().min(0).max(23).optional(),
  minPayoutHoldHours: z.number().int().min(0).max(720).optional(),
  defaultCommissionBps: z.number().int().min(0).max(5000).optional(),
  autoPayoutsEnabled: z.boolean().optional(),
});

const PaymentIdParamsSchema = z.object({
  paymentId: z.string().uuid("Некорректный ID платежа"),
});

const WorkerIdParamsSchema = z.object({
  workerId: z.string().uuid("Некорректный ID исполнителя"),
});

const RefundBodySchema = z.object({
  amount: z.coerce.number().positive("Сумма возврата должна быть больше 0"),
  reason: z
    .string()
    .trim()
    .min(3, "Укажите причину возврата (минимум 3 символа)")
    .max(500),
});

const PaymentPayoutBlockSchema = z.object({
  blocked: z.boolean(),
  reason: z.string().trim().max(500).optional().nullable(),
});

const WorkerPayoutControlSchema = z.object({
  payoutBlocked: z.boolean().optional(),
  payoutBlockReason: z.string().trim().max(500).optional().nullable(),
  customPayoutCycle: PayoutCycleEnum.nullable().optional(),
});

const KudirExportQuerySchema = z.object({
  from: z
    .string()
    .datetime({ offset: true })
    .or(z.string().regex(/^\d{4}-\d{2}-\d{2}$/))
    .optional(),
  to: z
    .string()
    .datetime({ offset: true })
    .or(z.string().regex(/^\d{4}-\d{2}-\d{2}$/))
    .optional(),
});

// ============================================================================
// 2. AUTH & ERROR HELPERS
// ============================================================================
async function verifyAdminRole(
  req: FastifyRequest,
  reply: FastifyReply,
): Promise<void> {
  const role = String(req.userRole ?? "").toUpperCase();
  if (role !== "ADMINISTRATOR") {
    return reply.status(403).send({
      error: "Доступ запрещен: требуются права администратора",
    });
  }
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function handleError(
  error: unknown,
  req: FastifyRequest,
  reply: FastifyReply,
  context: string,
) {
  if (error instanceof z.ZodError) {
    return reply.status(400).send({
      error: error.issues[0]?.message ?? "Ошибка валидации",
      details: error.issues,
    });
  }
  req.log.error(error, context);
  return reply.status(500).send({ error: "Внутренняя ошибка сервера" });
}

function escapeCsvCell(value: unknown): string {
  const str = value == null ? "" : String(value);
  if (str.includes(";") || str.includes('"') || str.includes("\n")) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

// ============================================================================
// 3. FASTIFY ROUTE PLUGIN (Mount at `/api/admin/finance`)
// ============================================================================
export default async function financeRoutes(
  fastify: FastifyInstance,
): Promise<void> {
  // Enforce authentication + ADMINISTRATOR role on every route in this plugin
  fastify.addHook("preHandler", verifyAuth);
  fastify.addHook("preHandler", verifyAdminRole);

  // --------------------------------------------------------------------------
  // 1. GET /settings : Fetch singleton platform_finance_settings
  // --------------------------------------------------------------------------
  fastify.get("/settings", async (req, reply) => {
    try {
      let settings = await db
        .selectFrom("platform_finance_settings")
        .selectAll()
        .where("id", "=", 1)
        .executeTakeFirst();

      if (!settings) {
        settings = await db
          .insertInto("platform_finance_settings")
          .values({ id: 1 })
          .onConflict((oc) => oc.column("id").doNothing())
          .returningAll()
          .executeTakeFirst();

        if (!settings) {
          settings = await db
            .selectFrom("platform_finance_settings")
            .selectAll()
            .where("id", "=", 1)
            .executeTakeFirstOrThrow();
        }
      }

      return reply.status(200).send({ settings });
    } catch (error: unknown) {
      return handleError(error, req, reply, "Get Finance Settings Error");
    }
  });

  // --------------------------------------------------------------------------
  // 2. PATCH /settings : Update payout cycle, commission & kill switch
  // --------------------------------------------------------------------------
  fastify.patch("/settings", async (req, reply) => {
    try {
      const body = UpdateSettingsSchema.parse(req.body);
      const adminId = String(req.userId!);
      const now = new Date();

      const updated = await db
        .updateTable("platform_finance_settings")
        .set({
          ...(body.payoutCycle !== undefined && {
            payout_cycle: body.payoutCycle,
          }),
          ...(body.payoutDayOfWeek !== undefined && {
            payout_day_of_week: body.payoutDayOfWeek,
          }),
          ...(body.payoutDayOfMonth !== undefined && {
            payout_day_of_month: body.payoutDayOfMonth,
          }),
          ...(body.payoutHourMsk !== undefined && {
            payout_hour_msk: body.payoutHourMsk,
          }),
          ...(body.minPayoutHoldHours !== undefined && {
            min_payout_hold_hours: body.minPayoutHoldHours,
          }),
          ...(body.defaultCommissionBps !== undefined && {
            default_commission_bps: body.defaultCommissionBps,
          }),
          ...(body.autoPayoutsEnabled !== undefined && {
            auto_payouts_enabled: body.autoPayoutsEnabled,
          }),
          updated_by: adminId,
          updated_at: now,
        })
        .where("id", "=", 1)
        .returningAll()
        .executeTakeFirstOrThrow();

      await logAuditEvent("ADMIN_FINANCE_SETTINGS_UPDATED", {
        adminId,
        changes: body,
        timestamp: now.toISOString(),
      });

      return reply.status(200).send({ settings: updated });
    } catch (error: unknown) {
      return handleError(error, req, reply, "Update Finance Settings Error");
    }
  });

  //   // --------------------------------------------------------------------------
  //   // 3. POST /payouts/run-batch : Manually trigger due T-Bank E2C payouts
  //   // --------------------------------------------------------------------------
  //   fastify.post("/payouts/run-batch", async (req, reply) => {
  //     try {
  //       const adminId = String(req.userId!);
  //       const result = await runScheduledPayoutsBatch();

  //       await logAuditEvent("ADMIN_MANUAL_PAYOUT_BATCH", {
  //         adminId,
  //         result,
  //         timestamp: new Date().toISOString(),
  //       });

  //       return reply.status(200).send(result);
  //     } catch (error: unknown) {
  //       return handleError(error, req, reply, "Manual Payout Batch Error");
  //     }
  //   });

  // --------------------------------------------------------------------------
  // 4. GET /payments : Paginated payments registry + KPI summary
  // --------------------------------------------------------------------------
  fastify.get("/payments", async (req, reply) => {
    try {
      const { page, limit, status, payoutStatus, search } =
        ListPaymentsQuerySchema.parse(req.query);
      const offset = (page - 1) * limit;

      let baseQuery = db.selectFrom("payments");

      if (status && status !== "ALL") {
        baseQuery = baseQuery.where("payments.status", "=", status);
      }
      if (payoutStatus && payoutStatus !== "ALL") {
        baseQuery = baseQuery.where(
          "payments.payout_status",
          "=",
          payoutStatus,
        );
      }
      if (search && search.length > 0) {
        const pattern = `%${search}%`;
        baseQuery = baseQuery.where((eb) =>
          eb.or([
            sql<boolean>`CAST(payments.id AS TEXT) ILIKE ${pattern}`,
            sql<boolean>`CAST(payments.job_id AS TEXT) ILIKE ${pattern}`,
            eb("payments.deal_id", "ilike", pattern),
            eb("payments.invoice_number", "ilike", pattern),
          ]),
        );
      }

      const [payments, countRow, summaryRow] = await Promise.all([
        baseQuery
          .leftJoin("users as c", "c.id", "payments.customer_id")
          .leftJoin("users as w", "w.id", "payments.worker_id")
          .selectAll("payments")
          .select([
            sql<string>`NULLIF(TRIM(CONCAT_WS(' ', c.first_name, c.last_name)), '')`.as(
              "customer_name",
            ),
            sql<string>`NULLIF(TRIM(CONCAT_WS(' ', w.first_name, w.last_name)), '')`.as(
              "worker_name",
            ),
            sql<number>`COALESCE((
              SELECT SUM(r.amount)
              FROM refunds r
              WHERE r.payment_id = payments.id AND r.status = 'COMPLETED'
            ), 0)`.as("refunded_amount"),
          ])
          .orderBy("payments.created_at", "desc")
          .limit(limit)
          .offset(offset)
          .execute(),

        baseQuery
          .select(sql<number>`COUNT(*)::int`.as("total"))
          .executeTakeFirst(),

        db
          .selectFrom("payments")
          .select([
            sql<number>`COALESCE(SUM(CASE WHEN status IN ('PAID', 'PARTIALLY_REFUNDED') THEN amount ELSE 0 END), 0)`.as(
              "grossVolume",
            ),
            sql<number>`COALESCE(SUM(CASE WHEN status IN ('PAID', 'PARTIALLY_REFUNDED') THEN platform_fee ELSE 0 END), 0)`.as(
              "platformFees",
            ),
            sql<number>`COALESCE(SUM(CASE WHEN status = 'PAID' AND payout_status IN ('NOT_INITIATED', 'SCHEDULED', 'BLOCKED') THEN net_amount ELSE 0 END), 0)`.as(
              "pendingPayouts",
            ),
            sql<number>`COALESCE((SELECT SUM(amount) FROM refunds WHERE status = 'COMPLETED'), 0)`.as(
              "totalRefunded",
            ),
          ])
          .executeTakeFirst(),
      ]);

      const total = Number(countRow?.total ?? 0);
      const totalPages = Math.max(1, Math.ceil(total / limit));

      return reply.status(200).send({
        payments,
        summary: {
          grossVolume: Number(summaryRow?.grossVolume ?? 0),
          platformFees: Number(summaryRow?.platformFees ?? 0),
          pendingPayouts: Number(summaryRow?.pendingPayouts ?? 0),
          totalRefunded: Number(summaryRow?.totalRefunded ?? 0),
        },
        pagination: {
          page,
          limit,
          total,
          totalPages,
        },
      });
    } catch (error: unknown) {
      return handleError(error, req, reply, "List Admin Payments Error");
    }
  });

  // --------------------------------------------------------------------------
  // 5. GET /payments/:paymentId/ledger : Payment detail + transactions + refunds
  // --------------------------------------------------------------------------
  fastify.get("/payments/:paymentId/ledger", async (req, reply) => {
    try {
      const { paymentId } = PaymentIdParamsSchema.parse(req.params);

      const payment = await db
        .selectFrom("payments")
        .selectAll()
        .where("id", "=", paymentId)
        .executeTakeFirst();

      if (!payment) {
        return reply.status(404).send({ error: "Платеж не найден" });
      }

      const [transactions, refunds] = await Promise.all([
        db
          .selectFrom("payment_transactions")
          .selectAll()
          .where("payment_id", "=", paymentId)
          .orderBy("created_at", "desc")
          .execute(),
        db
          .selectFrom("refunds")
          .selectAll()
          .where("payment_id", "=", paymentId)
          .orderBy("created_at", "desc")
          .execute(),
      ]);

      return reply.status(200).send({ payment, transactions, refunds });
    } catch (error: unknown) {
      return handleError(error, req, reply, "Get Payment Ledger Error");
    }
  });

  // --------------------------------------------------------------------------
  // 6. POST /payments/:paymentId/refund : Partial or full T-Bank refund
  // --------------------------------------------------------------------------
  fastify.post("/payments/:paymentId/refund", async (req, reply) => {
    try {
      const { paymentId } = PaymentIdParamsSchema.parse(req.params);
      const { amount, reason } = RefundBodySchema.parse(req.body);
      const adminId = String(req.userId!);

      const payment = await db
        .selectFrom("payments")
        .select(["id", "customer_id", "amount", "status"])
        .where("id", "=", paymentId)
        .executeTakeFirst();

      if (!payment) {
        return reply.status(404).send({ error: "Платеж не найден" });
      }

      const refundResult = await initiateRefund({
        paymentId,
        amountRub: amount,
        reason,
        adminUserId: adminId,
      });

      await logAuditEvent("ADMIN_PAYMENT_REFUNDED", {
        adminId,
        paymentId,
        amount,
        reason,
        timestamp: new Date().toISOString(),
      });

      if (payment.customer_id) {
        await notifyUser({
          userId: payment.customer_id,
          title: "Оформлен возврат средств",
          body: `Возврат на сумму ${amount.toFixed(2)} ₽ обработан. Причина: ${reason}`,
          type: "INFO",
          data: { type: "REFUND", paymentId },
        }).catch((err: unknown) => {
          req.log.warn(err, "Failed to send refund notification to customer");
        });
      }

      return reply.status(200).send({
        message: "Возврат успешно оформлен",
        refund: refundResult,
      });
    } catch (error: unknown) {
      const msg = getErrorMessage(error);
      if (
        msg.includes("не найден") ||
        msg.includes("превышает") ||
        msg.includes("недоступен")
      ) {
        return reply.status(400).send({ error: msg });
      }
      return handleError(error, req, reply, "Admin Refund Error");
    }
  });

  // --------------------------------------------------------------------------
  // 7. PATCH /payments/:paymentId/payout-block : Hold or release a single payout
  // --------------------------------------------------------------------------
  fastify.patch("/payments/:paymentId/payout-block", async (req, reply) => {
    try {
      const { paymentId } = PaymentIdParamsSchema.parse(req.params);
      const { blocked, reason } = PaymentPayoutBlockSchema.parse(req.body);
      const adminId = String(req.userId!);
      const now = new Date();

      const existing = await db
        .selectFrom("payments")
        .select(["id", "worker_id", "payout_status", "net_amount"])
        .where("id", "=", paymentId)
        .executeTakeFirst();

      if (!existing) {
        return reply.status(404).send({ error: "Платеж не найден" });
      }

      if (
        existing.payout_status === "PAID_OUT" ||
        existing.payout_status === "PROCESSING"
      ) {
        return reply.status(400).send({
          error:
            "Нельзя изменить блокировку: выплата уже выполнена или в обработке",
        });
      }

      const nextPayoutStatus = blocked ? "BLOCKED" : "SCHEDULED";

      const updated = await db
        .updateTable("payments")
        .set({
          payout_blocked: blocked,
          payout_block_reason: blocked
            ? (reason ?? "Заблокировано администратором")
            : null,
          payout_status: nextPayoutStatus,
          updated_at: now,
        })
        .where("id", "=", paymentId)
        .returningAll()
        .executeTakeFirstOrThrow();

      await logAuditEvent(
        blocked ? "ADMIN_PAYOUT_BLOCKED" : "ADMIN_PAYOUT_UNBLOCKED",
        {
          adminId,
          paymentId,
          reason: reason ?? null,
          timestamp: now.toISOString(),
        },
      );

      if (existing.worker_id) {
        await notifyUser({
          userId: existing.worker_id,
          title: blocked ? "Выплата приостановлена" : "Выплата разблокирована",
          body: blocked
            ? `Выплата ${Number(existing.net_amount).toFixed(2)} ₽ временно удержана. ${reason ? `Причина: ${reason}` : ""}`
            : `Выплата ${Number(existing.net_amount).toFixed(2)} ₽ возвращена в график переводов.`,
          type: blocked ? "WARNING" : "INFO",
          data: { type: "PAYOUT_CONTROL", paymentId },
        }).catch((err: unknown) => {
          req.log.warn(err, "Failed to notify worker of payout block change");
        });
      }

      return reply.status(200).send({ payment: updated });
    } catch (error: unknown) {
      return handleError(
        error,
        req,
        reply,
        "Toggle Payment Payout Block Error",
      );
    }
  });

  // --------------------------------------------------------------------------
  // 8. PATCH /workers/:workerId/payout-control : Worker-level block / custom cycle
  // --------------------------------------------------------------------------
  fastify.patch("/workers/:workerId/payout-control", async (req, reply) => {
    try {
      if (!req.userId) {
        return reply.status(401).send({ error: "Unauthorized" });
      }

      const { workerId } = WorkerIdParamsSchema.parse(req.params);
      const body = WorkerPayoutControlSchema.parse(req.body);
      const adminId = String(req.userId);
      const now = new Date();

      const updateData: Updateable<WorkerProfileTable> = {};
      const resolvedReason =
        body.payoutBlockReason?.trim() || "Заблокировано администратором";

      if (body.payoutBlocked !== undefined) {
        updateData.payout_blocked = body.payoutBlocked;
        updateData.payout_blocked_at = body.payoutBlocked ? now : null;
        updateData.payout_blocked_by = body.payoutBlocked ? adminId : null;
        updateData.payout_block_reason = body.payoutBlocked
          ? resolvedReason
          : null;
      }

      if (body.customPayoutCycle !== undefined) {
        updateData.custom_payout_cycle = body.customPayoutCycle;
      }

      if (Object.keys(updateData).length === 0) {
        return reply.status(400).send({
          error: "Не передано ни одного поля для обновления",
        });
      }

      const updated = await db
        .updateTable("workers")
        .set(updateData)
        .where("user_id", "=", workerId)
        .returningAll()
        .executeTakeFirst();

      if (!updated) {
        return reply
          .status(404)
          .send({ error: "Профиль исполнителя не найден" });
      }

      await logAuditEvent("ADMIN_WORKER_PAYOUT_CONTROL_UPDATED", {
        adminId,
        workerId: updated.user_id,
        changes: body,
        timestamp: now.toISOString(),
      });

      if (body.payoutBlocked !== undefined) {
        const notificationBody = body.payoutBlocked
          ? `Автовыплаты временно ограничены. Причина: ${resolvedReason}`
          : "Ограничение на вывод средств снято.";

        await notifyUser({
          userId: updated.user_id,
          title: body.payoutBlocked
            ? "Выплаты по аккаунту приостановлены"
            : "Выплаты по аккаунту возобновлены",
          body: notificationBody,
          type: body.payoutBlocked ? "WARNING" : "INFO",
          data: { type: "PAYOUT_CONTROL" },
        }).catch((err: unknown) => {
          req.log.warn(
            err,
            "Failed to notify worker of account payout control",
          );
        });
      }

      return reply.status(200).send({ worker: updated });
    } catch (error: unknown) {
      return handleError(error, req, reply, "Worker Payout Control Error");
    }
  });

  // --------------------------------------------------------------------------
  // 9. GET /kudir-export : Russian КУДиР CSV tax report (Platform Commissions)
  // --------------------------------------------------------------------------
  fastify.get("/kudir-export", async (req, reply) => {
    try {
      const { from, to } = KudirExportQuerySchema.parse(req.query);

      let query = db
        .selectFrom("payments")
        .select([
          "id",
          "job_id",
          "deal_id",
          "invoice_number",
          "provider",
          "amount",
          "platform_fee",
          "net_amount",
          "status",
          "created_at",
        ])
        .where("status", "in", ["PAID", "PARTIALLY_REFUNDED"])
        .orderBy("created_at", "asc");

      if (from) {
        query = query.where("created_at", ">=", new Date(from));
      }
      if (to) {
        const toDate = new Date(to);
        if (to.length === 10) {
          toDate.setUTCHours(23, 59, 59, 999);
        }
        query = query.where("created_at", "<=", toDate);
      }

      const rows = await query.execute();

      const headers = [
        "№ п/п",
        "Дата операции",
        "Номер документа / Deal ID",
        "Содержание операции",
        "Провайдер",
        "Сумма заказа (₽)",
        "Доход платформы / Комиссия (₽)",
        "Выплата исполнителю (₽)",
      ];

      const csvLines = [
        headers.join(";"),
        ...rows.map((r, idx) => {
          const dateStr = new Date(r.created_at).toISOString().slice(0, 10);
          const docRef = r.invoice_number ?? r.deal_id ?? r.id;
          const desc = `Комиссия агента по заказу ${r.job_id}`;
          return [
            idx + 1,
            dateStr,
            docRef,
            desc,
            r.provider,
            Number(r.amount).toFixed(2),
            Number(r.platform_fee).toFixed(2),
            Number(r.net_amount).toFixed(2),
          ]
            .map(escapeCsvCell)
            .join(";");
        }),
      ];

      // UTF-8 BOM so Russian Cyrillic opens cleanly in Excel
      const csvContent = `\uFEFF${csvLines.join("\r\n")}`;
      const filename = `kudir_${new Date().toISOString().slice(0, 10)}.csv`;

      return reply
        .header("Content-Type", "text/csv; charset=utf-8")
        .header("Content-Disposition", `attachment; filename="${filename}"`)
        .status(200)
        .send(csvContent);
    } catch (error: unknown) {
      return handleError(error, req, reply, "KUDIR Export Error");
    }
  });
}
