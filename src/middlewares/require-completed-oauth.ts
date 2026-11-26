import type { FastifyReply, FastifyRequest } from "fastify";
import { db } from "../db/index.js";
import { redis } from "../libs/redis.js";

export const OAUTH_ONBOARDING_REQUIRED_CODE = "OAUTH_ONBOARDING_REQUIRED";
const CACHE_TTL_SECONDS = 300; // 5 minutes

export function oauthCompletedCacheKey(userId: string): string {
  return `user:oauth_completed:${userId}`;
}

/**
 * Call inside PATCH /api/auth/oauth/complete immediately after setting oauth_completed = true.
 */
export async function markOAuthCompletedInCache(userId: string): Promise<void> {
  try {
    await redis.set(
      oauthCompletedCacheKey(userId),
      "1",
      "EX",
      CACHE_TTL_SECONDS,
    );
  } catch {
    // Non-fatal: next request falls back to PostgreSQL
  }
}

/**
 * Fastify preHandler guard.
 * Must run AFTER your JWT `authenticate` preHandler (which sets `req.userId`).
 */
export async function requireCompletedOAuth(
  req: FastifyRequest,
  reply: FastifyReply,
): Promise<void> {
  const userId = req.userId ? String(req.userId) : "";
  if (!userId) {
    return reply.status(401).send({ error: "Требуется авторизация" });
  }

  // Fast path: already verified as completed in Redis
  try {
    const cached = await redis.get(oauthCompletedCacheKey(userId));
    if (cached === "1") return;
  } catch {
    // Fall through to PostgreSQL if Redis is momentarily unavailable
  }

  const user = await db
    .selectFrom("users")
    .select([
      "id",
      "role",
      "oauth_completed",
      "mobile",
      "mobile_verified",
      "terms_accepted",
    ])
    .where("id", "=", userId)
    .where("deleted_at", "is", null)
    .executeTakeFirst();

  if (!user) {
    return reply.status(401).send({ error: "Пользователь не найден" });
  }

  if (user.oauth_completed) {
    await markOAuthCompletedInCache(userId);
    return;
  }

  return reply.status(403).send({
    error:
      "Для создания заявок и оплаты подтвердите номер телефона и примите условия сервиса",
    code: OAUTH_ONBOARDING_REQUIRED_CODE,
    missing: {
      mobile: !(user.mobile && user.mobile_verified),
      termsAccepted: !user.terms_accepted,
    },
  });
}
