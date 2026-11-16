import { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import { z } from "zod";
import crypto from "crypto";
import { db } from "../db/index.js";
import { verifyAuth, requireRole } from "../middlewares/auth.js";
import { notifyUser, notifyAdmins } from "../services/notification";
import { invalidateKeys, invalidatePattern } from "../libs/redis.js";
import { initJobPayment, generateTinkoffToken } from "../services/tinkoff";

// ==========================================
// ZOD VALIDATION SCHEMAS
// ==========================================

const InitPaymentSchema = z.object({
  payment_method: z.enum(["CARD", "SBP", "TINKOFF_PAY"]).default("CARD"),
});

const AdminPayoutSchema = z.object({
  amount: z.number().positive("Сумма должна быть больше 0"),
  transfer_details: z
    .string()
    .min(5, "Укажите реквизиты перевода (например, номер карты)"),
});

// Tinkoff Webhook Payload Schema (Partial validation)
const TinkoffWebhookSchema = z.object({
  TerminalKey: z.string(),
  OrderId: z.string(),
  Success: z.boolean(),
  Status: z.string(),
  PaymentId: z.number().or(z.string()),
  ErrorCode: z.string().default("0"),
  Amount: z.number(),
  Token: z.string(),
  Pan: z.string().optional(),
});

// ==========================================
// ROUTES
// ==========================================

export default async function paymentRoutes(fastify: FastifyInstance) {
  // --------------------------------------------------------
  // CUSTOMER: INITIALIZE TINKOFF PAYMENT FOR A JOB
  // --------------------------------------------------------
  fastify.post<{
    Params: { jobId: string };
    Body: z.infer<typeof InitPaymentSchema>;
  }>(
    "/jobs/:jobId/pay",
    { preHandler: [verifyAuth, requireRole(["CUSTOMER"])] },
    async (req, reply) => {
      try {
        const customerId = String(req.userId);
        const { jobId } = req.params;
        const { payment_method } = InitPaymentSchema.parse(req.body);

        // 1. Verify Job Status
        const job = await db
          .selectFrom("jobs")
          .leftJoin("users", "jobs.customer_id", "users.id")
          .select([
            "jobs.id",
            "jobs.worker_id",
            "jobs.budget",
            "jobs.status",
            "jobs.payment_status",
            "users.mobile as customer_mobile",
            "users.email as customer_email",
          ])
          .where("jobs.id", "=", jobId)
          .where("jobs.customer_id", "=", customerId)
          .executeTakeFirst();

        if (!job) return reply.status(404).send({ error: "Заявка не найдена" });
        if (job.status !== "COMPLETED")
          return reply.status(400).send({
            error: "Работу можно оплатить только после ее завершения",
          });
        if (job.payment_status === "CAPTURED")
          return reply.status(400).send({ error: "Заявка уже оплачена" });

        // 2. Create Pending Payment Record in Database
        const platformFee = Math.round(job.budget * 0.1); // 10% platform commission
        const netAmount = job.budget - platformFee;

        const payment = await db
          .insertInto("payments")
          .values({
            job_id: jobId,
            customer_id: customerId,
            worker_id: job.worker_id,
            amount: job.budget,
            currency: "RUB",
            platform_fee: platformFee,
            net_amount: netAmount,
            status: "PENDING",
            payment_method,
            provider: "TBANK",
            updated_at: new Date(),
          })
          .returning("id")
          .executeTakeFirstOrThrow();

        // 3. Contact Info for Receipt
        const contactInfo =
          job.customer_email || job.customer_mobile || "+79000000000";

        // 4. Initialize Payment with Tinkoff
        const tinkoffResult = await initJobPayment(
          payment.id, // We pass our internal DB payment ID as the OrderId for T-Bank
          job.budget,
          job.id,
          contactInfo,
        );

        // 5. Save Tinkoff's Payment ID & URL
        await db
          .updateTable("payments")
          .set({
            provider_tx_id: tinkoffResult.paymentId,
            payment_url: tinkoffResult.paymentUrl,
            updated_at: new Date(),
          })
          .where("id", "=", payment.id)
          .execute();

        return reply.status(200).send({
          message: "Платеж инициализирован",
          paymentUrl: tinkoffResult.paymentUrl,
          paymentId: payment.id,
        });
      } catch (error: any) {
        if (error instanceof z.ZodError)
          return reply.status(400).send({ error: error.issues[0]?.message });
        req.log.error("Payment Init Error:", error);
        return reply
          .status(500)
          .send({ error: "Ошибка инициализации платежа" });
      }
    },
  );

  // --------------------------------------------------------
  // TINKOFF WEBHOOK (No Auth Required - Validated by Signature)
  // --------------------------------------------------------
  fastify.post<{ Body: z.infer<typeof TinkoffWebhookSchema> }>(
    "/webhooks/tinkoff",
    async (req, reply) => {
      try {
        const payload = TinkoffWebhookSchema.parse(req.body);
        const { Token, ...restPayload } = req.body as Record<string, any>;

        // 1. Validate Tinkoff Security Signature
        const expectedToken = generateTinkoffToken(restPayload);
        if (expectedToken !== Token) {
          // ✅ Correct (Pino logger style)
          req.log.warn(
            { expected: expectedToken, received: Token },
            "Invalid Tinkoff Webhook Signature!",
          );
          return reply.status(403).send("BAD_SIGNATURE"); // T-Bank requires string responses like "OK"
        }

        // 2. Process only successful and finalized statuses
        if (payload.Status === "CONFIRMED" || payload.Status === "AUTHORIZED") {
          const paymentId = payload.OrderId; // We sent our internal payment.id as OrderId

          // Find the payment record
          const payment = await db
            .selectFrom("payments")
            .select([
              "id",
              "job_id",
              "customer_id",
              "worker_id",
              "status",
              "amount",
              "net_amount",
            ])
            .where("id", "=", paymentId)
            .executeTakeFirst();

          if (!payment) {
            req.log.error(`Webhook matched no payment. OrderId: ${paymentId}`);
            return reply.status(200).send("OK"); // Acknowledge so T-Bank stops retrying
          }

          // Prevent duplicate processing
          if (payment.status === "CAPTURED") {
            return reply.status(200).send("OK");
          }

          // 3. Execute Database Updates in a Transaction
          await db.transaction().execute(async (tx) => {
            // Update Payment Status
            await tx
              .updateTable("payments")
              .set({
                status: "CAPTURED",
                metadata: JSON.stringify({
                  pan: payload.Pan,
                  status: payload.Status,
                }) as any,
                updated_at: new Date(),
              })
              .where("id", "=", payment.id)
              .execute();

            // Update Job Status
            await tx
              .updateTable("jobs")
              .set({ payment_status: "CAPTURED", updated_at: new Date() })
              .where("id", "=", payment.job_id)
              .execute();

            // Create Transaction Ledger Entry
            await tx
              .insertInto("payment_transactions")
              .values({
                payment_id: payment.id,
                type: "CHARGE",
                amount: payment.amount,
                status: "SUCCESS",
                provider_tx_id: String(payload.PaymentId),
              })
              .execute();
          });

          // 4. INVALIDATE CACHES
          await Promise.all([
            invalidateKeys([
              `jobs:customer:${payment.customer_id}`,
              `jobs:worker:${payment.worker_id}`,
            ]),
            invalidatePattern("jobs:admin:*"),
          ]);

          // 5. Notify Worker & Admin
          if (payment.worker_id) {
            await notifyUser({
              userId: payment.worker_id,
              title: "Оплата получена",
              body: `Клиент оплатил заказ. Ваш заработок: ${payment.net_amount} руб. добавлен на баланс.`,
              type: "INFO",
            });
          }

          await notifyAdmins({
            title: "Поступила оплата",
            body: `Заказ оплачен успешно на сумму ${payment.amount} руб.`,
            type: "SYSTEM",
          });
        }

        // T-Bank strictly expects "OK" text on success to acknowledge receipt
        return reply.status(200).send("OK");
      } catch (error: any) {
        req.log.error("Tinkoff Webhook Error:", error);
        // Do not throw 500s randomly to T-Bank or they will heavily throttle webhooks.
        // Always return "OK" if it's a validation error that we cannot recover from.
        return reply.status(200).send("OK");
      }
    },
  );

  // --------------------------------------------------------
  // ADMIN: TRANSFER MONEY TO WORKER (PAYOUT)
  // --------------------------------------------------------
  fastify.post<{
    Params: { workerId: string };
    Body: z.infer<typeof AdminPayoutSchema>;
  }>(
    "/admin/payouts/:workerId",
    { preHandler: [verifyAuth, requireRole(["ADMINISTRATOR"])] },
    async (req, reply) => {
      try {
        const { workerId } = req.params;
        const { amount, transfer_details } = AdminPayoutSchema.parse(req.body);

        // Calculate Worker Balance (Sum of captured net amounts MINUS previous payouts)
        const balanceData = await db
          .selectFrom("payments")
          .select((eb) => [eb.fn.sum("net_amount").as("total_earned")])
          .where("worker_id", "=", workerId)
          .where("status", "=", "CAPTURED")
          .executeTakeFirst();

        const previousPayouts = await db
          .selectFrom("payment_transactions")
          .leftJoin(
            "payments",
            "payment_transactions.payment_id",
            "payments.id",
          )
          .select((eb) => [
            eb.fn.sum("payment_transactions.amount").as("total_paid"),
          ])
          .where("payments.worker_id", "=", workerId)
          .where("payment_transactions.type", "=", "PAYOUT")
          .where("payment_transactions.status", "=", "SUCCESS")
          .executeTakeFirst();

        const earned = Number(balanceData?.total_earned || 0);
        const paidOut = Number(previousPayouts?.total_paid || 0);
        const availableBalance = earned - paidOut;

        if (amount > availableBalance) {
          return reply.status(400).send({
            error: "Недостаточно средств",
            availableBalance,
            requestedAmount: amount,
          });
        }

        // Create a fake generic payment record to link the payout transaction
        const dummyJobForLedger = await db
          .selectFrom("jobs")
          .select("id")
          .where("worker_id", "=", workerId)
          .limit(1)
          .executeTakeFirst();

        const payment = await db
          .insertInto("payments")
          .values({
            job_id: dummyJobForLedger?.id || crypto.randomUUID(), // Fallback if worker has no jobs yet
            customer_id: String(req.userId), // Admin making the transfer
            worker_id: workerId,
            amount: amount,
            currency: "RUB",
            net_amount: amount,
            status: "CAPTURED",
            provider: "MANUAL_TRANSFER",
            updated_at: new Date(),
          })
          .returning("id")
          .executeTakeFirstOrThrow();

        await db
          .insertInto("payment_transactions")
          .values({
            payment_id: payment.id,
            type: "PAYOUT",
            amount: amount,
            status: "SUCCESS",
            metadata: JSON.stringify({
              transfer_details,
              admin_id: req.userId,
            }) as any,
          })
          .execute();

        // Notify Worker
        await notifyUser({
          userId: workerId,
          title: "Выплата успешно отправлена",
          body: `Вам переведено ${amount} руб. по реквизитам: ${transfer_details}`,
          type: "INFO",
        });

        return reply.status(200).send({
          message: "Перевод успешно зафиксирован",
          transferredAmount: amount,
          remainingBalance: availableBalance - amount,
        });
      } catch (error: any) {
        if (error instanceof z.ZodError)
          return reply.status(400).send({ error: error.issues[0]?.message });
        req.log.error("Payout Error:", error);
        return reply.status(500).send({ error: "Внутренняя ошибка сервера" });
      }
    },
  );
}
