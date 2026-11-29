import { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import { sql } from "kysely";
import { z } from "zod";
import { db } from "../db/index.js";
import { verifyAuth, requireRole } from "../middlewares/auth.js";
import { generatePresignedUrl } from "../libs/minio.js";
import { redis, invalidateKeys } from "../libs/redis.js";
import {
  generateOTP,
  dispatchOTP,
  normalizeIdentifier,
} from "../utils/helper.js";

// ==========================================
// ZOD VALIDATION SCHEMAS
// ==========================================

const UUID_REGEX =
  /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

const UpdateAuthStatusSchema = z.object({
  authStatus: z.enum(["PENDING", "ACTIVE", "BLOCKED", "DELETED"]),
});

const PaginationSchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

const CustomerIdParamSchema = z.object({
  id: z.string().regex(UUID_REGEX, "Неверный формат ID"),
});

const UploadUrlSchema = z.object({
  folder: z.enum(["profileImage", "backgroundImage"]),
  fileName: z.string().trim().min(1, "Имя файла обязательно"),
});

const LegacyPresignedUrlSchema = z.object({
  fileName: z.string().trim().min(1, "Имя файла обязательно"),
  folderName: z.string().trim().min(1, "Имя папки обязательно"),
});

const UpdatePhotoSchema = z.object({
  imageUrl: z.string().trim().url("Некорректный URL изображения"),
  imageType: z.enum(["profileImage", "backgroundImage"]),
});

const UpdateProfileSchema = z.object({
  firstName: z
    .string()
    .trim()
    .min(2, "Имя должно быть не менее 2 символов")
    .optional(),
  lastName: z
    .string()
    .trim()
    .min(2, "Фамилия должна быть не менее 2 символов")
    .optional(),
  middleName: z.string().trim().optional().nullable(),
  city: z.string().trim().min(2, "Укажите город").optional().nullable(),
  address: z
    .string()
    .trim()
    .min(5, "Укажите точный адрес")
    .optional()
    .nullable(),
  description: z.string().trim().optional().nullable(),
  gender: z.enum(["MALE", "FEMALE", "OTHER"]).optional().nullable(),
  dateOfBirth: z.string().datetime().optional().nullable(),

  email: z.string().trim().email("Некорректный email").optional().nullable(),
  mobile: z
    .string()
    .trim()
    .min(10, "Некорректный номер телефона")
    .optional()
    .nullable(),

  avatarUrl: z.string().url("Некорректный URL аватара").optional().nullable(),
  backgroundUrl: z.string().url("Некорректный URL фона").optional().nullable(),
});

async function fetchSafeCustomerProfile(userId: string) {
  const row = await db
    .selectFrom("users as u")
    .leftJoin("customers as c", "u.id", "c.user_id")
    .select([
      "u.id",
      "u.email",
      "u.mobile",
      "u.name",
      "u.image",
      "u.role",
      "u.roles",
      "u.email_verified",
      "u.mobile_verified",
      "u.terms_accepted",
      "u.auth_status",
      "u.oauth_completed",
      "u.auth_provider",
      "u.created_at",
      "u.updated_at",
      "c.id as customer_profile_id",
      "c.first_name",
      "c.middle_name",
      "c.last_name",
      "c.city",
      "c.address",
      "c.description",
      "c.background_image",
      "c.date_of_birth",
      "c.gender",
      "c.default_payment_method",
    ])
    .where("u.id", "=", userId)
    .where("u.deleted_at", "is", null)
    .executeTakeFirst();

  if (!row) return null;

  return {
    ...row,
    activeRole: "CUSTOMER",
  };
}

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
        const profile = await fetchSafeCustomerProfile(userId);

        if (!profile) {
          return reply.status(404).send({ error: "Профиль не найден" });
        }

        return reply.status(200).send(profile);
      } catch (error: unknown) {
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
      } catch (error: unknown) {
        if (error instanceof z.ZodError) {
          return reply.status(400).send({ error: error.issues[0]?.message });
        }
        req.log.error(error, "Generate Upload URL Error");
        const msg = error instanceof Error ? error.message : null;
        return reply.status(400).send({ error: msg || "Ошибка генерации URL" });
      }
    },
  );

  // --------------------------------------------------------
  // 3. PATCH /profile : Update Customer Profile & Trigger Scoped Contact OTPs
  // --------------------------------------------------------
  fastify.patch<{ Body: z.infer<typeof UpdateProfileSchema> }>(
    "/profile",
    { preHandler: [verifyAuth, requireRole(["CUSTOMER"])] },
    async (req: FastifyRequest, reply: FastifyReply) => {
      try {
        const userId = String(req.userId);
        const data = UpdateProfileSchema.parse(req.body);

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
          .where("users.deleted_at", "is", null)
          .executeTakeFirst();

        if (!currentUser) {
          return reply.status(404).send({ error: "Профиль не найден" });
        }

        const responseMeta: Record<string, unknown> = {
          message: "Профиль успешно обновлен",
        };
        const userUpdates: Record<string, unknown> = { updated_at: new Date() };
        const customerUpdates: Record<string, unknown> = {};

        // A. Email change -> verify uniqueness & dispatch user-scoped OTP
        // (Final email update is committed by POST /api/auth/verify-profile-otp)
        if (data.email !== undefined && data.email) {
          const normalizedEmail = normalizeIdentifier(data.email);
          if (normalizedEmail !== currentUser.email) {
            if (currentUser.email_verified !== null && currentUser.email) {
              return reply.status(400).send({
                error:
                  "Изменение подтвержденного Email запрещено. Обратитесь в поддержку.",
              });
            }

            const existingOwner = await db
              .selectFrom("users")
              .select(["id"])
              .where("email", "=", normalizedEmail)
              .where("id", "!=", userId)
              .where("deleted_at", "is", null)
              .executeTakeFirst();

            if (existingOwner) {
              return reply.status(409).send({
                error: "Этот Email уже привязан к другому аккаунту",
              });
            }

            const otp = generateOTP();
            const otpKey = `profile_otp:${userId}:${normalizedEmail}`;
            await Promise.all([
              redis.set(otpKey, otp, "EX", 300),
              redis.del(`otp_attempts:${otpKey}`),
            ]);
            await dispatchOTP(true, normalizedEmail, otp);

            responseMeta.emailOtpSent = true;
            responseMeta.pendingEmail = normalizedEmail;
            responseMeta.message =
              "Профиль обновлен. Код подтверждения отправлен на новый Email.";
          }
        }

        // B. Phone change -> verify uniqueness & dispatch user-scoped OTP
        // (Final mobile update is committed by POST /api/auth/verify-profile-otp)
        if (data.mobile !== undefined && data.mobile) {
          const normalizedMobile = normalizeIdentifier(data.mobile);
          if (normalizedMobile !== currentUser.mobile) {
            if (currentUser.mobile_verified !== null && currentUser.mobile) {
              return reply.status(400).send({
                error:
                  "Изменение подтвержденного номера телефона запрещено. Обратитесь в поддержку.",
              });
            }

            const existingOwner = await db
              .selectFrom("users")
              .select(["id"])
              .where("mobile", "=", normalizedMobile)
              .where("id", "!=", userId)
              .where("deleted_at", "is", null)
              .executeTakeFirst();

            if (existingOwner) {
              return reply.status(409).send({
                error: "Этот номер телефона уже привязан к другому аккаунту",
              });
            }

            const otp = generateOTP();
            const otpKey = `profile_otp:${userId}:${normalizedMobile}`;
            await Promise.all([
              redis.set(otpKey, otp, "EX", 300),
              redis.del(`otp_attempts:${otpKey}`),
            ]);
            await dispatchOTP(false, normalizedMobile, otp);

            responseMeta.phoneOtpSent = true;
            responseMeta.pendingMobile = normalizedMobile;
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

        // D. Image Updates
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

        await db.transaction().execute(async (tx) => {
          if (Object.keys(userUpdates).length > 1) {
            await tx
              .updateTable("users")
              .set(userUpdates)
              .where("id", "=", userId)
              .execute();
          }

          if (Object.keys(customerUpdates).length > 0) {
            await tx
              .insertInto("customers")
              .values({
                user_id: userId,
                ...(customerUpdates as any),
              })
              .onConflict((oc) =>
                oc.column("user_id").doUpdateSet(customerUpdates),
              )
              .execute();
          }
        });

        await invalidateKeys(`user:${userId}`);
        const updatedProfile = await fetchSafeCustomerProfile(userId);

        return reply.status(200).send({
          ...responseMeta,
          user: updatedProfile,
        });
      } catch (error: unknown) {
        if (error instanceof z.ZodError) {
          return reply.status(400).send({ error: error.issues[0]?.message });
        }
        req.log.error(error, "Update Customer Profile Error");
        return reply.status(500).send({ error: "Внутренняя ошибка сервера" });
      }
    },
  );

  // --------------------------------------------------------
  // 4. POST /presigned-url : Legacy Presigned URL for Avatar / Background
  // --------------------------------------------------------
  fastify.post<{ Body: z.infer<typeof LegacyPresignedUrlSchema> }>(
    "/presigned-url",
    { preHandler: [verifyAuth, requireRole(["CUSTOMER"])] },
    async (req, reply) => {
      try {
        const userId = String(req.userId!);
        const { fileName, folderName } = LegacyPresignedUrlSchema.parse(
          req.body,
        );

        const urlData = await generatePresignedUrl(
          userId,
          fileName,
          folderName,
          "CUSTOMER",
        );

        return reply.status(200).send(urlData);
      } catch (error: unknown) {
        if (error instanceof z.ZodError) {
          return reply.status(400).send({ error: error.issues[0]?.message });
        }
        req.log.error(error, "Generate Presigned URL Error");
        return reply.status(500).send({ error: "Failed to generate URL" });
      }
    },
  );

  // --------------------------------------------------------
  // 5. PATCH /photo : Update Avatar or Cover Image
  // --------------------------------------------------------
  fastify.patch<{ Body: z.infer<typeof UpdatePhotoSchema> }>(
    "/photo",
    { preHandler: [verifyAuth, requireRole(["CUSTOMER"])] },
    async (req, reply) => {
      try {
        const userId = String(req.userId!);
        const { imageUrl, imageType } = UpdatePhotoSchema.parse(req.body);

        if (imageType === "profileImage") {
          await db
            .updateTable("users")
            .set({
              image: imageUrl,
              updated_at: new Date().toISOString(),
            })
            .where("id", "=", userId)
            .execute();
        } else {
          await db
            .insertInto("customers")
            .values({
              user_id: userId,
              background_image: imageUrl,
            })
            .onConflict((oc) =>
              oc.column("user_id").doUpdateSet({
                background_image: imageUrl,
              }),
            )
            .execute();
        }

        await invalidateKeys(`user:${userId}`);
        return reply.status(200).send({ success: true, imageUrl });
      } catch (error: unknown) {
        if (error instanceof z.ZodError) {
          return reply.status(400).send({ error: error.issues[0]?.message });
        }
        req.log.error(error, "Update Avatar Error");
        return reply.status(500).send({ error: "Ошибка сохранения аватара" });
      }
    },
  );

  // --------------------------------------------------------
  // ADMIN CONTROL (SUPPORTS DUAL-ROLE CUSTOMERS VIA users.roles)
  // --------------------------------------------------------
  fastify.register(async function (adminRoutes) {
    adminRoutes.addHook("preHandler", verifyAuth);
    adminRoutes.addHook(
      "preHandler",
      requireRole(["ADMINISTRATOR", "SUPPORT"]),
    );

    // 1. GET /admin/list : Paginated Customers List with Redis Presence
    adminRoutes.get("/admin/list", async (req, reply) => {
      try {
        const { page, limit } = PaginationSchema.parse(req.query);
        const offset = (page - 1) * limit;

        const [customers, countResult] = await Promise.all([
          db
            .selectFrom("users as u")
            .leftJoin("customers as cp", "u.id", "cp.user_id")
            .select([
              "u.id",
              "u.name",
              "u.email",
              "u.mobile",
              "u.image",
              "u.roles",
              "u.auth_status",
              "u.created_at",
              "cp.city",
            ])
            .where("u.deleted_at", "is", null)
            .where(sql<boolean>`'CUSTOMER' = ANY(u.roles)`)
            .orderBy("u.created_at", "desc")
            .limit(limit)
            .offset(offset)
            .execute(),

          db
            .selectFrom("users")
            .select((eb) => eb.fn.count("id").as("total"))
            .where("deleted_at", "is", null)
            .where(sql<boolean>`'CUSTOMER' = ANY(roles)`)
            .executeTakeFirst(),
        ]);

        if (customers.length === 0) {
          return reply.send({
            data: [],
            meta: {
              total: Number(countResult?.total || 0),
              page,
              limit,
            },
          });
        }

        const onlineUsersArray = await redis.smembers("online_users");
        const onlineUsersSet = new Set(onlineUsersArray);

        const offlineIds = customers
          .map((c) => c.id)
          .filter((id) => !onlineUsersSet.has(id));

        const lastSeenMap = new Map<string, string>();
        if (offlineIds.length > 0) {
          const pipeline = redis.pipeline();
          for (const id of offlineIds) {
            pipeline.get(`last_seen:${id}`);
          }
          const lastSeenResults = await pipeline.exec();
          if (lastSeenResults) {
            offlineIds.forEach((id, idx) => {
              const val = lastSeenResults[idx]?.[1];
              if (val) lastSeenMap.set(id, String(val));
            });
          }
        }

        const enrichedCustomers = customers.map((customer) => {
          const isOnline = onlineUsersSet.has(customer.id);
          return {
            ...customer,
            isOnline,
            lastSeen: isOnline ? null : (lastSeenMap.get(customer.id) ?? null),
          };
        });

        return reply.send({
          data: enrichedCustomers,
          meta: {
            total: Number(countResult?.total || 0),
            page,
            limit,
          },
        });
      } catch (error: unknown) {
        if (error instanceof z.ZodError) {
          return reply.status(400).send({
            error: "Неверные параметры запроса",
            details: error.issues[0]?.message,
          });
        }
        req.log.error(error, "Admin Customer List Error");
        return reply
          .status(500)
          .send({ error: "Ошибка получения списка клиентов" });
      }
    });

    // 2. PATCH /admin/:id/status : Change Customer Auth Status
    adminRoutes.patch<{
      Params: z.infer<typeof CustomerIdParamSchema>;
      Body: z.infer<typeof UpdateAuthStatusSchema>;
    }>("/admin/:id/status", async (req, reply) => {
      try {
        const { id } = CustomerIdParamSchema.parse(req.params);
        const { authStatus } = UpdateAuthStatusSchema.parse(req.body);

        const updated = await db
          .updateTable("users")
          .set({
            auth_status: authStatus,
            updated_at: new Date().toISOString(),
          })
          .where("id", "=", id)
          .where("deleted_at", "is", null)
          .where(sql<boolean>`'CUSTOMER' = ANY(roles)`)
          .returning(["id"])
          .executeTakeFirst();

        if (!updated) {
          return reply.status(404).send({ error: "Клиент не найден" });
        }

        await invalidateKeys([`user:${id}`]);

        return reply.send({ message: "Статус клиента обновлен", authStatus });
      } catch (error: unknown) {
        if (error instanceof z.ZodError) {
          return reply.status(400).send({
            error: "Ошибка валидации",
            details: error.issues[0]?.message,
          });
        }
        req.log.error(error, "Admin Update Customer Status Error");
        return reply.status(500).send({ error: "Ошибка обновления статуса" });
      }
    });

    // 3. GET /admin/:id : Single Customer Details with Live Presence
    adminRoutes.get<{ Params: z.infer<typeof CustomerIdParamSchema> }>(
      "/admin/:id",
      async (req, reply) => {
        try {
          const { id } = CustomerIdParamSchema.parse(req.params);

          const customer = await db
            .selectFrom("users as u")
            .leftJoin("customers as cp", "u.id", "cp.user_id")
            .select([
              "u.id",
              "u.name",
              "u.email",
              "u.mobile",
              "u.image",
              "u.roles",
              "u.auth_status",
              "u.created_at",
              "cp.city",
              "cp.address",
              "cp.description",
              "cp.gender",
              "cp.date_of_birth",
            ])
            .where("u.id", "=", id)
            .where("u.deleted_at", "is", null)
            .where(sql<boolean>`'CUSTOMER' = ANY(u.roles)`)
            .executeTakeFirst();

          if (!customer) {
            return reply.status(404).send({ error: "Клиент не найден" });
          }

          const isOnlineResult = await redis.sismember(
            "online_users",
            customer.id,
          );
          const isOnline = isOnlineResult === 1;
          const lastSeen = isOnline
            ? null
            : await redis.get(`last_seen:${customer.id}`);

          return reply.send({
            ...customer,
            isOnline,
            lastSeen,
          });
        } catch (error: unknown) {
          if (error instanceof z.ZodError) {
            return reply.status(400).send({
              error: error.issues[0]?.message || "Неверные параметры запроса",
              details: error.issues,
            });
          }
          req.log.error(error, "Admin Get Single Customer Error");
          return reply
            .status(500)
            .send({ error: "Ошибка получения данных клиента" });
        }
      },
    );
  });
}
