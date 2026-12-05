import dotenv from "dotenv";
import { FastifyReply, FastifyRequest } from "fastify";
import jwt from "jsonwebtoken";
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

function normalizeUserRole(val: unknown): UserRole | null {
  if (typeof val !== "string") return null;
  const upper = val.trim().toUpperCase();
  if (upper === "ADMIN" || upper === "SUPER_ADMIN") {
    return "ADMINISTRATOR";
  }
  if (ALL_USER_ROLES.has(upper as UserRole)) {
    return upper as UserRole;
  }
  return null;
}

/**
 * Maps a session `UserRole` to its canonical `AppContext`.
 * Both `ADMINISTRATOR` and `SUPPORT` operate inside the `ADMINISTRATOR` app.
 */
export function roleToAppContext(role: UserRole): AppContext {
  switch (role) {
    case "WORKER":
      return "WORKER";
    case "ADMINISTRATOR":
    case "SUPPORT":
      return "ADMINISTRATOR";
    case "CUSTOMER":
    default:
      return "CUSTOMER";
  }
}

function resolveUserRoles(user: {
  role: UserRole;
  roles?: UserRole[] | null;
}): UserRole[] {
  const rawList =
    Array.isArray(user.roles) && user.roles.length > 0
      ? user.roles
      : [user.role];

  const normalized = rawList
    .map((r) => normalizeUserRole(r))
    .filter((r): r is UserRole => r !== null);

  return normalized.length > 0 ? Array.from(new Set(normalized)) : [user.role];
}

// Extend FastifyRequest with unified multi-role identity properties
declare module "fastify" {
  interface FastifyRequest {
    userId?: string | number;
    /** Active role for the current app session (backwards-compatible alias for activeRole) */
    userRole?: UserRole;
    /** Explicit active app role ('CUSTOMER' | 'WORKER' | 'ADMINISTRATOR' | 'SUPPORT') */
    activeRole?: UserRole;
    /** Verified app scope ('CUSTOMER' | 'WORKER' | 'ADMINISTRATOR') */
    appContext?: AppContext;
    /** All roles granted to this user in PostgreSQL (users.roles) */
    userRoles?: UserRole[];
  }
}

// Kept for backward compatibility across existing route handlers
export interface AuthenticatedRequest extends FastifyRequest {
  userId?: string | number;
  userRole?: UserRole;
  activeRole?: UserRole;
  appContext?: AppContext;
  userRoles?: UserRole[];
}

interface JwtPayload {
  id?: string | number;
  userId?: string | number;
  sub?: string | number;
  role?: string;
  activeRole?: string;
  roles?: string[];
}

function extractToken(request: FastifyRequest): string | null {
  const rawHeader = request.headers.authorization;
  const authHeader = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
  if (!authHeader) return null;

  const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
  const token = match?.[1]?.trim();
  return token && token.length > 0 ? token : null;
}

type HeaderAppContextResult =
  | { present: false; value: null }
  | { present: true; value: AppContext | null };

function extractHeaderAppContext(
  request: FastifyRequest,
): HeaderAppContextResult {
  const raw = request.headers["x-app-context"];
  const val = Array.isArray(raw) ? raw[0] : raw;
  if (!val || val.trim().length === 0) {
    return { present: false, value: null };
  }

  const upper = val.trim().toUpperCase();
  if (upper === "CUSTOMER" || upper === "WORKER") {
    return { present: true, value: upper };
  }
  if (
    upper === "ADMINISTRATOR" ||
    upper === "ADMIN" ||
    upper === "SUPER_ADMIN" ||
    upper === "SUPPORT"
  ) {
    return { present: true, value: "ADMINISTRATOR" };
  }

  return { present: true, value: null };
}

/**
 * Enforces JWT authentication and verifies live account status,
 * PostgreSQL `users.roles`, and per-app `AppContext` isolation.
 */
export const verifyAuth = async (
  request: FastifyRequest,
  reply: FastifyReply,
) => {
  const token = extractToken(request);
  if (!token) {
    return reply.status(401).send({
      error: "Требуется авторизация",
      message: "Unauthorized: missing authentication token",
    });
  }

  // 1. Verify JWT signature & expiration in an isolated block so DB errors never trigger 401 logouts
  let decoded: JwtPayload;
  try {
    decoded = jwt.verify(token, getJwtSecret(), {
      algorithms: ["HS256"],
    }) as JwtPayload;
  } catch (error: unknown) {
    request.log.warn(
      { err: error, url: request.url },
      "JWT Verification Failed",
    );
    return reply.status(401).send({
      error: "Недействительный или просроченный токен авторизации",
      message: "Invalid or expired authentication token.",
    });
  }

  const rawId = decoded?.id ?? decoded?.userId ?? decoded?.sub;
  const userId = rawId != null ? String(rawId).trim() : "";
  if (!userId) {
    return reply.status(401).send({
      error: "Некорректный токен авторизации",
      message: "Access Denied: Missing user identification in token.",
    });
  }

  // 2. Verify live account status, roles, and app-context match against PostgreSQL
  try {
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
    const tokenRole = normalizeUserRole(decoded.activeRole ?? decoded.role);
    const activeRole: UserRole = tokenRole ?? user.role;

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

    const sessionAppContext = roleToAppContext(activeRole);
    const headerContext = extractHeaderAppContext(request);

    if (
      headerContext.present &&
      (!headerContext.value || headerContext.value !== sessionAppContext)
    ) {
      request.log.warn(
        {
          userId,
          activeRole,
          sessionAppContext,
          headerContext: request.headers["x-app-context"],
          url: request.url,
        },
        "verifyAuth rejected: X-App-Context does not match session appContext",
      );
      return reply.status(403).send({
        code: "APP_CONTEXT_MISMATCH",
        error: "Токен выдан для другого приложения. Выполните вход заново.",
        message: "Forbidden: token activeRole does not match app context.",
      });
    }

    // Account status check (preserves worker onboarding exception + explicit SUSPENDED handling)
    const authStatus = String(user.auth_status ?? "").toUpperCase();

    if (authStatus === "DELETED") {
      return reply.status(403).send({
        code: "ACCOUNT_DELETED",
        error: "Аккаунт удален",
        message: "Access Denied: Account is deleted.",
      });
    }

    if (authStatus === "SUSPENDED") {
      return reply.status(403).send({
        code: "ACCOUNT_SUSPENDED",
        error:
          "Аккаунт временно приостановлен. Погасите задолженность или свяжитесь с поддержкой.",
        message: "Access Denied: Account is suspended.",
      });
    }

    if (authStatus === "BLOCKED") {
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
    } else if (authStatus !== "ACTIVE") {
      return reply.status(403).send({
        code: "ACCOUNT_INACTIVE",
        error: "Аккаунт не активирован. Подтвердите вход по коду.",
        message: `Access Denied: Account is ${authStatus.toLowerCase()}.`,
      });
    }

    request.userId = user.id;
    request.userRoles = dbRoles;
    request.activeRole = activeRole;
    request.userRole = activeRole;
    request.appContext = sessionAppContext;
  } catch (error: unknown) {
    request.log.error(
      { err: error, userId, url: request.url },
      "Auth Middleware Database Error",
    );
    return reply.status(503).send({
      error: "Сервис авторизации временно недоступен. Попробуйте снова.",
      message: "Service Unavailable: unable to verify session.",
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
  const token = extractToken(request);
  if (!token) return;

  let decoded: JwtPayload;
  try {
    decoded = jwt.verify(token, getJwtSecret(), {
      algorithms: ["HS256"],
    }) as JwtPayload;
  } catch {
    return;
  }

  const rawId = decoded?.id ?? decoded?.userId ?? decoded?.sub;
  const userId = rawId != null ? String(rawId).trim() : "";
  if (!userId) return;

  try {
    const user = await db
      .selectFrom("users")
      .select(["id", "role", "roles", "auth_status"])
      .where("id", "=", userId)
      .where("deleted_at", "is", null)
      .executeTakeFirst();

    if (!user || String(user.auth_status ?? "").toUpperCase() !== "ACTIVE") {
      return;
    }

    const dbRoles = resolveUserRoles(user);
    const tokenRole = normalizeUserRole(decoded.activeRole ?? decoded.role);
    const activeRole: UserRole = tokenRole ?? user.role;

    if (!dbRoles.includes(activeRole)) return;

    const sessionAppContext = roleToAppContext(activeRole);
    const headerContext = extractHeaderAppContext(request);
    if (
      headerContext.present &&
      (!headerContext.value || headerContext.value !== sessionAppContext)
    ) {
      return;
    }

    request.userId = user.id;
    request.userRoles = dbRoles;
    request.activeRole = activeRole;
    request.userRole = activeRole;
    request.appContext = sessionAppContext;
  } catch (error: unknown) {
    request.log.warn(
      { err: error, url: request.url },
      "Optional Auth Middleware Error",
    );
  }
};

/**
 * Restricts route access to specific roles.
 * Must run AFTER `verifyAuth`.
 * Enforces BOTH DB capability (`userRoles`) and current app session (`activeRole`).
 */
export const requireRole = (
  allowedRoles: readonly UserRole[] | readonly string[],
) => {
  const normalizedAllowed = new Set<UserRole>(
    allowedRoles
      .map((r) => normalizeUserRole(r))
      .filter((r): r is UserRole => r !== null),
  );

  return async (req: FastifyRequest, reply: FastifyReply) => {
    if (!req.userId) {
      return reply.status(401).send({
        error: "Требуется авторизация",
        message: "Unauthorized",
      });
    }

    const activeRole = req.activeRole ?? req.userRole;
    const roles = req.userRoles ?? (activeRole ? [activeRole] : []);

    const hasCapability = roles.some((r) => normalizedAllowed.has(r));
    const matchesActiveSession =
      activeRole != null && normalizedAllowed.has(activeRole);

    if (!hasCapability || !matchesActiveSession) {
      req.log.warn(
        {
          url: req.url,
          userId: req.userId,
          activeRole,
          userRoles: roles,
          allowedRoles: Array.from(normalizedAllowed),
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
