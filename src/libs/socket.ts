import { createAdapter } from "@socket.io/redis-adapter";
import { FastifyInstance } from "fastify";
import jwt from "jsonwebtoken";
import { sql } from "kysely";
import { Server, Socket } from "socket.io";
import { db } from "../db/index.js";
import type { AppContext } from "../db/types.js";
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
  activeRole?: string;
}

interface AuthenticatedSocket extends Socket {
  userId?: string;
  role?: string;
  appContext?: AppContext;
}

let io: Server | undefined;

function getJwtSecret(): string {
  const secret = process.env.JWT_SECRET;
  if (!secret && process.env.NODE_ENV === "production") {
    throw new Error(
      "JWT_SECRET environment variable is required for Socket.io in production",
    );
  }
  return secret || "supersecretjwtkey";
}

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
  const upper = (role ?? "").trim().toUpperCase();
  return (
    upper === "ADMINISTRATOR" ||
    upper === "SUPER_ADMIN" ||
    upper === "ADMIN" ||
    upper === "SUPPORT"
  );
}

function normalizeAppContext(raw: unknown): AppContext | null {
  if (typeof raw !== "string") return null;
  const upper = raw.trim().toUpperCase();
  if (upper === "WORKER") return "WORKER";
  if (upper === "CUSTOMER") return "CUSTOMER";
  if (
    upper === "ADMINISTRATOR" ||
    upper === "ADMIN" ||
    upper === "SUPER_ADMIN" ||
    upper === "SUPPORT"
  ) {
    return "ADMINISTRATOR";
  }
  return null;
}

export function getUserAppRoom(userId: string, appContext: AppContext): string {
  return `user_${userId}_${appContext}`;
}

/**
 * Emits presence changes only to the user's actual chat partners + `admin_room`
 * instead of broadcasting globally to every socket on the server.
 */
async function emitScopedPresence(
  activeIo: Server,
  userId: string,
  isOnline: boolean,
  lastSeen: string | null,
): Promise<void> {
  const payload = { userId, isOnline, lastSeen };

  try {
    const sessions = await db
      .selectFrom("chat_sessions")
      .select(["user1_id", "user2_id"])
      .where((eb) =>
        eb.or([eb("user1_id", "=", userId), eb("user2_id", "=", userId)]),
      )
      .limit(200)
      .execute();

    const targetRooms = new Set<string>(["admin_room"]);
    for (const s of sessions) {
      const partnerId = s.user1_id === userId ? s.user2_id : s.user1_id;
      if (partnerId && partnerId !== userId) {
        targetRooms.add(`user_${partnerId}`);
      }
    }

    activeIo.to(Array.from(targetRooms)).emit("user_status_changed", payload);
  } catch (err: unknown) {
    console.warn(
      "⚠️ Scoped presence lookup failed, notifying admin_room only:",
      getErrorMessage(err),
    );
    activeIo.to("admin_room").emit("user_status_changed", payload);
  }
}

export const initializeSocket = (fastify: FastifyInstance): Server => {
  const allowedOrigins = process.env.CORS_ORIGINS
    ? process.env.CORS_ORIGINS.split(",").map((o) => o.trim())
    : "*";

  const jwtSecret = getJwtSecret();

  io = new Server(fastify.server, {
    path: "/socket.io",
    transports: ["websocket", "polling"],
    cors: {
      origin: allowedOrigins,
      methods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
      credentials: true,
    },
    pingTimeout: 20000,
    pingInterval: 25000,
    adapter: createAdapter(pubsub, subscriber),
  });

  fastify.decorate("io", io);

  // ==========================================
  // MIDDLEWARE: VERIFIED JWT + APP-CONTEXT CHECK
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
      const decoded = jwt.verify(rawToken, jwtSecret, {
        algorithms: ["HS256"],
      }) as JwtPayloadShape;

      const userId = decoded.userId ?? decoded.id ?? decoded.sub;
      if (!userId) {
        return next(new Error("401 Unauthorized: Invalid token payload"));
      }

      const tokenRole = (decoded.activeRole ?? decoded.role ?? "CUSTOMER")
        .toString()
        .trim()
        .toUpperCase();
      const tokenAppContext = normalizeAppContext(tokenRole) ?? "CUSTOMER";

      const rawHandshakeContext =
        socket.handshake.auth?.appContext ??
        socket.handshake.headers?.["x-app-context"] ??
        socket.handshake.query?.appContext;
      const requestedContext = normalizeAppContext(rawHandshakeContext);

      if (requestedContext && requestedContext !== tokenAppContext) {
        return next(
          new Error(
            "403 Forbidden: Token activeRole does not match appContext",
          ),
        );
      }

      socket.userId = String(userId);
      socket.role = tokenRole;
      socket.appContext = tokenAppContext;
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
    const appContext = socket.appContext ?? "CUSTOMER";
    if (!activeIo || !userId) return;

    const personalRoom = `user_${userId}`;
    const appScopedRoom = getUserAppRoom(userId, appContext);

    // Join both personal room (chat/presence) and app-scoped room (notifications)
    await socket.join([personalRoom, appScopedRoom]);

    if (isStaffRole(socket.role)) {
      await socket.join("admin_room");
    }

    // --- PRESENCE: ONLINE ---
    try {
      const wasAdded = await redis.sadd("online_users", userId);
      await redis.del(`last_seen:${userId}`);

      if (wasAdded === 1) {
        await emitScopedPresence(activeIo, userId, true, null);
      }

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
        const requestedUserId = parsed.userId?.toString().trim();
        if (!requestedUserId) return;

        // For `"admin"`, report online if ANY active admin/support agent is connected
        if (requestedUserId === "admin") {
          const staffRoles = ["ADMINISTRATOR", "SUPER_ADMIN", "SUPPORT"];
          const staffRows = await db
            .selectFrom("users")
            .select("id")
            .where(sql<boolean>`users.roles && ${staffRoles}::text[]`)
            .where("auth_status", "=", "ACTIVE")
            .where("deleted_at", "is", null)
            .execute();

          if (staffRows.length === 0) {
            socket.emit("user_presence", {
              userId: "admin",
              isOnline: false,
              lastSeen: null,
            });
            return;
          }

          const pipeline = redis.pipeline();
          for (const staff of staffRows) {
            pipeline.sismember("online_users", String(staff.id));
          }
          const checks = await pipeline.exec();
          const anyOnline =
            checks?.some(([err, val]) => !err && val === 1) ?? false;

          let latestLastSeen: string | null = null;
          if (!anyOnline) {
            const seenPipeline = redis.pipeline();
            for (const staff of staffRows) {
              seenPipeline.get(`last_seen:${staff.id}`);
            }
            const seenResults = await seenPipeline.exec();
            for (const [err, val] of seenResults ?? []) {
              if (!err && typeof val === "string") {
                if (!latestLastSeen || val > latestLastSeen) {
                  latestLastSeen = val;
                }
              }
            }
          }

          socket.emit("user_presence", {
            userId: "admin",
            isOnline: anyOnline,
            lastSeen: anyOnline ? null : latestLastSeen,
          });
          return;
        }

        const isOnline = await redis.sismember("online_users", requestedUserId);
        const lastSeen =
          isOnline === 1
            ? null
            : await redis.get(`last_seen:${requestedUserId}`);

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
        const senderId = parsed.senderId?.toString().trim();
        const chatSessionId = parsed.chatSessionId?.toString().trim();

        if (!senderId || !chatSessionId || chatSessionId.startsWith("new_")) {
          return;
        }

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
        const receiverId = parsed.receiverId?.toString().trim();
        if (receiverId && receiverId !== userId) {
          const targetRoom =
            receiverId === "admin" ? "admin_room" : `user_${receiverId}`;
          activeIo.to(targetRoom).emit("user_typing", { userId });
        }
      } catch {
        // Ignore malformed typing frames
      }
    });

    socket.on("stop_typing", (data: unknown) => {
      try {
        const parsed = parseSocketPayload<TypingPayload>(data);
        const receiverId = parsed.receiverId?.toString().trim();
        if (receiverId && receiverId !== userId) {
          const targetRoom =
            receiverId === "admin" ? "admin_room" : `user_${receiverId}`;
          activeIo.to(targetRoom).emit("user_stopped_typing", { userId });
        }
      } catch {
        // Ignore malformed typing frames
      }
    });

    // --- PRESENCE: OFFLINE (MULTI-DEVICE & DUAL-APP SAFE) ---
    socket.on("disconnect", async () => {
      try {
        const remainingSockets = await activeIo.in(personalRoom).fetchSockets();
        if (remainingSockets.length > 0) return;

        const lastSeenTime = new Date().toISOString();
        await redis.srem("online_users", userId);
        await redis.set(`last_seen:${userId}`, lastSeenTime, "EX", 604800);

        await emitScopedPresence(activeIo, userId, false, lastSeenTime);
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

/**
 * Emits a real-time notification.
 * When `appContext` is specified, delivers strictly to that app's socket room
 * so dual-role users never see Worker alerts inside the Customer app.
 */
export const sendSystemNotification = (
  ioInstance: Server | undefined,
  userId: string,
  type: string,
  message: string,
  data: Record<string, unknown> = {},
  appContext?: AppContext | string | null,
): void => {
  const activeIo = ioInstance ?? io;

  if (!activeIo || !userId) {
    console.warn(
      "⚠️ Cannot send notification: io instance missing or userId empty",
    );
    return;
  }

  const normalizedContext = normalizeAppContext(appContext);

  const notificationId =
    typeof data.notificationId === "string"
      ? data.notificationId
      : typeof data.id === "string"
        ? data.id
        : undefined;

  const title = typeof data.title === "string" ? data.title : undefined;
  const subType = typeof data.subType === "string" ? data.subType : undefined;
  const urgency = typeof data.urgency === "string" ? data.urgency : "URGENT";

  const targetRoom = normalizedContext
    ? getUserAppRoom(userId, normalizedContext)
    : `user_${userId}`;

  activeIo.to(targetRoom).emit("notification", {
    ...(notificationId ? { id: notificationId, notificationId } : {}),
    ...(title ? { title } : {}),
    ...(subType ? { subType } : {}),
    ...(normalizedContext ? { appContext: normalizedContext } : {}),
    urgency,
    type,
    message,
    body: message,
    data,
    createdAt: new Date().toISOString(),
  });
};
