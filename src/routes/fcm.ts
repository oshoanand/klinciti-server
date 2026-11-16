import { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { db } from "../db/index.js";
import { verifyAuth } from "../middlewares/auth.js";
import { redis } from "../libs/redis.js";

// ============================================================================
// 1. ZOD VALIDATION SCHEMAS
// ============================================================================

const SaveFcmSchema = z
  .object({
    token: z.string().min(10, "Некорректный FCM токен").optional(),
    fcmToken: z.string().min(10, "Некорректный FCM токен").optional(),
    deviceType: z.enum(["ANDROID", "IOS", "WEB"]).optional().default("WEB"),
  })
  .superRefine((val, ctx) => {
    if (!val.token && !val.fcmToken) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Поле token (или fcmToken) обязательно",
        path: ["token"],
      });
    }
  })
  .transform((val) => ({
    token: (val.token || val.fcmToken)!.trim(),
    deviceType: val.deviceType,
  }));

const RemoveFcmSchema = z
  .object({
    token: z.string().min(1, "Токен не может быть пустым").optional(),
    fcmToken: z.string().min(1, "Токен не может быть пустым").optional(),
  })
  .optional()
  .default({})
  .transform((val) => ({
    token: (val?.token || val?.fcmToken)?.trim() || null,
  }));

// ============================================================================
// 2. HELPERS
// ============================================================================

const getSafeUserId = (req: FastifyRequest): string => {
  const userId = req.userId;
  if (!userId) {
    throw new Error("UNAUTHORIZED");
  }
  return String(userId);
};

// ============================================================================
// 3. FASTIFY ROUTE PLUGIN
// ============================================================================

export default async function fcmRoutes(
  fastify: FastifyInstance,
): Promise<void> {
  // --------------------------------------------------------------------------
  // 1. POST /fcm/save-fcm : Save the latest device token (Shared-device safe)
  // --------------------------------------------------------------------------
  fastify.post(
    "/save-fcm",
    { preHandler: [verifyAuth] },
    async (req: FastifyRequest, reply: FastifyReply) => {
      try {
        const { token, deviceType } = SaveFcmSchema.parse(req.body);
        const userId = getSafeUserId(req);
        const now = new Date(); // Use native Date for Kysely/PostgreSQL

        const user = await db.transaction().execute(async (tx) => {
          // 1. Clear token from any other user (shared device scenario)
          await tx
            .updateTable("users")
            .set({
              fcm_token: null,
              updated_at: now,
            })
            .where("fcm_token", "=", token)
            .where("id", "!=", userId)
            .execute();

          // 2. Assign token to the current user and return phone & role
          return await tx
            .updateTable("users")
            .set({
              fcm_token: token,
              updated_at: now,
            })
            .where("id", "=", userId)
            .returning(["id", "mobile", "role"])
            .executeTakeFirst();
        });

        if (!user) {
          return reply.status(404).send({ error: "Пользователь не найден" });
        }

        // 3. Emit Redis Stream event for Notification Service
        await redis
          .xadd(
            "system_events",
            "*",
            "event_type",
            "FCM_TOKEN_REGISTERED",
            "payload",
            JSON.stringify({
              userId: user.id,
              token,
              mobile: user.mobile || null,
              role: user.role || req.userRole || "CUSTOMER",
              deviceType,
              registeredAt: now.toISOString(),
            }),
          )
          .catch((err) =>
            req.log.warn(err, "Failed to publish FCM_TOKEN_REGISTERED event"),
          );

        req.log.info("FCM token registered successfully");
        return reply.status(200).send({
          message: "FCM token saved successfully",
        });
      } catch (error: any) {
        if (error.message === "UNAUTHORIZED") {
          return reply.status(401).send({ error: "Unauthorized" });
        }
        if (error instanceof z.ZodError) {
          return reply.status(400).send({
            error: "Validation Error",
            details: error.issues.map((i) => i.message).join(", "),
          });
        }
        req.log.error(error, "Save FCM Error");
        return reply.status(500).send({ error: "Internal server error" });
      }
    },
  );

  // --------------------------------------------------------------------------
  // 2. POST /fcm/remove-fcm : Remove token on Logout & Unsubscribe Topics
  // --------------------------------------------------------------------------
  fastify.post(
    "/remove-fcm",
    { preHandler: [verifyAuth] },
    async (req: FastifyRequest, reply: FastifyReply) => {
      try {
        const { token } = RemoveFcmSchema.parse(req.body);
        const userId = getSafeUserId(req);
        const now = new Date();

        // Fetch user's current token first so we only remove if it matches
        const existingUser = await db
          .selectFrom("users")
          .select(["id", "fcm_token", "role"])
          .where("id", "=", userId)
          .executeTakeFirst();

        if (!existingUser) {
          return reply.status(404).send({ error: "Пользователь не найден" });
        }

        const tokenToRemove = token || existingUser.fcm_token;

        // Only nullify if the token matches the active device token
        if (tokenToRemove && existingUser.fcm_token === tokenToRemove) {
          await db
            .updateTable("users")
            .set({
              fcm_token: null,
              updated_at: now,
            })
            .where("id", "=", userId)
            .where("fcm_token", "=", tokenToRemove)
            .execute();

          // Notify Notification Service to unsubscribe token
          await redis
            .xadd(
              "system_events",
              "*",
              "event_type",
              "FCM_TOKEN_UNREGISTERED",
              "payload",
              JSON.stringify({
                userId,
                token: tokenToRemove,
                role: existingUser.role || req.userRole || "CUSTOMER",
                removedAt: now.toISOString(),
              }),
            )
            .catch((err) =>
              req.log.warn(
                err,
                "Failed to publish FCM_TOKEN_UNREGISTERED event",
              ),
            );
        }

        return reply.status(200).send({ message: "FCM token removed" });
      } catch (error: any) {
        if (error.message === "UNAUTHORIZED") {
          return reply.status(401).send({ error: "Unauthorized" });
        }
        if (error instanceof z.ZodError) {
          return reply.status(400).send({
            error: "Validation Error",
            details: error.issues.map((i) => i.message).join(", "),
          });
        }
        req.log.error(error, "Remove FCM Error");
        return reply.status(500).send({ error: "Internal server error" });
      }
    },
  );

  // --------------------------------------------------------------------------
  // 3. GET /fcm/status : Check if current user has an active push token
  // --------------------------------------------------------------------------
  fastify.get(
    "/status",
    { preHandler: [verifyAuth] },
    async (req: FastifyRequest, reply: FastifyReply) => {
      try {
        const userId = getSafeUserId(req);

        const user = await db
          .selectFrom("users")
          .select(["fcm_token"])
          .where("id", "=", userId)
          .executeTakeFirst();

        return reply.status(200).send({
          hasActiveToken: Boolean(user?.fcm_token),
        });
      } catch (error: any) {
        req.log.error(error, "Check FCM Status Error");
        return reply.status(500).send({ error: "Internal server error" });
      }
    },
  );
}
