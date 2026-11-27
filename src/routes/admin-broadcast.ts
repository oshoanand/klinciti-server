import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { db } from "../db/index.js";
import { verifyAuth } from "../middlewares/auth.js";
import { broadcastPublicNotification } from "../services/notification.js";

const BroadcastSchema = z.object({
  title: z.string().trim().min(2, "Введите заголовок").max(120),
  body: z.string().trim().min(2, "Введите текст уведомления").max(500),
  audience: z.enum(["ALL", "CUSTOMER", "WORKER", "ADMIN"]).default("ALL"),
  category: z
    .enum(["PROMO", "GREETING", "ANNOUNCEMENT"])
    .default("ANNOUNCEMENT"),
  imageUrl: z
    .string()
    .url("Неверный URL изображения")
    .optional()
    .or(z.literal("")),
  deepLink: z.string().trim().max(200).optional(),
  saveToInApp: z.boolean().default(true),
  useTopic: z.boolean().default(true),
  idempotencyKey: z.string().trim().min(6).max(120).optional(),
});

export default async function adminBroadcastRoutes(fastify: FastifyInstance) {
  // --------------------------------------------------------------------------
  // POST /admin/notifications/broadcast : Send Public / Topic FCM Broadcast
  // --------------------------------------------------------------------------
  fastify.post(
    "/admin/notifications/broadcast",
    { preHandler: [verifyAuth] },
    async (req: FastifyRequest, reply: FastifyReply) => {
      try {
        if (req.userRole !== "ADMINISTRATOR") {
          return reply
            .status(403)
            .send({ error: "Доступ только для администраторов" });
        }

        const data = BroadcastSchema.parse(req.body);
        const result = await broadcastPublicNotification({
          title: data.title,
          body: data.body,
          audience: data.audience,
          category: data.category,
          imageUrl: data.imageUrl || null,
          deepLink: data.deepLink || "/",
          saveToInApp: data.saveToInApp,
          useTopic: data.useTopic,
          dedupeKey: data.idempotencyKey
            ? `broadcast:${data.idempotencyKey}`
            : undefined,
        });

        return reply.status(200).send({
          message: data.useTopic
            ? `Рассылка отправлена в топик (${result.targetUsersCount} получателей)`
            : `Рассылка отправлена (${result.fcmSuccessCount} доставлено)`,
          result,
        });
      } catch (error: unknown) {
        if (error instanceof z.ZodError) {
          return reply.status(400).send({
            error: "Validation Error",
            details: error.issues.map((i) => i.message).join(", "),
          });
        }
        req.log.error(error, "Admin Broadcast Error");
        return reply.status(500).send({
          error:
            error instanceof Error ? error.message : "Internal server error",
        });
      }
    },
  );

  // --------------------------------------------------------------------------
  // GET /admin/notifications/broadcasts : Recent Broadcast History
  // --------------------------------------------------------------------------
  fastify.get(
    "/admin/notifications/broadcasts",
    { preHandler: [verifyAuth] },
    async (req: FastifyRequest, reply: FastifyReply) => {
      try {
        if (req.userRole !== "ADMINISTRATOR" && req.userRole !== "SUPPORT") {
          return reply.status(403).send({ error: "Forbidden" });
        }

        const logs = await db
          .selectFrom("notification_logs")
          .selectAll()
          .where("target_type", "=", "topic")
          .orderBy("sent_at", "desc")
          .limit(30)
          .execute();

        return reply.status(200).send({ logs });
      } catch (error: unknown) {
        req.log.error(error, "Fetch Broadcast History Error");
        return reply.status(500).send({ error: "Internal server error" });
      }
    },
  );
}
