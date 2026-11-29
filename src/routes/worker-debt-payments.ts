import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { db } from "../db/index.js";
import { verifyAuth } from "../middlewares/auth.js";
import {
  initiateWorkerDebtPayment,
  listWorkerDebtPaymentCards,
  settleConfirmedWorkerDebtPayment,
} from "../services/payment-orchestrator.js";
import {
  TINKOFF_CONFIG,
  verifyAcquiringWebhookToken,
} from "../services/tinkoff.js";

const WorkerIdParamSchema = z.object({
  workerId: z.string().uuid("Некорректный ID исполнителя"),
});

const PayDebtBodySchema = z.object({
  amountKopeks: z.coerce
    .number()
    .int("Сумма должна быть целым числом в копейках")
    .min(100, "Минимальная сумма оплаты — 1 ₽"),
  cardId: z.string().trim().min(1).max(128).optional(),
  saveCard: z.boolean().default(false),
});

const TbankDebtWebhookSchema = z
  .object({
    TerminalKey: z.string(),
    OrderId: z.string(),
    Success: z.boolean(),
    Status: z.string(),
    PaymentId: z.union([z.string(), z.number()]).transform(String),
    ErrorCode: z.union([z.string(), z.number()]).transform(String).optional(),
    Amount: z.coerce.number().int(),
    Pan: z.string().optional(),
    ExpDate: z.string().optional(),
    RebillId: z.union([z.string(), z.number()]).transform(String).optional(),
    Token: z.string(),
  })
  .passthrough();

export default async function workerDebtPaymentRoutes(
  fastify: FastifyInstance,
) {
  // 1. GET /workers/:workerId/wallet/cards
  //    Returns worker's saved Acquiring v2 cards (`RebillId`) for debt payments
  fastify.get(
    "/workers/:workerId/wallet/cards",
    { preHandler: [verifyAuth] },
    async (req: FastifyRequest, reply: FastifyReply) => {
      try {
        const { workerId } = WorkerIdParamSchema.parse(req.params);
        if (req.userId !== workerId && req.userRole !== "ADMINISTRATOR") {
          return reply.status(403).send({ error: "Нет доступа" });
        }

        const cards = await listWorkerDebtPaymentCards(workerId);
        return reply.status(200).send({
          cards: cards.map((c) => ({
            id: c.id,
            cardId: c.token,
            pan: c.card_mask,
            cardType: c.card_type,
            expDate: c.exp_date,
            isDefault: c.is_default,
          })),
        });
      } catch (error: unknown) {
        if (error instanceof z.ZodError) {
          return reply
            .status(400)
            .send({ error: error.issues[0]?.message || "Ошибка валидации" });
        }
        req.log.error(error, "List Worker Debt Cards Error");
        return reply.status(500).send({ error: "Внутренняя ошибка сервера" });
      }
    },
  );

  // 2. POST /workers/:workerId/wallet/pay-debt
  fastify.post(
    "/workers/:workerId/wallet/pay-debt",
    { preHandler: [verifyAuth] },
    async (req: FastifyRequest, reply: FastifyReply) => {
      try {
        const { workerId } = WorkerIdParamSchema.parse(req.params);
        const body = PayDebtBodySchema.parse(req.body);

        if (req.userId !== workerId && req.userRole !== "ADMINISTRATOR") {
          return reply.status(403).send({ error: "Нет доступа к кошельку" });
        }

        const result = await initiateWorkerDebtPayment({
          workerId,
          amountKopeks: body.amountKopeks,
          cardId: body.cardId,
          saveCard: body.saveCard,
        });

        return reply.status(200).send(result);
      } catch (error: unknown) {
        if (error instanceof z.ZodError) {
          return reply
            .status(400)
            .send({ error: error.issues[0]?.message || "Ошибка валидации" });
        }
        req.log.error(error, "Worker Pay Debt Error");
        return reply.status(400).send({
          error:
            error instanceof Error
              ? error.message
              : "Не удалось провести оплату",
        });
      }
    },
  );

  // 3. POST /payments/tinkoff/worker-debt-webhook
  fastify.post(
    "/payments/tinkoff/worker-debt-webhook",
    async (req: FastifyRequest, reply: FastifyReply) => {
      try {
        const rawBody =
          req.body && typeof req.body === "object"
            ? (req.body as Record<string, unknown>)
            : null;

        if (!rawBody) {
          return reply.status(400).send("INVALID_BODY");
        }

        if (rawBody.TerminalKey !== TINKOFF_CONFIG.terminalKey) {
          req.log.warn("T-Bank worker-debt webhook TerminalKey mismatch");
          return reply.status(403).send("INVALID_TERMINAL");
        }

        if (!verifyAcquiringWebhookToken(rawBody, TINKOFF_CONFIG.password)) {
          req.log.warn("T-Bank worker-debt webhook invalid Token");
          return reply.status(403).send("INVALID_TOKEN");
        }

        const payload = TbankDebtWebhookSchema.parse(rawBody);

        if (!payload.OrderId.startsWith("wdebt_")) {
          return reply.type("text/plain").status(200).send("OK");
        }

        const status = payload.Status.toUpperCase();

        if (payload.Success && status === "CONFIRMED") {
          await settleConfirmedWorkerDebtPayment({
            orderId: payload.OrderId,
            tbankPaymentId: payload.PaymentId,
            paidAmountKopeks: payload.Amount,
            rebillId: payload.RebillId,
            pan: payload.Pan,
            expDate: payload.ExpDate,
          });
        } else if (
          status === "REJECTED" ||
          status === "CANCELED" ||
          status === "DEADLINE_EXPIRED" ||
          status === "AUTH_FAIL"
        ) {
          await db
            .updateTable("worker_debt_payments")
            .set({
              status: status === "CANCELED" ? "CANCELED" : "FAILED",
              tbank_payment_id: payload.PaymentId,
              error_code: payload.ErrorCode ?? null,
              updated_at: new Date(),
            })
            .where("order_id", "=", payload.OrderId)
            .where("status", "!=", "CONFIRMED")
            .execute();
        }

        return reply.type("text/plain").status(200).send("OK");
      } catch (error: unknown) {
        req.log.error(error, "T-Bank Worker Debt Webhook Error");
        return reply.status(500).send("ERROR");
      }
    },
  );
}
