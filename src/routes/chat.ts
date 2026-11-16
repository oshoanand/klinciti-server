import { FastifyInstance } from "fastify";
import { z } from "zod";
import { sql } from "kysely";
import { db } from "../db/index.js";
import { verifyAuth, AuthenticatedRequest } from "../middlewares/auth.js";
import { generatePresignedUrl } from "../libs/minio.js";
import { notifyUser } from "../services/notification.js";
import { redis } from "../libs/redis.js";

// ==========================================
// 1. SCHEMAS
// ==========================================
const GetMessagesSchema = z.object({
  limit: z.string().optional().default("50"),
  offset: z.string().optional().default("0"),
});

// ✅ Relaxed from strictly .uuid() to allow "admin" and "new_..." placeholders
const InitiateChatSchema = z.object({
  partnerId: z.string().min(1, "Partner ID is required"),
});

const PresignedUrlQuerySchema = z.object({
  fileName: z.string().min(1, "File name is required"),
  sessionId: z.string().min(1).optional(),
});

// export const SendMessageSchema = z
//   .object({
//     sessionId: z.string().min(1, "Требуется ID сессии"), // Assuming UUID or CUID
//     content: z.string().optional().default(""),
//     imageUrl: z
//       .string()
//       .url("Неверный формат ссылки на изображение")
//       .optional(),
//   })
//   .refine(
//     (data) =>
//       data.content.trim().length > 0 ||
//       (data.imageUrl && data.imageUrl.length > 0),
//     {
//       message:
//         "Сообщение не может быть пустым. Введите текст или прикрепите изображение.",
//       path: ["content"],
//     },
//   );

export const SendMessageSchema = z
  .object({
    sessionId: z.string().min(1, "Требуется ID сессии"),
    partnerId: z.string().optional(),
    text: z.string().optional(),
    content: z.string().optional(),
    imageUrl: z
      .string()
      .min(1, "Неверный формат ссылки на изображение")
      .optional()
      .nullable(),
  })
  .refine(
    (data) =>
      (data.text && data.text.trim().length > 0) ||
      (data.content && data.content.trim().length > 0) ||
      (data.imageUrl && data.imageUrl.length > 0),
    {
      message:
        "Сообщение не может быть пустым. Введите текст или прикрепите изображение.",
      path: ["text"],
    },
  );

// ==========================================
// 2. ROUTES
// ==========================================
export default async function chatRoutes(fastify: FastifyInstance) {
  // // --------------------------------------------------------
  // // GET /sessions : Fetch Inbox (All sessions for current user)
  // // --------------------------------------------------------
  // fastify.get(
  //   "/sessions",
  //   { preHandler: [verifyAuth] },
  //   async (req: AuthenticatedRequest, reply) => {
  //     try {
  //       const userId = String(req.userId!);

  //       const sessions = await db
  //         .selectFrom("chat_sessions as cs")

  //         .leftJoin("users as partner", (join) =>
  //           join.on(
  //             sql<boolean>`partner.id = CASE WHEN cs.user1_id = ${userId} THEN cs.user2_id ELSE cs.user1_id END`,
  //           ),
  //         )
  //         .where((eb) =>
  //           eb.or([
  //             eb("cs.user1_id", "=", userId),
  //             eb("cs.user2_id", "=", userId),
  //           ]),
  //         )
  //         .select([
  //           "cs.id",
  //           "cs.user1_id",
  //           "cs.user2_id",
  //           "cs.status",
  //           "cs.updated_at",
  //           // ✅ Select the newly joined profile fields
  //           "partner.name as partnerName",
  //           "partner.image as partnerAvatar",
  //         ])
  //         // Subquery: Get Unread Count for this user
  //         .select((eb) =>
  //           eb
  //             .selectFrom("chat_messages as cm")
  //             .select(sql<number>`count(*)`.as("count"))
  //             .whereRef("cm.chat_session_id", "=", "cs.id")
  //             .where("cm.sender_id", "!=", userId)
  //             .where("cm.is_read", "=", false)
  //             .as("unread_count"),
  //         )
  //         // Subquery: Get Latest Message Text
  //         .select((eb) =>
  //           eb
  //             .selectFrom("chat_messages as cm2")
  //             .select("cm2.text")
  //             .whereRef("cm2.chat_session_id", "=", "cs.id")
  //             .orderBy("cm2.created_at", "desc")
  //             .limit(1)
  //             .as("last_message_text"),
  //         )
  //         .orderBy("cs.updated_at", "desc")
  //         .execute();

  //       // ✅ 1. Fetch bulk presence data from Redis
  //       const onlineUsersArray = await redis.smembers("online_users");
  //       const onlineUsersSet = new Set(onlineUsersArray);

  //       // ✅ 2. Fetch lastSeen for ALL offline partners in a single pipeline
  //       const pipeline = redis.pipeline();
  //       sessions.forEach((s) => {
  //         const partnerId = s.user1_id === userId ? s.user2_id : s.user1_id;
  //         if (!onlineUsersSet.has(partnerId)) {
  //           pipeline.get(`last_seen:${partnerId}`);
  //         }
  //       });
  //       const lastSeenResults = await pipeline.exec(); // Array of [error, value]

  //       // ✅ 3. Map Redis data back to the PostgreSQL objects
  //       let offlineIndex = 0;
  //       const formattedSessions = sessions.map((s) => {
  //         const partnerId = s.user1_id === userId ? s.user2_id : s.user1_id;
  //         const isOnline = onlineUsersSet.has(partnerId);
  //         let lastSeen = null;

  //         if (!isOnline && lastSeenResults) {
  //           const resultData = lastSeenResults[offlineIndex]?.[1];
  //           if (resultData) {
  //             lastSeen = resultData as string;
  //           }
  //           offlineIndex++;
  //         }

  //         return {
  //           id: s.id,
  //           partnerId: partnerId,
  //           status: s.status,
  //           updatedAt: s.updated_at,
  //           unreadCount: Number(s.unread_count || 0),
  //           lastMessage: s.last_message_text,
  //           partnerName: s.partnerName,
  //           partnerAvatar: s.partnerAvatar,
  //           isOnline,
  //           lastSeen,
  //         };
  //       });

  //       return reply.status(200).send(formattedSessions);
  //     } catch (error: any) {
  //       req.log.error("❌ Fetch Sessions Error:", error);
  //       return reply.status(500).send({ error: "Internal server error" });
  //     }
  //   },
  // );

  // --------------------------------------------------------
  // GET /sessions : Fetch Inbox (All sessions for current user)
  // --------------------------------------------------------
  fastify.get(
    "/sessions",
    { preHandler: [verifyAuth] },
    async (req: AuthenticatedRequest, reply) => {
      try {
        const userId = String(req.userId!);

        const sessions = await db
          .selectFrom("chat_sessions as cs")
          .leftJoin("users as partner", (join) =>
            join.on(
              sql<boolean>`partner.id = CASE WHEN cs.user1_id = ${userId} THEN cs.user2_id ELSE cs.user1_id END`,
            ),
          )
          .where((eb) =>
            eb.or([
              eb("cs.user1_id", "=", userId),
              eb("cs.user2_id", "=", userId),
            ]),
          )
          .select([
            "cs.id",
            "cs.user1_id",
            "cs.user2_id",
            "cs.status",
            "cs.updated_at",
            "partner.name as partnerName",
            "partner.image as partnerAvatar",
          ])
          // ✅ NEW: Evaluate the boolean directly in SQL based on the partner's role
          .select((eb) =>
            sql<boolean>`partner.role IN ('ADMINISTRATOR', 'SUPPORT', 'administrator', 'support')`.as(
              "isAdmin",
            ),
          )
          // Subquery: Get Unread Count for this user
          .select((eb) =>
            eb
              .selectFrom("chat_messages as cm")
              .select(sql<number>`count(*)`.as("count"))
              .whereRef("cm.chat_session_id", "=", "cs.id")
              .where("cm.sender_id", "!=", userId)
              .where("cm.is_read", "=", false)
              .as("unread_count"),
          )
          // Subquery: Get Latest Message Text
          .select((eb) =>
            eb
              .selectFrom("chat_messages as cm2")
              .select("cm2.text")
              .whereRef("cm2.chat_session_id", "=", "cs.id")
              .orderBy("cm2.created_at", "desc")
              .limit(1)
              .as("last_message_text"),
          )
          .orderBy("cs.updated_at", "desc")
          .execute();

        // 1. Fetch bulk presence data from Redis
        const onlineUsersArray = await redis.smembers("online_users");
        const onlineUsersSet = new Set(onlineUsersArray);

        // 2. Fetch lastSeen for ALL offline partners in a single pipeline
        const pipeline = redis.pipeline();
        sessions.forEach((s) => {
          const partnerId = s.user1_id === userId ? s.user2_id : s.user1_id;
          if (!onlineUsersSet.has(partnerId)) {
            pipeline.get(`last_seen:${partnerId}`);
          }
        });
        const lastSeenResults = await pipeline.exec();

        // 3. Map Redis data back to the PostgreSQL objects
        let offlineIndex = 0;
        const formattedSessions = sessions.map((s) => {
          const partnerId = s.user1_id === userId ? s.user2_id : s.user1_id;
          const isOnline = onlineUsersSet.has(partnerId);
          let lastSeen = null;

          if (!isOnline && lastSeenResults) {
            const resultData = lastSeenResults[offlineIndex]?.[1];
            if (resultData) {
              lastSeen = resultData as string;
            }
            offlineIndex++;
          }

          return {
            id: s.id,
            partnerId: partnerId,
            status: s.status,
            updatedAt: s.updated_at,
            unreadCount: Number(s.unread_count || 0),
            lastMessage: s.last_message_text,
            partnerName: s.partnerName,
            partnerAvatar: s.partnerAvatar,
            isOnline,
            lastSeen,
            isAdmin: Boolean(s.isAdmin),
          };
        });
        console.log(formattedSessions);

        return reply.status(200).send(formattedSessions);
      } catch (error: any) {
        req.log.error("❌ Fetch Sessions Error:", error);
        return reply.status(500).send({ error: "Internal server error" });
      }
    },
  );

  // --------------------------------------------------------
  // GET /sessions/:sessionId/messages : Fetch paginated chat history
  // --------------------------------------------------------
  fastify.get(
    "/sessions/:sessionId/messages",
    { preHandler: [verifyAuth] },
    async (req: AuthenticatedRequest, reply) => {
      try {
        const userId = String(req.userId!);
        let { sessionId } = req.params as { sessionId: string };

        const query = GetMessagesSchema.parse(req.query);

        // ============================================================
        // ✅ DYNAMIC SESSION INTERCEPTOR (For 'new_UUID' and 'new_admin')
        // ============================================================
        if (sessionId.startsWith("new_")) {
          const partnerId = sessionId.replace("new_", "");
          let targetUserId = partnerId;

          // 1. Resolve 'admin' dynamic string to a real database user UUID
          if (partnerId === "admin") {
            const adminUser = await db
              .selectFrom("users")
              .select("id")
              .where("role", "in", ["ADMINISTRATOR", "SUPPORT"])
              .executeTakeFirst();

            if (!adminUser) return reply.send([]);
            targetUserId = adminUser.id;
          }

          // 2. Sort string IDs alphabetically to match composite key logic
          const [user1_id, user2_id] = [userId, targetUserId].sort((a, b) =>
            a.localeCompare(b),
          );

          // 3. Check if these two users secretly already have a chat session in the DB
          const existingSession = await db
            .selectFrom("chat_sessions")
            .select("id")
            .where("user1_id", "=", user1_id)
            .where("user2_id", "=", user2_id)
            .executeTakeFirst();

          if (existingSession) {
            sessionId = existingSession.id; // Override with the real ID!
          } else {
            return reply.send([]); // Truly a new chat, return empty array immediately
          }
        }

        // ============================================================
        // FETCH MESSAGES FOR VALID SESSION
        // ============================================================

        // 1. Verify user actually belongs to this session
        const session = await db
          .selectFrom("chat_sessions")
          .selectAll()
          .where("id", "=", sessionId)
          .executeTakeFirst();

        if (
          !session ||
          (session.user1_id !== userId && session.user2_id !== userId)
        ) {
          return reply.status(403).send({ error: "Access denied" });
        }

        // 2. Fetch paginated messages
        const messages = await db
          .selectFrom("chat_messages")
          .selectAll()
          .where("chat_session_id", "=", sessionId)
          .orderBy("created_at", "desc") // Fetch newest first for pagination limit
          .limit(Number(query.limit))
          .offset(Number(query.offset))
          .execute();

        // Reverse to return in chronological order for frontend rendering
        return reply.status(200).send(messages.reverse());
      } catch (error: any) {
        if (error instanceof z.ZodError) {
          return reply
            .status(400)
            .send({ error: "Validation Error", details: error.message });
        }
        req.log.error("❌ Fetch Messages Error:", error);
        return reply.status(500).send({ error: "Internal server error" });
      }
    },
  );

  // --------------------------------------------------------
  // POST /sessions/initiate : Start or resume a chat with a partner
  // --------------------------------------------------------
  // fastify.post(
  //   "/sessions/initiate",
  //   { preHandler: [verifyAuth] },
  //   async (req: AuthenticatedRequest, reply) => {
  //     try {
  //       const userId = String(req.userId!);
  //       let { partnerId } = InitiateChatSchema.parse(req.body);

  //       // ✅ Allow resolving 'admin' keyword during API-initiated chats too
  //       if (partnerId === "admin") {
  //         const adminUser = await db
  //           .selectFrom("users")
  //           .select("id")
  //           .where("role", "in", ["ADMINISTRATOR", "SUPPORT"])
  //           .executeTakeFirst();

  //         if (!adminUser)
  //           return reply.status(404).send({ error: "Admin not found" });
  //         partnerId = adminUser.id;
  //       }

  //       if (userId === partnerId) {
  //         return reply
  //           .status(400)
  //           .send({ error: "Cannot initiate chat with yourself" });
  //       }

  //       const [user1_id, user2_id] = [userId, partnerId].sort((a, b) =>
  //         a.localeCompare(b),
  //       );

  //       const session = await db
  //         .insertInto("chat_sessions")
  //         .values({ user1_id, user2_id, status: "OPEN" })
  //         .onConflict((oc) =>
  //           oc.columns(["user1_id", "user2_id"]).doUpdateSet({
  //             updated_at: new Date().toISOString(),
  //           }),
  //         )
  //         .returningAll()
  //         .executeTakeFirstOrThrow();

  //       return reply.status(200).send(session);
  //     } catch (error: any) {
  //       if (error instanceof z.ZodError) {
  //         return reply
  //           .status(400)
  //           .send({ error: "Validation Error", details: error.message });
  //       }
  //       req.log.error("❌ Initiate Chat Error:", error);
  //       return reply.status(500).send({ error: "Internal server error" });
  //     }
  //   },
  // );

  // // --------------------------------------------------------
  // // POST /sessions/initiate : Start or resume a chat with a partner
  // // --------------------------------------------------------
  // fastify.post(
  //   "/sessions/initiate",
  //   { preHandler: [verifyAuth] },
  //   async (req: AuthenticatedRequest, reply) => {
  //     try {
  //       const userId = String(req.userId!);
  //       let { partnerId } = InitiateChatSchema.parse(req.body);

  //       // Allow resolving 'admin' keyword
  //       if (partnerId === "admin") {
  //         const adminUser = await db
  //           .selectFrom("users")
  //           .select("id")
  //           .where("role", "in", ["ADMINISTRATOR", "SUPPORT"])
  //           .executeTakeFirst();

  //         if (!adminUser) {
  //           return reply.status(404).send({ error: "Admin not found" });
  //         }
  //         partnerId = adminUser.id;
  //       }

  //       if (userId === partnerId) {
  //         return reply
  //           .status(400)
  //           .send({ error: "Cannot initiate chat with yourself" });
  //       }

  //       // Sort to ensure consistent user1 and user2 ordering
  //       const [user1_id, user2_id] = [userId, partnerId].sort((a, b) =>
  //         a.localeCompare(b),
  //       );

  //       // ✅ 1. Check if session already exists (Bypasses ON CONFLICT DB constraint errors)
  //       let session = await (db as any)
  //         .selectFrom("chat_sessions")
  //         .selectAll()
  //         .where("user1_id", "=", user1_id)
  //         .where("user2_id", "=", user2_id)
  //         .executeTakeFirst();

  //       // ✅ 2. If it doesn't exist, Insert it
  //       if (!session) {
  //         session = await (db as any)
  //           .insertInto("chat_sessions")
  //           .values({ user1_id, user2_id, status: "OPEN" })
  //           .returningAll()
  //           .executeTakeFirstOrThrow();
  //       } else {
  //         // ✅ 3. If it exists, manually update the timestamp
  //         session = await (db as any)
  //           .updateTable("chat_sessions")
  //           .set({ updated_at: new Date().toISOString() })
  //           .where("id", "=", session.id)
  //           .returningAll()
  //           .executeTakeFirstOrThrow();
  //       }

  //       return reply.status(200).send(session);
  //     } catch (error: any) {
  //       if (error instanceof z.ZodError) {
  //         return reply
  //           .status(400)
  //           .send({ error: "Validation Error", details: error.message });
  //       }
  //       req.log.error("❌ Initiate Chat Error:", error);
  //       return reply.status(500).send({ error: "Internal server error" });
  //     }
  //   },
  // );

  // // --------------------------------------------------------
  // // POST /messages : Send a chat message & Trigger FCM
  // // --------------------------------------------------------
  // fastify.post(
  //   "/messages",
  //   { preHandler: [verifyAuth] },
  //   async (req: any, reply) => {
  //     try {
  //       const senderId = String(req.userId!);

  //       // 1. Validate payload (Make sure imageUrl is extracted)
  //       const { sessionId, content, imageUrl } = SendMessageSchema.parse(
  //         req.body,
  //       );

  //       // 2. Fetch the session to find the recipient
  //       const session = await (db as any)
  //         .selectFrom("chat_sessions")
  //         .select(["user1_id", "user2_id"])
  //         .where("id", "=", sessionId)
  //         .executeTakeFirst();

  //       if (!session) {
  //         return reply.status(404).send({ error: "Chat session not found" });
  //       }

  //       // Determine who is receiving the message
  //       const recipientId =
  //         session.user1_id === senderId ? session.user2_id : session.user1_id;

  //       // 3. Fetch sender details for the push notification title
  //       const sender = await (db as any)
  //         .selectFrom("users")
  //         .select("name")
  //         .where("id", "=", senderId)
  //         .executeTakeFirst();

  //       // 4. Save the message to the database
  //       const newMessage = await (db as any)
  //         .insertInto("chat_messages")
  //         .values({
  //           chat_session_id: sessionId, // ✅ FIXED: Use chat_session_id to match DB schema
  //           sender_id: senderId,
  //           text: content, // ✅ FIXED: Use text instead of content to match your Flutter model
  //           image_url: imageUrl || null, // ✅ Added support for image_url
  //           is_read: false,
  //         })
  //         .returningAll()
  //         .executeTakeFirstOrThrow();

  //       // 5. Dispatch FCM Push Notification (Fire and forget, don't await blocking)
  //       await notifyUser({
  //         userId: recipientId,
  //         title: `Новое сообщение от ${sender?.name || "Администратора"}`,
  //         body: content || "📷 Фото",
  //         type: "CHAT_FCM",
  //         data: {
  //           sessionId: sessionId,
  //           partnerId: senderId, // ✅ Add this so the receiver knows who sent it
  //           url: `/chat/${sessionId}/${senderId}`,
  //         },
  //         saveToDb: false,
  //       });

  //       // 6. Return the fully formed message matching the Flutter model
  //       return reply.status(201).send(newMessage);
  //     } catch (error: any) {
  //       if (error.name === "ZodError") {
  //         return reply
  //           .status(400)
  //           .send({ error: "Validation Error", details: error.message });
  //       }
  //       req.log.error("❌ Send Message Error:", error);
  //       return reply.status(500).send({ error: "Failed to send message" });
  //     }
  //   },
  // );

  // --------------------------------------------------------
  // POST /sessions/initiate : Start or resume a chat with a partner
  // --------------------------------------------------------
  fastify.post(
    "/sessions/initiate",
    { preHandler: [verifyAuth] },
    async (req: AuthenticatedRequest, reply) => {
      try {
        const userId = String(req.userId!);
        let { partnerId } = InitiateChatSchema.parse(req.body);

        // 1. Allow resolving 'admin' keyword seamlessly
        if (partnerId === "admin") {
          const adminUser = await db
            .selectFrom("users")
            .select(["id", "name", "image", "role"])
            .where("role", "in", ["ADMINISTRATOR", "SUPPORT"])
            .executeTakeFirst();

          if (!adminUser) {
            return reply.status(404).send({ error: "Admin not found" });
          }
          partnerId = String(adminUser.id);
        }

        if (userId === partnerId) {
          return reply
            .status(400)
            .send({ error: "Cannot initiate chat with yourself" });
        }

        // 2. Verify partner exists and fetch their profile details for the UI
        const partnerUser = await db
          .selectFrom("users")
          .select(["id", "name", "image", "role"])
          .where("id", "=", partnerId)
          .executeTakeFirst();

        if (!partnerUser) {
          return reply.status(404).send({ error: "Пользователь не найден" });
        }

        // 3. Sort IDs to enforce consistent user1_id and user2_id ordering in DB
        const [user1_id, user2_id] = [userId, partnerId].sort((a, b) =>
          a.localeCompare(b),
        );

        // 4. Check if session already exists
        let session = await db
          .selectFrom("chat_sessions")
          .selectAll()
          .where("user1_id", "=", user1_id)
          .where("user2_id", "=", user2_id)
          .executeTakeFirst();

        // 5. Insert if new, or update timestamp to bump to top of inbox if existing
        if (!session) {
          session = await db
            .insertInto("chat_sessions")
            .values({
              user1_id,
              user2_id,
              status: "OPEN",
            })
            .returningAll()
            .executeTakeFirstOrThrow();
        } else {
          session = await db
            .updateTable("chat_sessions")
            .set({
              status: "OPEN",
              updated_at: sql`now()`,
            })
            .where("id", "=", session.id)
            .returningAll()
            .executeTakeFirstOrThrow();
        }

        // 6. Fetch last message & unread count so existing chats keep their inbox preview
        const [lastMsgRow, unreadRow] = await Promise.all([
          db
            .selectFrom("chat_messages")
            .select(["text", "image_url", "created_at"])
            .where("chat_session_id", "=", session.id)
            .orderBy("created_at", "desc")
            .limit(1)
            .executeTakeFirst(),
          db
            .selectFrom("chat_messages")
            .select((eb) => eb.fn.count("id").as("count"))
            .where("chat_session_id", "=", session.id)
            .where("sender_id", "=", partnerId)
            .where("is_read", "=", false)
            .executeTakeFirst(),
        ]);

        const isAdmin =
          partnerUser.role === "ADMINISTRATOR" ||
          partnerUser.role === "SUPPORT";

        const lastMessagePreview = lastMsgRow
          ? lastMsgRow.text || (lastMsgRow.image_url ? "📷 Фото" : null)
          : null;

        // 7. Return enriched payload matching Flutter's ChatSessionModel.fromJson
        return reply.status(200).send({
          id: session.id,
          user1_id: session.user1_id,
          user2_id: session.user2_id,
          status: session.status,
          partnerId: partnerId,
          partnerName:
            partnerUser.name || (isAdmin ? "Служба поддержки" : "Клиент"),
          partnerAvatar: partnerUser.image || null,
          lastMessage: lastMessagePreview,
          updatedAt:
            session.updated_at instanceof Date
              ? session.updated_at.toISOString()
              : String(session.updated_at),
          unreadCount: Number(unreadRow?.count || 0),
          isOnline: false,
          isTyping: false,
          lastSeen: null,
          isAdmin: isAdmin,
        });
      } catch (error: any) {
        if (error instanceof z.ZodError || error.name === "ZodError") {
          return reply
            .status(400)
            .send({ error: "Validation Error", details: error.message });
        }
        req.log.error(error, "❌ Initiate Chat Error");
        return reply.status(500).send({ error: "Internal server error" });
      }
    },
  );
  // --------------------------------------------------------
  // POST /messages : Send a chat message, trigger FCM & Auto-Reply
  // --------------------------------------------------------

  fastify.post(
    "/messages",
    { preHandler: [verifyAuth] },
    async (req: AuthenticatedRequest, reply) => {
      try {
        const senderId = String(req.userId!);

        // 1. Validate payload (supports both 'text' and 'content' keys)
        const parsedBody = SendMessageSchema.parse(req.body);
        const sessionId = parsedBody.sessionId;
        const messageText = (
          parsedBody.text ||
          parsedBody.content ||
          ""
        ).trim();
        const imageUrl = parsedBody.imageUrl || null;
        const requestPartnerId = parsedBody.partnerId;

        let actualSessionId = sessionId;
        let recipientId = requestPartnerId;
        let isToAdmin = false;
        let isNewAdminSession = false;

        // ==========================================================
        // 2. INTERCEPT 'new_admin' SESSION CREATION
        // ==========================================================
        if (sessionId === "new_admin" || recipientId === "admin") {
          isToAdmin = true;

          // Find an active administrator or support agent
          const adminUser = await db
            .selectFrom("users")
            .select("id")
            .where("role", "in", ["ADMINISTRATOR", "SUPPORT"])
            .executeTakeFirst();

          if (!adminUser) {
            return reply
              .status(500)
              .send({ error: "Нет доступных администраторов" });
          }

          recipientId = adminUser.id;

          const [user1_id, user2_id] = [senderId, recipientId].sort((a, b) =>
            a.localeCompare(b),
          );

          // Check if a session between this customer and admin already exists
          let session = await db
            .selectFrom("chat_sessions")
            .select("id")
            .where("user1_id", "=", user1_id)
            .where("user2_id", "=", user2_id)
            .executeTakeFirst();

          if (!session) {
            isNewAdminSession = true;
            session = await db
              .insertInto("chat_sessions")
              .values({ user1_id, user2_id, status: "OPEN" })
              .returning("id")
              .executeTakeFirstOrThrow();
          }

          actualSessionId = session.id;
        } else {
          // Standard session lookup
          const session = await db
            .selectFrom("chat_sessions")
            .select(["user1_id", "user2_id"])
            .where("id", "=", actualSessionId)
            .executeTakeFirst();

          if (!session) {
            return reply.status(404).send({ error: "Chat session not found" });
          }

          recipientId =
            session.user1_id === senderId ? session.user2_id : session.user1_id;

          // Check if recipient is an admin
          const partnerUser = await db
            .selectFrom("users")
            .select("role")
            .where("id", "=", recipientId)
            .executeTakeFirst();

          isToAdmin =
            partnerUser?.role === "ADMINISTRATOR" ||
            partnerUser?.role === "SUPPORT";
        }

        // ==========================================================
        // 3. SAVE THE MESSAGE & UPDATE SESSION TIMESTAMP
        // ==========================================================
        const newMessage = await db
          .insertInto("chat_messages")
          .values({
            chat_session_id: actualSessionId,
            sender_id: senderId,
            text: messageText || null,
            image_url: imageUrl,
            is_read: false,
          })
          .returningAll()
          .executeTakeFirstOrThrow();

        await db
          .updateTable("chat_sessions")
          .set({ status: "OPEN", updated_at: sql`now()` })
          .where("id", "=", actualSessionId)
          .execute();

        // ==========================================================
        // 4. EMIT REAL-TIME SOCKET EVENT (Matches socket.ts rooms)
        // ==========================================================
        const targetRoom = isToAdmin ? "admin_room" : `user_${recipientId}`;
        const senderRoom = `user_${senderId}`;

        req.server.io
          .to(targetRoom)
          .to(senderRoom)
          .emit("receive_message", newMessage);

        // ==========================================================
        // 5. DISPATCH FCM PUSH NOTIFICATION
        // ==========================================================
        const sender = await db
          .selectFrom("users")
          .select("name")
          .where("id", "=", senderId)
          .executeTakeFirst();

        notifyUser({
          userId: recipientId!,
          title: `Новое сообщение от ${sender?.name || "Пользователя"}`,
          body: messageText || "📷 Фото",
          type: "CHAT_FCM",
          data: {
            sessionId: actualSessionId,
            partnerId: senderId,
            url: `/chat/${actualSessionId}/${senderId}`,
          },
          saveToDb: false,
        }).catch((err) => req.log.error(err, "FCM Dispatch Error"));

        // ==========================================================
        // 6. TRIGGER AUTOMATED WELCOME REPLY (Only on first support message)
        // ==========================================================
        if (isNewAdminSession && recipientId) {
          setTimeout(async () => {
            try {
              const autoReply = await db
                .insertInto("chat_messages")
                .values({
                  chat_session_id: actualSessionId,
                  sender_id: recipientId!,
                  text: "Здравствуйте! Чем мы можем вам помочь? Оператор ответит вам в ближайшее время.",
                  is_read: false,
                })
                .returningAll()
                .executeTakeFirstOrThrow();

              await db
                .updateTable("chat_sessions")
                .set({ updated_at: sql`now()` })
                .where("id", "=", actualSessionId)
                .execute();

              // Emit to the customer's personal room and admin_room
              req.server.io
                .to(`user_${senderId}`)
                .to("admin_room")
                .emit("receive_message", autoReply);
            } catch (err) {
              req.log.error(err, "Failed to send auto-reply");
            }
          }, 1500);
        }

        // Return both sessionId and message for Flutter's optimistic UI
        return reply.status(201).send({
          sessionId: actualSessionId,
          message: newMessage,
        });
      } catch (error: any) {
        if (error.name === "ZodError") {
          return reply
            .status(400)
            .send({ error: "Validation Error", details: error.message });
        }
        req.log.error("❌ Send Message Error:", error);
        return reply.status(500).send({ error: "Failed to send message" });
      }
    },
  );

  // --------------------------------------------------------
  // GET /upload/presigned-url : Get direct upload URL for chat images
  // --------------------------------------------------------
  fastify.get(
    "/upload/presigned-url",
    { preHandler: [verifyAuth] },
    async (req: AuthenticatedRequest, reply) => {
      try {
        const userId = String(req.userId!);
        const role = String(
          (req as any).userRole || (req as any).user?.role || "CUSTOMER",
        );

        const { fileName, sessionId } = PresignedUrlQuerySchema.parse(
          req.query,
        );

        const result = await generatePresignedUrl(
          userId,
          fileName,
          "chats",
          role,
          sessionId,
        );

        return reply.status(200).send(result);
      } catch (error: any) {
        if (error instanceof z.ZodError) {
          return reply
            .status(400)
            .send({ error: "Validation Error", details: error.message });
        }

        if (
          error.message.includes("Unsupported file type") ||
          error.message.includes("Invalid upload folder")
        ) {
          return reply.status(400).send({ error: error.message });
        }

        req.log.error("❌ Generate Presigned URL Error:", error);
        return reply.status(500).send({ error: "Internal server error" });
      }
    },
  );
}
