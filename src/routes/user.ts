import { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import { z } from "zod";
import bcrypt from "bcryptjs";
import { db } from "../db/index.js";
import { fetchCached, invalidateKeys } from "../libs/redis.js";
import { verifyAuth, requireRole } from "../middlewares/auth.js";

// ==========================================
// SCHEMAS
// ==========================================
const CreateStaffSchema = z.object({
  email: z.string().email(),
  mobile: z.string().optional(),
  firstName: z.string().min(1, "Имя обязательно"),
  lastName: z.string().optional(),
  middleName: z.string().optional(),
  password: z.string().min(6, "Пароль должен содержать минимум 6 символов"),
  role: z.enum(["ADMINISTRATOR", "SUPPORT"]),
  accessLevel: z.string().default("FULL"),
});

const UpdateStaffSchema = z.object({
  email: z.string().email().optional(),
  mobile: z.string().optional(),
  firstName: z.string().optional(),
  lastName: z.string().optional(),
  middleName: z.string().optional(),
  role: z.enum(["ADMINISTRATOR", "SUPPORT"]).optional(),
  accessLevel: z.string().optional(),
  authStatus: z.enum(["PENDING", "ACTIVE", "BLOCKED", "DELETED"]).optional(),
  password: z.string().min(6).optional(),
});

// ==========================================
// ROUTES
// ==========================================
export default async function userRoutes(fastify: FastifyInstance) {
  // --------------------------------------------------------
  // PUBLIC / GENERAL ROUTES
  // --------------------------------------------------------

  // Publicly accessible support/admin list for chats (from your original code)
  fastify.get("/admins/list", async (request, reply) => {
    try {
      const admins = await fetchCached("users", "admins", async () => {
        return await (db as any)
          .selectFrom("users")
          .select(["id", "name", "image", "role"])
          .where("role", "in", ["ADMINISTRATOR", "SUPPORT"])
          .where("auth_status", "in", ["ACTIVE"])
          .execute();
      });

      return reply.send(admins);
    } catch (error) {
      request.log.error(error);
      return reply.status(500).send({ message: "Failed to fetch admins" });
    }
  });

  // --------------------------------------------------------
  // ADMINISTRATOR ONLY CRUD ROUTES
  // --------------------------------------------------------
  // Apply middleware strictly to these routes
  fastify.register(async function (adminRoutes) {
    adminRoutes.addHook("preHandler", verifyAuth);
    adminRoutes.addHook("preHandler", requireRole(["ADMINISTRATOR"]));

    // 1. GET: List detailed staff for Admin Dashboard
    adminRoutes.get("/staff", async (req, reply) => {
      try {
        const staff = await (db as any)
          .selectFrom("users")
          .leftJoin("admins", "users.id", "admins.user_id")
          .select([
            "users.id",
            "users.email",
            "users.mobile",
            "users.role",
            "users.auth_status",
            "users.created_at",
            "admins.first_name",
            "admins.last_name",
            "admins.middle_name",
            "admins.access_level",
          ])
          .where("users.role", "in", ["ADMINISTRATOR", "SUPPORT"])
          .where("users.auth_status", "!=", "DELETED")
          .orderBy("users.created_at", "desc")
          .execute();

        return reply.send({ data: staff });
      } catch (error) {
        req.log.error(error);
        return reply
          .status(500)
          .send({ message: "Failed to fetch staff list" });
      }
    });

    //  GET: Single Staff Detail
    adminRoutes.get<{ Params: { id: string } }>(
      "/staff/:id",
      async (req, reply) => {
        try {
          const { id } = req.params;

          const staff = await (db as any)
            .selectFrom("users")
            .leftJoin("admins", "users.id", "admins.user_id")
            .select([
              "users.id",
              "users.email",
              "users.mobile",
              "users.role",
              "users.auth_status",
              "users.created_at",
              "admins.first_name",
              "admins.last_name",
              "admins.middle_name",
              "admins.access_level",
            ])
            .where("users.id", "=", id)
            .executeTakeFirst();

          if (!staff) {
            return reply.status(404).send({ error: "Сотрудник не найден" });
          }

          return reply.send({ data: staff });
        } catch (error) {
          req.log.error(error);
          return reply
            .status(500)
            .send({ message: "Failed to fetch staff details" });
        }
      },
    );

    // 2. POST: Create new Staff / Admin
    adminRoutes.post<{ Body: z.infer<typeof CreateStaffSchema> }>(
      "/staff",
      async (req, reply) => {
        try {
          const data = CreateStaffSchema.parse(req.body);

          // Check if user already exists
          const existingUser = await (db as any)
            .selectFrom("users")
            .select("id")
            .where((eb: any) =>
              eb.or([
                eb("email", "=", data.email),
                eb("mobile", "=", data.mobile || ""),
              ]),
            )
            .executeTakeFirst();

          if (existingUser) {
            return reply.status(409).send({
              error: "Пользователь с таким email или телефоном уже существует",
            });
          }

          const hashedPassword = await bcrypt.hash(data.password, 10);
          const fullName =
            `${data.lastName || ""} ${data.firstName} ${data.middleName || ""}`.trim();

          await (db as any).transaction().execute(async (tx: any) => {
            const newUser = await tx
              .insertInto("users")
              .values({
                name: fullName,
                email: data.email,
                mobile: data.mobile || null,
                password: hashedPassword,
                role: data.role,
                auth_status: "ACTIVE",
                terms_accepted: true,
                oauth_completed: false,
              })
              .returning("id")
              .executeTakeFirstOrThrow();

            await tx
              .insertInto("admins")
              .values({
                user_id: newUser.id,
                first_name: data.firstName,
                last_name: data.lastName || null,
                middle_name: data.middleName || null,
                access_level: data.accessLevel,
              })
              .execute();
          });

          // Invalidate the public admins list cache
          await invalidateKeys(["users:admins"]);

          return reply
            .status(201)
            .send({ message: "Сотрудник успешно создан" });
        } catch (error) {
          req.log.error(error);
          return reply.status(500).send({ message: "Error creating staff" });
        }
      },
    );

    // 3. PATCH: Update existing Staff / Admin
    adminRoutes.patch<{
      Params: { id: string };
      Body: z.infer<typeof UpdateStaffSchema>;
    }>("/staff/:id", async (req, reply) => {
      try {
        const { id } = req.params;
        const data = UpdateStaffSchema.parse(req.body);

        await (db as any).transaction().execute(async (tx: any) => {
          // Update users table fields if provided
          const userUpdates: any = {};
          if (data.email) userUpdates.email = data.email;
          if (data.mobile) userUpdates.mobile = data.mobile;
          if (data.role) userUpdates.role = data.role;
          if (data.authStatus) userUpdates.auth_status = data.authStatus;

          if (data.password) {
            userUpdates.password = await bcrypt.hash(data.password, 10);
          }

          // If name components change, reconstruct full name
          if (data.firstName || data.lastName || data.middleName) {
            const currentAdmin = await tx
              .selectFrom("admins")
              .selectAll()
              .where("user_id", "=", id)
              .executeTakeFirst();
            const fName = data.firstName ?? currentAdmin?.first_name ?? "";
            const lName = data.lastName ?? currentAdmin?.last_name ?? "";
            const mName = data.middleName ?? currentAdmin?.middle_name ?? "";
            userUpdates.name = `${lName} ${fName} ${mName}`.trim();
          }

          if (Object.keys(userUpdates).length > 0) {
            userUpdates.updated_at = new Date().toISOString();
            await tx
              .updateTable("users")
              .set(userUpdates)
              .where("id", "=", id)
              .execute();
          }

          // Update admins table fields if provided
          const adminUpdates: any = {};
          if (data.firstName) adminUpdates.first_name = data.firstName;
          if (data.lastName) adminUpdates.last_name = data.lastName;
          if (data.middleName) adminUpdates.middle_name = data.middleName;
          if (data.accessLevel) adminUpdates.access_level = data.accessLevel;

          if (Object.keys(adminUpdates).length > 0) {
            await tx
              .updateTable("admins")
              .set(adminUpdates)
              .where("user_id", "=", id)
              .execute();
          }
        });

        await invalidateKeys(["users:admins"]);
        return reply.send({ message: "Данные сотрудника обновлены" });
      } catch (error) {
        req.log.error(error);
        return reply.status(500).send({ message: "Error updating staff" });
      }
    });

    // 4. DELETE: Soft delete Staff / Admin
    adminRoutes.delete<{ Params: { id: string } }>(
      "/staff/:id",
      async (req, reply) => {
        try {
          const targetId = req.params.id;
          const currentAdminId = String((req as any).userId); // From verifyAuth middleware

          // Safety guard: Admin cannot delete themselves
          if (targetId === currentAdminId) {
            return reply.status(403).send({
              error: "Вы не можете удалить собственную учетную запись",
            });
          }

          // Soft delete by changing status
          await (db as any)
            .updateTable("users")
            .set({
              auth_status: "DELETED",
              deleted_at: new Date().toISOString(),
              updated_at: new Date().toISOString(),
            })
            .where("id", "=", targetId)
            .execute();

          await invalidateKeys(["users:admins"]);
          return reply.send({ message: "Сотрудник успешно удален" });
        } catch (error) {
          req.log.error(error);
          return reply.status(500).send({ message: "Error deleting staff" });
        }
      },
    );
  });
}
