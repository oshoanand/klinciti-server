import { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import { z } from "zod";
import { db } from "../db/index.js";
import { verifyAuth, requireRole } from "../middlewares/auth.js";

import { generatePresignedUrl } from "../libs/minio.js";
import { redis } from "../libs/redis.js";
import { sendOTPtoEmail } from "../mailer/email-sender.js";

// ==========================================
// HELPERS
// ==========================================

const generateOTP = (): string =>
  Math.floor(100000 + Math.random() * 900000).toString();

const dispatchOTP = async (isEmail: boolean, target: string, otp: string) => {
  if (isEmail) {
    await sendOTPtoEmail(target, otp);
  } else {
    // Mobile SMS Mock via Redis (as per previous requirements)
    console.log(`📱 [SMS MOCK] Sent OTP ${otp} to phone ${target}`);
  }
};

// ==========================================
// ZOD VALIDATION SCHEMAS
// ==========================================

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

export default async function adminRoutes(fastify: FastifyInstance) {
  // --------------------------------------------------------
  //  GET /profile : Fetch Own Admin Profile
  // --------------------------------------------------------
  fastify.get(
    "/profile",
    { preHandler: [verifyAuth, requireRole(["ADMINISTRATOR"])] },
    async (req: FastifyRequest, reply: FastifyReply) => {
      try {
        const userId = String(req.userId);

        const profile = await db
          .selectFrom("users")
          .leftJoin("admins", "users.id", "admins.user_id")
          .selectAll("users")
          .selectAll("admins")
          .where("users.id", "=", userId)
          .executeTakeFirst();

        if (!profile) {
          return reply.status(404).send({ error: "Профиль не найден" });
        }

        // Strip sensitive data before sending to client
        const { password, ...safeProfile } = profile;

        return reply.status(200).send(safeProfile);
      } catch (error: any) {
        req.log.error(error, "Fetch Admin Profile Error");
        return reply.status(500).send({ error: "Внутренняя ошибка сервера" });
      }
    },
  );

  // --------------------------------------------------------
  // POST /profile/upload-url : Generate MinIO Presigned URL
  // --------------------------------------------------------
  fastify.post<{ Body: z.infer<typeof UploadUrlSchema> }>(
    "/profile/upload-url",
    { preHandler: [verifyAuth, requireRole(["ADMINISTRATOR"])] },
    async (req: FastifyRequest, reply: FastifyReply) => {
      try {
        const userId = String(req.userId);
        const { folder, fileName } = UploadUrlSchema.parse(req.body);

        const { presignedUrl, publicUrl, mimeType } =
          await generatePresignedUrl(userId, fileName, folder, "ADMINISTRATOR");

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
  // PATCH /profile : Update Admin Profile & Handle OTPs
  // --------------------------------------------------------
  fastify.patch<{ Body: z.infer<typeof UpdateProfileSchema> }>(
    "/profile",
    { preHandler: [verifyAuth, requireRole(["ADMINISTRATOR"])] },
    async (req: FastifyRequest, reply: FastifyReply) => {
      try {
        const userId = String(req.userId);
        const data = UpdateProfileSchema.parse(req.body);

        // Fetch current user state to check verification statuses
        const currentUser = await db
          .selectFrom("users")
          .leftJoin("admins", "users.id", "admins.user_id")
          .select([
            "users.email",
            "users.mobile",
            "users.email_verified",
            "users.mobile_verified",
            "admins.first_name",
            "admins.last_name",
            "admins.middle_name",
          ])
          .where("users.id", "=", userId)
          .executeTakeFirstOrThrow();

        const responseMeta: any = { message: "Профиль успешно обновлен" };
        const userUpdates: any = { updated_at: new Date() };
        const adminUpdates: any = {};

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
          adminUpdates.background_image = data.backgroundUrl;

        // E. Customer Specific Fields
        if (data.firstName !== undefined)
          adminUpdates.first_name = data.firstName;
        if (data.lastName !== undefined) adminUpdates.last_name = data.lastName;
        if (data.middleName !== undefined)
          adminUpdates.middle_name = data.middleName;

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

          if (Object.keys(adminUpdates).length > 0) {
            await tx
              .updateTable("admins")
              .set(adminUpdates)
              .where("user_id", "=", userId)
              .execute();
          }
        });

        // Return updated profile state
        const updatedProfile = await db
          .selectFrom("users")
          .leftJoin("admins", "users.id", "admins.user_id")
          .selectAll("users")
          .selectAll("admins")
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
        req.log.error(error, "Update Admin Profile Error");
        return reply.status(500).send({ error: "Внутренняя ошибка сервера" });
      }
    },
  );

  // --------------------------------------------------------
  // Generate presigned-url for avatar image and background cover image
  // --------------------------------------------------------
  fastify.post<{ Body: { fileName: string; folderName: string } }>(
    "/presigned-url",
    { preHandler: [verifyAuth, requireRole(["ADMINISTRATOR"])] },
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
          "ADMINISTRATOR",
        );

        return reply.status(200).send(urlData);
      } catch (error: any) {
        req.log.error(error, "Generate Presigned URL Error");
        return reply.status(500).send({ error: "Failed to generate URL" });
      }
    },
  );

  // --------------------------------------------------------
  //  Update Images
  // --------------------------------------------------------
  fastify.patch(
    "/photo",
    { preHandler: [verifyAuth, requireRole(["ADMINISTRATOR"])] },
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
        }

        return reply.status(200).send({ success: true, imageUrl });
      } catch (error: any) {
        req.log.error(error, "Update Avatar Error");
        return reply.status(500).send({ error: "Ошибка сохранения аватара" });
      }
    },
  );
}
