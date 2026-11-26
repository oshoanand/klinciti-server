import { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { db } from "../db/index.js";
import { verifyAuth } from "../middlewares/auth.js";
import { redis } from "../libs/redis.js";

// ============================================================================
// 1. ZOD VALIDATION SCHEMAS
// ============================================================================

const FcmTokenField = z
  .string()
  .trim()
  .min(10, "Некорректный FCM токен")
  .max(512, "Слишком длинный FCM токен");

const SaveFcmSchema = z
  .object({
    token: FcmTokenField.optional(),
    fcmToken: FcmTokenField.optional(),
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
    token: (val.token ?? val.fcmToken) as string,
    deviceType: val.deviceType,
  }));

const RemoveFcmSchema = z.preprocess(
  (val) => (val == null ? {} : val),
  z
    .object({
      token: z
        .string()
        .trim()
        .min(1, "Токен не может быть пустым")
        .max(512)
        .optional(),
      fcmToken: z
        .string()
        .trim()
        .min(1, "Токен не может быть пустым")
        .max(512)
        .optional(),
    })
    .transform((val) => ({
      token: val.token ?? val.fcmToken ?? null,
    })),
);

// ============================================================================
// 2. HELPERS
// ============================================================================

const STREAM_KEY = "system_events";
const STREAM_MAXLEN = "10000";

const getSafeUserId = (req: FastifyRequest): string => {
  if (!req.userId) {
    throw new Error("UNAUTHORIZED");
  }
  return String(req.userId);
};

const handleRouteError = (
  error: unknown,
  req: FastifyRequest,
  reply: FastifyReply,
  logContext: string,
) => {
  if (error instanceof Error && error.message === "UNAUTHORIZED") {
    return reply.status(401).send({ error: "Unauthorized" });
  }
  if (error instanceof z.ZodError) {
    return reply.status(400).send({
      error: "Validation Error",
      details: error.issues.map((i) => i.message).join(", "),
    });
  }
  req.log.error(error, logContext);
  return reply.status(500).send({ error: "Internal server error" });
};

const publishStreamEvent = async (
  eventType: "FCM_TOKEN_REGISTERED" | "FCM_TOKEN_UNREGISTERED",
  payload: Record<string, unknown>,
  req: FastifyRequest,
): Promise<void> => {
  try {
    await redis.xadd(
      STREAM_KEY,
      "MAXLEN",
      "~",
      STREAM_MAXLEN,
      "*",
      "event_type",
      eventType,
      "payload",
      JSON.stringify(payload),
    );
  } catch (err: unknown) {
    req.log.warn(err, `Failed to publish ${eventType} event`);
  }
};

// ============================================================================
// 3. FASTIFY ROUTE PLUGIN
// ============================================================================

export default async function fcmRoutes(
  fastify: FastifyInstance,
): Promise<void> {
  // --------------------------------------------------------------------------
  // 1. POST /fcm/save-fcm : Save latest device token (Shared-device & topic safe)
  // --------------------------------------------------------------------------
  fastify.post(
    "/save-fcm",
    { preHandler: [verifyAuth] },
    async (req: FastifyRequest, reply: FastifyReply) => {
      try {
        const { token, deviceType } = SaveFcmSchema.parse(req.body);
        const userId = getSafeUserId(req);
        const now = new Date();

        const { user, displacedUsers } = await db
          .transaction()
          .execute(async (tx) => {
            // 1. Clear token from any previous account on this device and return them
            //    so we can also unsubscribe their Firebase topics
            const displaced = await tx
              .updateTable("users")
              .set({
                fcm_token: null,
                updated_at: now,
              })
              .where("fcm_token", "=", token)
              .where("id", "!=", userId)
              .returning(["id", "mobile", "role"])
              .execute();

            // 2. Assign token to the current user
            const updatedUser = await tx
              .updateTable("users")
              .set({
                fcm_token: token,
                updated_at: now,
              })
              .where("id", "=", userId)
              .returning(["id", "mobile", "role"])
              .executeTakeFirst();

            return { user: updatedUser, displacedUsers: displaced };
          });

        if (!user) {
          return reply.status(404).send({ error: "Пользователь не найден" });
        }

        // 3. Unsubscribe displaced accounts from their topics first
        await Promise.all(
          displacedUsers.map((prev) =>
            publishStreamEvent(
              "FCM_TOKEN_UNREGISTERED",
              {
                userId: prev.id,
                token,
                mobile: prev.mobile ?? null,
                role: prev.role ?? "CUSTOMER",
                removedAt: now.toISOString(),
              },
              req,
            ),
          ),
        );

        // 4. Register current user's token & topics
        await publishStreamEvent(
          "FCM_TOKEN_REGISTERED",
          {
            userId: user.id,
            token,
            mobile: user.mobile ?? null,
            role: user.role ?? req.userRole ?? "CUSTOMER",
            deviceType,
            registeredAt: now.toISOString(),
          },
          req,
        );

        req.log.info(
          { userId, deviceType },
          "FCM token registered successfully",
        );
        return reply.status(200).send({
          message: "FCM token saved successfully",
        });
      } catch (error: unknown) {
        return handleRouteError(error, req, reply, "Save FCM Error");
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

        const existingUser = await db
          .selectFrom("users")
          .select(["id", "mobile", "fcm_token", "role"])
          .where("id", "=", userId)
          .executeTakeFirst();

        if (!existingUser) {
          return reply.status(404).send({ error: "Пользователь не найден" });
        }

        const tokenToRemove = token ?? existingUser.fcm_token;

        // Only nullify if the token matches the active device token
        if (tokenToRemove && existingUser.fcm_token === tokenToRemove) {
          const result = await db
            .updateTable("users")
            .set({
              fcm_token: null,
              updated_at: now,
            })
            .where("id", "=", userId)
            .where("fcm_token", "=", tokenToRemove)
            .executeTakeFirst();

          if (Number(result.numUpdatedRows) > 0) {
            await publishStreamEvent(
              "FCM_TOKEN_UNREGISTERED",
              {
                userId,
                token: tokenToRemove,
                mobile: existingUser.mobile ?? null,
                role: existingUser.role ?? req.userRole ?? "CUSTOMER",
                removedAt: now.toISOString(),
              },
              req,
            );
          }
        }

        return reply.status(200).send({ message: "FCM token removed" });
      } catch (error: unknown) {
        return handleRouteError(error, req, reply, "Remove FCM Error");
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
      } catch (error: unknown) {
        return handleRouteError(error, req, reply, "Check FCM Status Error");
      }
    },
  );
}
