import { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { db } from "../db/index.js";
import { verifyAuth, requireRole } from "../middlewares/auth.js";
import { notifyUser, notifyAdmins } from "../services/notification.js";
import { generatePresignedUrl } from "../libs/minio.js";
import { randomUUID } from "crypto";

// ==========================================
// ZOD VALIDATION SCHEMAS
// ==========================================

const CreateTicketSchema = z.object({
  subject: z.string().min(5, "Тема должна содержать минимум 5 символов"),
  description: z
    .string()
    .min(10, "Опишите проблему подробнее (минимум 10 символов)"),
  type: z
    .enum([
      "BUG_REPORT",
      "FEATURE_REQUEST",
      "BILLING",
      "TECHNICAL_SUPPORT",
      "GENERAL_INQUIRY",
      "OTHER",
    ])
    .default("GENERAL_INQUIRY"),
  priority: z.enum(["LOW", "NORMAL", "HIGH", "URGENT"]).default("NORMAL"),
  attachments: z.array(z.string().url()).optional(),
  contactMobile: z.string().optional(),
  contactEmail: z.string().email().optional(),
});

const AddMessageSchema = z.object({
  text: z.string().min(1, "Сообщение не может быть пустым"),
});

const ReplySchema = z.object({
  text: z.string().min(1, "Сообщение не может быть пустым"),
});

const StatusSchema = z.object({
  status: z.enum([
    "OPEN",
    "IN_PROGRESS",
    "WAITING_ON_CUSTOMER",
    "RESOLVED",
    "CLOSED",
  ]),
});

export default async function supportRoutes(
  fastify: FastifyInstance,
): Promise<void> {
  // --------------------------------------------------------
  // CUSTOMER: GENERATE PRESIGNED URL FOR TICKET PHOTOS
  // --------------------------------------------------------
  fastify.post<{ Body: { fileName: string } }>(
    "/presigned-url",
    { preHandler: [verifyAuth] },
    async (req, reply) => {
      try {
        const userId = String(req.userId!);
        const { fileName } = req.body;

        if (!fileName) {
          return reply.status(400).send({ error: "fileName is required" });
        }

        const tempEntityId = randomUUID();

        const urlData = await generatePresignedUrl(
          userId,
          fileName,
          "support",
          "CUSTOMER",
          tempEntityId,
        );

        return reply.status(200).send(urlData);
      } catch (error: any) {
        req.log.error(error, "Generate Support Presigned URL Error");
        return reply.status(500).send({ error: "Failed to generate URL" });
      }
    },
  );

  // --------------------------------------------------------
  // POST /tickets : Customer creates a new ticket
  // --------------------------------------------------------
  fastify.post(
    "/",
    { preHandler: [verifyAuth] },
    async (req: FastifyRequest, reply: FastifyReply) => {
      try {
        const data = CreateTicketSchema.parse(req.body);
        const userId = String(req.userId);

        const ticket = await db
          .insertInto("support_tickets")
          .values({
            requester_id: userId,
            subject: data.subject,
            description: data.description,
            type: data.type,
            priority: data.priority,
            attachments: data.attachments || [],
            contact_mobile: data.contactMobile || null,
            contact_email: data.contactEmail || null,
            updated_at: new Date().toISOString(),
          })
          .returningAll()
          .executeTakeFirstOrThrow();

        // Notify Admins
        await notifyAdmins({
          title: "Новый запрос в поддержку",
          body: `Тикет #${ticket.ticket_number}: ${ticket.subject}`,
          type: "SYSTEM",
          data: { ticketId: ticket.id },
        });

        return reply
          .status(201)
          .send({ message: "Тикет успешно создан", ticket });
      } catch (error: any) {
        if (error instanceof z.ZodError) {
          return reply.status(400).send({
            error: "Validation Error",
            details: error.issues[0]?.message,
          });
        }
        req.log.error(error, "Create Ticket Error");
        return reply.status(500).send({ error: "Internal server error" });
      }
    },
  );

  // --------------------------------------------------------
  // GET /tickets : Customer views their own tickets
  // --------------------------------------------------------
  fastify.get(
    "/",
    { preHandler: [verifyAuth] },
    async (req: FastifyRequest, reply: FastifyReply) => {
      try {
        const userId = String(req.userId);

        const tickets = await db
          .selectFrom("support_tickets")
          .selectAll()
          .where("requester_id", "=", userId)
          .orderBy("created_at", "desc")
          .execute();

        return reply.status(200).send(tickets); // ✅ Simplified response structure
      } catch (error: any) {
        req.log.error(error, "Fetch Customer Tickets Error");
        return reply.status(500).send({ error: "Internal server error" });
      }
    },
  );

  // --------------------------------------------------------
  // GET /tickets/:id : Customer views specific ticket + chat
  // --------------------------------------------------------
  fastify.get(
    "/:id",
    { preHandler: [verifyAuth] },
    async (req: FastifyRequest, reply: FastifyReply) => {
      try {
        const userId = String(req.userId);
        const ticketId = (req.params as { id: string }).id;

        const ticket = await db
          .selectFrom("support_tickets")
          .selectAll()
          .where("id", "=", ticketId)
          .where("requester_id", "=", userId)
          .executeTakeFirst();

        if (!ticket)
          return reply.status(404).send({ error: "Тикет не найден" });

        const messages = await db
          .selectFrom("support_messages")
          .selectAll()
          .where("ticket_id", "=", ticketId)
          .orderBy("created_at", "asc")
          .execute();

        return reply.status(200).send({ ticket, messages });
      } catch (error: any) {
        req.log.error(error, "Fetch Customer Ticket Detail Error");
        return reply.status(500).send({ error: "Internal server error" });
      }
    },
  );

  // --------------------------------------------------------
  // POST /tickets/:id/messages : Add message to ticket (Customer or Admin)
  // --------------------------------------------------------
  fastify.post(
    "/:id/messages",
    { preHandler: [verifyAuth] },
    async (req: FastifyRequest, reply: FastifyReply) => {
      try {
        const ticketId = (req.params as { id: string }).id;
        const { text } = AddMessageSchema.parse(req.body);
        const userId = String(req.userId);
        const isAdmin = req.userRole === "ADMINISTRATOR";

        await db.transaction().execute(async (tx) => {
          // 1. Insert message
          await tx
            .insertInto("support_messages")
            .values({
              ticket_id: ticketId,
              sender_id: userId,
              text,
              is_from_admin: isAdmin,
            })
            .execute();

          // 2. Update ticket timestamps and status
          const updates: any = { updated_at: new Date().toISOString() };

          if (isAdmin) {
            updates.status = "WAITING_ON_CUSTOMER";
            updates.first_response_at = new Date().toISOString();
          } else {
            updates.status = "OPEN";
          }

          await tx
            .updateTable("support_tickets")
            .set(updates)
            .where("id", "=", ticketId)
            .execute();
        });

        return reply.status(201).send({ message: "Сообщение добавлено" });
      } catch (error: any) {
        if (error instanceof z.ZodError) {
          return reply.status(400).send({
            error: "Validation Error",
            details: error.issues[0]?.message,
          });
        }
        req.log.error(error, "Add Support Message Error");
        return reply.status(500).send({ error: "Internal server error" });
      }
    },
  );

  // --------------------------------------------------------
  // GET /admin/all : List all tickets (Admin Only)
  // --------------------------------------------------------
  fastify.get(
    "/admin/all",
    { preHandler: [verifyAuth, requireRole(["ADMINISTRATOR"])] },
    async (req: FastifyRequest, reply: FastifyReply) => {
      try {
        const tickets = await db
          .selectFrom("support_tickets")
          .selectAll()
          .orderBy("created_at", "desc")
          .execute();

        return reply.status(200).send(tickets); // ✅ Simplified response structure
      } catch (error: any) {
        req.log.error(error, "Fetch Admin Tickets Error");
        return reply.status(500).send({ error: "Internal server error" });
      }
    },
  );

  // --------------------------------------------------------
  // GET /admin/:id : Get ticket details + chat (Admin Only)
  // --------------------------------------------------------
  fastify.get(
    "/admin/:id",
    { preHandler: [verifyAuth, requireRole(["ADMINISTRATOR"])] },
    async (req: FastifyRequest, reply: FastifyReply) => {
      try {
        const ticketId = (req.params as { id: string }).id;

        const ticket = await db
          .selectFrom("support_tickets")
          .selectAll()
          .where("id", "=", ticketId)
          .executeTakeFirst();

        if (!ticket)
          return reply.status(404).send({ error: "Тикет не найден" });

        const messages = await db
          .selectFrom("support_messages")
          .selectAll()
          .where("ticket_id", "=", ticketId)
          .orderBy("created_at", "asc")
          .execute();

        return reply.status(200).send({ ticket, messages });
      } catch (error: any) {
        req.log.error(error, "Fetch Admin Ticket Detail Error");
        return reply.status(500).send({ error: "Internal server error" });
      }
    },
  );

  // --------------------------------------------------------
  // POST /admin/:id/messages : Admin Reply
  // --------------------------------------------------------
  fastify.post(
    "/admin/:id/messages",
    { preHandler: [verifyAuth, requireRole(["ADMINISTRATOR"])] },
    async (req: FastifyRequest, reply: FastifyReply) => {
      try {
        const ticketId = (req.params as { id: string }).id;
        const { text } = ReplySchema.parse(req.body);
        const adminId = String(req.userId);

        const ticket = await db
          .selectFrom("support_tickets")
          .select(["requester_id", "ticket_number", "subject"])
          .where("id", "=", ticketId)
          .executeTakeFirst();

        if (!ticket)
          return reply.status(404).send({ error: "Тикет не найден" });

        await db.transaction().execute(async (tx) => {
          // 1. Insert admin message
          await tx
            .insertInto("support_messages")
            .values({
              ticket_id: ticketId,
              sender_id: adminId,
              text,
              is_from_admin: true,
            })
            .execute();

          // 2. Auto-update ticket status to waiting on customer
          await tx
            .updateTable("support_tickets")
            .set({
              status: "WAITING_ON_CUSTOMER",
              updated_at: new Date().toISOString(),
              first_response_at: new Date().toISOString(),
            })
            .where("id", "=", ticketId)
            .execute();
        });

        // 3. Notify Customer
        if (ticket.requester_id) {
          await notifyUser({
            userId: ticket.requester_id,
            title: `Ответ по тикету #${ticket.ticket_number}`,
            body: `Администратор ответил на ваш тикет: "${ticket.subject}"`,
            type: "INFO",
            data: { url: `/profile/support/${ticketId}` },
          });
        }

        return reply.status(201).send({ message: "Ответ успешно отправлен" });
      } catch (error: any) {
        if (error instanceof z.ZodError) {
          return reply.status(400).send({
            error: "Validation Error",
            details: error.issues[0]?.message,
          });
        }
        req.log.error(error, "Admin Reply Error");
        return reply.status(500).send({ error: "Internal server error" });
      }
    },
  );

  // --------------------------------------------------------
  // PATCH /admin/:id/status : Change Status
  // --------------------------------------------------------
  fastify.patch(
    "/admin/:id/status",
    { preHandler: [verifyAuth, requireRole(["ADMINISTRATOR"])] },
    async (req: FastifyRequest, reply: FastifyReply) => {
      try {
        const ticketId = (req.params as { id: string }).id;
        const { status } = StatusSchema.parse(req.body);

        const ticket = await db
          .updateTable("support_tickets")
          .set({
            status: status as any,
            updated_at: new Date().toISOString(),
            resolved_at:
              status === "RESOLVED" ? new Date().toISOString() : undefined,
            closed_at:
              status === "CLOSED" ? new Date().toISOString() : undefined,
          })
          .where("id", "=", ticketId)
          .returning(["requester_id", "ticket_number"])
          .executeTakeFirst();

        if (!ticket)
          return reply.status(404).send({ error: "Тикет не найден" });

        // Notify Customer of Status Change
        if (ticket.requester_id) {
          await notifyUser({
            userId: ticket.requester_id,
            title: `Статус тикета #${ticket.ticket_number} изменен`,
            body: `Новый статус: ${status}`,
            type: "INFO",
            data: { url: `/support/${ticketId}` },
          });
        }

        return reply.status(200).send({ message: "Статус успешно обновлен" });
      } catch (error: any) {
        if (error instanceof z.ZodError) {
          return reply.status(400).send({
            error: "Validation Error",
            details: error.issues[0]?.message,
          });
        }
        req.log.error(error, "Update Status Error");
        return reply.status(500).send({ error: "Internal server error" });
      }
    },
  );
}
