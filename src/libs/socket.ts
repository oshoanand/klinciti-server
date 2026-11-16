import { FastifyInstance } from "fastify";
import { Server, Socket } from "socket.io";
import { createAdapter } from "@socket.io/redis-adapter";
import { redis, pubsub, subscriber } from "./redis.js";
import { db } from "../db/index.js";

// ==========================================
// TYPE DEFINITIONS
// ==========================================
// interface SendMessagePayload {
//   receiverId: string;
//   text?: string;
//   tempId?: string;
//   imageUrl?: string;
//   replyToId?: string;
// }

interface SendMessagePayload {
  receiverId: string;
  text?: string;
  tempId?: string;
  imageUrl?: string;
  replyToId?: string;
  messageId?: string; // ✅ Added: Present if already saved via HTTP POST
  chatSessionId?: string; // ✅ Added
}

interface MarkReadPayload {
  senderId: string;
}

interface AuthenticatedSocket extends Socket {
  userId?: string;
  role?: string;
}

let io: Server;

export const initializeSocket = (fastify: FastifyInstance) => {
  // 1. Configure Socket.io with Redis Adapter for horizontal scaling
  const allowedOrigins = process.env.CORS_ORIGINS
    ? process.env.CORS_ORIGINS.split(",")
    : "*";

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
  // MIDDLEWARE: AUTHENTICATION
  // ==========================================
  io.use((socket: AuthenticatedSocket, next) => {
    const userId =
      socket.handshake.auth?.userId || socket.handshake.query?.userId;
    const role = socket.handshake.auth?.role || socket.handshake.query?.role;

    if (!userId) {
      return next(new Error("Authentication error: User ID required"));
    }

    socket.userId = userId.toString();
    socket.role = role?.toString() || "CUSTOMER"; // Default fallback
    next();
  });

  // ==========================================
  // CONNECTION HANDLER
  // ==========================================
  io.on("connection", async (socket: AuthenticatedSocket) => {
    const userId = socket.userId!;
    console.log(`🔌 Client Connected: ${userId} (Role: ${socket.role})`);

    const personalRoom = `user_${userId}`;
    socket.join(personalRoom);

    // If user is an Admin or Support, join the global admin broadcast room
    if (socket.role === "ADMINISTRATOR" || socket.role === "SUPPORT") {
      socket.join("admin_room");
      console.log(`🛡️ User ${userId} joined admin_room`);
    }

    // --- PRESENCE: ONLINE ---
    try {
      await redis.sadd("online_users", userId);
      await redis.del(`last_seen:${userId}`);

      io.emit("user_status_changed", {
        userId,
        isOnline: true,
        lastSeen: null,
      });

      const onlineUsers = await redis.smembers("online_users");
      socket.emit("online_users_list", onlineUsers);
    } catch (error: any) {
      console.error("❌ Redis Error during presence update:", error.message);
    }

    // --- PRESENCE: CHECK STATUS (Requested by frontend on chat open) ---
    socket.on("check_presence", async (data: unknown) => {
      try {
        const parsedData = typeof data === "string" ? JSON.parse(data) : data;
        const targetUserId = parsedData.userId?.toString();
        if (!targetUserId) return;

        // Skip checking if it's the generic admin route
        if (targetUserId === "admin") {
          socket.emit("user_presence", {
            userId: "admin",
            isOnline: true,
            lastSeen: null,
          });
          return;
        }

        const isOnline = await redis.sismember("online_users", targetUserId);
        let lastSeen = null;

        if (!isOnline) {
          lastSeen = await redis.get(`last_seen:${targetUserId}`);
        }

        socket.emit("user_presence", {
          userId: targetUserId,
          isOnline: isOnline === 1,
          lastSeen: lastSeen,
        });
      } catch (error: any) {
        console.error("❌ Redis Error on check_presence:", error.message);
      }
    });

    // --- CHAT: SEND MESSAGE ---
    socket.on("send_message", async (data: unknown) => {
      try {
        const parsedData: SendMessagePayload =
          typeof data === "string" ? JSON.parse(data) : data;
        const {
          receiverId,
          text,
          tempId,
          imageUrl,
          replyToId,
          messageId,
          chatSessionId,
        } = parsedData;

        // ✅ GUARD: If messageId is provided, POST /api/chats/messages already
        // saved the message to PostgreSQL and emitted 'receive_message'.
        // Skip the duplicate DB insert!
        if (messageId) {
          return;
        }

        if (!receiverId || (!text && !imageUrl)) {
          socket.emit("error", { message: "Invalid message payload." });
          return;
        }

        const isToAdmin = receiverId === "admin";
        let targetUserId = receiverId.toString();

        // 1. Fetch Admin ID dynamically if routed to 'admin'
        if (isToAdmin) {
          const adminUser = await (db as any)
            .selectFrom("users")
            .select("id")
            .where("role", "=", "ADMINISTRATOR")
            .executeTakeFirst();

          if (!adminUser) {
            socket.emit("error", { message: "Support offline." });
            return;
          }
          targetUserId = adminUser.id;
        }

        // 2. Sort STRING IDs alphabetically for consistent composite keys
        const [user1_id, user2_id] = [userId, targetUserId].sort((a, b) =>
          a.localeCompare(b),
        );

        // 3. Save to DB using String IDs
        const session = await (db as any)
          .insertInto("chat_sessions")
          .values({ user1_id, user2_id, status: "OPEN" })
          .onConflict((oc: any) =>
            oc.columns(["user1_id", "user2_id"]).doUpdateSet({
              status: "OPEN",
              updated_at: new Date().toISOString(),
            }),
          )
          .returningAll()
          .executeTakeFirstOrThrow();

        const savedMessage = await (db as any)
          .insertInto("chat_messages")
          .values({
            chat_session_id: session.id,
            sender_id: userId,
            text: text || null,
            image_url: imageUrl || null,
            reply_to_id: replyToId ? replyToId.toString() : null,
            is_read: false,
          })
          .returningAll()
          .executeTakeFirstOrThrow();

        socket.emit("message_confirmed", { tempId, message: savedMessage });

        // 4. Dynamic Room Routing
        const targetRoom = isToAdmin ? "admin_room" : `user_${targetUserId}`;

        io.to(targetRoom)
          .to(personalRoom) // Send back to sender
          .emit("receive_message", {
            ...savedMessage,
            tempId: tempId || null,
          });

        // 5. FCM Push Notifications Routing
        if (isToAdmin) {
          await redis.xadd(
            "system_events",
            "*",
            "event_type",
            "DISPATCH_NOTIFICATION",
            "payload",
            JSON.stringify({
              topic: "admin_alerts",
              title: "Новый запрос в поддержку",
              body: text ? text.substring(0, 100) : "📷 Фото",
              type: "CHAT_FCM",
              data: { sessionId: session.id, partnerId: userId },
            }),
          );
        } else {
          const isReceiverOnline = await redis.sismember(
            "online_users",
            targetUserId,
          );
          if (!isReceiverOnline) {
            await redis.xadd(
              "system_events",
              "*",
              "event_type",
              "DISPATCH_NOTIFICATION",
              "payload",
              JSON.stringify({
                userId: targetUserId,
                title: "Новое сообщение",
                body: text ? text.substring(0, 100) : "📷 Фото",
                type: "CHAT_FCM",
                data: { sessionId: session.id },
              }),
            );
          }
        }
      } catch (error: any) {
        console.error("❌ DB Error (send_message):", error.message);
        socket.emit("error", { message: "Failed to process message." });
      }
    });

    // --- CHAT: READ RECEIPTS ---
    socket.on("mark_messages_read", async (data: unknown) => {
      try {
        const parsedData: MarkReadPayload =
          typeof data === "string" ? JSON.parse(data) : data;
        const senderId = parsedData.senderId?.toString();

        if (!senderId) return;

        // Handle admin route resolution if needed
        let targetSenderId = senderId;
        if (senderId === "admin") {
          const adminUser = await (db as any)
            .selectFrom("users")
            .select("id")
            .where("role", "=", "ADMINISTRATOR")
            .executeTakeFirst();
          if (adminUser) targetSenderId = adminUser.id;
        }

        const [user1_id, user2_id] = [userId, targetSenderId].sort((a, b) =>
          a.localeCompare(b),
        );

        const session = await (db as any)
          .selectFrom("chat_sessions")
          .where("user1_id", "=", user1_id)
          .where("user2_id", "=", user2_id)
          .select("id")
          .executeTakeFirst();

        if (session) {
          const now = new Date();

          const result = await (db as any)
            .updateTable("chat_messages")
            .set({
              is_read: true,
              read_at: now.toISOString(),
            })
            .where("chat_session_id", "=", session.id)
            .where("sender_id", "=", targetSenderId)
            .where("is_read", "=", false)
            .executeTakeFirst();

          if (Number(result.numUpdatedRows) > 0) {
            const targetEmitRoom =
              senderId === "admin" ? "admin_room" : `user_${targetSenderId}`;

            io.to(targetEmitRoom).emit("messages_read_by_recipient", {
              readerId: userId,
              readAt: now.toISOString(),
            });
            socket.emit("read_status_synced", { partnerId: senderId });
          }
        }
      } catch (error: any) {
        console.error("❌ Error marking messages read:", error.message);
      }
    });

    // --- CHAT: TYPING INDICATORS ---
    socket.on("typing", (data: unknown) => {
      try {
        const parsed = typeof data === "string" ? JSON.parse(data) : data;
        if (parsed.receiverId) {
          const targetRoom =
            parsed.receiverId === "admin"
              ? "admin_room"
              : `user_${parsed.receiverId}`;
          io.to(targetRoom).emit("user_typing", { userId });
        }
      } catch (e) {}
    });

    socket.on("stop_typing", (data: unknown) => {
      try {
        const parsed = typeof data === "string" ? JSON.parse(data) : data;
        if (parsed.receiverId) {
          const targetRoom =
            parsed.receiverId === "admin"
              ? "admin_room"
              : `user_${parsed.receiverId}`;
          io.to(targetRoom).emit("user_stopped_typing", { userId });
        }
      } catch (e) {}
    });

    // --- PRESENCE: OFFLINE ---
    socket.on("disconnect", async () => {
      const lastSeenTime = new Date().toISOString();
      try {
        await redis.srem("online_users", userId);
        await redis.set(`last_seen:${userId}`, lastSeenTime, "EX", 604800);

        io.emit("user_status_changed", {
          userId,
          isOnline: false,
          lastSeen: lastSeenTime,
        });
      } catch (error: any) {
        console.error("❌ Redis Error on disconnect:", error.message);
      }
    });
  });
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
) => {
  const activeIo = ioInstance || io;

  if (!activeIo || !userId) {
    console.warn(
      "⚠️ Cannot send notification: io instance missing or userId null",
    );
    return;
  }

  activeIo.to(`user_${userId}`).emit("notification", {
    type,
    message,
    body: message,
    data,
    createdAt: new Date().toISOString(),
  });
};
