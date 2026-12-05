import { createHash } from "crypto";
import { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { db } from "../db/index.js";
import type { AppContext, DevicePlatform } from "../db/types.js";
import { redis } from "../libs/redis.js";
import { verifyAuth } from "../middlewares/auth.js";
import { normalizeAppContext } from "../services/notification.js";

// ============================================================================
// 1. ZOD VALIDATION SCHEMAS
// ============================================================================

const emptyToUndefined = (raw: unknown): unknown => {
  if (raw === null || raw === undefined) return undefined;
  if (typeof raw === "string" && raw.trim().length === 0) return undefined;
  return raw;
};

const FcmTokenField = z.preprocess(
  emptyToUndefined,
  z
    .string()
    .trim()
    .min(10, "Некорректный FCM токен")
    .max(512, "Слишком длинный FCM токен")
    .optional(),
);

const OptionalDeviceIdField = z.preprocess(
  emptyToUndefined,
  z.string().trim().min(1).max(255).optional(),
);

const NormalizedDeviceTypeSchema = z.preprocess(
  (raw) => {
    if (typeof raw !== "string") return undefined;
    const upper = raw.trim().toUpperCase();
    if (upper.length === 0) return undefined;
    if (upper === "ANDROID" || upper === "IOS" || upper === "WEB") return upper;
    return raw;
  },
  z.enum(["ANDROID", "IOS", "WEB"]).optional(),
);

const SaveFcmSchema = z
  .object({
    token: FcmTokenField,
    fcmToken: FcmTokenField,
    deviceType: NormalizedDeviceTypeSchema,
    platform: NormalizedDeviceTypeSchema,
    deviceId: OptionalDeviceIdField,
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
  .transform((val) => {
    const deviceType = val.deviceType ?? val.platform ?? "WEB";
    const platform = deviceType.toLowerCase() as DevicePlatform;
    return {
      token: (val.token ?? val.fcmToken) as string,
      deviceType,
      platform,
      deviceId: val.deviceId ?? null,
    };
  });

const RemoveFcmSchema = z.preprocess(
  (val) => (val == null ? {} : val),
  z
    .object({
      token: z.preprocess(
        emptyToUndefined,
        z.string().trim().min(1).max(512).optional(),
      ),
      fcmToken: z.preprocess(
        emptyToUndefined,
        z.string().trim().min(1).max(512).optional(),
      ),
      deviceId: OptionalDeviceIdField,
    })
    .transform((val) => ({
      token: val.token ?? val.fcmToken ?? null,
      deviceId: val.deviceId ?? null,
    })),
);

// ============================================================================
// 2. HELPERS
// ============================================================================

const STREAM_KEY = "system_events";
const STREAM_MAXLEN = "10000";
const TOPIC_SYNC_TTL_SEC = 12 * 3600; // Re-verify FCM topic bindings at most once per 12h per token

const getSafeUserId = (req: FastifyRequest): string => {
  if (!req.userId) {
    throw new Error("UNAUTHORIZED");
  }
  return String(req.userId);
};

/**
 * Resolves the trusted app scope strictly from the verified JWT session
 * (`req.activeRole` set by `verifyAuth`), never from unverified body fields.
 */
const resolveAppContext = (req: FastifyRequest): AppContext => {
  return (
    normalizeAppContext(req.activeRole) ??
    normalizeAppContext(req.userRole) ??
    "CUSTOMER"
  );
};

const topicSyncCacheKey = (
  userId: string,
  appContext: AppContext,
  token: string,
): string => {
  const hash = createHash("sha256").update(token).digest("hex").slice(0, 24);
  return `fcm:topic_sync:${userId}:${appContext}:${hash}`;
};

const shouldPublishTopicSync = async (
  userId: string,
  appContext: AppContext,
  token: string,
  mobile: string | null,
  force: boolean,
): Promise<boolean> => {
  const key = topicSyncCacheKey(userId, appContext, token);
  const signature = mobile?.trim() ?? "";

  try {
    if (!force) {
      const cached = await redis.get(key);
      if (cached === signature) {
        return false;
      }
    }
    await redis.set(key, signature, "EX", TOPIC_SYNC_TTL_SEC);
    return true;
  } catch {
    return true;
  }
};

const clearTopicSyncCache = async (
  userId: string,
  appContext: AppContext,
  token: string,
): Promise<void> => {
  try {
    await redis.del(topicSyncCacheKey(userId, appContext, token));
  } catch {
    // Best-effort cache cleanup
  }
};

const handleRouteError = (
  error: unknown,
  req: FastifyRequest,
  reply: FastifyReply,
  logContext: string,
) => {
  if (error instanceof Error && error.message === "UNAUTHORIZED") {
    return reply.status(401).send({ error: "Требуется авторизация" });
  }
  if (error instanceof z.ZodError) {
    const firstMessage = error.issues[0]?.message ?? "Ошибка валидации";
    return reply.status(400).send({
      error: firstMessage,
      details: error.issues.map((i) => i.message).join(", "),
    });
  }
  req.log.error(error, logContext);
  return reply.status(500).send({ error: "Внутренняя ошибка сервера" });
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
  // 1. POST /fcm/save-fcm : Register app-scoped device token (dual-role safe)
  // --------------------------------------------------------------------------
  fastify.post(
    "/save-fcm",
    { preHandler: [verifyAuth] },
    async (req: FastifyRequest, reply: FastifyReply) => {
      try {
        const { token, deviceType, platform, deviceId } = SaveFcmSchema.parse(
          req.body,
        );
        const userId = getSafeUserId(req);
        const appContext = resolveAppContext(req);
        const now = new Date();

        const {
          user,
          displacedActiveEntries,
          rotatedTokens,
          wasAlreadyActive,
        } = await db.transaction().execute(async (tx) => {
          // 1. Verify active user exists
          const currentUser = await tx
            .selectFrom("users")
            .select(["id", "mobile"])
            .where("id", "=", userId)
            .where("deleted_at", "is", null)
            .executeTakeFirst();

          if (!currentUser) {
            return {
              user: undefined,
              displacedActiveEntries: [],
              rotatedTokens: [],
              wasAlreadyActive: false,
            };
          }

          // Check whether this exact token was already active for (userId, appContext)
          const existingSelfToken = await tx
            .selectFrom("user_fcm_tokens")
            .select(["is_active"])
            .where("user_id", "=", userId)
            .where("app_context", "=", appContext)
            .where("token", "=", token)
            .executeTakeFirst();

          // 2. Remove this exact token from any previous account on a shared device
          const displaced = await tx
            .selectFrom("user_fcm_tokens")
            .innerJoin("users", "users.id", "user_fcm_tokens.user_id")
            .select([
              "user_fcm_tokens.id as token_row_id",
              "user_fcm_tokens.user_id",
              "user_fcm_tokens.app_context",
              "user_fcm_tokens.is_active",
              "users.mobile",
            ])
            .where("user_fcm_tokens.token", "=", token)
            .where("user_fcm_tokens.user_id", "!=", userId)
            .execute();

          if (displaced.length > 0) {
            await tx
              .deleteFrom("user_fcm_tokens")
              .where(
                "id",
                "in",
                displaced.map((d) => d.token_row_id),
              )
              .execute();
          }

          await tx
            .updateTable("users")
            .set({ fcm_token: null, updated_at: now })
            .where("fcm_token", "=", token)
            .where("id", "!=", userId)
            .execute();

          // 3. Deactivate rotated old tokens on the same device & app
          let staleOnSameDevice: { token: string }[] = [];
          if (deviceId) {
            staleOnSameDevice = await tx
              .updateTable("user_fcm_tokens")
              .set({ is_active: false, updated_at: now })
              .where("user_id", "=", userId)
              .where("app_context", "=", appContext)
              .where("device_id", "=", deviceId)
              .where("token", "!=", token)
              .where("is_active", "=", true)
              .returning(["token"])
              .execute();
          }

          // 4. Upsert app-scoped token into user_fcm_tokens (preserve device_id if omitted)
          await tx
            .insertInto("user_fcm_tokens")
            .values({
              user_id: userId,
              app_context: appContext,
              token,
              platform,
              device_id: deviceId,
              is_active: true,
              last_used_at: now,
              created_at: now,
              updated_at: now,
            })
            .onConflict((oc) =>
              oc.columns(["user_id", "app_context", "token"]).doUpdateSet({
                platform,
                ...(deviceId !== null ? { device_id: deviceId } : {}),
                is_active: true,
                last_used_at: now,
                updated_at: now,
              }),
            )
            .execute();

          // 5. Mirror legacy users.fcm_token for unmigrated consumers
          await tx
            .updateTable("users")
            .set({ fcm_token: token, updated_at: now })
            .where("id", "=", userId)
            .execute();

          return {
            user: currentUser,
            displacedActiveEntries: displaced.filter((d) => d.is_active),
            rotatedTokens: staleOnSameDevice.map((r) => r.token),
            wasAlreadyActive: existingSelfToken?.is_active === true,
          };
        });

        if (!user) {
          return reply.status(404).send({ error: "Пользователь не найден" });
        }

        // 6. Unsubscribe displaced accounts & rotated tokens BEFORE registering new binding
        if (displacedActiveEntries.length > 0 || rotatedTokens.length > 0) {
          await Promise.all([
            ...displacedActiveEntries.map(async (prev) => {
              await clearTopicSyncCache(prev.user_id, prev.app_context, token);
              await publishStreamEvent(
                "FCM_TOKEN_UNREGISTERED",
                {
                  userId: prev.user_id,
                  token,
                  mobile: prev.mobile ?? null,
                  appContext: prev.app_context,
                  role: prev.app_context,
                  removedAt: now.toISOString(),
                },
                req,
              );
            }),
            ...rotatedTokens.map(async (oldToken) => {
              await clearTopicSyncCache(user.id, appContext, oldToken);
              await publishStreamEvent(
                "FCM_TOKEN_UNREGISTERED",
                {
                  userId: user.id,
                  token: oldToken,
                  mobile: user.mobile ?? null,
                  appContext,
                  role: appContext,
                  removedAt: now.toISOString(),
                },
                req,
              );
            }),
          ]);
        }

        // 7. Sync Firebase Topics (debounced per token for 12h unless newly activated/displaced)
        const forceTopicSync =
          !wasAlreadyActive || displacedActiveEntries.length > 0;
        const needsTopicSync = await shouldPublishTopicSync(
          user.id,
          appContext,
          token,
          user.mobile ?? null,
          forceTopicSync,
        );

        if (needsTopicSync) {
          await publishStreamEvent(
            "FCM_TOKEN_REGISTERED",
            {
              userId: user.id,
              token,
              mobile: user.mobile ?? null,
              appContext,
              role: appContext,
              deviceType,
              platform,
              registeredAt: now.toISOString(),
            },
            req,
          );
        }

        req.log.info(
          { userId, appContext, deviceType, topicSynced: needsTopicSync },
          "App-scoped FCM token registered successfully",
        );

        return reply.status(200).send({
          message: "FCM token saved successfully",
          appContext,
        });
      } catch (error: unknown) {
        return handleRouteError(error, req, reply, "Save FCM Error");
      }
    },
  );

  // --------------------------------------------------------------------------
  // 2. POST /fcm/remove-fcm : Remove token for CURRENT app on logout only
  // --------------------------------------------------------------------------
  fastify.post(
    "/remove-fcm",
    { preHandler: [verifyAuth] },
    async (req: FastifyRequest, reply: FastifyReply) => {
      try {
        const { token, deviceId } = RemoveFcmSchema.parse(req.body);
        const userId = getSafeUserId(req);
        const appContext = resolveAppContext(req);
        const now = new Date();

        const { user, removedTokens } = await db
          .transaction()
          .execute(async (tx) => {
            const existingUser = await tx
              .selectFrom("users")
              .select(["id", "mobile", "fcm_token"])
              .where("id", "=", userId)
              .where("deleted_at", "is", null)
              .executeTakeFirst();

            if (!existingUser) {
              return { user: undefined, removedTokens: [] as string[] };
            }

            // Scope removal strictly to (user_id, app_context) so logging out of
            // one app never disrupts notifications for the other app.
            let deleteQuery = tx
              .deleteFrom("user_fcm_tokens")
              .where("user_id", "=", userId)
              .where("app_context", "=", appContext);

            if (token) {
              deleteQuery = deleteQuery.where("token", "=", token);
            } else if (deviceId) {
              deleteQuery = deleteQuery.where("device_id", "=", deviceId);
            }

            const deletedRows = await deleteQuery
              .returning(["token"])
              .execute();

            const removedSet = new Set(deletedRows.map((r) => r.token));

            if (
              removedSet.size === 0 &&
              token &&
              existingUser.fcm_token === token
            ) {
              removedSet.add(token);
            }

            if (
              existingUser.fcm_token &&
              removedSet.has(existingUser.fcm_token)
            ) {
              const fallbackActive = await tx
                .selectFrom("user_fcm_tokens")
                .select(["token"])
                .where("user_id", "=", userId)
                .where("is_active", "=", true)
                .orderBy("last_used_at", "desc")
                .executeTakeFirst();

              await tx
                .updateTable("users")
                .set({
                  fcm_token: fallbackActive?.token ?? null,
                  updated_at: now,
                })
                .where("id", "=", userId)
                .execute();
            }

            return {
              user: existingUser,
              removedTokens: Array.from(removedSet),
            };
          });

        if (!user) {
          return reply.status(404).send({ error: "Пользователь не найден" });
        }

        await Promise.all(
          removedTokens.map(async (removedToken) => {
            await clearTopicSyncCache(user.id, appContext, removedToken);
            await publishStreamEvent(
              "FCM_TOKEN_UNREGISTERED",
              {
                userId: user.id,
                token: removedToken,
                mobile: user.mobile ?? null,
                appContext,
                role: appContext,
                removedAt: now.toISOString(),
              },
              req,
            );
          }),
        );

        req.log.info(
          { userId, appContext, removedCount: removedTokens.length },
          "App-scoped FCM token(s) removed",
        );

        return reply.status(200).send({
          message: "FCM token removed",
          appContext,
          removedCount: removedTokens.length,
        });
      } catch (error: unknown) {
        return handleRouteError(error, req, reply, "Remove FCM Error");
      }
    },
  );

  // --------------------------------------------------------------------------
  // 3. GET /fcm/status : Check active push tokens for CURRENT app context
  // --------------------------------------------------------------------------
  fastify.get(
    "/status",
    { preHandler: [verifyAuth] },
    async (req: FastifyRequest, reply: FastifyReply) => {
      try {
        const userId = getSafeUserId(req);
        const appContext = resolveAppContext(req);

        const row = await db
          .selectFrom("user_fcm_tokens")
          .select((eb) => eb.fn.count("id").as("count"))
          .where("user_id", "=", userId)
          .where("app_context", "=", appContext)
          .where("is_active", "=", true)
          .executeTakeFirst();

        const activeTokenCount = Number(row?.count ?? 0);

        return reply.status(200).send({
          hasActiveToken: activeTokenCount > 0,
          activeTokenCount,
          appContext,
        });
      } catch (error: unknown) {
        return handleRouteError(error, req, reply, "Check FCM Status Error");
      }
    },
  );
}
