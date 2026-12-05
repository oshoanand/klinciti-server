import { FastifyInstance, FastifyReply } from "fastify";
import { sql } from "kysely";
import { z } from "zod";
import { db } from "../db/index.js";
import type { AppContext } from "../db/types.js";
import { getUserAppRoom } from "../libs/socket.js";
import { AuthenticatedRequest, verifyAuth } from "../middlewares/auth.js";
import { normalizeAppContext } from "../services/notification.js";

const NotificationIdParamSchema = z.object({
  id: z.string().uuid("Некорректный ID уведомления"),
});

const PaginationQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});

function getSafeUserId(req: AuthenticatedRequest): string | null {
  const id = req.userId ? String(req.userId).trim() : "";
  return id.length > 0 ? id : null;
}

function resolveAppContext(req: AuthenticatedRequest): AppContext {
  return (
    normalizeAppContext(req.activeRole) ??
    normalizeAppContext(req.userRole) ??
    "CUSTOMER"
  );
}

function parseNotificationData(raw: unknown): Record<string, unknown> | null {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  if (typeof raw === "string" && raw.trim().length > 0) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return null;
    }
  }
  return null;
}

export default async function notificationRoutes(fastify: FastifyInstance) {
  // --------------------------------------------------------
  // 1. GET / : Fetch App-Scoped Notifications for Current User
  // --------------------------------------------------------
  fastify.get(
    "/",
    { preHandler: [verifyAuth] },
    async (req: AuthenticatedRequest, reply: FastifyReply) => {
      try {
        const userId = getSafeUserId(req);
        if (!userId) {
          return reply.status(401).send({ error: "Требуется авторизация" });
        }

        const appContext = resolveAppContext(req);
        const { limit, offset } = PaginationQuerySchema.parse(req.query ?? {});

        const rows = await db
          .selectFrom("notifications")
          .select([
            "id",
            "user_id",
            "app_context",
            "title",
            "message",
            "type",
            "link",
            "is_read",
            "data",
            "created_at",
          ])
          .where("user_id", "=", userId)
          .where((eb) =>
            eb.or([
              eb("app_context", "=", appContext),
              eb("app_context", "is", null),
            ]),
          )
          .orderBy("created_at", "desc")
          .limit(limit)
          .offset(offset)
          .execute();

        const notifications = rows.map((row) => {
          const parsedData = parseNotificationData(row.data);
          const dataType =
            typeof parsedData?.type === "string" ? parsedData.type : null;
          const dataUrl =
            typeof parsedData?.url === "string" ? parsedData.url : null;

          return {
            id: String(row.id),
            user_id: String(row.user_id),
            app_context: row.app_context ?? null,
            title: row.title ?? "",
            message: row.message ?? "",
            type: row.type ?? dataType ?? "INFO",
            link: row.link ?? dataUrl ?? null,
            is_read: Boolean(row.is_read),
            data: parsedData,
            created_at:
              row.created_at instanceof Date
                ? row.created_at.toISOString()
                : String(row.created_at ?? new Date().toISOString()),
          };
        });

        return reply.status(200).send(notifications);
      } catch (error: unknown) {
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
  // 2. GET /unread-count : Badge Count for Current App Context
  // --------------------------------------------------------
  fastify.get(
    "/unread-count",
    { preHandler: [verifyAuth] },
    async (req: AuthenticatedRequest, reply: FastifyReply) => {
      try {
        const userId = getSafeUserId(req);
        if (!userId) {
          return reply.status(401).send({ error: "Требуется авторизация" });
        }

        const appContext = resolveAppContext(req);

        const row = await db
          .selectFrom("notifications")
          .select(sql<number>`count(*)::int`.as("count"))
          .where("user_id", "=", userId)
          .where("is_read", "=", false)
          .where((eb) =>
            eb.or([
              eb("app_context", "=", appContext),
              eb("app_context", "is", null),
            ]),
          )
          .executeTakeFirst();

        return reply.status(200).send({
          unreadCount: Number(row?.count ?? 0),
          appContext,
        });
      } catch (error: unknown) {
        req.log.error(error, "Fetch unread notifications count error");
        return reply.status(500).send({ error: "Внутренняя ошибка сервера" });
      }
    },
  );

  // --------------------------------------------------------
  // 3. PATCH /mark-all-read : Mark Current App Notifications as Read
  // (Defined before /:id/read for static route priority)
  // --------------------------------------------------------
  fastify.patch(
    "/mark-all-read",
    { preHandler: [verifyAuth] },
    async (req: AuthenticatedRequest, reply: FastifyReply) => {
      try {
        const userId = getSafeUserId(req);
        if (!userId) {
          return reply.status(401).send({ error: "Требуется авторизация" });
        }

        const appContext = resolveAppContext(req);

        const res = await db
          .updateTable("notifications")
          .set({ is_read: true })
          .where("user_id", "=", userId)
          .where("is_read", "=", false)
          .where((eb) =>
            eb.or([
              eb("app_context", "=", appContext),
              eb("app_context", "is", null),
            ]),
          )
          .executeTakeFirst();

        const updatedCount = Number(res.numUpdatedRows ?? 0);

        if (updatedCount > 0 && req.server.io) {
          req.server.io
            .to(getUserAppRoom(userId, appContext))
            .emit("notifications_read_synced", {
              appContext,
              all: true,
            });
        }

        return reply.status(200).send({
          success: true,
          appContext,
          updated: updatedCount,
        });
      } catch (error: unknown) {
        req.log.error(error, "Mark all notifications read error");
        return reply.status(500).send({ error: "Внутренняя ошибка сервера" });
      }
    },
  );

  // --------------------------------------------------------
  // 4. PATCH /:id/read : Mark a Single App-Scoped Notification as Read
  // --------------------------------------------------------
  fastify.patch(
    "/:id/read",
    { preHandler: [verifyAuth] },
    async (req: AuthenticatedRequest, reply: FastifyReply) => {
      try {
        const userId = getSafeUserId(req);
        if (!userId) {
          return reply.status(401).send({ error: "Требуется авторизация" });
        }

        const appContext = resolveAppContext(req);
        const { id } = NotificationIdParamSchema.parse(req.params);

        const updated = await db
          .updateTable("notifications")
          .set({ is_read: true })
          .where("id", "=", id)
          .where("user_id", "=", userId)
          .where((eb) =>
            eb.or([
              eb("app_context", "=", appContext),
              eb("app_context", "is", null),
            ]),
          )
          .returning(["id"])
          .executeTakeFirst();

        if (!updated) {
          return reply.status(404).send({ error: "Уведомление не найдено" });
        }

        if (req.server.io) {
          req.server.io
            .to(getUserAppRoom(userId, appContext))
            .emit("notifications_read_synced", {
              appContext,
              id: String(updated.id),
            });
        }

        return reply.status(200).send({
          success: true,
          id: String(updated.id),
        });
      } catch (error: unknown) {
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
