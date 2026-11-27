import { createAdapter } from "@socket.io/redis-adapter";
import { FastifyInstance } from "fastify";
import jwt from "jsonwebtoken";
import { sql } from "kysely";
import { Server, Socket } from "socket.io";
import { db } from "../db/index.js";
import { pubsub, redis, subscriber } from "./redis.js";

// ==========================================
// TYPE DEFINITIONS
// ==========================================
interface MarkReadPayload {
  chatSessionId?: string;
  senderId?: string;
}

interface PresenceCheckPayload {
  userId?: string;
}

interface TypingPayload {
  receiverId?: string;
}

interface JwtPayloadShape {
  userId?: string;
  id?: string;
  sub?: string;
  role?: string;
}

interface AuthenticatedSocket extends Socket {
  userId?: string;
  role?: string;
}

let io: Server | undefined;

function parseSocketPayload<T extends object>(data: unknown): T {
  if (typeof data === "string") {
    try {
      const parsed = JSON.parse(data);
      return (parsed && typeof parsed === "object" ? parsed : {}) as T;
    } catch {
      return {} as T;
    }
  }
  return (data && typeof data === "object" ? data : {}) as T;
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isStaffRole(role: string | undefined): boolean {
  const upper = (role ?? "").toUpperCase();
  return upper === "ADMINISTRATOR" || upper === "SUPPORT";
}

export const initializeSocket = (fastify: FastifyInstance): Server => {
  const allowedOrigins = process.env.CORS_ORIGINS
    ? process.env.CORS_ORIGINS.split(",").map((o) => o.trim())
    : "*";

  const jwtSecret = process.env.JWT_SECRET;
  if (!jwtSecret) {
    throw new Error(
      "JWT_SECRET environment variable is required for Socket.io",
    );
  }

  io = new Server(fastify.server, {
    path: "/socket.io",
    transports: ["websocket", "polling"],
    cors: {
      origin: allowedOrigins,
      methods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
      credentials: true,
    },
    pingTimeout: 60000,
    pingInterval: 25000,
    adapter: createAdapter(pubsub, subscriber),
  });

  fastify.decorate("io", io);

  // ==========================================
  // MIDDLEWARE: VERIFIED JWT AUTHENTICATION
  // ==========================================
  io.use((socket: AuthenticatedSocket, next) => {
    const rawToken =
      socket.handshake.auth?.token ||
      socket.handshake.headers?.authorization?.replace(/^Bearer\s+/i, "") ||
      socket.handshake.query?.token;

    if (!rawToken || typeof rawToken !== "string") {
      return next(new Error("401 Unauthorized: JWT token required"));
    }

    try {
      const decoded = jwt.verify(rawToken, jwtSecret) as JwtPayloadShape;
      const userId = decoded.userId ?? decoded.id ?? decoded.sub;

      if (!userId) {
        return next(new Error("401 Unauthorized: Invalid token payload"));
      }

      socket.userId = String(userId);
      socket.role = decoded.role
        ? String(decoded.role).toUpperCase()
        : "CUSTOMER";
      return next();
    } catch {
      return next(new Error("401 Unauthorized: Invalid or expired JWT token"));
    }
  });

  // ==========================================
  // CONNECTION HANDLER
  // ==========================================
  io.on("connection", async (socket: AuthenticatedSocket) => {
    const activeIo = io;
    const userId = socket.userId;
    if (!activeIo || !userId) return;

    const personalRoom = `user_${userId}`;
    await socket.join(personalRoom);

    if (isStaffRole(socket.role)) {
      await socket.join("admin_room");
    }

    // --- PRESENCE: ONLINE ---
    try {
      await redis.sadd("online_users", userId);
      await redis.del(`last_seen:${userId}`);

      activeIo.emit("user_status_changed", {
        userId,
        isOnline: true,
        lastSeen: null,
      });

      if (isStaffRole(socket.role)) {
        const onlineUsers = await redis.smembers("online_users");
        socket.emit("online_users_list", onlineUsers);
      }
    } catch (error: unknown) {
      console.error(
        "❌ Redis Error during presence update:",
        getErrorMessage(error),
      );
    }

    // --- PRESENCE: CHECK STATUS ---
    socket.on("check_presence", async (data: unknown) => {
      try {
        const parsed = parseSocketPayload<PresenceCheckPayload>(data);
        const requestedUserId = parsed.userId?.toString();
        if (!requestedUserId) return;

        let targetUserId = requestedUserId;

        if (requestedUserId === "admin") {
          const adminUser = await db
            .selectFrom("users")
            .select("id")
            .where("role", "in", ["ADMINISTRATOR", "SUPPORT"])
            .where("auth_status", "=", "ACTIVE")
            .where("deleted_at", "is", null)
            .executeTakeFirst();

          if (!adminUser) {
            socket.emit("user_presence", {
              userId: "admin",
              isOnline: false,
              lastSeen: null,
            });
            return;
          }
          targetUserId = String(adminUser.id);
        }

        const isOnline = await redis.sismember("online_users", targetUserId);
        const lastSeen =
          isOnline === 1 ? null : await redis.get(`last_seen:${targetUserId}`);

        socket.emit("user_presence", {
          userId: requestedUserId,
          isOnline: isOnline === 1,
          lastSeen,
        });
      } catch (error: unknown) {
        console.error(
          "❌ Redis Error on check_presence:",
          getErrorMessage(error),
        );
      }
    });

    // --- CHAT: READ RECEIPTS (WITH SESSION MEMBERSHIP CHECK) ---
    socket.on("mark_messages_read", async (data: unknown) => {
      try {
        const parsed = parseSocketPayload<MarkReadPayload>(data);
        const senderId = parsed.senderId?.toString();
        const chatSessionId = parsed.chatSessionId?.toString();

        if (!senderId || !chatSessionId || chatSessionId.startsWith("new_")) {
          return;
        }

        // Verify caller actually belongs to this chat session
        const session = await db
          .selectFrom("chat_sessions")
          .select(["id", "user1_id", "user2_id"])
          .where("id", "=", chatSessionId)
          .executeTakeFirst();

        if (
          !session ||
          (session.user1_id !== userId && session.user2_id !== userId)
        ) {
          return;
        }

        const partnerId =
          session.user1_id === userId ? session.user2_id : session.user1_id;

        const nowIso = new Date().toISOString();

        const result = await db
          .updateTable("chat_messages")
          .set({
            is_read: true,
            read_at: sql`now()`,
          })
          .where("chat_session_id", "=", chatSessionId)
          .where("sender_id", "=", partnerId)
          .where("is_read", "=", false)
          .executeTakeFirst();

        if (Number(result.numUpdatedRows ?? 0) > 0) {
          const targetEmitRoom =
            senderId === "admin" ? "admin_room" : `user_${partnerId}`;

          activeIo.to(targetEmitRoom).emit("messages_read_by_recipient", {
            chatSessionId,
            readerId: userId,
            readAt: nowIso,
          });

          // Sync across ALL of the reader's active devices
          activeIo.to(personalRoom).emit("read_status_synced", {
            chatSessionId,
            partnerId,
          });
        }
      } catch (error: unknown) {
        console.error(
          "❌ Error marking messages read:",
          getErrorMessage(error),
        );
      }
    });

    // --- CHAT: TYPING INDICATORS ---
    socket.on("typing", (data: unknown) => {
      try {
        const parsed = parseSocketPayload<TypingPayload>(data);
        if (parsed.receiverId) {
          const targetRoom =
            parsed.receiverId === "admin"
              ? "admin_room"
              : `user_${parsed.receiverId}`;
          activeIo.to(targetRoom).emit("user_typing", { userId });
        }
      } catch {
        // Ignore malformed typing frames
      }
    });

    socket.on("stop_typing", (data: unknown) => {
      try {
        const parsed = parseSocketPayload<TypingPayload>(data);
        if (parsed.receiverId) {
          const targetRoom =
            parsed.receiverId === "admin"
              ? "admin_room"
              : `user_${parsed.receiverId}`;
          activeIo.to(targetRoom).emit("user_stopped_typing", { userId });
        }
      } catch {
        // Ignore malformed typing frames
      }
    });

    // --- PRESENCE: OFFLINE (MULTI-DEVICE SAFE) ---
    socket.on("disconnect", async () => {
      try {
        const remainingSockets = await activeIo.in(personalRoom).fetchSockets();
        if (remainingSockets.length > 0) return;

        const lastSeenTime = new Date().toISOString();
        await redis.srem("online_users", userId);
        await redis.set(`last_seen:${userId}`, lastSeenTime, "EX", 604800);

        activeIo.emit("user_status_changed", {
          userId,
          isOnline: false,
          lastSeen: lastSeenTime,
        });
      } catch (error: unknown) {
        console.error("❌ Redis Error on disconnect:", getErrorMessage(error));
      }
    });
  });

  return io;
};

export const getIO = (): Server => {
  if (!io) throw new Error("Socket.io has not been initialized!");
  return io;
};

export const sendSystemNotification = (
  ioInstance: Server | undefined,
  userId: string,
  type: string,
  message: string,
  data: Record<string, unknown> = {},
): void => {
  const activeIo = ioInstance ?? io;

  if (!activeIo || !userId) {
    console.warn(
      "⚠️ Cannot send notification: io instance missing or userId empty",
    );
    return;
  }

  const notificationId =
    typeof data.notificationId === "string"
      ? data.notificationId
      : typeof data.id === "string"
        ? data.id
        : undefined;

  const title = typeof data.title === "string" ? data.title : undefined;

  activeIo.to(`user_${userId}`).emit("notification", {
    ...(notificationId ? { id: notificationId, notificationId } : {}),
    ...(title ? { title } : {}),
    type,
    message,
    body: message,
    data,
    createdAt: new Date().toISOString(),
  });
};
