import { FastifyRequest, FastifyReply } from "fastify";
import jwt from "jsonwebtoken";
import dotenv from "dotenv";
import { db } from "../db/index.js";
import type { AppContext, UserRole } from "../db/types.js";

dotenv.config();

const ALL_USER_ROLES = new Set<UserRole>([
  "ADMINISTRATOR",
  "CUSTOMER",
  "WORKER",
  "SUPPORT",
]);

function getJwtSecret(): string {
  const secret = process.env.JWT_SECRET;
  if (!secret && process.env.NODE_ENV === "production") {
    throw new Error("JWT_SECRET must be set in production");
  }
  return secret || "supersecretjwtkey";
}

function isUserRole(val: unknown): val is UserRole {
  return typeof val === "string" && ALL_USER_ROLES.has(val as UserRole);
}

function resolveUserRoles(user: {
  role: UserRole;
  roles?: UserRole[] | null;
}): UserRole[] {
  const list =
    Array.isArray(user.roles) && user.roles.length > 0
      ? user.roles
      : [user.role];
  return Array.from(new Set(list));
}

// Extend FastifyRequest with unified multi-role identity properties
declare module "fastify" {
  interface FastifyRequest {
    userId?: string | number;
    /** Active role for the current app session (backwards-compatible alias for activeRole) */
    userRole?: UserRole;
    /** Explicit active app role ('CUSTOMER' | 'WORKER' | 'ADMINISTRATOR' | 'SUPPORT') */
    activeRole?: UserRole;
    /** All roles granted to this user in PostgreSQL (users.roles) */
    userRoles?: UserRole[];
  }
}

// Kept for backward compatibility across existing route handlers
export interface AuthenticatedRequest extends FastifyRequest {
  userId?: string | number;
  userRole?: UserRole;
  activeRole?: UserRole;
  userRoles?: UserRole[];
}

interface JwtPayload {
  id?: string | number;
  userId?: string | number;
  role?: string;
  activeRole?: string;
  roles?: string[];
}

function extractToken(request: FastifyRequest): string | null {
  const authHeader = request.headers.authorization;
  if (authHeader && authHeader.startsWith("Bearer ")) {
    const token = authHeader.slice(7).trim();
    if (token.length > 0) return token;
  }

  const query = request.query as { token?: unknown } | undefined;
  if (typeof query?.token === "string" && query.token.trim().length > 0) {
    return query.token.trim();
  }

  return null;
}

function extractHeaderAppContext(request: FastifyRequest): AppContext | null {
  const raw = request.headers["x-app-context"];
  const val = Array.isArray(raw) ? raw[0] : raw;
  if (!val) return null;
  const upper = val.trim().toUpperCase();
  if (upper === "CUSTOMER" || upper === "WORKER" || upper === "ADMINISTRATOR") {
    return upper;
  }
  return null;
}

/**
 * Enforces JWT authentication and verifies live account status,
 * PostgreSQL `users.roles`, and per-app `activeRole` isolation.
 */
export const verifyAuth = async (
  request: FastifyRequest,
  reply: FastifyReply,
) => {
  try {
    const token = extractToken(request);

    if (!token) {
      return reply.status(401).send({
        error: "Требуется авторизация",
        message: "Unauthorized: missing authentication token",
      });
    }

    const decoded = jwt.verify(token, getJwtSecret(), {
      algorithms: ["HS256"],
    }) as JwtPayload;

    const rawId = decoded?.id ?? decoded?.userId;
    if (!rawId) {
      return reply.status(401).send({
        error: "Некорректный токен авторизации",
        message: "Access Denied: Missing user identification in token.",
      });
    }

    const userId = String(rawId);

    const user = await db
      .selectFrom("users")
      .select(["id", "role", "roles", "auth_status"])
      .where("id", "=", userId)
      .where("deleted_at", "is", null)
      .executeTakeFirst();

    if (!user) {
      return reply.status(401).send({
        error: "Пользователь не найден",
        message: "Unauthorized: account not found.",
      });
    }

    const dbRoles = resolveUserRoles(user);
    const tokenActiveRaw = decoded.activeRole ?? decoded.role;
    const activeRole: UserRole = isUserRole(tokenActiveRaw)
      ? tokenActiveRaw
      : user.role;

    // Verify the user still holds this role in PostgreSQL
    if (!dbRoles.includes(activeRole)) {
      request.log.warn(
        { userId, activeRole, dbRoles, url: request.url },
        "verifyAuth rejected: activeRole not present in users.roles",
      );
      return reply.status(403).send({
        code: "ROLE_NOT_ENABLED",
        error: "Доступ запрещен для текущей роли",
        message: "Forbidden: active role is not enabled on this account.",
      });
    }

    // Optional cross-app guard if Flutter sends X-App-Context header
    const headerContext = extractHeaderAppContext(request);
    if (headerContext && headerContext !== activeRole) {
      request.log.warn(
        { userId, activeRole, headerContext, url: request.url },
        "verifyAuth rejected: X-App-Context does not match token activeRole",
      );
      return reply.status(403).send({
        code: "APP_CONTEXT_MISMATCH",
        error: "Токен выдан для другого приложения. Выполните вход заново.",
        message: "Forbidden: token activeRole does not match app context.",
      });
    }

    // Account status check (matches /login worker onboarding exception)
    if (user.auth_status === "DELETED") {
      return reply.status(403).send({
        code: "ACCOUNT_DELETED",
        error: "Аккаунт удален",
        message: "Access Denied: Account is deleted.",
      });
    }

    if (user.auth_status === "BLOCKED") {
      if (activeRole === "WORKER") {
        const workerProfile = await db
          .selectFrom("workers")
          .select(["moderation_status"])
          .where("user_id", "=", user.id)
          .executeTakeFirst();

        if (!workerProfile || workerProfile.moderation_status === "APPROVED") {
          return reply.status(403).send({
            code: "ACCOUNT_BLOCKED",
            error: "Аккаунт заблокирован администратором",
            message: "Access Denied: Account is blocked.",
          });
        }
      } else {
        return reply.status(403).send({
          code: "ACCOUNT_BLOCKED",
          error: "Аккаунт заблокирован",
          message: "Access Denied: Account is blocked.",
        });
      }
    } else if (user.auth_status !== "ACTIVE") {
      return reply.status(403).send({
        code: "ACCOUNT_INACTIVE",
        error: "Аккаунт не активирован. Подтвердите вход по коду.",
        message: `Access Denied: Account is ${user.auth_status.toLowerCase()}.`,
      });
    }

    request.userId = user.id;
    request.userRoles = dbRoles;
    request.activeRole = activeRole;
    request.userRole = activeRole;
  } catch (error: unknown) {
    request.log.warn({ err: error, url: request.url }, "Auth Middleware Error");
    return reply.status(401).send({
      error: "Недействительный или просроченный токен авторизации",
      message: "Invalid or expired authentication token.",
    });
  }
};

/**
 * Optional authentication.
 * Attaches identity if a valid active token is present; otherwise continues as guest.
 */
export const verifyOptionalAuth = async (
  request: FastifyRequest,
  _reply: FastifyReply,
) => {
  try {
    const token = extractToken(request);
    if (!token) return;

    const decoded = jwt.verify(token, getJwtSecret(), {
      algorithms: ["HS256"],
    }) as JwtPayload;

    const rawId = decoded?.id ?? decoded?.userId;
    if (!rawId) return;

    const user = await db
      .selectFrom("users")
      .select(["id", "role", "roles", "auth_status"])
      .where("id", "=", String(rawId))
      .where("deleted_at", "is", null)
      .executeTakeFirst();

    if (!user || user.auth_status !== "ACTIVE") return;

    const dbRoles = resolveUserRoles(user);
    const tokenActiveRaw = decoded.activeRole ?? decoded.role;
    const activeRole: UserRole = isUserRole(tokenActiveRaw)
      ? tokenActiveRaw
      : user.role;

    if (!dbRoles.includes(activeRole)) return;

    const headerContext = extractHeaderAppContext(request);
    if (headerContext && headerContext !== activeRole) return;

    request.userId = user.id;
    request.userRoles = dbRoles;
    request.activeRole = activeRole;
    request.userRole = activeRole;
  } catch (error: unknown) {
    request.log.warn(
      { err: error, url: request.url },
      "Optional Auth Middleware Error (Invalid Token)",
    );
  }
};

/**
 * Restricts route access to specific roles.
 * Must run AFTER `verifyAuth`.
 * Enforces BOTH DB capability (`userRoles`) and current app session (`activeRole`).
 */
export const requireRole = (allowedRoles: readonly UserRole[] | string[]) => {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    if (!req.userId) {
      return reply.status(401).send({
        error: "Требуется авторизация",
        message: "Unauthorized",
      });
    }

    const activeRole = req.activeRole ?? req.userRole;
    const roles = req.userRoles ?? (activeRole ? [activeRole] : []);

    const hasCapability = roles.some((r) => allowedRoles.includes(r));
    const matchesActiveSession =
      activeRole != null && allowedRoles.includes(activeRole);

    if (!hasCapability || !matchesActiveSession) {
      req.log.warn(
        {
          url: req.url,
          userId: req.userId,
          activeRole,
          userRoles: roles,
          allowedRoles,
        },
        "requireRole rejected request with 403",
      );
      return reply.status(403).send({
        code: "FORBIDDEN_ROLE",
        error: "Недостаточно прав для выполнения этого действия",
        message: "Forbidden: Insufficient permissions",
      });
    }
  };
};
