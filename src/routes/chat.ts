// import { FastifyInstance } from "fastify";
// import { z } from "zod";
// import { sql } from "kysely";
// import { db } from "../db/index.js";
// import { verifyAuth, AuthenticatedRequest } from "../middlewares/auth.js";
// import { generatePresignedUrl } from "../libs/minio.js";
// import { notifyUser } from "../services/notification.js";
// import { redis } from "../libs/redis.js";

// // ==========================================
// // SCHEMAS
// // ==========================================
// const GetMessagesSchema = z.object({
//   limit: z.string().optional().default("50"),
//   offset: z.string().optional().default("0"),
// });

// // ✅ Relaxed from strictly .uuid() to allow "admin" and "new_..." placeholders
// const InitiateChatSchema = z.object({
//   partnerId: z.string().min(1, "Partner ID is required"),
// });

// const PresignedUrlQuerySchema = z.object({
//   fileName: z.string().min(1, "File name is required"),
//   sessionId: z.string().min(1).optional(),
// });

// export const SendMessageSchema = z
//   .object({
//     sessionId: z.string().min(1, "Требуется ID сессии"),
//     partnerId: z.string().optional(),
//     text: z.string().optional(),
//     content: z.string().optional(),
//     imageUrl: z
//       .string()
//       .min(1, "Неверный формат ссылки на изображение")
//       .optional()
//       .nullable(),
//   })
//   .refine(
//     (data) =>
//       (data.text && data.text.trim().length > 0) ||
//       (data.content && data.content.trim().length > 0) ||
//       (data.imageUrl && data.imageUrl.length > 0),
//     {
//       message:
//         "Сообщение не может быть пустым. Введите текст или прикрепите изображение.",
//       path: ["text"],
//     },
//   );

// // ==========================================
// // 2. ROUTES
// // ==========================================
// export default async function chatRoutes(fastify: FastifyInstance) {
//   // --------------------------------------------------------
//   // GET /sessions : Fetch Inbox (All sessions for current user)
//   // --------------------------------------------------------
//   fastify.get(
//     "/sessions",
//     { preHandler: [verifyAuth] },
//     async (req: AuthenticatedRequest, reply) => {
//       try {
//         const userId = String(req.userId!);

//         const sessions = await db
//           .selectFrom("chat_sessions as cs")
//           .leftJoin("users as partner", (join) =>
//             join.on(
//               sql<boolean>`partner.id = CASE WHEN cs.user1_id = ${userId} THEN cs.user2_id ELSE cs.user1_id END`,
//             ),
//           )
//           .where((eb) =>
//             eb.or([
//               eb("cs.user1_id", "=", userId),
//               eb("cs.user2_id", "=", userId),
//             ]),
//           )
//           .select([
//             "cs.id",
//             "cs.user1_id",
//             "cs.user2_id",
//             "cs.status",
//             "cs.updated_at",
//             "partner.name as partnerName",
//             "partner.image as partnerAvatar",
//           ])
//           // ✅ NEW: Evaluate the boolean directly in SQL based on the partner's role
//           .select((eb) =>
//             sql<boolean>`partner.role IN ('ADMINISTRATOR', 'SUPPORT', 'administrator', 'support')`.as(
//               "isAdmin",
//             ),
//           )
//           // Subquery: Get Unread Count for this user
//           .select((eb) =>
//             eb
//               .selectFrom("chat_messages as cm")
//               .select(sql<number>`count(*)`.as("count"))
//               .whereRef("cm.chat_session_id", "=", "cs.id")
//               .where("cm.sender_id", "!=", userId)
//               .where("cm.is_read", "=", false)
//               .as("unread_count"),
//           )
//           // Subquery: Get Latest Message Text
//           .select((eb) =>
//             eb
//               .selectFrom("chat_messages as cm2")
//               .select("cm2.text")
//               .whereRef("cm2.chat_session_id", "=", "cs.id")
//               .orderBy("cm2.created_at", "desc")
//               .limit(1)
//               .as("last_message_text"),
//           )
//           .orderBy("cs.updated_at", "desc")
//           .execute();

//         // 1. Fetch bulk presence data from Redis
//         const onlineUsersArray = await redis.smembers("online_users");
//         const onlineUsersSet = new Set(onlineUsersArray);

//         // 2. Fetch lastSeen for ALL offline partners in a single pipeline
//         const pipeline = redis.pipeline();
//         sessions.forEach((s) => {
//           const partnerId = s.user1_id === userId ? s.user2_id : s.user1_id;
//           if (!onlineUsersSet.has(partnerId)) {
//             pipeline.get(`last_seen:${partnerId}`);
//           }
//         });
//         const lastSeenResults = await pipeline.exec();

//         // 3. Map Redis data back to the PostgreSQL objects
//         let offlineIndex = 0;
//         const formattedSessions = sessions.map((s) => {
//           const partnerId = s.user1_id === userId ? s.user2_id : s.user1_id;
//           const isOnline = onlineUsersSet.has(partnerId);
//           let lastSeen = null;

//           if (!isOnline && lastSeenResults) {
//             const resultData = lastSeenResults[offlineIndex]?.[1];
//             if (resultData) {
//               lastSeen = resultData as string;
//             }
//             offlineIndex++;
//           }

//           return {
//             id: s.id,
//             partnerId: partnerId,
//             status: s.status,
//             updatedAt: s.updated_at,
//             unreadCount: Number(s.unread_count || 0),
//             lastMessage: s.last_message_text,
//             partnerName: s.partnerName,
//             partnerAvatar: s.partnerAvatar,
//             isOnline,
//             lastSeen,
//             isAdmin: Boolean(s.isAdmin),
//           };
//         });
//         console.log(formattedSessions);

//         return reply.status(200).send(formattedSessions);
//       } catch (error: any) {
//         req.log.error("❌ Fetch Sessions Error:", error);
//         return reply.status(500).send({ error: "Internal server error" });
//       }
//     },
//   );

//   // --------------------------------------------------------
//   // GET /sessions/:sessionId/messages : Fetch paginated chat history
//   // --------------------------------------------------------
//   fastify.get(
//     "/sessions/:sessionId/messages",
//     { preHandler: [verifyAuth] },
//     async (req: AuthenticatedRequest, reply) => {
//       try {
//         const userId = String(req.userId!);
//         let { sessionId } = req.params as { sessionId: string };

//         const query = GetMessagesSchema.parse(req.query);

//         // ============================================================
//         // ✅ DYNAMIC SESSION INTERCEPTOR (For 'new_UUID' and 'new_admin')
//         // ============================================================
//         if (sessionId.startsWith("new_")) {
//           const partnerId = sessionId.replace("new_", "");
//           let targetUserId = partnerId;

//           // 1. Resolve 'admin' dynamic string to a real database user UUID
//           if (partnerId === "admin") {
//             const adminUser = await db
//               .selectFrom("users")
//               .select("id")
//               .where("role", "in", ["ADMINISTRATOR", "SUPPORT"])
//               .executeTakeFirst();

//             if (!adminUser) return reply.send([]);
//             targetUserId = adminUser.id;
//           }

//           // 2. Sort string IDs alphabetically to match composite key logic
//           const [user1_id, user2_id] = [userId, targetUserId].sort((a, b) =>
//             a.localeCompare(b),
//           );

//           // 3. Check if these two users secretly already have a chat session in the DB
//           const existingSession = await db
//             .selectFrom("chat_sessions")
//             .select("id")
//             .where("user1_id", "=", user1_id)
//             .where("user2_id", "=", user2_id)
//             .executeTakeFirst();

//           if (existingSession) {
//             sessionId = existingSession.id; // Override with the real ID!
//           } else {
//             return reply.send([]); // Truly a new chat, return empty array immediately
//           }
//         }

//         // ============================================================
//         // FETCH MESSAGES FOR VALID SESSION
//         // ============================================================

//         // 1. Verify user actually belongs to this session
//         const session = await db
//           .selectFrom("chat_sessions")
//           .selectAll()
//           .where("id", "=", sessionId)
//           .executeTakeFirst();

//         if (
//           !session ||
//           (session.user1_id !== userId && session.user2_id !== userId)
//         ) {
//           return reply.status(403).send({ error: "Access denied" });
//         }

//         // 2. Fetch paginated messages
//         const messages = await db
//           .selectFrom("chat_messages")
//           .selectAll()
//           .where("chat_session_id", "=", sessionId)
//           .orderBy("created_at", "desc") // Fetch newest first for pagination limit
//           .limit(Number(query.limit))
//           .offset(Number(query.offset))
//           .execute();

//         // Reverse to return in chronological order for frontend rendering
//         return reply.status(200).send(messages.reverse());
//       } catch (error: any) {
//         if (error instanceof z.ZodError) {
//           return reply
//             .status(400)
//             .send({ error: "Validation Error", details: error.message });
//         }
//         req.log.error("❌ Fetch Messages Error:", error);
//         return reply.status(500).send({ error: "Internal server error" });
//       }
//     },
//   );

//   // --------------------------------------------------------
//   // POST /sessions/initiate : Start or resume a chat with a partner
//   // --------------------------------------------------------
//   fastify.post(
//     "/sessions/initiate",
//     { preHandler: [verifyAuth] },
//     async (req: AuthenticatedRequest, reply) => {
//       try {
//         const userId = String(req.userId!);
//         let { partnerId } = InitiateChatSchema.parse(req.body);

//         // 1. Allow resolving 'admin' keyword seamlessly
//         if (partnerId === "admin") {
//           const adminUser = await db
//             .selectFrom("users")
//             .select(["id", "name", "image", "role"])
//             .where("role", "in", ["ADMINISTRATOR", "SUPPORT"])
//             .executeTakeFirst();

//           if (!adminUser) {
//             return reply.status(404).send({ error: "Admin not found" });
//           }
//           partnerId = String(adminUser.id);
//         }

//         if (userId === partnerId) {
//           return reply
//             .status(400)
//             .send({ error: "Cannot initiate chat with yourself" });
//         }

//         // 2. Verify partner exists and fetch their profile details for the UI
//         const partnerUser = await db
//           .selectFrom("users")
//           .select(["id", "name", "image", "role"])
//           .where("id", "=", partnerId)
//           .executeTakeFirst();

//         if (!partnerUser) {
//           return reply.status(404).send({ error: "Пользователь не найден" });
//         }

//         // 3. Sort IDs to enforce consistent user1_id and user2_id ordering in DB
//         const [user1_id, user2_id] = [userId, partnerId].sort((a, b) =>
//           a.localeCompare(b),
//         );

//         // 4. Check if session already exists
//         let session = await db
//           .selectFrom("chat_sessions")
//           .selectAll()
//           .where("user1_id", "=", user1_id)
//           .where("user2_id", "=", user2_id)
//           .executeTakeFirst();

//         // 5. Insert if new, or update timestamp to bump to top of inbox if existing
//         if (!session) {
//           session = await db
//             .insertInto("chat_sessions")
//             .values({
//               user1_id,
//               user2_id,
//               status: "OPEN",
//             })
//             .returningAll()
//             .executeTakeFirstOrThrow();
//         } else {
//           session = await db
//             .updateTable("chat_sessions")
//             .set({
//               status: "OPEN",
//               updated_at: sql`now()`,
//             })
//             .where("id", "=", session.id)
//             .returningAll()
//             .executeTakeFirstOrThrow();
//         }

//         // 6. Fetch last message & unread count so existing chats keep their inbox preview
//         const [lastMsgRow, unreadRow] = await Promise.all([
//           db
//             .selectFrom("chat_messages")
//             .select(["text", "image_url", "created_at"])
//             .where("chat_session_id", "=", session.id)
//             .orderBy("created_at", "desc")
//             .limit(1)
//             .executeTakeFirst(),
//           db
//             .selectFrom("chat_messages")
//             .select((eb) => eb.fn.count("id").as("count"))
//             .where("chat_session_id", "=", session.id)
//             .where("sender_id", "=", partnerId)
//             .where("is_read", "=", false)
//             .executeTakeFirst(),
//         ]);

//         const isAdmin =
//           partnerUser.role === "ADMINISTRATOR" ||
//           partnerUser.role === "SUPPORT";

//         const lastMessagePreview = lastMsgRow
//           ? lastMsgRow.text || (lastMsgRow.image_url ? "📷 Фото" : null)
//           : null;

//         // 7. Return enriched payload matching Flutter's ChatSessionModel.fromJson
//         return reply.status(200).send({
//           id: session.id,
//           user1_id: session.user1_id,
//           user2_id: session.user2_id,
//           status: session.status,
//           partnerId: partnerId,
//           partnerName:
//             partnerUser.name || (isAdmin ? "Служба поддержки" : "Клиент"),
//           partnerAvatar: partnerUser.image || null,
//           lastMessage: lastMessagePreview,
//           updatedAt:
//             session.updated_at instanceof Date
//               ? session.updated_at.toISOString()
//               : String(session.updated_at),
//           unreadCount: Number(unreadRow?.count || 0),
//           isOnline: false,
//           isTyping: false,
//           lastSeen: null,
//           isAdmin: isAdmin,
//         });
//       } catch (error: any) {
//         if (error instanceof z.ZodError || error.name === "ZodError") {
//           return reply
//             .status(400)
//             .send({ error: "Validation Error", details: error.message });
//         }
//         req.log.error(error, "❌ Initiate Chat Error");
//         return reply.status(500).send({ error: "Internal server error" });
//       }
//     },
//   );
//   // --------------------------------------------------------
//   // POST /messages : Send a chat message, trigger FCM & Auto-Reply
//   // --------------------------------------------------------

//   fastify.post(
//     "/messages",
//     { preHandler: [verifyAuth] },
//     async (req: AuthenticatedRequest, reply) => {
//       try {
//         const senderId = String(req.userId!);

//         // 1. Validate payload (supports both 'text' and 'content' keys)
//         const parsedBody = SendMessageSchema.parse(req.body);
//         const sessionId = parsedBody.sessionId;
//         const messageText = (
//           parsedBody.text ||
//           parsedBody.content ||
//           ""
//         ).trim();
//         const imageUrl = parsedBody.imageUrl || null;
//         const requestPartnerId = parsedBody.partnerId;

//         let actualSessionId = sessionId;
//         let recipientId = requestPartnerId;
//         let isToAdmin = false;
//         let isNewAdminSession = false;

//         // ==========================================================
//         // 2. INTERCEPT 'new_admin' SESSION CREATION
//         // ==========================================================
//         if (sessionId === "new_admin" || recipientId === "admin") {
//           isToAdmin = true;

//           // Find an active administrator or support agent
//           const adminUser = await db
//             .selectFrom("users")
//             .select("id")
//             .where("role", "in", ["ADMINISTRATOR", "SUPPORT"])
//             .executeTakeFirst();

//           if (!adminUser) {
//             return reply
//               .status(500)
//               .send({ error: "Нет доступных администраторов" });
//           }

//           recipientId = adminUser.id;

//           const [user1_id, user2_id] = [senderId, recipientId].sort((a, b) =>
//             a.localeCompare(b),
//           );

//           // Check if a session between this customer and admin already exists
//           let session = await db
//             .selectFrom("chat_sessions")
//             .select("id")
//             .where("user1_id", "=", user1_id)
//             .where("user2_id", "=", user2_id)
//             .executeTakeFirst();

//           if (!session) {
//             isNewAdminSession = true;
//             session = await db
//               .insertInto("chat_sessions")
//               .values({ user1_id, user2_id, status: "OPEN" })
//               .returning("id")
//               .executeTakeFirstOrThrow();
//           }

//           actualSessionId = session.id;
//         } else {
//           // Standard session lookup
//           const session = await db
//             .selectFrom("chat_sessions")
//             .select(["user1_id", "user2_id"])
//             .where("id", "=", actualSessionId)
//             .executeTakeFirst();

//           if (!session) {
//             return reply.status(404).send({ error: "Chat session not found" });
//           }

//           recipientId =
//             session.user1_id === senderId ? session.user2_id : session.user1_id;

//           // Check if recipient is an admin
//           const partnerUser = await db
//             .selectFrom("users")
//             .select("role")
//             .where("id", "=", recipientId)
//             .executeTakeFirst();

//           isToAdmin =
//             partnerUser?.role === "ADMINISTRATOR" ||
//             partnerUser?.role === "SUPPORT";
//         }

//         // ==========================================================
//         // 3. SAVE THE MESSAGE & UPDATE SESSION TIMESTAMP
//         // ==========================================================
//         const newMessage = await db
//           .insertInto("chat_messages")
//           .values({
//             chat_session_id: actualSessionId,
//             sender_id: senderId,
//             text: messageText || null,
//             image_url: imageUrl,
//             is_read: false,
//           })
//           .returningAll()
//           .executeTakeFirstOrThrow();

//         await db
//           .updateTable("chat_sessions")
//           .set({ status: "OPEN", updated_at: sql`now()` })
//           .where("id", "=", actualSessionId)
//           .execute();

//         // ==========================================================
//         // 4. EMIT REAL-TIME SOCKET EVENT (Matches socket.ts rooms)
//         // ==========================================================
//         const targetRoom = isToAdmin ? "admin_room" : `user_${recipientId}`;
//         const senderRoom = `user_${senderId}`;

//         req.server.io
//           .to(targetRoom)
//           .to(senderRoom)
//           .emit("receive_message", newMessage);

//         // ==========================================================
//         // 5. DISPATCH FCM PUSH NOTIFICATION
//         // ==========================================================
//         const sender = await db
//           .selectFrom("users")
//           .select("name")
//           .where("id", "=", senderId)
//           .executeTakeFirst();

//         notifyUser({
//           userId: recipientId!,
//           title: `Новое сообщение от ${sender?.name || "Пользователя"}`,
//           body: messageText || "📷 Фото",
//           type: "CHAT_FCM",
//           data: {
//             sessionId: actualSessionId,
//             partnerId: senderId,
//             url: `/chat/${actualSessionId}/${senderId}`,
//           },
//           saveToDb: false,
//         }).catch((err) => req.log.error(err, "FCM Dispatch Error"));

//         // ==========================================================
//         // 6. TRIGGER AUTOMATED WELCOME REPLY (Only on first support message)
//         // ==========================================================
//         if (isNewAdminSession && recipientId) {
//           setTimeout(async () => {
//             try {
//               const autoReply = await db
//                 .insertInto("chat_messages")
//                 .values({
//                   chat_session_id: actualSessionId,
//                   sender_id: recipientId!,
//                   text: "Здравствуйте! Чем мы можем вам помочь? Оператор ответит вам в ближайшее время.",
//                   is_read: false,
//                 })
//                 .returningAll()
//                 .executeTakeFirstOrThrow();

//               await db
//                 .updateTable("chat_sessions")
//                 .set({ updated_at: sql`now()` })
//                 .where("id", "=", actualSessionId)
//                 .execute();

//               // Emit to the customer's personal room and admin_room
//               req.server.io
//                 .to(`user_${senderId}`)
//                 .to("admin_room")
//                 .emit("receive_message", autoReply);
//             } catch (err) {
//               req.log.error(err, "Failed to send auto-reply");
//             }
//           }, 1500);
//         }

//         // Return both sessionId and message for Flutter's optimistic UI
//         return reply.status(201).send({
//           sessionId: actualSessionId,
//           message: newMessage,
//         });
//       } catch (error: any) {
//         if (error.name === "ZodError") {
//           return reply
//             .status(400)
//             .send({ error: "Validation Error", details: error.message });
//         }
//         req.log.error("❌ Send Message Error:", error);
//         return reply.status(500).send({ error: "Failed to send message" });
//       }
//     },
//   );

//   // --------------------------------------------------------
//   // GET /upload/presigned-url : Get direct upload URL for chat images
//   // --------------------------------------------------------
//   fastify.get(
//     "/upload/presigned-url",
//     { preHandler: [verifyAuth] },
//     async (req: AuthenticatedRequest, reply) => {
//       try {
//         const userId = String(req.userId!);
//         const role = String(
//           (req as any).userRole || (req as any).user?.role || "CUSTOMER",
//         );

//         const { fileName, sessionId } = PresignedUrlQuerySchema.parse(
//           req.query,
//         );

//         const result = await generatePresignedUrl(
//           userId,
//           fileName,
//           "chats",
//           role,
//           sessionId,
//         );

//         return reply.status(200).send(result);
//       } catch (error: any) {
//         if (error instanceof z.ZodError) {
//           return reply
//             .status(400)
//             .send({ error: "Validation Error", details: error.message });
//         }

//         if (
//           error.message.includes("Unsupported file type") ||
//           error.message.includes("Invalid upload folder")
//         ) {
//           return reply.status(400).send({ error: error.message });
//         }

//         req.log.error("❌ Generate Presigned URL Error:", error);
//         return reply.status(500).send({ error: "Internal server error" });
//       }
//     },
//   );
// }

import { FastifyInstance } from "fastify";
import { z } from "zod";
import { sql } from "kysely";
import { db } from "../db/index.js";
import { verifyAuth, AuthenticatedRequest } from "../middlewares/auth.js";
import { generatePresignedUrl } from "../libs/minio.js";
import { notifyUser } from "../services/notification.js";
import { redis } from "../libs/redis.js";

// ==========================================
// 1. ZOD VALIDATION SCHEMAS
// ==========================================
const GetMessagesSchema = z.object({
  limit: z.string().optional().default("50"),
  offset: z.string().optional().default("0"),
});

const InitiateChatSchema = z.object({
  partnerId: z.string().min(1, "Partner ID is required"),
});

const PresignedUrlQuerySchema = z.object({
  fileName: z.string().min(1, "File name is required"),
  sessionId: z.string().min(1).optional(),
});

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
// 2. CHAT ROUTES
// ==========================================
export default async function chatRoutes(fastify: FastifyInstance) {
  // --------------------------------------------------------
  // GET /sessions : Fetch Inbox + Default Pinned Administrators
  // --------------------------------------------------------
  fastify.get(
    "/sessions",
    { preHandler: [verifyAuth] },
    async (req: AuthenticatedRequest, reply) => {
      try {
        const userId = String(req.userId!);

        // 1. Fetch existing chat sessions AND all active ADMINISTRATOR users in parallel
        const [sessions, adminUsers, onlineUsersArray] = await Promise.all([
          db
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
              "partner.role as partnerRole",
            ])
            .select(() =>
              sql<boolean>`partner.role IN ('ADMINISTRATOR', 'SUPPORT', 'administrator', 'support')`.as(
                "isAdmin",
              ),
            )
            .select((eb) =>
              eb
                .selectFrom("chat_messages as cm")
                .select(sql<number>`count(*)`.as("count"))
                .whereRef("cm.chat_session_id", "=", "cs.id")
                .where("cm.sender_id", "!=", userId)
                .where("cm.is_read", "=", false)
                .as("unread_count"),
            )
            .select(() =>
              sql<string | null>`(
                SELECT COALESCE(
                  NULLIF(cm2.text, ''),
                  CASE WHEN cm2.image_url IS NOT NULL THEN '📷 Фото' ELSE NULL END
                )
                FROM chat_messages cm2
                WHERE cm2.chat_session_id = cs.id
                ORDER BY cm2.created_at DESC
                LIMIT 1
              )`.as("last_message_text"),
            )
            .orderBy("cs.updated_at", "desc")
            .execute(),

          // Fetch all active ADMINISTRATOR users so customers always see them at the top
          db
            .selectFrom("users")
            .select(["id", "name", "image", "role", "created_at"])
            .where("role", "=", "ADMINISTRATOR")
            .where("auth_status", "=", "ACTIVE")
            .where("id", "!=", userId)
            .orderBy("created_at", "asc")
            .execute(),

          redis.smembers("online_users"),
        ]);

        const onlineUsersSet = new Set(onlineUsersArray);

        // 2. Collect all unique partner IDs (from active sessions + all administrators)
        const existingPartnerIds = new Set<string>();
        const allPartnerIdsToCheckLastSeen: string[] = [];

        for (const s of sessions) {
          const pid = String(s.user1_id === userId ? s.user2_id : s.user1_id);
          existingPartnerIds.add(pid);
          if (!onlineUsersSet.has(pid)) {
            allPartnerIdsToCheckLastSeen.push(pid);
          }
        }

        for (const admin of adminUsers) {
          const adminId = String(admin.id);
          if (
            !existingPartnerIds.has(adminId) &&
            !onlineUsersSet.has(adminId)
          ) {
            allPartnerIdsToCheckLastSeen.push(adminId);
          }
        }

        // 3. Batch-fetch `last_seen:<userId>` from Redis in a single pipeline
        const lastSeenMap = new Map<string, string>();
        if (allPartnerIdsToCheckLastSeen.length > 0) {
          const pipeline = redis.pipeline();
          for (const pid of allPartnerIdsToCheckLastSeen) {
            pipeline.get(`last_seen:${pid}`);
          }
          const lastSeenResults = await pipeline.exec();
          if (lastSeenResults) {
            allPartnerIdsToCheckLastSeen.forEach((pid, idx) => {
              const val = lastSeenResults[idx]?.[1];
              if (val) {
                lastSeenMap.set(pid, String(val));
              }
            });
          }
        }

        // 4. Format existing DB sessions
        const formattedSessions = sessions.map((s) => {
          const partnerId = String(
            s.user1_id === userId ? s.user2_id : s.user1_id,
          );
          const isOnline = onlineUsersSet.has(partnerId);
          const isAdmin = Boolean(s.isAdmin);

          return {
            id: String(s.id),
            partnerId,
            partnerRole: s.partnerRole ? String(s.partnerRole) : null,
            status: s.status,
            updatedAt:
              s.updated_at instanceof Date
                ? s.updated_at.toISOString()
                : String(s.updated_at),
            unreadCount: Number(s.unread_count || 0),
            lastMessage: s.last_message_text ?? null,
            partnerName:
              s.partnerName ||
              (isAdmin ? "Администратор Klinciti" : "Пользователь"),
            partnerAvatar: s.partnerAvatar ?? null,
            isOnline,
            lastSeen: isOnline ? null : (lastSeenMap.get(partnerId) ?? null),
            isAdmin,
          };
        });

        // 5. Inject virtual default entries for any ADMINISTRATOR who doesn't have a session with this user yet
        const virtualAdminSessions = adminUsers
          .filter((admin) => !existingPartnerIds.has(String(admin.id)))
          .map((admin) => {
            const adminId = String(admin.id);
            const isOnline = onlineUsersSet.has(adminId);
            return {
              id: `new_${adminId}`,
              partnerId: adminId,
              partnerRole: "ADMINISTRATOR",
              status: "OPEN",
              updatedAt:
                admin.created_at instanceof Date
                  ? admin.created_at.toISOString()
                  : new Date().toISOString(),
              unreadCount: 0,
              lastMessage: "Напишите администратору по любому вопросу",
              partnerName: admin.name || "Администратор Klinciti",
              partnerAvatar: admin.image ?? null,
              isOnline,
              lastSeen: isOnline ? null : (lastSeenMap.get(adminId) ?? null),
              isAdmin: true,
            };
          });

        // 6. Combine and sort: All Admins at top (active admin chats first, then virtual admins), followed by other chats
        const combined = [...formattedSessions, ...virtualAdminSessions].sort(
          (a, b) => {
            if (a.isAdmin && !b.isAdmin) return -1;
            if (!a.isAdmin && b.isAdmin) return 1;

            // Among admins, put existing sessions with messages above uninitiated virtual sessions
            const aIsVirtual = a.id.startsWith("new_");
            const bIsVirtual = b.id.startsWith("new_");
            if (aIsVirtual && !bIsVirtual) return 1;
            if (!aIsVirtual && bIsVirtual) return -1;

            return (
              new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime()
            );
          },
        );

        return reply.status(200).send(combined);
      } catch (error: any) {
        req.log.error(error, "Fetch Sessions Error");
        return reply.status(500).send({ error: "Internal server error" });
      }
    },
  );

  // --------------------------------------------------------
  // GET /sessions/:sessionId/messages : Fetch paginated chat history
  // Returns NEWEST-FIRST so Flutter's ListView(reverse: true) renders properly
  // --------------------------------------------------------
  fastify.get(
    "/sessions/:sessionId/messages",
    { preHandler: [verifyAuth] },
    async (req: AuthenticatedRequest, reply) => {
      try {
        const userId = String(req.userId!);
        let { sessionId } = req.params as { sessionId: string };

        const query = GetMessagesSchema.parse(req.query);

        // Dynamic session interceptor for 'new_<UUID>' and 'new_admin'
        if (sessionId.startsWith("new_")) {
          const rawPartnerId = sessionId
            .replace(/^new_admin_?/, "")
            .replace(/^new_/, "");
          let targetUserId = rawPartnerId || "admin";

          if (targetUserId === "admin") {
            const adminUser = await db
              .selectFrom("users")
              .select("id")
              .where("role", "in", ["ADMINISTRATOR", "SUPPORT"])
              .where("auth_status", "=", "ACTIVE")
              .executeTakeFirst();

            if (!adminUser) return reply.send([]);
            targetUserId = String(adminUser.id);
          }

          const [user1_id, user2_id] = [userId, targetUserId].sort((a, b) =>
            a.localeCompare(b),
          );

          const existingSession = await db
            .selectFrom("chat_sessions")
            .select("id")
            .where("user1_id", "=", user1_id)
            .where("user2_id", "=", user2_id)
            .executeTakeFirst();

          if (existingSession) {
            sessionId = String(existingSession.id);
          } else {
            return reply.send([]);
          }
        }

        // 1. Verify user belongs to this session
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

        // 2. Fetch paginated messages (NEWEST FIRST to match Flutter's ListView(reverse: true))
        const messages = await db
          .selectFrom("chat_messages")
          .selectAll()
          .where("chat_session_id", "=", sessionId)
          .orderBy("created_at", "desc")
          .limit(Number(query.limit))
          .offset(Number(query.offset))
          .execute();

        return reply.status(200).send(messages);
      } catch (error: any) {
        if (error instanceof z.ZodError) {
          return reply
            .status(400)
            .send({ error: "Validation Error", details: error.message });
        }
        req.log.error(error, "Fetch Messages Error");
        return reply.status(500).send({ error: "Internal server error" });
      }
    },
  );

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

        if (partnerId === "admin") {
          const adminUser = await db
            .selectFrom("users")
            .select(["id", "name", "image", "role"])
            .where("role", "in", ["ADMINISTRATOR", "SUPPORT"])
            .where("auth_status", "=", "ACTIVE")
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

        const partnerUser = await db
          .selectFrom("users")
          .select(["id", "name", "image", "role"])
          .where("id", "=", partnerId)
          .executeTakeFirst();

        if (!partnerUser) {
          return reply.status(404).send({ error: "Пользователь не найден" });
        }

        const [user1_id, user2_id] = [userId, partnerId].sort((a, b) =>
          a.localeCompare(b),
        );

        let session = await db
          .selectFrom("chat_sessions")
          .selectAll()
          .where("user1_id", "=", user1_id)
          .where("user2_id", "=", user2_id)
          .executeTakeFirst();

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

        const [lastMsgRow, unreadRow, isOnlineVal, lastSeenVal] =
          await Promise.all([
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
            redis.sismember("online_users", partnerId),
            redis.get(`last_seen:${partnerId}`),
          ]);

        const isAdmin =
          partnerUser.role === "ADMINISTRATOR" ||
          partnerUser.role === "SUPPORT";

        const lastMessagePreview = lastMsgRow
          ? lastMsgRow.text || (lastMsgRow.image_url ? "📷 Фото" : null)
          : null;

        const isOnline = Boolean(isOnlineVal);

        return reply.status(200).send({
          id: session.id,
          user1_id: session.user1_id,
          user2_id: session.user2_id,
          status: session.status,
          partnerId,
          partnerRole: partnerUser.role,
          partnerName:
            partnerUser.name || (isAdmin ? "Администратор Klinciti" : "Клиент"),
          partnerAvatar: partnerUser.image || null,
          lastMessage: lastMessagePreview,
          updatedAt:
            session.updated_at instanceof Date
              ? session.updated_at.toISOString()
              : String(session.updated_at),
          unreadCount: Number(unreadRow?.count || 0),
          isOnline,
          isTyping: false,
          lastSeen: isOnline ? null : (lastSeenVal ?? null),
          isAdmin,
        });
      } catch (error: any) {
        if (error instanceof z.ZodError || error.name === "ZodError") {
          return reply
            .status(400)
            .send({ error: "Validation Error", details: error.message });
        }
        req.log.error(error, "Initiate Chat Error");
        return reply.status(500).send({ error: "Internal server error" });
      }
    },
  );

  // --------------------------------------------------------
  // POST /messages : Send a chat message, trigger Socket, FCM & Auto-Reply
  // --------------------------------------------------------
  fastify.post(
    "/messages",
    { preHandler: [verifyAuth] },
    async (req: AuthenticatedRequest, reply) => {
      try {
        const senderId = String(req.userId!);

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
        // INTERCEPT 'new_<UUID>' OR 'new_admin' DYNAMIC SESSIONS
        // ==========================================================
        if (sessionId.startsWith("new_") || recipientId === "admin") {
          let resolvedPartnerId =
            requestPartnerId && requestPartnerId !== "admin"
              ? requestPartnerId
              : sessionId.replace(/^new_admin_?/, "").replace(/^new_/, "");

          if (!resolvedPartnerId || resolvedPartnerId === "admin") {
            const adminUser = await db
              .selectFrom("users")
              .select(["id", "role"])
              .where("role", "in", ["ADMINISTRATOR", "SUPPORT"])
              .where("auth_status", "=", "ACTIVE")
              .executeTakeFirst();

            if (!adminUser) {
              return reply
                .status(500)
                .send({ error: "Нет доступных администраторов" });
            }
            resolvedPartnerId = String(adminUser.id);
            isToAdmin = true;
          } else {
            const targetUser = await db
              .selectFrom("users")
              .select(["id", "role"])
              .where("id", "=", resolvedPartnerId)
              .executeTakeFirst();

            if (!targetUser) {
              return reply
                .status(404)
                .send({ error: "Получатель сообщения не найден" });
            }
            isToAdmin =
              targetUser.role === "ADMINISTRATOR" ||
              targetUser.role === "SUPPORT";
          }

          recipientId = resolvedPartnerId;

          const [user1_id, user2_id] = [senderId, recipientId].sort((a, b) =>
            a.localeCompare(b),
          );

          let session = await db
            .selectFrom("chat_sessions")
            .select("id")
            .where("user1_id", "=", user1_id)
            .where("user2_id", "=", user2_id)
            .executeTakeFirst();

          if (!session) {
            isNewAdminSession = isToAdmin;
            session = await db
              .insertInto("chat_sessions")
              .values({ user1_id, user2_id, status: "OPEN" })
              .returning("id")
              .executeTakeFirstOrThrow();
          }

          actualSessionId = String(session.id);
        } else {
          // Existing session lookup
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

          const partnerUser = await db
            .selectFrom("users")
            .select("role")
            .where("id", "=", recipientId)
            .executeTakeFirst();

          isToAdmin =
            partnerUser?.role === "ADMINISTRATOR" ||
            partnerUser?.role === "SUPPORT";
        }

        // Save message and update session timestamp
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

        // Emit to both recipient's personal room, sender's room, and admin_room (if to admin)
        const ioEmitter = req.server.io
          .to(`user_${recipientId}`)
          .to(`user_${senderId}`);

        if (isToAdmin) {
          ioEmitter.to("admin_room");
        }
        ioEmitter.emit("receive_message", newMessage);

        // Dispatch FCM Push Notification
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

        // Automated welcome reply on first message to an administrator
        if (isNewAdminSession && recipientId) {
          setTimeout(async () => {
            try {
              const autoReply = await db
                .insertInto("chat_messages")
                .values({
                  chat_session_id: actualSessionId,
                  sender_id: recipientId!,
                  text: "Здравствуйте! Чем мы можем вам помочь? Администратор ответит вам в ближайшее время.",
                  is_read: false,
                })
                .returningAll()
                .executeTakeFirstOrThrow();

              await db
                .updateTable("chat_sessions")
                .set({ updated_at: sql`now()` })
                .where("id", "=", actualSessionId)
                .execute();

              req.server.io
                .to(`user_${senderId}`)
                .to(`user_${recipientId}`)
                .to("admin_room")
                .emit("receive_message", autoReply);
            } catch (err) {
              req.log.error(err, "Failed to send auto-reply");
            }
          }, 1500);
        }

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
        req.log.error(error, "Send Message Error");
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
          error.message?.includes("Unsupported file type") ||
          error.message?.includes("Invalid upload folder")
        ) {
          return reply.status(400).send({ error: error.message });
        }
        req.log.error(error, "Generate Presigned URL Error");
        return reply.status(500).send({ error: "Internal server error" });
      }
    },
  );
}
