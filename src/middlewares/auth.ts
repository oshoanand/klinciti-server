import { FastifyRequest, FastifyReply } from "fastify";
import jwt from "jsonwebtoken";
import dotenv from "dotenv";
import { db } from "../db/index.js";

dotenv.config();

const JWT_SECRET = process.env.JWT_SECRET || "supersecretjwtkey";

// Tell Fastify's request object about our custom properties
declare module "fastify" {
  interface FastifyRequest {
    userId?: string | number;
    userRole?: string;
  }
}

// Keeping your interface for backward compatibility in your codebase
export interface AuthenticatedRequest extends FastifyRequest {
  userId?: string | number;
  userRole?: string;
}

// Type for the decoded token payload
interface JwtPayload {
  id: string | number;
  role: string;
}

/**
 * Extracts the JWT token from the Authorization header or query parameters.
 */
function extractToken(request: FastifyRequest): string | null {
  const authHeader = request.headers.authorization;

  if (authHeader && authHeader.startsWith("Bearer ")) {
    return authHeader.split(" ")[1];
  }

  // Fastify types query as unknown by default, so we cast it safely
  const query = request.query as { token?: string };
  if (query && query.token) {
    return query.token;
  }

  return null;
}

/**
 * Middleware to enforce authentication. Rejects if no valid token is found.
 */
export const verifyAuth = async (
  request: FastifyRequest,
  reply: FastifyReply,
) => {
  try {
    const token = extractToken(request);

    if (!token) {
      return reply.status(403).send({
        status: "error",
        message: "Unauthorized: missing authentication token",
      });
    }

    // 1. Verify the token using the secret from your environment config
    const decoded = jwt.verify(token, JWT_SECRET, {
      algorithms: ["HS256"], // Must be an array
    }) as JwtPayload;

    // 2. REJECT IF NO IDENTITY FOUND IN TOKEN
    if (!decoded || !decoded.id) {
      return reply.status(401).send({
        error: "Unauthorized",
        message: "Access Denied: Missing user identification in token.",
      });
    }

    // 3. Database Check: Ensure the user's account is still ACTIVE
    // (Prevents blocked workers from continuing to use valid JWTs)
    const user = await db
      .selectFrom("users")
      .select(["auth_status"])
      .where("id", "=", String(decoded.id))
      .executeTakeFirst();

    if (!user || user.auth_status !== "ACTIVE") {
      return reply.status(403).send({
        error: "Forbidden",
        message: `Access Denied: Account is ${user ? user.auth_status.toLowerCase() : "missing"}.`,
      });
    }

    // 4. Attach identity to the Fastify request object
    request.userId = decoded.id;
    request.userRole = decoded.role;
  } catch (error: any) {
    request.log.error("Auth Middleware Error:", error);
    return reply.status(401).send({
      error: "Unauthorized",
      message: "Invalid or expired authentication token.",
    });
  }
};

/**
 * Middleware for optional authentication.
 * If a token is provided, it processes it. If not, it lets the request pass as a guest.
 */
export const verifyOptionalAuth = async (
  request: FastifyRequest,
  reply: FastifyReply, // Added reply to match Fastify preHandler signature
) => {
  try {
    const token = extractToken(request);

    // If no token is provided, just return and let the route proceed as guest
    if (!token) return;

    const decoded = jwt.verify(token, JWT_SECRET, {
      algorithms: ["HS256"],
    }) as JwtPayload;

    if (decoded && decoded.id) {
      // Optional DB check to prevent blocked users from acting as logged-in users
      const user = await db
        .selectFrom("users")
        .select(["auth_status"])
        .where("id", "=", String(decoded.id))
        .executeTakeFirst();

      if (user && user.auth_status === "ACTIVE") {
        request.userId = decoded.id;
        request.userRole = decoded.role;
      }
    }
  } catch (error: any) {
    // We intentionally do not reject the request here.
    // If the token is invalid/expired, they just proceed as a guest.
    request.log.warn(
      "Optional Auth Middleware Error (Invalid Token):",
      error.message,
    );
  }
};

/**
 * Middleware factory to restrict access based on user roles.
 * Must be used AFTER verifyAuth.
 * @param allowedRoles - Array of roles allowed to access the route.
 */
export const requireRole = (allowedRoles: string[]) => {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    // If userId isn't present, verifyAuth wasn't called or failed
    if (!req.userId) {
      return reply.status(401).send({ message: "Unauthorized" });
    }

    if (!req.userRole || !allowedRoles.includes(req.userRole)) {
      return reply
        .status(403)
        .send({ message: "Forbidden: Insufficient permissions" });
    }
  };
};
