import { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import { z } from "zod";
import { db } from "../db/index.js";
import { verifyAuth, requireRole } from "../middlewares/auth.js";
import { generatePresignedUrl } from "../libs/minio.js";
import { redis } from "../libs/redis.js";
import { invalidateKeys, fetchCached } from "../libs/redis.js";
import { generateOTP, dispatchOTP } from "../utils/helper.js";

// ==========================================
// ZOD VALIDATION SCHEMAS
// ==========================================

const UpdateAuthStatusSchema = z.object({
  authStatus: z.enum(["PENDING", "ACTIVE", "BLOCKED", "DELETED"]),
});

const PaginationSchema = z.object({
  page: z.string().optional().default("1"),
  limit: z.string().optional().default("20"),
});

const CustomerIdParamSchema = z.object({
  id: z.string(), // UUID or CUID
});

const UploadUrlSchema = z.object({
  folder: z.enum(["profileImage", "backgroundImage"]),
  fileName: z.string().min(1, "Имя файла обязательно"),
});

const UpdateProfileSchema = z.object({
  firstName: z
    .string()
    .min(2, "Имя должно быть не менее 2 символов")
    .optional(),
  lastName: z
    .string()
    .min(2, "Фамилия должна быть не менее 2 символов")
    .optional(),
  middleName: z.string().optional().nullable(),
  city: z.string().min(2, "Укажите город").optional().nullable(),
  address: z.string().min(5, "Укажите точный адрес").optional().nullable(),
  description: z.string().optional().nullable(),
  gender: z.enum(["MALE", "FEMALE", "OTHER"]).optional().nullable(),
  dateOfBirth: z.string().datetime().optional().nullable(),

  email: z.string().email("Некорректный email").optional().nullable(),
  mobile: z
    .string()
    .min(10, "Некорректный номер телефона")
    .optional()
    .nullable(),

  avatarUrl: z.string().url("Некорректный URL аватара").optional().nullable(),
  backgroundUrl: z.string().url("Некорректный URL фона").optional().nullable(),
});

// ==========================================
// ROUTES
// ==========================================

export default async function customerRoutes(fastify: FastifyInstance) {
  // --------------------------------------------------------
  // 1. GET /profile : Fetch Own Customer Profile
  // --------------------------------------------------------
  fastify.get(
    "/profile",
    { preHandler: [verifyAuth, requireRole(["CUSTOMER"])] },
    async (req: FastifyRequest, reply: FastifyReply) => {
      try {
        const userId = String(req.userId);

        const profile = await db
          .selectFrom("users")
          .leftJoin("customers", "users.id", "customers.user_id")
          .selectAll("users")
          .selectAll("customers")
          .where("users.id", "=", userId)
          .executeTakeFirst();

        if (!profile) {
          return reply.status(404).send({ error: "Профиль не найден" });
        }

        // Strip sensitive data before sending to client
        const { password, ...safeProfile } = profile;

        return reply.status(200).send(safeProfile);
      } catch (error: any) {
        req.log.error(error, "Fetch Customer Profile Error");
        return reply.status(500).send({ error: "Внутренняя ошибка сервера" });
      }
    },
  );

  // --------------------------------------------------------
  // 2. POST /profile/upload-url : Generate MinIO Presigned URL
  // --------------------------------------------------------
  fastify.post<{ Body: z.infer<typeof UploadUrlSchema> }>(
    "/profile/upload-url",
    { preHandler: [verifyAuth, requireRole(["CUSTOMER"])] },
    async (req: FastifyRequest, reply: FastifyReply) => {
      try {
        const userId = String(req.userId);
        const { folder, fileName } = UploadUrlSchema.parse(req.body);

        const { presignedUrl, publicUrl, mimeType } =
          await generatePresignedUrl(userId, fileName, folder, "CUSTOMER");

        return reply.status(200).send({
          presignedUrl,
          publicUrl,
          method: "PUT",
          headers: { "Content-Type": mimeType },
        });
      } catch (error: any) {
        if (error instanceof z.ZodError)
          return reply.status(400).send({ error: error.issues[0]?.message });
        req.log.error(error, "Generate Upload URL Error");
        return reply
          .status(400)
          .send({ error: error.message || "Ошибка генерации URL" });
      }
    },
  );

  // --------------------------------------------------------
  // 3. PATCH /profile : Update Customer Profile & Handle OTPs
  // --------------------------------------------------------
  fastify.patch<{ Body: z.infer<typeof UpdateProfileSchema> }>(
    "/profile",
    { preHandler: [verifyAuth, requireRole(["CUSTOMER"])] },
    async (req: FastifyRequest, reply: FastifyReply) => {
      try {
        const userId = String(req.userId);
        const data = UpdateProfileSchema.parse(req.body);

        // Fetch current user state to check verification statuses
        const currentUser = await db
          .selectFrom("users")
          .leftJoin("customers", "users.id", "customers.user_id")
          .select([
            "users.email",
            "users.mobile",
            "users.email_verified",
            "users.mobile_verified",
            "customers.first_name",
            "customers.last_name",
            "customers.middle_name",
          ])
          .where("users.id", "=", userId)
          .executeTakeFirstOrThrow();

        const responseMeta: any = { message: "Профиль успешно обновлен" };
        const userUpdates: any = { updated_at: new Date() };
        const customerUpdates: any = {};

        // A. Handle Email Update & Verification Rules
        if (data.email !== undefined && data.email !== currentUser.email) {
          if (currentUser.email_verified !== null && currentUser.email) {
            return reply.status(400).send({
              error:
                "Изменение подтвержденного Email запрещено. Обратитесь в поддержку.",
            });
          }
          if (data.email) {
            const normalizedEmail = data.email.trim().toLowerCase();
            userUpdates.email = normalizedEmail;

            // Trigger OTP for the new unverified email
            const otp = generateOTP();
            await redis.set(`profile_otp:${normalizedEmail}`, otp, "EX", 300);
            await dispatchOTP(true, normalizedEmail, otp);
            responseMeta.emailOtpSent = true;
            responseMeta.message =
              "Профиль обновлен. Код подтверждения отправлен на новый Email.";
          }
        }

        // B. Handle Phone Update & Verification Rules
        if (data.mobile !== undefined && data.mobile !== currentUser.mobile) {
          if (currentUser.mobile_verified !== null && currentUser.mobile) {
            return reply.status(400).send({
              error:
                "Изменение подтвержденного номера телефона запрещено. Обратитесь в поддержку.",
            });
          }
          if (data.mobile) {
            // Basic normalization to +7/8
            let normalizedPhone = data.mobile.replace(/[\s\-\(\)\+]/g, "");
            if (normalizedPhone.startsWith("8"))
              normalizedPhone = "7" + normalizedPhone.slice(1);
            userUpdates.phone = normalizedPhone;

            // Trigger OTP for the new unverified phone
            const otp = generateOTP();
            await redis.set(`profile_otp:${normalizedPhone}`, otp, "EX", 300);
            await dispatchOTP(false, normalizedPhone, otp);
            responseMeta.phoneOtpSent = true;
            responseMeta.message =
              "Профиль обновлен. Код подтверждения отправлен на новый номер телефона.";
          }
        }

        // C. Full Name Assembly
        if (
          data.firstName !== undefined ||
          data.lastName !== undefined ||
          data.middleName !== undefined
        ) {
          const fName =
            data.firstName !== undefined
              ? data.firstName
              : currentUser.first_name;
          const mName =
            data.middleName !== undefined
              ? data.middleName
              : currentUser.middle_name;
          const lName =
            data.lastName !== undefined ? data.lastName : currentUser.last_name;
          userUpdates.name = [lName, fName, mName].filter(Boolean).join(" ");
        }

        // D. Image Updates (From MinIO)
        if (data.avatarUrl !== undefined) userUpdates.image = data.avatarUrl;
        if (data.backgroundUrl !== undefined)
          customerUpdates.background_image = data.backgroundUrl;

        // E. Customer Specific Fields
        if (data.firstName !== undefined)
          customerUpdates.first_name = data.firstName;
        if (data.lastName !== undefined)
          customerUpdates.last_name = data.lastName;
        if (data.middleName !== undefined)
          customerUpdates.middle_name = data.middleName;
        if (data.city !== undefined) customerUpdates.city = data.city;
        if (data.address !== undefined) customerUpdates.address = data.address;
        if (data.description !== undefined)
          customerUpdates.description = data.description;
        if (data.gender !== undefined) customerUpdates.gender = data.gender;
        if (data.dateOfBirth !== undefined)
          customerUpdates.date_of_birth = data.dateOfBirth
            ? new Date(data.dateOfBirth)
            : null;

        // Execute DB Updates Transactionally
        await db.transaction().execute(async (tx) => {
          if (Object.keys(userUpdates).length > 1) {
            // > 1 because updated_at is always there
            await tx
              .updateTable("users")
              .set(userUpdates)
              .where("id", "=", userId)
              .execute();
          }

          if (Object.keys(customerUpdates).length > 0) {
            await tx
              .updateTable("customers")
              .set(customerUpdates)
              .where("user_id", "=", userId)
              .execute();
          }
        });

        // Return updated profile state
        const updatedProfile = await db
          .selectFrom("users")
          .leftJoin("customers", "users.id", "customers.user_id")
          .selectAll("users")
          .selectAll("customers")
          .where("users.id", "=", userId)
          .executeTakeFirst();

        delete (updatedProfile as any)?.password; // Strip password

        return reply.status(200).send({
          ...responseMeta,
          user: updatedProfile,
        });
      } catch (error: any) {
        if (error instanceof z.ZodError)
          return reply.status(400).send({ error: error.issues[0]?.message });
        req.log.error(error, "Update Customer Profile Error");
        return reply.status(500).send({ error: "Внутренняя ошибка сервера" });
      }
    },
  );

  // --------------------------------------------------------
  // 4. Generate presigned-url for avatar image and background cover image
  // --------------------------------------------------------
  fastify.post<{ Body: { fileName: string; folderName: string } }>(
    "/presigned-url",
    { preHandler: [verifyAuth, requireRole(["CUSTOMER"])] },
    async (req, reply) => {
      try {
        const userId = String(req.userId!);
        const { fileName, folderName } = req.body;

        if (!fileName) {
          return reply.status(400).send({ error: "fileName is required" });
        }

        const urlData = await generatePresignedUrl(
          userId,
          fileName,
          folderName,
          "CUSTOMER",
        );

        return reply.status(200).send(urlData);
      } catch (error: any) {
        req.log.error(error, "Generate Presigned URL Error");
        return reply.status(500).send({ error: "Failed to generate URL" });
      }
    },
  );

  // --------------------------------------------------------
  // 5. Update Images
  // --------------------------------------------------------
  fastify.patch(
    "/photo",
    { preHandler: [verifyAuth, requireRole(["CUSTOMER"])] },
    async (req, reply) => {
      try {
        const userId = String(req.userId!);
        const { imageUrl, imageType } = req.body as {
          imageUrl: string;
          imageType: string;
        };

        if (!imageUrl) {
          return reply.status(400).send({ error: "URL аватара обязателен" });
        }

        if (imageType === "profileImage") {
          await (db as any)
            .updateTable("users")
            .set({
              image: imageUrl,
              updated_at: new Date().toISOString(),
            })
            .where("id", "=", userId)
            .execute();
        } else if (imageType === "backgroundImage") {
          await (db as any)
            .updateTable("customers")
            .set({
              background_image: imageUrl,
            })
            .where("user_id", "=", userId)
            .execute();
        }

        return reply.status(200).send({ success: true, imageUrl });
      } catch (error: any) {
        req.log.error(error, "Update Avatar Error");
        return reply.status(500).send({ error: "Ошибка сохранения аватара" });
      }
    },
  );
  // --------------------------------------------------------
  // ADMIN CONTROL
  // --------------------------------------------------------

  fastify.register(async function (adminRoutes) {
    adminRoutes.addHook("preHandler", verifyAuth);
    adminRoutes.addHook(
      "preHandler",
      requireRole(["ADMINISTRATOR", "SUPPORT"]),
    );

    // --------------------------------------------------------
    // 1. GET: Paginated Customers List
    // --------------------------------------------------------
    adminRoutes.get("/admin/list", async (req, reply) => {
      try {
        const { page, limit } = PaginationSchema.parse(req.query);
        const pageNum = parseInt(page, 10);
        const limitNum = parseInt(limit, 10);

        // ✅ FIX 1: Corrected subtraction syntax
        const offset = (pageNum - 1) * limitNum;

        const [customers, countResult] = await Promise.all([
          (db as any)
            .selectFrom("users as u")
            .leftJoin("customers as cp", "u.id", "cp.user_id")
            .select([
              "u.id",
              "u.name",
              "u.email",
              "u.mobile",
              "u.image",
              "u.auth_status",
              "u.created_at",
              "cp.city",
            ])
            .where("u.role", "=", "CUSTOMER")
            .orderBy("u.created_at", "desc")
            .limit(limitNum)
            .offset(offset)
            .execute(),

          (db as any)
            .selectFrom("users")
            .select((eb: any) => eb.fn.count("id").as("total"))
            .where("role", "=", "CUSTOMER")
            .executeTakeFirst(),
        ]);

        if (!customers || customers.length === 0) {
          return reply.send({
            data: [],
            meta: {
              total: Number(countResult?.total || 0),
              page: pageNum,
              limit: limitNum,
            },
          });
        }

        // ✅ FIX 2: Implement missing Redis real-time presence logic
        const onlineUsersArray = await redis.smembers("online_users");
        const onlineUsersSet = new Set(onlineUsersArray);

        // Fetch last_seen for all offline users using a high-performance Redis Pipeline
        const pipeline = redis.pipeline();
        customers.forEach((customer: any) => {
          if (!onlineUsersSet.has(customer.id)) {
            pipeline.get(`last_seen:${customer.id}`);
          }
        });
        const lastSeenResults = await pipeline.exec(); // Returns array of [error, result]

        let offlineIndex = 0;
        const enrichedCustomers = customers.map((customer: any) => {
          const isOnline = onlineUsersSet.has(customer.id);
          let lastSeen = null;

          // If offline, map the pipeline result back to the user
          if (!isOnline && lastSeenResults) {
            const resultData = lastSeenResults[offlineIndex]?.[1];
            if (resultData) {
              lastSeen = resultData as string;
            }
            offlineIndex++;
          }

          return {
            ...customer,
            isOnline,
            lastSeen,
          };
        });

        return reply.send({
          data: enrichedCustomers,
          meta: {
            total: Number(countResult?.total || 0),
            page: pageNum,
            limit: limitNum,
          },
        });
      } catch (error) {
        req.log.error(error);
        return reply
          .status(500)
          .send({ message: "Ошибка получения списка клиентов" });
      }
    });

    // --------------------------------------------------------
    // 3. PATCH: Change Customer Auth Status
    // --------------------------------------------------------
    adminRoutes.patch<{
      Params: z.infer<typeof CustomerIdParamSchema>;
      Body: z.infer<typeof UpdateAuthStatusSchema>;
    }>("/admin/:id/status", async (req, reply) => {
      try {
        const { id } = CustomerIdParamSchema.parse(req.params);
        const { authStatus } = UpdateAuthStatusSchema.parse(req.body);

        const updated = await (db as any)
          .updateTable("users")
          .set({
            auth_status: authStatus,
            updated_at: new Date().toISOString(),
          })
          .where("id", "=", id)
          .where("role", "=", "CUSTOMER")
          .returning(["id"])
          .executeTakeFirst();

        if (!updated) {
          return reply.status(404).send({ error: "Клиент не найден" });
        }

        // Invalidate caching if applicable
        await invalidateKeys([`user:${id}`]);

        return reply.send({ message: "Статус клиента обновлен", authStatus });
      } catch (error: any) {
        if (error instanceof z.ZodError) {
          return reply.status(400).send({
            error: "Ошибка валидации",
            details: error.issues[0].message,
          });
        }
        req.log.error(error);
        return reply.status(500).send({ message: "Ошибка обновления статуса" });
      }
    });

    // // --------------------------------------------------------
    // // 2. GET: Single Customer Detail
    // // --------------------------------------------------------
    // adminRoutes.get<{ Params: z.infer<typeof CustomerIdParamSchema> }>(
    //   "/admin/:id",
    //   async (req, reply) => {
    //     try {
    //       const { id } = CustomerIdParamSchema.parse(req.params);

    //       const customer = await (db as any)
    //         .selectFrom("users as u")
    //         .leftJoin("customers as cp", "u.id", "cp.user_id")
    //         .select([
    //           "u.id",
    //           "u.name",
    //           "u.email",
    //           "u.mobile",
    //           "u.image",
    //           "u.auth_status",
    //           "u.created_at",
    //           "u.email_verified",
    //           "u.mobile_verified",
    //           "cp.first_name",
    //           "cp.last_name",
    //           "cp.middle_name",
    //           "cp.city",
    //           "cp.address",
    //           "cp.description",
    //           "cp.gender",
    //           "cp.date_of_birth",
    //         ])
    //         .where("u.id", "=", id)
    //         .where("u.role", "=", "CUSTOMER")
    //         .executeTakeFirst();

    //       if (!customer) {
    //         return reply.status(404).send({ error: "Клиент не найден" });
    //       }

    //       return reply.send({ data: customer });
    //     } catch (error) {
    //       req.log.error(error);
    //       return reply
    //         .status(500)
    //         .send({ message: "Ошибка получения данных клиента" });
    //     }
    //   },
    // );

    // --------------------------------------------------------
    // 2. GET: Single Customer Details
    // --------------------------------------------------------
    adminRoutes.get<{ Params: { id: string } }>(
      "/admin/:id",
      async (req, reply) => {
        try {
          // Validate the UUID parameter

          // const { id } = CustomerIdParamSchema.parse(req.params);
          const { id } = z
            .object({
              id: z
                .string()
                .regex(
                  /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/,
                  "Неверный формат ID",
                ),
            })
            .parse(req.params);

          // 1. Fetch Customer from PostgreSQL
          const customer = await (db as any)
            .selectFrom("users as u")
            .leftJoin("customers as cp", "u.id", "cp.user_id")
            .select([
              "u.id",
              "u.name",
              "u.email",
              "u.mobile",
              "u.image",
              "u.auth_status",
              "u.created_at",
              "cp.city",
              "cp.address",
              "cp.description",
              "cp.gender",
              "cp.date_of_birth",
            ])
            .where("u.id", "=", id)
            .where("u.role", "=", "CUSTOMER")
            .executeTakeFirst();

          if (!customer) {
            return reply.status(404).send({ message: "Клиент не найден" });
          }

          // 2. Fetch Real-time Presence from Redis
          // sismember returns 1 if the ID exists in the set, 0 otherwise
          const isOnlineResult = await redis.sismember(
            "online_users",
            customer.id,
          );
          const isOnline = isOnlineResult === 1;

          let lastSeen = null;

          // Only fetch last_seen if the user is currently offline
          if (!isOnline) {
            lastSeen = await redis.get(`last_seen:${customer.id}`);
          }

          // 3. Return Enriched Data directly matching CustomerModel.fromJson
          return reply.send({
            ...customer,
            isOnline,
            lastSeen,
          });
        } catch (error: any) {
          if (error instanceof z.ZodError) {
            return reply.status(400).send({
              message: "Неверные параметры запроса",
              details: error.issues,
            });
          }
          req.log.error(error, "Admin Get Single Customer Error");
          return reply
            .status(500)
            .send({ message: "Ошибка получения данных клиента" });
        }
      },
    );
  });
}
