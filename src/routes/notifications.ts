import { FastifyInstance, FastifyReply } from "fastify";
import { z } from "zod";
import { db } from "../db/index.js";
import { verifyAuth, AuthenticatedRequest } from "../middlewares/auth.js";

const NotificationIdParamSchema = z.object({
  id: z.string().uuid("Некорректный ID уведомления"),
});

const PaginationQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});

export default async function notificationRoutes(fastify: FastifyInstance) {
  // --------------------------------------------------------
  // 1. GET / : Fetch Notifications for Current User
  // --------------------------------------------------------
  fastify.get(
    "/",
    { preHandler: [verifyAuth] },
    async (req: AuthenticatedRequest, reply: FastifyReply) => {
      try {
        const userId = String(req.userId!);
        const { limit, offset } = PaginationQuerySchema.parse(req.query ?? {});

        const rows = await db
          .selectFrom("notifications")
          .selectAll()
          .where("user_id", "=", userId)
          .orderBy("created_at", "desc")
          .limit(limit)
          .offset(offset)
          .execute();

        // Normalize `data` (handle JSON string vs JSONB object) and `created_at` ISO format
        const notifications = rows.map((row: any) => {
          let parsedData = row.data;
          if (typeof parsedData === "string" && parsedData.trim().length > 0) {
            try {
              parsedData = JSON.parse(parsedData);
            } catch {
              parsedData = null;
            }
          }

          return {
            id: String(row.id),
            user_id: String(row.user_id),
            title: row.title ?? "",
            message: row.message ?? row.body ?? "",
            type: row.type ?? parsedData?.type ?? "INFO",
            is_read: Boolean(row.is_read),
            data: parsedData ?? null,
            created_at:
              row.created_at instanceof Date
                ? row.created_at.toISOString()
                : String(row.created_at ?? new Date().toISOString()),
          };
        });

        return reply.status(200).send(notifications);
      } catch (error: any) {
        if (error instanceof z.ZodError) {
          return reply.status(400).send({
            error: error.issues[0]?.message || "Некорректные параметры запроса",
          });
        }
        req.log.error(error, "Fetch notifications error");
        return reply.status(500).send({ error: "Внутренняя ошибка сервера" });
      }
    },
  );

  // --------------------------------------------------------
  // 2. PATCH /mark-all-read : Mark All Notifications as Read
  // (Defined before /:id/read for clean static route priority)
  // --------------------------------------------------------
  fastify.patch(
    "/mark-all-read",
    { preHandler: [verifyAuth] },
    async (req: AuthenticatedRequest, reply: FastifyReply) => {
      try {
        const userId = String(req.userId!);

        await db
          .updateTable("notifications")
          .set({ is_read: true })
          .where("user_id", "=", userId)
          .where("is_read", "=", false)
          .execute();

        return reply.status(200).send({ success: true });
      } catch (error: any) {
        req.log.error(error, "Mark all notifications read error");
        return reply.status(500).send({ error: "Внутренняя ошибка сервера" });
      }
    },
  );

  // --------------------------------------------------------
  // 3. PATCH /:id/read : Mark a Single Notification as Read
  // --------------------------------------------------------
  fastify.patch(
    "/:id/read",
    { preHandler: [verifyAuth] },
    async (req: AuthenticatedRequest, reply: FastifyReply) => {
      try {
        const userId = String(req.userId!);
        const { id } = NotificationIdParamSchema.parse(req.params);

        const updated = await db
          .updateTable("notifications")
          .set({ is_read: true })
          .where("id", "=", id)
          .where("user_id", "=", userId)
          .returning(["id"])
          .executeTakeFirst();

        if (!updated) {
          return reply.status(404).send({ error: "Уведомление не найдено" });
        }

        return reply.status(200).send({ success: true, id: updated.id });
      } catch (error: any) {
        if (error instanceof z.ZodError) {
          return reply.status(400).send({
            error: error.issues[0]?.message || "Некорректный ID уведомления",
          });
        }
        req.log.error(error, "Mark notification read error");
        return reply.status(500).send({ error: "Внутренняя ошибка сервера" });
      }
    },
  );
}
