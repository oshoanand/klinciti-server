import type { FastifyInstance, FastifyReply } from "fastify";
import { z } from "zod";
import { db } from "../db/index.js";
import type { CardRoleContext, PaymentStatus } from "../db/types.js";
import { verifyAuth, requireRole } from "../middlewares/auth.js";
import { requireCompletedOAuth } from "../middlewares/require-completed-oauth.js";
import { notifyUser, notifyAdmins } from "../services/notification.js";
import { logAuditEvent } from "../services/audit.js";
import { invalidateKeys, invalidatePattern } from "../libs/redis.js";
import {
  TINKOFF_CONFIG,
  callAcquiringApi,
  verifyAcquiringWebhookToken,
  verifyCardWebhookSignature,
  verifyE2CWebhookToken,
} from "../services/tinkoff.js";
import {
  PaymentServiceError,
  buildAgentFiscalReceipt,
  buildCompactOrderId,
  calculateSafeDealSplit,
  createB2BInvoiceForJob,
  ensureTinkoffCustomer,
  executeNominalAccountPayout,
  getWorkerNominalPayoutBalance,
  handleRejectedNominalPayout,
  initiateCardLinking,
  initiateRefund,
  initiateWorkerWalletTopUp,
  kopecksToRubString,
  recordLedgerEntry,
  rubToKopecks,
  saveLinkedCardFromWebhook,
  setDefaultUserCard,
  settleConfirmedWorkerWalletTopUp,
  syncAndListUserCards,
  unlinkUserCard,
  withdrawWorkerNominalPayouts,
} from "../services/payment-orchestrator.js";
import { sendPaidJobReviewPrompts } from "../services/review.service.js";

// ========================================================
// CONSTANTS, ZOD SCHEMAS & HELPERS
// ========================================================

const SETTLED_JOB_PAYMENT_STATUSES: PaymentStatus[] = [
  "PAID",
  "CAPTURED",
  "AUTHORIZED",
  "CASH_CONFIRMED",
];

const CardIdParamSchema = z.object({
  cardId: z.string().uuid("Invalid card ID"),
});

const PaymentIdParamSchema = z.object({
  paymentId: z.string().uuid("Invalid payment ID"),
});

const LinkCardBodySchema = z
  .object({
    purpose: z.enum(["PAYMENT", "PAYOUT"]).optional(),
  })
  .optional()
  .default({});

const ListCardsQuerySchema = z.object({
  purpose: z.enum(["PAYMENT", "PAYOUT", "ALL"]).optional(),
});

const InitSafeDealSchema = z.object({
  jobId: z.string().uuid("Invalid job ID"),
  savedCardId: z.string().uuid("Invalid saved card ID").optional(),
  cardId: z.string().uuid("Invalid card ID").optional(),
});

const WorkerWalletTopUpSchema = z.object({
  amountKopeks: z
    .number()
    .int("Сумма должна быть целым числом копеек")
    .min(10000, "Минимальная сумма пополнения — 100 ₽")
    .max(15000000, "Максимальная сумма одного пополнения — 150 000 ₽"),
  paymentMethod: z.enum(["SBP", "CARD"]).optional().default("CARD"),
  cardId: z.string().uuid("Некорректный ID карты").optional(),
  saveCard: z.boolean().optional().default(false),
  idempotencyKey: z.string().trim().min(8).max(128).optional(),
});

const WithdrawPayoutsSchema = z
  .object({
    cardId: z.string().uuid("Некорректный ID карты").optional(),
    paymentIds: z.array(z.string().uuid()).max(50).optional(),
  })
  .optional()
  .default({});

const CreateB2BInvoiceSchema = z.object({
  jobId: z.string().uuid("Invalid job ID"),
  payerLegalType: z.enum(["IP", "OOO"]),
  payerName: z.string().trim().min(3, "Company or IP name is required"),
  payerInn: z.string().regex(/^\d{10}(\d{2})?$/, "INN must be 10 or 12 digits"),
  payerKpp: z
    .string()
    .regex(/^\d{9}$/, "KPP must be 9 digits")
    .optional(),
  payerEmail: z.string().email().optional(),
});

const RefundBodySchema = z.object({
  amountRub: z.number().positive("Refund amount must be positive").optional(),
  reason: z
    .string()
    .trim()
    .min(5, "Refund reason must be at least 5 characters"),
});

const TransactionsQuerySchema = z.object({
  page: z.string().regex(/^\d+$/).optional().default("1"),
  limit: z.string().regex(/^\d+$/).optional().default("10"),
  direction: z.enum(["ALL", "INCOMING", "OUTGOING"]).optional().default("ALL"),
});

const UpdateDefaultPaymentSchema = z.object({
  defaultPaymentMethod: z.enum(["CARD", "CASH"]),
  savedCardId: z.string().uuid().optional(),
});

const TinkoffAcquiringWebhookSchema = z
  .object({
    TerminalKey: z.string(),
    OrderId: z.string(),
    Success: z.boolean(),
    Status: z.string(),
    PaymentId: z.union([z.number(), z.string()]),
    Amount: z.number(),
    ErrorCode: z.string().optional(),
    Message: z.string().optional(),
    Token: z.string(),
    SpAccumulationId: z.union([z.number(), z.string()]).optional(),
    RebillId: z.union([z.number(), z.string()]).optional(),
    CardId: z.union([z.number(), z.string()]).optional(),
    Pan: z.string().optional(),
    ExpDate: z.string().optional(),
  })
  .passthrough();

const TinkoffE2CWebhookSchema = z
  .object({
    TerminalKey: z.string().optional(),
    PaymentId: z.union([z.number(), z.string()]),
    Status: z.string(),
    ErrorCode: z.string().optional(),
    Message: z.string().optional(),
    Token: z.string(),
  })
  .passthrough();

const TinkoffCardWebhookSchema = z
  .object({
    TerminalKey: z.string(),
    CustomerKey: z.string(),
    RequestKey: z.string().optional(),
    Success: z.boolean(),
    Status: z.string(),
    CardId: z.union([z.string(), z.number()]).optional(),
    RebillId: z.union([z.string(), z.number()]).optional(),
    Pan: z.string().optional(),
    ExpDate: z.string().optional(),
    ErrorCode: z.string().optional(),
    Message: z.string().optional(),
    Token: z.string(),
  })
  .passthrough();

interface TinkoffAcquiringInitResponse {
  Success: boolean;
  PaymentId: string | number;
  PaymentURL: string;
  SpAccumulationId?: string | number;
}

interface TinkoffAcquiringChargeResponse {
  Success: boolean;
  Status?: string;
  Amount?: number;
}

function getErrorMessage(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message) return error.message;
  return fallback;
}

function sendRouteError(
  reply: FastifyReply,
  error: unknown,
  fallback: string,
  defaultStatus = 500,
) {
  if (error instanceof z.ZodError) {
    return reply.status(400).send({
      error: error.issues[0]?.message ?? "Ошибка валидации данных",
      code: "VALIDATION_ERROR",
    });
  }
  if (error instanceof PaymentServiceError) {
    return reply.status(error.statusCode).send({
      error: error.message,
      ...(error.code ? { code: error.code } : {}),
    });
  }
  return reply.status(defaultStatus).send({
    error: getErrorMessage(error, fallback),
  });
}

function resolveRoleFromCustomerKey(
  customerKey: string,
  allowedRoles: Array<"CUSTOMER" | "WORKER">,
): CardRoleContext | null {
  const normalized = customerKey.trim().toLowerCase();
  let resolved: CardRoleContext;

  if (normalized.startsWith("worker_")) {
    resolved = "WORKER";
  } else if (normalized.startsWith("customer_")) {
    resolved = "CUSTOMER";
  } else if (allowedRoles.length === 1) {
    resolved = allowedRoles[0];
  } else {
    resolved = "CUSTOMER";
  }

  return allowedRoles.includes(resolved) ? resolved : null;
}

async function invalidatePaymentJobCaches(
  customerId?: string | null,
  workerId?: string | null,
): Promise<void> {
  await Promise.all([
    invalidatePattern("jobs:admin:*"),
    customerId
      ? Promise.all([
          invalidateKeys(`jobs:customer:${customerId}`),
          invalidatePattern(`jobs:customer:${customerId}:*`),
        ])
      : Promise.resolve(),
    workerId
      ? Promise.all([
          invalidateKeys(`jobs:worker:${workerId}`),
          invalidatePattern(`jobs:worker:${workerId}:*`),
        ])
      : Promise.resolve(),
  ]);
}
/**
 * Shared idempotent Safe Deal settlement handler used by both:
 * 1) Synchronous one-tap linked-card `Charge` in `POST /tinkoff/init`
 * 2) Asynchronous T-Bank `CONFIRMED` webhook in `POST /tinkoff/webhook`
 */
async function settleConfirmedSafeDealPayment(params: {
  payment: {
    id: string;
    job_id: string;
    customer_id: string;
    worker_id: string | null;
    amount: string;
    platform_fee: string;
    net_amount: string;
    commission_rate_bps: number | null;
    deal_id: string | null;
  };
  providerTxId: string;
  paidAmountKopeks: number;
  dealId: string | null;
  log: FastifyInstance["log"];
}): Promise<{ settled: boolean; amountMismatch?: boolean }> {
  const expectedKopeks = rubToKopecks(params.payment.amount);
  if (params.paidAmountKopeks !== expectedKopeks) {
    params.log.error(
      {
        paymentId: params.payment.id,
        expectedKopeks,
        paidAmountKopeks: params.paidAmountKopeks,
      },
      "Customer Safe Deal payment amount mismatch",
    );
    return { settled: false, amountMismatch: true };
  }

  const transition = await db.transaction().execute(async (trx) => {
    const now = new Date();

    // Lock job row first to prevent two racing payment attempts from both settling
    const jobRow = await trx
      .selectFrom("jobs")
      .select([
        "id",
        "status",
        "payment_status",
        "worker_cash_confirmed_at",
        "cash_dispute_reason",
      ])
      .where("id", "=", params.payment.job_id)
      .forUpdate()
      .executeTakeFirst();

    if (!jobRow) {
      return { state: "SKIPPED" as const };
    }

    const currentPayment = await trx
      .selectFrom("payments")
      .select(["status", "error_code"])
      .where("id", "=", params.payment.id)
      .forUpdate()
      .executeTakeFirst();

    if (
      !currentPayment ||
      currentPayment.status === "PAID" ||
      currentPayment.status === "CAPTURED"
    ) {
      return { state: "ALREADY_SETTLED" as const };
    }

    const isUnpaidCashDispute =
      jobRow.payment_status === "DISPUTED" &&
      Boolean(
        jobRow.cash_dispute_reason?.startsWith("[WORKER_REPORTS_UNPAID]"),
      ) &&
      !jobRow.worker_cash_confirmed_at;

    const isAlreadySettledOnJob = Boolean(
      jobRow.payment_status &&
      SETTLED_JOB_PAYMENT_STATUSES.includes(
        jobRow.payment_status as PaymentStatus,
      ),
    );

    const hasConflictingCashOrDispute =
      Boolean(jobRow.worker_cash_confirmed_at) ||
      (jobRow.payment_status === "DISPUTED" && !isUnpaidCashDispute);

    // Block double-charge or cash+card overlap; flag once so webhook retries do not spam admins
    if (isAlreadySettledOnJob || hasConflictingCashOrDispute) {
      const conflictCode = isAlreadySettledOnJob
        ? "DUPLICATE_CAPTURE"
        : "CONFLICTING_CAPTURE";

      if (currentPayment.error_code === conflictCode) {
        return { state: "ALREADY_SETTLED" as const };
      }

      const conflictMessage = isAlreadySettledOnJob
        ? "Duplicate CONFIRMED capture received for an already-settled job"
        : jobRow.worker_cash_confirmed_at
          ? "Card CONFIRMED capture received after worker already confirmed cash receipt"
          : "Card CONFIRMED capture received while a non-unpaid payment dispute is open";

      await trx
        .updateTable("payments")
        .set({
          error_code: conflictCode,
          error_message: conflictMessage,
          updated_at: now,
        })
        .where("id", "=", params.payment.id)
        .execute();

      return {
        state: "CONFLICT_REQUIRES_REFUND" as const,
        conflictCode,
        conflictMessage,
      };
    }

    await trx
      .updateTable("payments")
      .set({
        status: "PAID",
        deal_id: params.dealId,
        error_code: null,
        error_message: null,
        updated_at: now,
      })
      .where("id", "=", params.payment.id)
      .execute();

    await trx
      .updateTable("jobs")
      .set({
        ...(isUnpaidCashDispute
          ? { status: "COMPLETED", cash_dispute_reason: null }
          : {}),
        payment_status: "PAID",
        payment_method: "CARD",
        updated_at: now,
      })
      .where("id", "=", params.payment.job_id)
      .execute();

    return {
      state: "SETTLED" as const,
      resolvedUnpaidDispute: isUnpaidCashDispute,
      previousDisputeReason: jobRow.cash_dispute_reason ?? null,
    };
  });

  if (transition.state === "CONFLICT_REQUIRES_REFUND") {
    params.log.error(
      {
        paymentId: params.payment.id,
        jobId: params.payment.job_id,
        providerTxId: params.providerTxId,
        conflictCode: transition.conflictCode,
      },
      `${transition.conflictMessage} (requires manual refund)`,
    );

    await Promise.allSettled([
      logAuditEvent("PAYMENT_CAPTURE_CONFLICT", {
        paymentId: params.payment.id,
        jobId: params.payment.job_id,
        providerTxId: params.providerTxId,
        amountRub: params.payment.amount,
        conflictCode: transition.conflictCode,
        conflictMessage: transition.conflictMessage,
        timestamp: new Date().toISOString(),
      }),
      notifyAdmins({
        title:
          transition.conflictCode === "DUPLICATE_CAPTURE"
            ? "Повторная оплата по заказу — требуется возврат"
            : "Конфликт оплаты картой и наличных — требуется возврат",
        body: `По заказу #${params.payment.job_id.slice(0, 8)} поступила оплата картой (${params.payment.amount} ₽, Tx ${params.providerTxId}), но заказ уже оплачен или находится в споре.`,
        type: "ALERT",
        data: {
          jobId: params.payment.job_id,
          paymentId: params.payment.id,
          providerTxId: params.providerTxId,
          conflictCode: transition.conflictCode,
        },
      }),
    ]);

    return { settled: false };
  }

  if (transition.state !== "SETTLED") {
    return { settled: false };
  }

  // Record immutable capture & commission ledger entries (idempotent)
  await Promise.all([
    recordLedgerEntry({
      paymentId: params.payment.id,
      type: "CAPTURE",
      amountRub: params.payment.amount,
      status: "CONFIRMED",
      providerTxId: params.providerTxId,
      idempotencyKey: `capture_${params.providerTxId}`,
      metadata: {
        dealId: params.dealId,
        resolvedUnpaidDispute: transition.resolvedUnpaidDispute,
      },
    }),
    recordLedgerEntry({
      paymentId: params.payment.id,
      type: "COMMISSION",
      amountRub: params.payment.platform_fee,
      status: "ACCRUED",
      providerTxId: params.providerTxId,
      idempotencyKey: `commission_${params.providerTxId}`,
      metadata: { commissionRateBps: params.payment.commission_rate_bps },
    }),
  ]).catch((ledgerErr: unknown) => {
    params.log.error(
      ledgerErr,
      "Failed to write Safe Deal capture/commission ledger entries",
    );
  });

  // Post-commit cache invalidation, audit log, and participant notifications (non-blocking on failure)
  const postCommitTasks: Promise<unknown>[] = [
    invalidatePaymentJobCaches(
      params.payment.customer_id,
      params.payment.worker_id,
    ),
    notifyUser({
      userId: params.payment.customer_id,
      appContext: "CUSTOMER",
      title: transition.resolvedUnpaidDispute
        ? "Спор закрыт — оплата получена"
        : "Оплата получена",
      body: transition.resolvedUnpaidDispute
        ? "Оплата заказа картой подтверждена, спор об оплате наличными закрыт автоматически."
        : "Оплата заказа через Безопасную сделку успешно подтверждена.",
      type: "INFO",
      data: { jobId: params.payment.job_id, type: "PAYMENT" },
    }),
  ];

  if (transition.resolvedUnpaidDispute) {
    postCommitTasks.push(
      logAuditEvent("UNPAID_CASH_DISPUTE_RESOLVED_BY_CARD", {
        jobId: params.payment.job_id,
        paymentId: params.payment.id,
        providerTxId: params.providerTxId,
        customerId: params.payment.customer_id,
        workerId: params.payment.worker_id,
        amountRub: params.payment.amount,
        previousDisputeReason: transition.previousDisputeReason,
        timestamp: new Date().toISOString(),
      }),
      notifyAdmins({
        title: "Спор по неоплате закрыт картой",
        body: `Клиент оплатил заказ #${params.payment.job_id.slice(0, 8)} картой (${params.payment.amount} ₽). Спор о неоплате наличных закрыт автоматически.`,
        type: "INFO",
        data: { jobId: params.payment.job_id, paymentId: params.payment.id },
      }),
    );

    if (params.payment.worker_id) {
      postCommitTasks.push(
        notifyUser({
          userId: params.payment.worker_id,
          appContext: "WORKER",
          title: "Клиент оплатил заказ картой",
          body: `Заказ #${params.payment.job_id.slice(0, 8)} оплачен картой (${params.payment.amount} ₽). Спор о неоплате закрыт, выплата поставлена в обработку.`,
          type: "INFO",
          data: {
            jobId: params.payment.job_id,
            paymentId: params.payment.id,
            type: "PAYMENT",
          },
        }),
      );
    }
  }

  await Promise.allSettled(postCommitTasks);

  // Unlock optional two-sided review prompts (non-blocking)
  void (async () => {
    try {
      const participantIds = [
        params.payment.customer_id,
        params.payment.worker_id,
      ].filter((id): id is string => Boolean(id));

      const users =
        participantIds.length > 0
          ? await db
              .selectFrom("users")
              .select(["id", "name"])
              .where("id", "in", participantIds)
              .execute()
          : [];

      const nameMap = new Map(users.map((u) => [u.id, u.name]));

      await sendPaidJobReviewPrompts({
        jobId: params.payment.job_id,
        customerId: params.payment.customer_id,
        workerId: params.payment.worker_id,
        customerName: nameMap.get(params.payment.customer_id) ?? null,
        workerName: params.payment.worker_id
          ? (nameMap.get(params.payment.worker_id) ?? null)
          : null,
      });
    } catch (promptErr: unknown) {
      params.log.warn(
        promptErr,
        "Failed to dispatch paid-job review prompts after card capture",
      );
    }
  })();

  // Auto-payout (deducting pending commission debt atomically) OR park on Nominal Account (`AWAITING_CARD`)
  executeNominalAccountPayout(params.payment.id)
    .then(async (payoutRes) => {
      if (payoutRes.status === "AWAITING_CARD" && params.payment.worker_id) {
        await notifyUser({
          userId: params.payment.worker_id,
          appContext: "WORKER",
          title: "Оплата получена — привяжите карту",
          body: `За заказ начислено ${Number(params.payment.net_amount).toFixed(0)} ₽. Средства ждут в кошельке: привяжите банковскую карту для вывода.`,
          type: "INFO",
          data: {
            jobId: params.payment.job_id,
            paymentId: params.payment.id,
            type: "WALLET",
            subType: "PAYOUT_AWAITING_CARD",
          },
        }).catch(() => {});
      }
    })
    .catch((err: unknown) => {
      params.log.error(err, "Automated E2C Nominal Account Payout Failed");
      notifyAdmins({
        title: "Ошибка автовыплаты мастеру",
        body: `Не удалось выполнить E2C выплату по заказу #${params.payment.job_id.slice(0, 8)}: ${getErrorMessage(err, "Unknown error")}`,
        type: "ALERT",
        data: { jobId: params.payment.job_id, paymentId: params.payment.id },
      }).catch(() => {});
    });

  return { settled: true };
}
// ========================================================
// ROUTES
// ========================================================

export default async function paymentRoutes(fastify: FastifyInstance) {
  // --------------------------------------------------------
  // CARD LINKING & MANAGEMENT (CUSTOMER & WORKER)
  // --------------------------------------------------------
  fastify.register(async (cardRoutes) => {
    cardRoutes.addHook("preHandler", verifyAuth);
    cardRoutes.addHook("preHandler", requireRole(["CUSTOMER", "WORKER"]));

    // POST /api/payments/cards/link
    cardRoutes.post("/cards/link", async (req, reply) => {
      try {
        const userId = String(req.userId);
        const roleContext: CardRoleContext =
          (req.activeRole ?? req.userRole) === "WORKER" ? "WORKER" : "CUSTOMER";
        const { purpose } = LinkCardBodySchema.parse(req.body ?? {});

        // Workers linking cards for wallet top-up use EACQ ("PAYMENT");
        // Safe Deal outgoing payouts use E2C ("PAYOUT").

        const effectivePurpose =
          roleContext === "CUSTOMER" ? "PAYMENT" : (purpose ?? "PAYOUT");

        const user = await db
          .selectFrom("users")
          .select(["email", "mobile"])
          .where("id", "=", userId)
          .where("deleted_at", "is", null)
          .executeTakeFirst();

        if (!user) {
          return reply.status(404).send({ error: "Пользователь не найден" });
        }

        const result = await initiateCardLinking({
          userId,
          roleContext,
          purpose: effectivePurpose,
          email: user.email,
          phone: user.mobile,
        });

        return reply.status(200).send({
          data: {
            ...result,
            purpose: effectivePurpose,
          },
        });
      } catch (error: unknown) {
        req.log.error(error, "Initiate Card Linking Error");
        return sendRouteError(reply, error, "Не удалось начать привязку карты");
      }
    });

    // GET /api/payments/cards?purpose=PAYMENT|PAYOUT|ALL
    cardRoutes.get("/cards", async (req, reply) => {
      try {
        const userId = String(req.userId);
        const roleContext: CardRoleContext =
          (req.activeRole ?? req.userRole) === "WORKER" ? "WORKER" : "CUSTOMER";
        const { purpose } = ListCardsQuerySchema.parse(req.query ?? {});

        const effectivePurpose =
          roleContext === "CUSTOMER" ? "PAYMENT" : (purpose ?? "PAYOUT");

        const cards = await syncAndListUserCards(
          userId,
          roleContext,
          effectivePurpose,
        );
        return reply.status(200).send({ data: cards });
      } catch (error: unknown) {
        req.log.error(error, "List Linked Cards Error");
        return sendRouteError(reply, error, "Не удалось загрузить список карт");
      }
    });

    // PATCH /api/payments/cards/:cardId/default
    cardRoutes.patch("/cards/:cardId/default", async (req, reply) => {
      try {
        const userId = String(req.userId);
        const roleContext: CardRoleContext =
          (req.activeRole ?? req.userRole) === "WORKER" ? "WORKER" : "CUSTOMER";
        const { cardId } = CardIdParamSchema.parse(req.params);

        await setDefaultUserCard(userId, roleContext, cardId);

        if (roleContext === "CUSTOMER") {
          await db
            .updateTable("customers")
            .set({ default_payment_method: "CARD" })
            .where("user_id", "=", userId)
            .execute();
        }

        return reply.status(200).send({ message: "Основная карта обновлена" });
      } catch (error: unknown) {
        req.log.error(error, "Set Default Card Error");
        return sendRouteError(
          reply,
          error,
          "Не удалось обновить основную карту",
          400,
        );
      }
    });

    // DELETE /api/payments/cards/:cardId
    cardRoutes.delete("/cards/:cardId", async (req, reply) => {
      try {
        const userId = String(req.userId);
        const roleContext: CardRoleContext =
          (req.activeRole ?? req.userRole) === "WORKER" ? "WORKER" : "CUSTOMER";
        const { cardId } = CardIdParamSchema.parse(req.params);

        await unlinkUserCard(userId, roleContext, cardId);
        return reply.status(200).send({ message: "Карта успешно отвязана" });
      } catch (error: unknown) {
        req.log.error(error, "Unlink Card Error");
        return sendRouteError(reply, error, "Не удалось отвязать карту", 400);
      }
    });
  });

  // --------------------------------------------------------
  // CUSTOMER CHECKOUT: PREFERENCES, SAFE DEAL CARD & B2B INVOICE
  // --------------------------------------------------------
  fastify.register(async (customerPaymentRoutes) => {
    customerPaymentRoutes.addHook("preHandler", verifyAuth);
    customerPaymentRoutes.addHook("preHandler", requireRole(["CUSTOMER"]));

    // GET /api/payments/customer/preferences
    customerPaymentRoutes.get("/customer/preferences", async (req, reply) => {
      try {
        const userId = String(req.userId!);

        const [profile, cards] = await Promise.all([
          db
            .selectFrom("customers")
            .select(["default_payment_method"])
            .where("user_id", "=", userId)
            .executeTakeFirst(),
          db
            .selectFrom("saved_payment_methods")
            .select(["id", "card_mask", "card_type", "exp_date", "is_default"])
            .where("user_id", "=", userId)
            .where("role_context", "=", "CUSTOMER")
            .where("provider", "=", "TINKOFF_EACQ")
            .where("is_active", "=", true)
            .orderBy("is_default", "desc")
            .orderBy("created_at", "desc")
            .execute(),
        ]);

        return reply.status(200).send({
          defaultPaymentMethod: profile?.default_payment_method ?? "CARD",
          savedCards: cards,
        });
      } catch (error: unknown) {
        req.log.error(error, "Fetch Customer Payment Preferences Error");
        return sendRouteError(
          reply,
          error,
          "Не удалось загрузить настройки оплаты",
        );
      }
    });

    // PATCH /api/payments/customer/preferences
    customerPaymentRoutes.patch("/customer/preferences", async (req, reply) => {
      try {
        const userId = String(req.userId!);
        const body = UpdateDefaultPaymentSchema.parse(req.body);

        await db.transaction().execute(async (tx) => {
          await tx
            .updateTable("customers")
            .set({ default_payment_method: body.defaultPaymentMethod })
            .where("user_id", "=", userId)
            .execute();

          if (body.defaultPaymentMethod === "CARD" && body.savedCardId) {
            const card = await tx
              .selectFrom("saved_payment_methods")
              .select(["id"])
              .where("id", "=", body.savedCardId)
              .where("user_id", "=", userId)
              .where("role_context", "=", "CUSTOMER")
              .where("provider", "=", "TINKOFF_EACQ")
              .where("is_active", "=", true)
              .executeTakeFirst();

            if (!card) {
              throw new PaymentServiceError(
                404,
                "Выбранная карта не найдена или неактивна",
              );
            }

            await tx
              .updateTable("saved_payment_methods")
              .set({ is_default: false, updated_at: new Date() })
              .where("user_id", "=", userId)
              .where("role_context", "=", "CUSTOMER")
              .where("provider", "=", "TINKOFF_EACQ")
              .execute();

            await tx
              .updateTable("saved_payment_methods")
              .set({ is_default: true, updated_at: new Date() })
              .where("id", "=", body.savedCardId)
              .execute();
          }
        });

        return reply.status(200).send({
          message: "Способ оплаты по умолчанию обновлен",
          defaultPaymentMethod: body.defaultPaymentMethod,
          savedCardId: body.savedCardId ?? null,
        });
      } catch (error: unknown) {
        req.log.error(error, "Update Customer Payment Preferences Error");
        return sendRouteError(
          reply,
          error,
          "Не удалось обновить способ оплаты по умолчанию",
        );
      }
    });

    // POST /api/payments/tinkoff/init
    customerPaymentRoutes.post(
      "/tinkoff/init",
      { preHandler: [requireCompletedOAuth] },
      async (req, reply) => {
        try {
          const customerId = String(req.userId);
          const parsed = InitSafeDealSchema.parse(req.body);
          const jobId = parsed.jobId;
          const selectedCardId = parsed.savedCardId ?? parsed.cardId;

          const job = await db
            .selectFrom("jobs")
            .innerJoin("users as c", "jobs.customer_id", "c.id")
            .innerJoin("users as w", "jobs.worker_id", "w.id")
            .innerJoin("workers as wp", "jobs.worker_id", "wp.user_id")
            .select([
              "jobs.id",
              "jobs.status",
              "jobs.payment_status",
              "jobs.worker_cash_confirmed_at",
              "jobs.cash_dispute_reason",
              "jobs.budget",
              "jobs.total_amount_kopeks",
              "jobs.description",
              "jobs.worker_id",
              "c.email as customer_email",
              "c.mobile as customer_mobile",
              "w.name as worker_name",
              "w.mobile as worker_mobile",
              "wp.inn as worker_inn",
            ])
            .where("jobs.id", "=", jobId)
            .where("jobs.customer_id", "=", customerId)
            .executeTakeFirst();

          if (!job) {
            return reply.status(404).send({ error: "Job not found" });
          }

          if (!job.worker_id) {
            return reply
              .status(400)
              .send({ error: "Job has no assigned worker" });
          }

          if (job.worker_id === customerId) {
            return reply
              .status(400)
              .send({ error: "Нельзя оплатить собственный заказ" });
          }

          const isUnpaidCashDispute =
            job.payment_status === "DISPUTED" &&
            Boolean(
              job.cash_dispute_reason?.startsWith("[WORKER_REPORTS_UNPAID]"),
            ) &&
            !job.worker_cash_confirmed_at;

          if (job.status !== "COMPLETED") {
            return reply.status(400).send({
              error:
                "Оплата доступна только после завершения работы исполнителем",
            });
          }

          if (
            job.payment_status &&
            SETTLED_JOB_PAYMENT_STATUSES.includes(
              job.payment_status as PaymentStatus,
            )
          ) {
            return reply.status(400).send({ error: "Заказ уже оплачен" });
          }

          if (job.worker_cash_confirmed_at) {
            return reply.status(400).send({
              error:
                "Мастер уже подтвердил получение наличных по этому заказу. Подтвердите оплату наличными в приложении.",
            });
          }

          // Allow self-resolution via card ONLY when worker reported non-payment;
          // block all other payment disputes so customer cannot double-pay during arbitration.
          if (job.payment_status === "DISPUTED" && !isUnpaidCashDispute) {
            return reply.status(409).send({
              error:
                "По оплате этого заказа открыт спор. Дождитесь решения администратора.",
            });
          }

          // Block initiating a duplicate card attempt if an AUTHORIZED/PAID charge already exists
          const activeCardPayment = await db
            .selectFrom("payments")
            .select(["id", "status"])
            .where("job_id", "=", job.id)
            .where("status", "in", [
              "AUTHORIZED",
              "PAID",
              "CAPTURED",
              "PARTIALLY_REFUNDED",
            ])
            .executeTakeFirst();

          if (activeCardPayment) {
            return reply.status(409).send({
              error: "Оплата по карте уже обрабатывается или завершена.",
            });
          }

          const totalKopeks =
            Number(job.total_amount_kopeks) > 0
              ? Number(job.total_amount_kopeks)
              : Math.round(Number(job.budget) * 100);
          const budgetRub = totalKopeks / 100;

          if (!Number.isFinite(budgetRub) || budgetRub <= 0) {
            return reply
              .status(400)
              .send({ error: "Job amount must be greater than 0" });
          }

          if (!job.worker_inn) {
            return reply.status(400).send({
              error:
                "Assigned worker is missing INN required for 54-FZ agent receipt",
            });
          }

          let validatedCard:
            | { id: string; card_mask: string; rebill_id: string | null }
            | undefined;

          if (selectedCardId) {
            validatedCard = await db
              .selectFrom("saved_payment_methods")
              .select(["id", "card_mask", "rebill_id"])
              .where("id", "=", selectedCardId)
              .where("user_id", "=", customerId)
              .where("role_context", "=", "CUSTOMER")
              .where("provider", "=", "TINKOFF_EACQ")
              .where("is_active", "=", true)
              .executeTakeFirst();

            if (!validatedCard) {
              return reply
                .status(404)
                .send({ error: "Выбранная карта не найдена или неактивна" });
            }
          }

          const split = calculateSafeDealSplit(budgetRub);
          const customerKey = await ensureTinkoffCustomer(
            customerId,
            "CUSTOMER",
            job.customer_email,
            job.customer_mobile,
          );

          const orderId = buildCompactOrderId("job", job.id);

          const receipt = buildAgentFiscalReceipt({
            customerEmail: job.customer_email,
            customerPhone: job.customer_mobile,
            jobDescription: job.description,
            workerName: job.worker_name ?? "Исполнитель Klinciti",
            workerPhone: job.worker_mobile ?? "",
            workerInn: job.worker_inn,
            workerPayoutKopecks: split.workerPayoutKopecks,
            commissionKopecks: split.commissionKopecks,
          });

          const initResponse =
            await callAcquiringApi<TinkoffAcquiringInitResponse>("Init", {
              Amount: split.totalKopecks,
              OrderId: orderId,
              Description: `Оплата заказа Klinciti #${job.id.slice(0, 8)}`,
              CustomerKey: customerKey,
              PayType: "O",
              CreateDealWithType: "NN",
              NotificationURL: `${TINKOFF_CONFIG.webhookBaseUrl}/api/payments/tinkoff/webhook`,
              ...(TINKOFF_CONFIG.successUrl
                ? { SuccessURL: TINKOFF_CONFIG.successUrl }
                : {}),
              ...(TINKOFF_CONFIG.failUrl
                ? { FailURL: TINKOFF_CONFIG.failUrl }
                : {}),
              Receipt: receipt,
              ...(validatedCard
                ? {
                    DATA: {
                      savedCardId: validatedCard.id,
                      cardMask: validatedCard.card_mask,
                    },
                  }
                : {}),
            });

          const providerTxId = String(initResponse.PaymentId);
          const dealId = initResponse.SpAccumulationId
            ? String(initResponse.SpAccumulationId)
            : null;

          const insertedPayment = await db
            .insertInto("payments")
            .values({
              job_id: job.id,
              customer_id: customerId,
              worker_id: job.worker_id,
              amount: split.totalRub,
              currency: "RUB",
              platform_fee: split.commissionRub,
              net_amount: split.workerPayoutRub,
              commission_rate_bps: split.commissionBps,
              status: "PENDING",
              payment_method: "CARD",
              provider: "TINKOFF_EACQ",
              provider_tx_id: providerTxId,
              payment_url: initResponse.PaymentURL,
              deal_id: dealId,
              payout_status: "NOT_INITIATED",
              idempotency_key: orderId,
            })
            .returningAll()
            .executeTakeFirstOrThrow();

          // Attempt one-tap Charge if customer selected a linked card with a valid RebillId
          if (validatedCard?.rebill_id) {
            try {
              const chargeRes =
                await callAcquiringApi<TinkoffAcquiringChargeResponse>(
                  "Charge",
                  {
                    PaymentId: providerTxId,
                    RebillId: validatedCard.rebill_id,
                  },
                );

              if (chargeRes.Status === "CONFIRMED") {
                const settled = await settleConfirmedSafeDealPayment({
                  payment: insertedPayment,
                  providerTxId,
                  paidAmountKopeks: split.totalKopecks,
                  dealId,
                  log: req.log,
                });

                if (settled.settled) {
                  return reply.status(200).send({
                    status: "CONFIRMED",
                    requiresBrowserRedirect: false,
                    paymentUrl: null,
                    paymentId: providerTxId,
                    dealId,
                  });
                }

                return reply.status(409).send({
                  error:
                    "Оплата уже была зафиксирована другим запросом. Обновите экран заказа.",
                });
              }
            } catch (chargeErr: unknown) {
              req.log.info(
                {
                  jobId: job.id,
                  providerTxId,
                  reason: getErrorMessage(chargeErr, "3-DS challenge required"),
                },
                "Linked-card Charge fell back to hosted PaymentURL",
              );
            }
          }

          return reply.status(200).send({
            status: "PENDING",
            requiresBrowserRedirect: true,
            paymentUrl: initResponse.PaymentURL,
            paymentId: providerTxId,
            dealId,
          });
        } catch (error: unknown) {
          req.log.error(error, "Init Safe Deal Payment Error");
          return sendRouteError(reply, error, "Failed to initialize payment");
        }
      },
    );
    // POST /api/payments/b2b/invoice
    customerPaymentRoutes.post(
      "/b2b/invoice",
      { preHandler: [requireCompletedOAuth] },
      async (req, reply) => {
        try {
          const customerId = String(req.userId);
          const body = CreateB2BInvoiceSchema.parse(req.body);

          const invoice = await createB2BInvoiceForJob({
            ...body,
            customerId,
          });

          await logAuditEvent("B2B_INVOICE_CREATED", {
            jobId: body.jobId,
            customerId,
            paymentId: invoice.paymentId,
            invoiceNumber: invoice.invoiceNumber,
            payerInn: body.payerInn,
            totalRub: invoice.totalRub,
            commissionRub: invoice.commissionRub,
            timestamp: new Date().toISOString(),
          });

          return reply.status(201).send({ data: invoice });
        } catch (error: unknown) {
          req.log.error(error, "Create B2B Invoice Error");
          return sendRouteError(
            reply,
            error,
            "Failed to create B2B invoice",
            400,
          );
        }
      },
    );

    // GET /api/payments/customer/transactions?page=1&limit=10&direction=ALL
    customerPaymentRoutes.get("/customer/transactions", async (req, reply) => {
      try {
        const customerId = String(req.userId);
        const { page, limit, direction } = TransactionsQuerySchema.parse(
          req.query,
        );

        const pageNum = Math.max(1, parseInt(page, 10) || 1);
        const limitNum = Math.min(50, Math.max(1, parseInt(limit, 10) || 10));
        const offset = (pageNum - 1) * limitNum;

        const allowedTypes =
          direction === "INCOMING"
            ? (["REFUND"] as const)
            : direction === "OUTGOING"
              ? (["CAPTURE", "B2B_INVOICE_ISSUED", "B2B_INVOICE_PAID"] as const)
              : ([
                  "CAPTURE",
                  "B2B_INVOICE_ISSUED",
                  "B2B_INVOICE_PAID",
                  "REFUND",
                ] as const);

        const [rows, totalRow] = await Promise.all([
          db
            .selectFrom("payment_transactions as pt")
            .innerJoin("payments as p", "pt.payment_id", "p.id")
            .leftJoin("jobs as j", "p.job_id", "j.id")
            .select([
              "pt.id",
              "pt.payment_id",
              "pt.type",
              "pt.amount",
              "pt.status",
              "pt.provider_tx_id",
              "pt.error_message",
              "pt.created_at",
              "p.job_id",
              "p.currency",
              "p.payment_method",
              "p.invoice_number",
              "p.invoice_pdf_url",
              "j.description as job_description",
            ])
            .where("p.customer_id", "=", customerId)
            .where("pt.type", "in", allowedTypes)
            .orderBy("pt.created_at", "desc")
            .limit(limitNum)
            .offset(offset)
            .execute(),

          db
            .selectFrom("payment_transactions as pt")
            .innerJoin("payments as p", "pt.payment_id", "p.id")
            .select((eb) => eb.fn.count("pt.id").as("count"))
            .where("p.customer_id", "=", customerId)
            .where("pt.type", "in", allowedTypes)
            .executeTakeFirst(),
        ]);

        const total = Number(totalRow?.count ?? 0);
        const totalPages = Math.ceil(total / limitNum);

        const data = rows.map((row) => ({
          ...row,
          direction: row.type === "REFUND" ? "INCOMING" : "OUTGOING",
        }));

        return reply.status(200).send({
          data,
          meta: {
            total,
            page: pageNum,
            limit: limitNum,
            totalPages,
            hasMore: pageNum < totalPages,
          },
        });
      } catch (error: unknown) {
        req.log.error(error, "Customer Fetch Transactions Error");
        return sendRouteError(reply, error, "Ошибка загрузки транзакций");
      }
    });
  });

  // --------------------------------------------------------
  // WORKER: WALLET TOP-UP, NOMINAL PAYOUT WALLET & TRANSACTIONS
  // --------------------------------------------------------
  fastify.register(async (workerPaymentRoutes) => {
    workerPaymentRoutes.addHook("preHandler", verifyAuth);
    workerPaymentRoutes.addHook("preHandler", requireRole(["WORKER"]));

    // POST /api/payments/worker/wallet/topup
    workerPaymentRoutes.post("/worker/wallet/topup", async (req, reply) => {
      try {
        const workerId = String(req.userId);
        const body = WorkerWalletTopUpSchema.parse(req.body);
        const headerKey = req.headers["idempotency-key"];
        const idempotencyKey =
          (typeof headerKey === "string" && headerKey.trim().length >= 8
            ? headerKey.trim()
            : body.idempotencyKey) ?? `wtopup_${workerId}_${Date.now()}`;

        const result = await initiateWorkerWalletTopUp({
          workerId,
          amountKopeks: body.amountKopeks,
          paymentMethod: body.paymentMethod,
          cardId: body.cardId,
          saveCard: body.saveCard,
          idempotencyKey,
        });

        return reply.status(200).send(result);
      } catch (error: unknown) {
        req.log.error(error, "Worker Wallet Top-Up Error");
        return sendRouteError(
          reply,
          error,
          "Не удалось инициировать пополнение",
        );
      }
    });

    // GET /api/payments/worker/payout-wallet
    // Returns funds held safely on T-Bank Nominal Account (`AWAITING_CARD` / `FAILED`)
    // plus live estimated debt deduction before withdrawal.
    workerPaymentRoutes.get("/worker/payout-wallet", async (req, reply) => {
      try {
        const workerId = String(req.userId);
        const balance = await getWorkerNominalPayoutBalance(workerId);
        return reply.status(200).send({ data: balance });
      } catch (error: unknown) {
        req.log.error(error, "Fetch Worker Nominal Payout Wallet Error");
        return sendRouteError(
          reply,
          error,
          "Не удалось загрузить баланс выплат",
        );
      }
    });

    // POST /api/payments/worker/payout-wallet/withdraw
    // Transfers held Nominal-Account job earnings to the worker's linked TINKOFF_E2C card,
    // automatically deducting any pending cash-commission debt under DB locks.
    workerPaymentRoutes.post(
      "/worker/payout-wallet/withdraw",
      async (req, reply) => {
        try {
          const workerId = String(req.userId);
          const body = WithdrawPayoutsSchema.parse(req.body ?? {});

          const result = await withdrawWorkerNominalPayouts({
            workerId,
            cardId: body.cardId,
            paymentIds: body.paymentIds,
          });

          await logAuditEvent("WORKER_NOMINAL_PAYOUT_WITHDRAW_INITIATED", {
            workerId,
            cardId: result.cardId,
            cardMask: result.cardMask,
            initiatedCount: result.initiatedCount,
            offsetOnlyCount: result.offsetOnlyCount,
            failedCount: result.failedCount,
            totalInitiatedKopeks: result.totalInitiatedKopeks,
            totalDebtOffsetKopeks: result.totalDebtOffsetKopeks,
            timestamp: new Date().toISOString(),
          });

          let message: string;
          if (result.failedCount > 0) {
            message = `Отправлено выплат: ${result.initiatedCount + result.offsetOnlyCount}, ошибок: ${result.failedCount}`;
          } else if (result.totalInitiatedKopeks > 0 && result.cardMask) {
            const debtSuffix =
              result.totalDebtOffsetKopeks > 0
                ? ` (удержано в счёт долга: ${result.totalDebtOffsetRub} ₽)`
                : "";
            message = `Вывод ${result.totalInitiatedRub} ₽ на карту ${result.cardMask} отправлен${debtSuffix}`;
          } else {
            message = `Средства (${result.totalDebtOffsetRub} ₽) зачтены в счёт погашения задолженности по комиссии`;
          }

          return reply.status(200).send({
            message,
            data: result,
          });
        } catch (error: unknown) {
          req.log.error(error, "Worker Withdraw Nominal Payouts Error");
          return sendRouteError(
            reply,
            error,
            "Не удалось выполнить вывод средств",
            400,
          );
        }
      },
    );

    // GET /api/payments/worker/transactions?page=1&limit=10&direction=ALL
    workerPaymentRoutes.get("/worker/transactions", async (req, reply) => {
      try {
        const workerId = String(req.userId);
        const { page, limit, direction } = TransactionsQuerySchema.parse(
          req.query,
        );

        const pageNum = Math.max(1, parseInt(page, 10) || 1);
        const limitNum = Math.min(50, Math.max(1, parseInt(limit, 10) || 10));
        const offset = (pageNum - 1) * limitNum;

        const allowedTypes =
          direction === "INCOMING"
            ? (["PAYOUT"] as const)
            : direction === "OUTGOING"
              ? (["COMMISSION", "REFUND"] as const)
              : (["PAYOUT", "COMMISSION", "REFUND"] as const);

        const [rows, totalRow] = await Promise.all([
          db
            .selectFrom("payment_transactions as pt")
            .innerJoin("payments as p", "pt.payment_id", "p.id")
            .leftJoin("jobs as j", "p.job_id", "j.id")
            .select([
              "pt.id",
              "pt.payment_id",
              "pt.type",
              "pt.amount",
              "pt.status",
              "pt.provider_tx_id",
              "pt.error_message",
              "pt.created_at",
              "p.job_id",
              "p.currency",
              "p.payment_method",
              "j.description as job_description",
            ])
            .where("p.worker_id", "=", workerId)
            .where("pt.type", "in", allowedTypes)
            .orderBy("pt.created_at", "desc")
            .limit(limitNum)
            .offset(offset)
            .execute(),

          db
            .selectFrom("payment_transactions as pt")
            .innerJoin("payments as p", "pt.payment_id", "p.id")
            .select((eb) => eb.fn.count("pt.id").as("count"))
            .where("p.worker_id", "=", workerId)
            .where("pt.type", "in", allowedTypes)
            .executeTakeFirst(),
        ]);

        const total = Number(totalRow?.count ?? 0);
        const totalPages = Math.ceil(total / limitNum);

        const data = rows.map((row) => ({
          ...row,
          direction: row.type === "PAYOUT" ? "INCOMING" : "OUTGOING",
        }));

        return reply.status(200).send({
          data,
          meta: {
            total,
            page: pageNum,
            limit: limitNum,
            totalPages,
            hasMore: pageNum < totalPages,
          },
        });
      } catch (error: unknown) {
        req.log.error(error, "Worker Fetch Transactions Error");
        return sendRouteError(reply, error, "Ошибка загрузки транзакций");
      }
    });
  });

  // --------------------------------------------------------
  // PUBLIC WEBHOOKS (CARD LINKING, ACQUIRING & E2C PAYOUTS)
  // --------------------------------------------------------
  // POST /api/payments/tinkoff/webhook (Customer Safe Deal Payments & Worker Wallet Top-Ups)
  fastify.post("/tinkoff/webhook", async (req, reply) => {
    try {
      const payload = TinkoffAcquiringWebhookSchema.parse(req.body);

      if (!verifyAcquiringWebhookToken(payload)) {
        req.log.warn(
          { orderId: payload.OrderId },
          "Invalid T-Bank Acquiring webhook signature",
        );
        return reply.status(200).send("OK");
      }

      const providerTxId = String(payload.PaymentId);

      // 1. Worker Wallet Top-Up Webhook Branch (`OrderId` starts with `wtopup_`)
      if (payload.OrderId.startsWith("wtopup_")) {
        if (payload.Status === "CONFIRMED") {
          try {
            const settled = await settleConfirmedWorkerWalletTopUp({
              orderId: payload.OrderId,
              tbankPaymentId: providerTxId,
              paidAmountKopeks: Math.round(payload.Amount),
              rebillId:
                payload.RebillId !== undefined
                  ? String(payload.RebillId)
                  : undefined,
              cardId:
                payload.CardId !== undefined
                  ? String(payload.CardId)
                  : undefined,
              pan: payload.Pan,
              expDate: payload.ExpDate,
            });

            if (!settled.found) {
              req.log.warn(
                { providerTxId, orderId: payload.OrderId },
                "Webhook received for unknown worker wallet top-up",
              );
            }
          } catch (settleErr: unknown) {
            if (
              settleErr instanceof PaymentServiceError &&
              settleErr.code === "AMOUNT_MISMATCH"
            ) {
              req.log.error(
                {
                  providerTxId,
                  orderId: payload.OrderId,
                  error: settleErr.message,
                },
                "Worker wallet top-up amount mismatch",
              );
              return reply.status(200).send("OK");
            }
            throw settleErr;
          }
        } else if (
          payload.Status === "REJECTED" ||
          payload.Status === "CANCELED" ||
          payload.Status === "REVERSED" ||
          payload.Status === "DEADLINE_EXPIRED"
        ) {
          const isCanceled =
            payload.Status === "CANCELED" ||
            payload.Status === "DEADLINE_EXPIRED";

          await db
            .updateTable("worker_wallet_topups")
            .set({
              status: isCanceled ? "CANCELED" : "FAILED",
              error_code: payload.ErrorCode ?? null,
              error_message: payload.Message ?? null,
              updated_at: new Date(),
            })
            .where("order_id", "=", payload.OrderId)
            .where("status", "=", "PENDING")
            .execute();
        }

        return reply.status(200).send("OK");
      }

      // 2. Customer Safe Deal Job Payment Branch
      const payment = await db
        .selectFrom("payments")
        .selectAll()
        .where("provider", "=", "TINKOFF_EACQ")
        .where("provider_tx_id", "=", providerTxId)
        .executeTakeFirst();

      if (!payment) {
        req.log.warn({ providerTxId }, "Webhook received for unknown payment");
        return reply.status(200).send("OK");
      }

      const dealId = payload.SpAccumulationId
        ? String(payload.SpAccumulationId)
        : payment.deal_id;

      if (payload.Status === "AUTHORIZED") {
        const transitioned = await db
          .updateTable("payments")
          .set({
            status: "AUTHORIZED",
            deal_id: dealId,
            updated_at: new Date(),
          })
          .where("id", "=", payment.id)
          .where("status", "not in", ["AUTHORIZED", "PAID", "CAPTURED"])
          .returning("id")
          .executeTakeFirst();

        if (transitioned) {
          await recordLedgerEntry({
            paymentId: payment.id,
            type: "AUTHORIZE",
            amountRub: payment.amount,
            status: "AUTHORIZED",
            providerTxId,
            idempotencyKey: `auth_${providerTxId}`,
          });
        }
      } else if (payload.Status === "CONFIRMED") {
        await settleConfirmedSafeDealPayment({
          payment,
          providerTxId,
          paidAmountKopeks: Math.round(payload.Amount),
          dealId,
          log: req.log,
        });
      } else if (
        payload.Status === "REJECTED" ||
        payload.Status === "CANCELED" ||
        payload.Status === "REVERSED" ||
        payload.Status === "DEADLINE_EXPIRED"
      ) {
        const mappedStatus =
          payload.Status === "CANCELED" || payload.Status === "DEADLINE_EXPIRED"
            ? "CANCELED"
            : "FAILED";

        await db.transaction().execute(async (trx) => {
          const now = new Date();

          const updatedPayment = await trx
            .updateTable("payments")
            .set({
              status: mappedStatus,
              error_code: payload.ErrorCode ?? null,
              error_message: payload.Message ?? null,
              updated_at: now,
            })
            .where("id", "=", payment.id)
            .where("status", "not in", ["PAID", "CAPTURED"])
            .returning("id")
            .executeTakeFirst();

          if (!updatedPayment) return;

          await trx
            .updateTable("jobs")
            .set({
              payment_status: mappedStatus,
              updated_at: now,
            })
            .where("id", "=", payment.job_id)
            .where("payment_status", "not in", SETTLED_JOB_PAYMENT_STATUSES)
            .execute();
        });

        await invalidatePaymentJobCaches(
          payment.customer_id,
          payment.worker_id,
        );
      }

      return reply.status(200).send("OK");
    } catch (error: unknown) {
      if (error instanceof z.ZodError) {
        req.log.warn(error, "Malformed T-Bank Acquiring Webhook Payload");
        return reply.status(200).send("OK");
      }
      req.log.error(error, "T-Bank Acquiring Webhook Error (triggering retry)");
      return reply.status(500).send("RETRY");
    }
  });

  // POST /api/payments/tinkoff/card-webhook (AddCard 3DSHOLD Events for Customer & Worker)
  fastify.post("/tinkoff/card-webhook", async (req, reply) => {
    try {
      const payload = TinkoffCardWebhookSchema.parse(req.body);

      const verifiedTerminal = verifyCardWebhookSignature(payload);
      if (!verifiedTerminal) {
        req.log.warn(
          {
            terminalKey: payload.TerminalKey,
            customerKey: payload.CustomerKey,
          },
          "Invalid T-Bank card-webhook signature or unknown TerminalKey",
        );
        return reply.status(200).send("OK");
      }

      const resolvedRole = resolveRoleFromCustomerKey(
        payload.CustomerKey,
        verifiedTerminal.allowedRoles,
      );

      if (!resolvedRole) {
        req.log.warn(
          {
            customerKey: payload.CustomerKey,
            allowedRoles: verifiedTerminal.allowedRoles,
          },
          "Card webhook ignored: CustomerKey role does not match terminal",
        );
        return reply.status(200).send("OK");
      }

      if (
        payload.Success &&
        payload.Status === "COMPLETED" &&
        payload.CardId !== undefined &&
        payload.Pan
      ) {
        const result = await saveLinkedCardFromWebhook({
          customerKey: payload.CustomerKey,
          expectedRole: resolvedRole,
          provider: verifiedTerminal.provider,
          cardId: String(payload.CardId),
          rebillId:
            payload.RebillId !== undefined ? String(payload.RebillId) : null,
          panMask: payload.Pan,
          expDate: payload.ExpDate ?? null,
        });

        if (!result) {
          req.log.warn(
            {
              customerKey: payload.CustomerKey,
              expectedRole: resolvedRole,
            },
            "Card webhook ignored: invalid CustomerKey or user not found",
          );
          return reply.status(200).send("OK");
        }

        await logAuditEvent("CARD_LINKED_VIA_WEBHOOK", {
          userId: result.userId,
          roleContext: result.roleContext,
          provider: verifiedTerminal.provider,
          cardPurpose: verifiedTerminal.cardPurpose,
          cardId: result.card.id,
          cardMask: result.card.card_mask,
          wasAutoDefaulted: result.wasAutoDefaulted,
          requestKey: payload.RequestKey ?? null,
          timestamp: new Date().toISOString(),
        });

        await notifyUser({
          userId: result.userId,
          appContext: result.roleContext,
          title: "Карта привязана",
          body:
            result.roleContext === "WORKER"
              ? `Карта ${result.card.card_mask} привязана для получения выплат и пополнения кошелька.`
              : `Карта ${result.card.card_mask} успешно привязана для оплаты заказов.`,
          type: "INFO",
          data: {
            type: "CARD_LINKED",
            cardPurpose: verifiedTerminal.cardPurpose,
            cardId: result.card.id,
          },
        }).catch((err: unknown) => {
          req.log.warn(err, "Failed to send card-linked push notification");
        });
      } else if (!payload.Success || payload.Status === "REJECTED") {
        req.log.warn(
          {
            customerKey: payload.CustomerKey,
            status: payload.Status,
            errorCode: payload.ErrorCode,
            message: payload.Message,
          },
          "T-Bank card linking rejected",
        );

        await logAuditEvent("CARD_LINK_FAILED", {
          customerKey: payload.CustomerKey,
          provider: verifiedTerminal.provider,
          status: payload.Status,
          errorCode: payload.ErrorCode ?? null,
          message: payload.Message ?? null,
          timestamp: new Date().toISOString(),
        });
      }

      return reply.status(200).send("OK");
    } catch (error: unknown) {
      if (error instanceof z.ZodError) {
        req.log.warn(error, "Malformed T-Bank Card Webhook Payload");
        return reply.status(200).send("OK");
      }
      req.log.error(error, "T-Bank Card Webhook Error (triggering retry)");
      return reply.status(500).send("RETRY");
    }
  });

  // POST /api/payments/tinkoff/e2c-webhook (Outgoing Worker Payout Events)
  fastify.post("/tinkoff/e2c-webhook", async (req, reply) => {
    try {
      const payload = TinkoffE2CWebhookSchema.parse(req.body);

      if (!verifyE2CWebhookToken(payload)) {
        req.log.warn(
          { paymentId: payload.PaymentId },
          "Invalid T-Bank E2C webhook signature",
        );
        return reply.status(200).send("OK");
      }

      const payoutTxId = String(payload.PaymentId);
      const payment = await db
        .selectFrom("payments")
        .selectAll()
        .where("payout_tx_id", "=", payoutTxId)
        .executeTakeFirst();

      if (!payment) {
        return reply.status(200).send("OK");
      }

      if (payload.Status === "COMPLETED") {
        const transitioned = await db
          .updateTable("payments")
          .set({ payout_status: "PAID_OUT", updated_at: new Date() })
          .where("id", "=", payment.id)
          .where("payout_status", "!=", "PAID_OUT")
          .returning("id")
          .executeTakeFirst();

        if (transitioned) {
          const debtOffsetKopeks = Number(payment.debt_offset_kopeks ?? 0);
          const actualPayoutKopeks =
            payment.actual_payout_kopeks !== null &&
            payment.actual_payout_kopeks !== undefined
              ? Number(payment.actual_payout_kopeks)
              : rubToKopecks(payment.net_amount);
          const actualPayoutRub = kopecksToRubString(actualPayoutKopeks);

          await recordLedgerEntry({
            paymentId: payment.id,
            type: "PAYOUT",
            amountRub: actualPayoutRub,
            status: "COMPLETED",
            providerTxId: payoutTxId,
            idempotencyKey: `payout_done_${payoutTxId}`,
            metadata:
              debtOffsetKopeks > 0
                ? {
                    debtOffsetKopeks,
                    originalNetRub: payment.net_amount,
                  }
                : null,
          });

          if (payment.worker_id) {
            const offsetNote =
              debtOffsetKopeks > 0
                ? ` (удержано в счёт погашения комиссии: ${kopecksToRubString(debtOffsetKopeks)} ₽)`
                : "";

            await notifyUser({
              userId: payment.worker_id,
              appContext: "WORKER",
              title: "Выплата зачислена",
              body: `На вашу карту переведено ${actualPayoutRub} ₽ за выполненный заказ${offsetNote}.`,
              type: "INFO",
              data: {
                jobId: payment.job_id,
                type: "PAYOUT",
                debtOffsetKopeks,
                actualPayoutKopeks,
              },
            }).catch(() => {});
          }
        }
      } else if (payload.Status === "REJECTED") {
        const errMsg = payload.Message ?? "E2C payout rejected";
        const rollback = await handleRejectedNominalPayout({
          paymentId: payment.id,
          payoutTxId,
          errorCode: payload.ErrorCode ?? null,
          errorMessage: errMsg,
        });

        if (rollback.reversed && rollback.workerId) {
          await notifyUser({
            userId: rollback.workerId,
            appContext: "WORKER",
            title: "Не удалось перевести выплату на карту",
            body: `Средства (${Number(rollback.netAmountRub).toFixed(0)} ₽) сохранены в кошельке. Проверьте карту и повторите вывод.`,
            type: "ALERT",
            data: {
              jobId: rollback.jobId,
              paymentId: payment.id,
              type: "WALLET",
              subType: "PAYOUT_FAILED",
            },
          }).catch(() => {});
        }
      }

      return reply.status(200).send("OK");
    } catch (error: unknown) {
      if (error instanceof z.ZodError) {
        req.log.warn(error, "Malformed T-Bank E2C Webhook Payload");
        return reply.status(200).send("OK");
      }
      req.log.error(error, "T-Bank E2C Webhook Error (triggering retry)");
      return reply.status(500).send("RETRY");
    }
  });

  // --------------------------------------------------------
  // ADMIN PAYMENT CONTROLS (B2B CONFIRM, REFUND, RETRY PAYOUT)
  // --------------------------------------------------------
  fastify.register(async (adminPaymentRoutes) => {
    adminPaymentRoutes.addHook("preHandler", verifyAuth);
    adminPaymentRoutes.addHook(
      "preHandler",
      requireRole(["ADMINISTRATOR", "SUPPORT"]),
    );

    // POST /api/payments/admin/b2b/:paymentId/confirm
    adminPaymentRoutes.post(
      "/admin/b2b/:paymentId/confirm",
      async (req, reply) => {
        try {
          const { paymentId } = PaymentIdParamSchema.parse(req.params);

          const payment = await db.transaction().execute(async (trx) => {
            const updated = await trx
              .updateTable("payments")
              .set({ status: "PAID", updated_at: new Date() })
              .where("id", "=", paymentId)
              .where("payment_method", "=", "B2B_INVOICE")
              .where("status", "=", "PENDING")
              .returningAll()
              .executeTakeFirst();

            if (!updated) return null;

            await trx
              .updateTable("jobs")
              .set({ payment_status: "PAID", updated_at: new Date() })
              .where("id", "=", updated.job_id)
              .execute();

            return updated;
          });

          if (!payment) {
            return reply
              .status(404)
              .send({ error: "Pending B2B invoice payment not found" });
          }

          await Promise.all([
            recordLedgerEntry({
              paymentId: payment.id,
              type: "B2B_INVOICE_PAID",
              amountRub: payment.amount,
              status: "PAID",
              providerTxId: payment.invoice_id,
              idempotencyKey: `b2b_paid_${payment.id}`,
            }),
            recordLedgerEntry({
              paymentId: payment.id,
              type: "COMMISSION",
              amountRub: payment.platform_fee,
              status: "ACCRUED",
              providerTxId: payment.invoice_id,
              idempotencyKey: `b2b_comm_${payment.id}`,
            }),
          ]);

          await invalidatePaymentJobCaches(
            payment.customer_id,
            payment.worker_id,
          );

          await logAuditEvent("B2B_INVOICE_CONFIRMED_BY_ADMIN", {
            paymentId: payment.id,
            jobId: payment.job_id,
            adminId: req.userId,
            invoiceNumber: payment.invoice_number,
            timestamp: new Date().toISOString(),
          });

          return reply.status(200).send({
            message: "B2B invoice payment confirmed and job marked as PAID",
          });
        } catch (error: unknown) {
          req.log.error(error, "Confirm B2B Invoice Error");
          return sendRouteError(reply, error, "Failed to confirm invoice");
        }
      },
    );

    // POST /api/payments/admin/:paymentId/refund
    adminPaymentRoutes.post("/admin/:paymentId/refund", async (req, reply) => {
      try {
        const { paymentId } = PaymentIdParamSchema.parse(req.params);
        const { amountRub, reason } = RefundBodySchema.parse(req.body);
        const adminUserId = String(req.userId);

        const result = await initiateRefund({
          paymentId,
          amountRub,
          reason,
          adminUserId,
        });

        const payment = await db
          .selectFrom("payments")
          .select(["job_id", "customer_id", "worker_id"])
          .where("id", "=", paymentId)
          .executeTakeFirst();

        if (payment) {
          await invalidatePaymentJobCaches(
            payment.customer_id,
            payment.worker_id,
          );
        }

        await logAuditEvent("PAYMENT_REFUNDED_BY_ADMIN", {
          paymentId,
          refundId: result.refundId,
          refundedRub: result.refundedRub,
          newPaymentStatus: result.newPaymentStatus,
          reason,
          adminId: adminUserId,
          timestamp: new Date().toISOString(),
        });

        return reply.status(200).send({
          message: "Refund processed successfully",
          data: result,
        });
      } catch (error: unknown) {
        req.log.error(error, "Refund Payment Error");
        return sendRouteError(reply, error, "Failed to process refund", 400);
      }
    });

    // POST /api/payments/admin/:paymentId/retry-payout
    adminPaymentRoutes.post(
      "/admin/:paymentId/retry-payout",
      async (req, reply) => {
        try {
          const { paymentId } = PaymentIdParamSchema.parse(req.params);
          const result = await executeNominalAccountPayout(paymentId);

          let message: string;
          if (result.skipped) {
            message = "Payout is already processing or completed";
          } else if (result.status === "AWAITING_CARD") {
            message =
              "Worker has no active E2C payout card; funds remain held on Nominal Account";
          } else if (result.status === "PAID_OUT") {
            message =
              "Net payout was fully offset against the worker's pending debt";
          } else {
            message = "Worker payout re-initiated successfully";
          }

          return reply.status(200).send({
            message,
            data: result,
          });
        } catch (error: unknown) {
          req.log.error(error, "Retry Worker Payout Error");
          return sendRouteError(reply, error, "Failed to retry payout", 400);
        }
      },
    );
  });
}
