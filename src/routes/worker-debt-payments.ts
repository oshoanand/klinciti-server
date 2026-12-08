import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { db } from "../db/index.js";
import { verifyAuth, requireRole } from "../middlewares/auth.js";
import {
  initiateWorkerDebtPayment,
  listWorkerDebtPaymentCards,
  settleConfirmedWorkerDebtPayment,
} from "../services/payment-orchestrator.js";
import {
  TINKOFF_CONFIG,
  verifyAcquiringWebhookToken,
} from "../services/tinkoff.js";

import { logAuditEvent } from "../services/audit.js";
import { HttpError } from "../utils/helper.js";

const CLIENT_SAFE_PAYMENT_ERROR_PATTERNS = [
  /исполнитель не найден/i,
  /нет задолженности/i,
  /минимальная сумма/i,
  /превышает текущую задолженность/i,
  /выбранная карта/i,
  /t-bank acquiring error/i,
];

const PayDebtBodySchema = z.object({
  amountKopeks: z
    .number()
    .int("Сумма должна быть целым числом копеек")
    .min(100, "Минимальная сумма оплаты — 1 ₽")
    .max(15_000_000, "Максимальная сумма одного платежа — 150 000 ₽"),
  cardId: z
    .string()
    .trim()
    .min(1)
    .max(128, "Некорректный идентификатор карты")
    .optional(),
  saveCard: z.boolean().optional().default(false),
});

const WorkerIdParamSchema = z.object({
  workerId: z.string().uuid("Некорректный ID исполнителя"),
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

function classifyPaymentError(error: unknown): {
  statusCode: number;
  message: string;
} {
  if (error instanceof HttpError) {
    return { statusCode: error.statusCode, message: error.message };
  }

  const rawMsg = error instanceof Error ? error.message : "";
  if (CLIENT_SAFE_PAYMENT_ERROR_PATTERNS.some((re) => re.test(rawMsg))) {
    return { statusCode: 400, message: rawMsg };
  }

  return {
    statusCode: 502,
    message: "Сервис оплаты временно недоступен. Попробуйте позже.",
  };
}

export default async function workerDebtPaymentRoutes(
  fastify: FastifyInstance,
) {
  // --------------------------------------------------------
  // 1. GET /api/workers/:workerId/wallet/cards
  // Worker's saved EACQ cards for debt repayment & wallet top-up
  // --------------------------------------------------------
  fastify.get(
    "/workers/:workerId/wallet/cards",
    {
      preHandler: [verifyAuth, requireRole(["WORKER"])],
    },
    async (req: FastifyRequest, reply: FastifyReply) => {
      try {
        const requesterId = String(req.userId);
        const { workerId } = WorkerIdParamSchema.parse(req.params);

        if (requesterId !== workerId) {
          throw new HttpError(403, "Нет доступа к картам этого кошелька");
        }

        const cards = await listWorkerDebtPaymentCards(workerId);

        return reply.status(200).send({
          cards: cards.map((card) => ({
            id: card.id,
            card_id: card.token,
            rebill_id: card.rebill_id ?? null,
            card_mask: card.card_mask,
            pan: card.card_mask,
            card_type: card.card_type ?? null,
            exp_date: card.exp_date ?? null,
            is_default: card.is_default,
          })),
        });
      } catch (error: unknown) {
        if (error instanceof HttpError) {
          return reply.status(error.statusCode).send({ error: error.message });
        }
        if (error instanceof z.ZodError) {
          return reply.status(400).send({
            error: error.issues[0]?.message || "Некорректный ID исполнителя",
          });
        }
        req.log.error(error, "Worker Wallet Cards Error");
        return reply
          .status(500)
          .send({ error: "Не удалось загрузить привязанные карты" });
      }
    },
  );

  // --------------------------------------------------------
  // 2. POST /api/workers/:workerId/wallet/pay-debt
  // Worker-only self-service commission debt repayment via T-Bank EACQ
  // --------------------------------------------------------
  fastify.post(
    "/workers/:workerId/wallet/pay-debt",
    {
      preHandler: [verifyAuth, requireRole(["WORKER"])],
    },
    async (req: FastifyRequest, reply: FastifyReply) => {
      try {
        const requesterId = String(req.userId);
        const { workerId } = WorkerIdParamSchema.parse(req.params);
        const body = PayDebtBodySchema.parse(req.body);

        // Strictly self-service: prevents any other user or admin from charging a worker's saved card
        if (requesterId !== workerId) {
          throw new HttpError(403, "Нет доступа к кошельку");
        }

        const result = await initiateWorkerDebtPayment({
          workerId,
          amountKopeks: body.amountKopeks,
          cardId: body.cardId,
          saveCard: body.saveCard,
        });

        await logAuditEvent("WORKER_DEBT_PAYMENT_INITIATED", {
          workerId,
          amountKopeks: body.amountKopeks,
          usedSavedCard: Boolean(body.cardId),
          saveCard: body.saveCard,
          paymentId: result.paymentId ?? null,
          status: result.status,
          timestamp: new Date().toISOString(),
        });

        return reply.status(200).send(result);
      } catch (error: unknown) {
        if (error instanceof z.ZodError) {
          return reply.status(400).send({
            error: error.issues[0]?.message || "Ошибка валидации",
          });
        }
        req.log.error(error, "Worker Pay Debt Error");
        const { statusCode, message } = classifyPaymentError(error);
        return reply.status(statusCode).send({ error: message });
      }
    },
  );
}
