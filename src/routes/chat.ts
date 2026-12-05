import { FastifyInstance } from "fastify";
import { sql } from "kysely";
import { z } from "zod";
import { db } from "../db/index.js";
import type { AppContext, UserRole } from "../db/types.js";
import { generatePresignedUrl } from "../libs/minio.js";
import { redis } from "../libs/redis.js";
import { getUserAppRoom } from "../libs/socket.js";
import { AuthenticatedRequest, verifyAuth } from "../middlewares/auth.js";
import { normalizeAppContext, notifyUser } from "../services/notification.js";

// ==========================================
// 1. ZOD VALIDATION SCHEMAS & HELPERS
// ==========================================
const UUID_REGEX =
  /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

const STAFF_ROLES = ["ADMINISTRATOR", "SUPER_ADMIN", "SUPPORT"] as const;

const GetMessagesSchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});

const InitiateChatSchema = z.object({
  partnerId: z.string().trim().min(1, "Partner ID is required"),
});

const AdminContactsQuerySchema = z.object({
  search: z.string().trim().max(100).optional(),
  role: z
    .enum(["ALL", "CUSTOMER", "WORKER", "ADMINISTRATOR", "SUPPORT"])
    .default("ALL"),
  limit: z.coerce.number().int().min(1).max(100).default(30),
});

const PresignedUrlQuerySchema = z.object({
  fileName: z.string().trim().min(1, "File name is required").max(255),
  sessionId: z.string().trim().min(1).optional(),
});

const SafeImageUrlSchema = z
  .string()
  .trim()
  .max(2048, "Слишком длинная ссылка на изображение")
  .refine(
    (val) => {
      try {
        const u = new URL(val);
        return u.protocol === "https:" || u.protocol === "http:";
      } catch {
        return false;
      }
    },
    { message: "Неверный формат ссылки на изображение" },
  );

export const SendMessageSchema = z
  .object({
    sessionId: z.string().trim().min(1, "Требуется ID сессии"),
    partnerId: z.string().trim().optional(),
    text: z
      .string()
      .max(4000, "Сообщение не может превышать 4000 символов")
      .optional(),
    content: z
      .string()
      .max(4000, "Сообщение не может превышать 4000 символов")
      .optional(),
    imageUrl: SafeImageUrlSchema.optional().nullable(),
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

function getUserActiveRole(req: AuthenticatedRequest): string {
  return String(req.activeRole ?? req.userRole ?? "CUSTOMER")
    .trim()
    .toUpperCase();
}

function isStaffRole(role: string): boolean {
  const upper = role.trim().toUpperCase();
  return (
    upper === "ADMINISTRATOR" ||
    upper === "SUPER_ADMIN" ||
    upper === "ADMIN" ||
    upper === "SUPPORT"
  );
}

function hasStaffCapability(user: {
  role?: string | null;
  roles?: UserRole[] | null;
}): boolean {
  if (Array.isArray(user.roles) && user.roles.length > 0) {
    return user.roles.some((r) => isStaffRole(r));
  }
  return isStaffRole(String(user.role ?? ""));
}

function isPgUniqueViolation(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    (err as { code?: unknown }).code === "23505"
  );
}

/**
 * Resolves the recipient's target AppContext for dual-role chat pushes:
 * - Staff recipient -> 'ADMINISTRATOR'
 * - Single-role recipient -> their exact role
 * - Dual-role recipient talking to Customer -> 'WORKER'; talking to Worker -> 'CUSTOMER'
 * - Dual-role recipient talking to Staff -> null (deliver to whichever app is active)
 */
function resolveRecipientAppContext(
  recipient: { role?: string | null; roles?: UserRole[] | null },
  senderActiveRole: string,
): AppContext | null {
  if (hasStaffCapability(recipient)) return "ADMINISTRATOR";

  const roles =
    Array.isArray(recipient.roles) && recipient.roles.length > 0
      ? recipient.roles
      : recipient.role
        ? [recipient.role as UserRole]
        : [];

  const hasCustomer = roles.includes("CUSTOMER");
  const hasWorker = roles.includes("WORKER");

  if (hasCustomer && !hasWorker) return "CUSTOMER";
  if (hasWorker && !hasCustomer) return "WORKER";

  if (hasCustomer && hasWorker) {
    if (senderActiveRole === "CUSTOMER") return "WORKER";
    if (senderActiveRole === "WORKER") return "CUSTOMER";
    return null;
  }

  return null;
}

/**
 * O(K) pipelined presence check for only the requested user IDs (avoids O(N) SMEMBERS).
 */
async function getOnlineUsersSet(userIds: string[]): Promise<Set<string>> {
  const uniqueIds = Array.from(new Set(userIds.filter(Boolean)));
  const onlineSet = new Set<string>();
  if (uniqueIds.length === 0) return onlineSet;

  try {
    const pipeline = redis.pipeline();
    for (const id of uniqueIds) {
      pipeline.sismember("online_users", id);
    }
    const results = await pipeline.exec();
    if (results) {
      uniqueIds.forEach((id, idx) => {
        if (!results[idx]?.[0] && results[idx]?.[1] === 1) {
          onlineSet.add(id);
        }
      });
    }
  } catch {
    // Graceful degradation if Redis is transiently unreachable
  }

  return onlineSet;
}

/**
 * Race-safe session finder/creator for canonical sorted `(user1_id, user2_id)` pairs.
 */
async function findOrCreateChatSession(
  userA: string,
  userB: string,
  options: { reopenExisting?: boolean } = {},
) {
  const [user1_id, user2_id] = [userA, userB].sort((a, b) =>
    a.localeCompare(b),
  );

  const existing = await db
    .selectFrom("chat_sessions")
    .selectAll()
    .where("user1_id", "=", user1_id)
    .where("user2_id", "=", user2_id)
    .executeTakeFirst();

  if (existing) {
    if (options.reopenExisting) {
      const reopened = await db
        .updateTable("chat_sessions")
        .set({ status: "OPEN", updated_at: sql`now()` })
        .where("id", "=", existing.id)
        .returningAll()
        .executeTakeFirstOrThrow();
      return { session: reopened, isNew: false };
    }
    return { session: existing, isNew: false };
  }

  try {
    const created = await db
      .insertInto("chat_sessions")
      .values({ user1_id, user2_id, status: "OPEN" })
      .returningAll()
      .executeTakeFirstOrThrow();
    return { session: created, isNew: true };
  } catch (err: unknown) {
    if (isPgUniqueViolation(err)) {
      const raced = await db
        .selectFrom("chat_sessions")
        .selectAll()
        .where("user1_id", "=", user1_id)
        .where("user2_id", "=", user2_id)
        .executeTakeFirstOrThrow();
      return { session: raced, isNew: false };
    }
    throw err;
  }
}

// ==========================================
// 2. CHAT ROUTES
// ==========================================
export default async function chatRoutes(fastify: FastifyInstance) {
  // --------------------------------------------------------
  // GET /sessions : Fetch Inbox + Default Pinned Administrators (Non-Staff)
  // --------------------------------------------------------
  fastify.get(
    "/sessions",
    { preHandler: [verifyAuth] },
    async (req: AuthenticatedRequest, reply) => {
      try {
        const userId = String(req.userId!);
        const requesterIsStaff = isStaffRole(getUserActiveRole(req));

        const [sessions, adminUsers] = await Promise.all([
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
              "partner.roles as partnerRoles",
            ])
            .select(() =>
              sql<boolean>`(partner.roles && ${[...STAFF_ROLES]}::text[] OR partner.role IN ('ADMINISTRATOR', 'SUPER_ADMIN', 'SUPPORT'))`.as(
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

          // Only pin default virtual admin contacts for Customer / Worker apps
          requesterIsStaff
            ? Promise.resolve([])
            : db
                .selectFrom("users")
                .select(["id", "name", "image", "role", "created_at"])
                .where(
                  sql<boolean>`roles && ARRAY['ADMINISTRATOR', 'SUPER_ADMIN']::text[]`,
                )
                .where("auth_status", "=", "ACTIVE")
                .where("deleted_at", "is", null)
                .where("id", "!=", userId)
                .orderBy("created_at", "asc")
                .execute(),
        ]);

        const existingPartnerIds = new Set<string>();
        const allPartnerIds: string[] = [];

        for (const s of sessions) {
          const pid = String(s.user1_id === userId ? s.user2_id : s.user1_id);
          existingPartnerIds.add(pid);
          allPartnerIds.push(pid);
        }

        for (const admin of adminUsers) {
          const adminId = String(admin.id);
          if (!existingPartnerIds.has(adminId)) {
            allPartnerIds.push(adminId);
          }
        }

        const onlineUsersSet = await getOnlineUsersSet(allPartnerIds);
        const offlinePartnerIds = allPartnerIds.filter(
          (pid) => !onlineUsersSet.has(pid),
        );

        const lastSeenMap = new Map<string, string>();
        if (offlinePartnerIds.length > 0) {
          try {
            const pipeline = redis.pipeline();
            for (const pid of offlinePartnerIds) {
              pipeline.get(`last_seen:${pid}`);
            }
            const lastSeenResults = await pipeline.exec();
            if (lastSeenResults) {
              offlinePartnerIds.forEach((pid, idx) => {
                const val = lastSeenResults[idx]?.[1];
                if (val) {
                  lastSeenMap.set(pid, String(val));
                }
              });
            }
          } catch {
            // Optional presence metadata
          }
        }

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
            partnerRoles: s.partnerRoles ?? [],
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

        const virtualAdminSessions = adminUsers
          .filter((admin) => !existingPartnerIds.has(String(admin.id)))
          .map((admin) => {
            const adminId = String(admin.id);
            const isOnline = onlineUsersSet.has(adminId);
            return {
              id: `new_${adminId}`,
              partnerId: adminId,
              partnerRole: "ADMINISTRATOR",
              partnerRoles: ["ADMINISTRATOR"],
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

        const combined = [...formattedSessions, ...virtualAdminSessions].sort(
          (a, b) => {
            if (!requesterIsStaff) {
              if (a.isAdmin && !b.isAdmin) return -1;
              if (!a.isAdmin && b.isAdmin) return 1;
            }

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
      } catch (error: unknown) {
        req.log.error(error, "Fetch Sessions Error");
        return reply.status(500).send({ error: "Internal server error" });
      }
    },
  );

  // --------------------------------------------------------
  // GET /admin/contacts : Search ANY user (supports multi-role filtering)
  // --------------------------------------------------------
  fastify.get(
    "/admin/contacts",
    { preHandler: [verifyAuth] },
    async (req: AuthenticatedRequest, reply) => {
      try {
        const userId = String(req.userId!);
        if (!isStaffRole(getUserActiveRole(req))) {
          return reply.status(403).send({ error: "Forbidden" });
        }

        const { search, role, limit } = AdminContactsQuerySchema.parse(
          req.query,
        );

        let query = db
          .selectFrom("users")
          .select(["id", "name", "mobile", "email", "image", "role", "roles"])
          .where("deleted_at", "is", null)
          .where("id", "!=", userId);

        if (role !== "ALL") {
          if (role === "ADMINISTRATOR") {
            query = query.where(
              sql<boolean>`roles && ARRAY['ADMINISTRATOR', 'SUPER_ADMIN']::text[]`,
            );
          } else {
            query = query.where(sql<boolean>`${role} = ANY(roles)`);
          }
        }

        if (search) {
          const pattern = `%${search}%`;
          query = query.where((eb) =>
            eb.or([
              eb("name", "ilike", pattern),
              eb("mobile", "ilike", pattern),
              eb("email", "ilike", pattern),
            ]),
          );
        }

        const users = await query
          .orderBy("created_at", "desc")
          .limit(limit)
          .execute();

        const onlineSet = await getOnlineUsersSet(
          users.map((u) => String(u.id)),
        );

        return reply.status(200).send(
          users.map((u) => ({
            id: String(u.id),
            name: u.name || "Без имени",
            mobile: u.mobile,
            email: u.email,
            avatar: u.image ?? null,
            role: u.role,
            roles: u.roles ?? [u.role],
            isOnline: onlineSet.has(String(u.id)),
          })),
        );
      } catch (error: unknown) {
        if (error instanceof z.ZodError) {
          return reply.status(400).send({
            error: "Validation Error",
            details: error.issues.map((i) => i.message).join(", "),
          });
        }
        req.log.error(error, "Admin Chat Contacts Error");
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
        const { limit, offset } = GetMessagesSchema.parse(req.query);

        if (sessionId.startsWith("new_")) {
          const rawPartnerId = sessionId
            .replace(/^new_admin_?/, "")
            .replace(/^new_/, "");
          let targetUserId = rawPartnerId || "admin";

          if (targetUserId === "admin") {
            const adminUser = await db
              .selectFrom("users")
              .select("id")
              .where(sql<boolean>`roles && ${[...STAFF_ROLES]}::text[]`)
              .where("auth_status", "=", "ACTIVE")
              .where("deleted_at", "is", null)
              .orderBy("created_at", "asc")
              .executeTakeFirst();

            if (!adminUser) return reply.status(200).send([]);
            targetUserId = String(adminUser.id);
          } else if (!UUID_REGEX.test(targetUserId)) {
            return reply
              .status(400)
              .send({ error: "Некорректный ID собеседника" });
          }

          if (targetUserId === userId) {
            return reply.status(200).send([]);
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
            return reply.status(200).send([]);
          }
        } else if (!UUID_REGEX.test(sessionId)) {
          return reply.status(400).send({ error: "Некорректный ID сессии" });
        }

        const session = await db
          .selectFrom("chat_sessions")
          .select(["id", "user1_id", "user2_id"])
          .where("id", "=", sessionId)
          .executeTakeFirst();

        if (
          !session ||
          (session.user1_id !== userId && session.user2_id !== userId)
        ) {
          return reply.status(403).send({ error: "Access denied" });
        }

        const messages = await db
          .selectFrom("chat_messages")
          .selectAll()
          .where("chat_session_id", "=", sessionId)
          .orderBy("created_at", "desc")
          .limit(limit)
          .offset(offset)
          .execute();

        return reply.status(200).send(messages);
      } catch (error: unknown) {
        if (error instanceof z.ZodError) {
          return reply.status(400).send({
            error: "Validation Error",
            details: error.issues.map((i) => i.message).join(", "),
          });
        }
        req.log.error(error, "Fetch Messages Error");
        return reply.status(500).send({ error: "Internal server error" });
      }
    },
  );

  // --------------------------------------------------------
  // POST /sessions/:sessionId/read : Reliable HTTP mark-as-read
  // --------------------------------------------------------
  fastify.post(
    "/sessions/:sessionId/read",
    { preHandler: [verifyAuth] },
    async (req: AuthenticatedRequest, reply) => {
      try {
        const userId = String(req.userId!);
        const readerAppContext = normalizeAppContext(getUserActiveRole(req));
        const { sessionId } = req.params as { sessionId: string };

        if (sessionId.startsWith("new_")) {
          return reply.status(200).send({ updated: 0 });
        }
        if (!UUID_REGEX.test(sessionId)) {
          return reply.status(400).send({ error: "Некорректный ID сессии" });
        }

        const session = await db
          .selectFrom("chat_sessions")
          .select(["id", "user1_id", "user2_id"])
          .where("id", "=", sessionId)
          .executeTakeFirst();

        if (
          !session ||
          (session.user1_id !== userId && session.user2_id !== userId)
        ) {
          return reply.status(403).send({ error: "Access denied" });
        }

        const partnerId =
          session.user1_id === userId ? session.user2_id : session.user1_id;

        const nowIso = new Date().toISOString();
        const res = await db
          .updateTable("chat_messages")
          .set({ is_read: true, read_at: sql`now()` })
          .where("chat_session_id", "=", sessionId)
          .where("sender_id", "=", partnerId)
          .where("is_read", "=", false)
          .executeTakeFirst();

        const updatedCount = Number(res.numUpdatedRows ?? 0);

        if (updatedCount > 0 && req.server.io) {
          req.server.io
            .to(`user_${partnerId}`)
            .emit("messages_read_by_recipient", {
              chatSessionId: sessionId,
              readerId: userId,
              readAt: nowIso,
            });

          const readerRoom = readerAppContext
            ? getUserAppRoom(userId, readerAppContext)
            : `user_${userId}`;
          req.server.io.to(readerRoom).emit("read_status_synced", {
            chatSessionId: sessionId,
            partnerId,
          });
        }

        return reply.status(200).send({ updated: updatedCount });
      } catch (error: unknown) {
        req.log.error(error, "Mark Messages Read Error");
        return reply.status(500).send({ error: "Internal server error" });
      }
    },
  );

  // --------------------------------------------------------
  // POST /sessions/initiate : Start or resume a chat with any partner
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
            .select(["id"])
            .where(sql<boolean>`roles && ${[...STAFF_ROLES]}::text[]`)
            .where("auth_status", "=", "ACTIVE")
            .where("deleted_at", "is", null)
            .orderBy("created_at", "asc")
            .executeTakeFirst();

          if (!adminUser) {
            return reply.status(404).send({ error: "Admin not found" });
          }
          partnerId = String(adminUser.id);
        } else if (!UUID_REGEX.test(partnerId)) {
          return reply
            .status(400)
            .send({ error: "Некорректный ID собеседника" });
        }

        if (userId === partnerId) {
          return reply
            .status(400)
            .send({ error: "Cannot initiate chat with yourself" });
        }

        const partnerUser = await db
          .selectFrom("users")
          .select(["id", "name", "image", "role", "roles"])
          .where("id", "=", partnerId)
          .where("deleted_at", "is", null)
          .executeTakeFirst();

        if (!partnerUser) {
          return reply.status(404).send({ error: "Пользователь не найден" });
        }

        const { session } = await findOrCreateChatSession(userId, partnerId, {
          reopenExisting: true,
        });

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
            redis.sismember("online_users", partnerId).catch(() => 0),
            redis.get(`last_seen:${partnerId}`).catch(() => null),
          ]);

        const isAdmin = hasStaffCapability(partnerUser);
        const lastMessagePreview = lastMsgRow
          ? lastMsgRow.text || (lastMsgRow.image_url ? "📷 Фото" : null)
          : null;
        const isOnline = isOnlineVal === 1;

        return reply.status(200).send({
          id: session.id,
          user1_id: session.user1_id,
          user2_id: session.user2_id,
          status: session.status,
          partnerId,
          partnerRole: partnerUser.role,
          partnerRoles: partnerUser.roles ?? [partnerUser.role],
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
      } catch (error: unknown) {
        if (error instanceof z.ZodError) {
          return reply.status(400).send({
            error: "Validation Error",
            details: error.issues.map((i) => i.message).join(", "),
          });
        }
        req.log.error(error, "Initiate Chat Error");
        return reply.status(500).send({ error: "Internal server error" });
      }
    },
  );

  // --------------------------------------------------------
  // POST /messages : Send chat message -> App-Scoped Socket + Deduplicated High-Speed FCM
  // --------------------------------------------------------
  fastify.post(
    "/messages",
    { preHandler: [verifyAuth] },
    async (req: AuthenticatedRequest, reply) => {
      try {
        const senderId = String(req.userId!);
        const senderActiveRole = getUserActiveRole(req);
        const senderAppContext = normalizeAppContext(senderActiveRole);
        const senderIsStaff = isStaffRole(senderActiveRole);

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
        let recipientUser: {
          id: string;
          role: UserRole;
          roles: UserRole[];
        } | null = null;
        let isToAdmin = false;
        let isNewAdminSession = false;

        if (sessionId.startsWith("new_") || recipientId === "admin") {
          let resolvedPartnerId =
            requestPartnerId && requestPartnerId !== "admin"
              ? requestPartnerId
              : sessionId.replace(/^new_admin_?/, "").replace(/^new_/, "");

          if (!resolvedPartnerId || resolvedPartnerId === "admin") {
            const adminUser = await db
              .selectFrom("users")
              .select(["id", "role", "roles"])
              .where(sql<boolean>`roles && ${[...STAFF_ROLES]}::text[]`)
              .where("auth_status", "=", "ACTIVE")
              .where("deleted_at", "is", null)
              .orderBy("created_at", "asc")
              .executeTakeFirst();

            if (!adminUser) {
              return reply
                .status(500)
                .send({ error: "Нет доступных администраторов" });
            }
            resolvedPartnerId = String(adminUser.id);
            recipientUser = adminUser;
            isToAdmin = true;
          } else {
            if (!UUID_REGEX.test(resolvedPartnerId)) {
              return reply
                .status(400)
                .send({ error: "Некорректный ID получателя" });
            }

            const targetUser = await db
              .selectFrom("users")
              .select(["id", "role", "roles"])
              .where("id", "=", resolvedPartnerId)
              .where("deleted_at", "is", null)
              .executeTakeFirst();

            if (!targetUser) {
              return reply
                .status(404)
                .send({ error: "Получатель сообщения не найден" });
            }
            recipientUser = targetUser;
            isToAdmin = hasStaffCapability(targetUser);
          }

          if (resolvedPartnerId === senderId) {
            return reply
              .status(400)
              .send({ error: "Нельзя отправить сообщение самому себе" });
          }

          recipientId = resolvedPartnerId;

          const { session, isNew } = await findOrCreateChatSession(
            senderId,
            recipientId,
          );
          isNewAdminSession = isNew && isToAdmin;
          actualSessionId = String(session.id);
        } else {
          if (!UUID_REGEX.test(actualSessionId)) {
            return reply.status(400).send({ error: "Некорректный ID сессии" });
          }

          const session = await db
            .selectFrom("chat_sessions")
            .select(["user1_id", "user2_id"])
            .where("id", "=", actualSessionId)
            .executeTakeFirst();

          if (!session) {
            return reply.status(404).send({ error: "Chat session not found" });
          }

          if (session.user1_id !== senderId && session.user2_id !== senderId) {
            return reply.status(403).send({ error: "Access denied" });
          }

          recipientId =
            session.user1_id === senderId ? session.user2_id : session.user1_id;

          const partnerUser = await db
            .selectFrom("users")
            .select(["id", "role", "roles"])
            .where("id", "=", recipientId)
            .where("deleted_at", "is", null)
            .executeTakeFirst();

          if (!partnerUser) {
            return reply
              .status(404)
              .send({ error: "Собеседник больше не доступен" });
          }

          recipientUser = partnerUser;
          isToAdmin = hasStaffCapability(partnerUser);
        }

        // Persist message, bump session timestamp, and read sender name concurrently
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

        const [, sender] = await Promise.all([
          db
            .updateTable("chat_sessions")
            .set({ status: "OPEN", updated_at: sql`now()` })
            .where("id", "=", actualSessionId)
            .execute(),
          db
            .selectFrom("users")
            .select("name")
            .where("id", "=", senderId)
            .executeTakeFirst(),
        ]);

        const recipientAppContext = recipientUser
          ? resolveRecipientAppContext(recipientUser, senderActiveRole)
          : null;

        // 1. Instant App-Scoped Socket.io Delivery (prevents cross-app dual-role bleed)
        if (req.server.io && recipientId) {
          const recipientRoom = recipientAppContext
            ? getUserAppRoom(recipientId, recipientAppContext)
            : `user_${recipientId}`;
          const senderRoom = senderAppContext
            ? getUserAppRoom(senderId, senderAppContext)
            : `user_${senderId}`;

          req.server.io
            .to(recipientRoom)
            .to(senderRoom)
            .emit("receive_message", newMessage);
        }

        // 2. Non-Blocking Redis Stream -> High-Priority FCM HTTP v1 (deduplicated via chat_<msgId>)
        const chatNotificationId = `chat_${newMessage.id}`;
        await notifyUser({
          userId: recipientId!,
          appContext: recipientAppContext,
          title: `Новое сообщение от ${sender?.name || "Пользователя"}`,
          body: messageText || "📷 Фото",
          type: "CHAT_FCM",
          urgency: "URGENT",
          ttlSeconds: 86_400,
          collapseKey: `chat_${actualSessionId}`,
          imageUrl,
          dedupeKey: `chat_msg:${newMessage.id}`,
          dedupeTtlSec: 300,
          data: {
            notificationId: chatNotificationId,
            messageId: String(newMessage.id),
            sessionId: actualSessionId,
            partnerId: senderId,
            senderId,
            url: `/chat/${actualSessionId}/${senderId}`,
          },
          saveToDb: false,
        }).catch((err) => fastify.log.error(err, "FCM Chat Dispatch Error"));

        // 3. First-contact auto-reply for brand-new user -> admin chats
        if (isNewAdminSession && !senderIsStaff && recipientId) {
          const autoReplyTimer = setTimeout(async () => {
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

              const senderRoom = senderAppContext
                ? getUserAppRoom(senderId, senderAppContext)
                : `user_${senderId}`;
              const adminRoom = getUserAppRoom(recipientId!, "ADMINISTRATOR");

              fastify.io
                ?.to(senderRoom)
                .to(adminRoom)
                .emit("receive_message", autoReply);
            } catch (err) {
              fastify.log.error(err, "Failed to send auto-reply");
            }
          }, 1500);
          autoReplyTimer.unref();
        }

        return reply.status(201).send({
          sessionId: actualSessionId,
          message: newMessage,
        });
      } catch (error: unknown) {
        if (error instanceof z.ZodError) {
          return reply.status(400).send({
            error: "Validation Error",
            details: error.issues.map((i) => i.message).join(", "),
          });
        }
        req.log.error(error, "Send Message Error");
        return reply.status(500).send({ error: "Failed to send message" });
      }
    },
  );

  // --------------------------------------------------------
  // GET /upload/presigned-url : Direct upload URL (with session ownership check)
  // --------------------------------------------------------
  fastify.get(
    "/upload/presigned-url",
    { preHandler: [verifyAuth] },
    async (req: AuthenticatedRequest, reply) => {
      try {
        const userId = String(req.userId!);
        const role = getUserActiveRole(req);

        const { fileName, sessionId } = PresignedUrlQuerySchema.parse(
          req.query,
        );

        let verifiedSessionId: string | undefined;
        if (sessionId && !sessionId.startsWith("new_")) {
          if (!UUID_REGEX.test(sessionId)) {
            return reply.status(400).send({ error: "Некорректный ID сессии" });
          }

          const session = await db
            .selectFrom("chat_sessions")
            .select(["user1_id", "user2_id"])
            .where("id", "=", sessionId)
            .executeTakeFirst();

          if (
            !session ||
            (session.user1_id !== userId && session.user2_id !== userId)
          ) {
            return reply.status(403).send({ error: "Access denied" });
          }
          verifiedSessionId = sessionId;
        }

        const result = await generatePresignedUrl(
          userId,
          fileName,
          "chats",
          role,
          verifiedSessionId,
        );

        return reply.status(200).send(result);
      } catch (error: unknown) {
        if (error instanceof z.ZodError) {
          return reply.status(400).send({
            error: "Validation Error",
            details: error.issues.map((i) => i.message).join(", "),
          });
        }
        if (
          error instanceof Error &&
          (error.message.includes("Unsupported file type") ||
            error.message.includes("Invalid upload folder"))
        ) {
          return reply.status(400).send({ error: error.message });
        }
        req.log.error(error, "Generate Presigned URL Error");
        return reply.status(500).send({ error: "Internal server error" });
      }
    },
  );
}
