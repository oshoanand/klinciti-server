import { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import { z } from "zod";
import { sql } from "kysely";
import { db } from "../db/index.js";
import { verifyAuth, requireRole } from "../middlewares/auth.js";
import {
  fetchCached,
  invalidateKeys,
  invalidatePattern,
  redis,
} from "../libs/redis.js";
import { generatePresignedUrl } from "../libs/minio.js";
import { notifyAdmins, notifyUser } from "../services/notification.js";
import { generateOTP, dispatchOTP } from "../utils/helper.js";

// ========================================================
// SCHEMAS
// ========================================================

const Step2ProfessionalSchema = z
  .object({
    legalType: z.enum(["SELF_EMPLOYED", "IP", "OOO"]),
    inn: z
      .string()
      .min(10, "ИНН должен содержать минимум 10 цифр")
      .max(12, "Максимальная длина ИНН 12 цифр"),
    companyName: z.string().optional().nullable(),
    city: z.string().trim().min(1, "Укажите город"),
    address: z.string().trim().min(1, "Укажите адрес проживания"),
    hasVehicle: z.boolean().default(false),
    vehicleModel: z.preprocess(
      (val) => (val === "" || val === null ? undefined : String(val).trim()),
      z.string().optional().nullable(),
    ),
    vehicleNumber: z.preprocess(
      (val) => (val === "" || val === null ? undefined : String(val).trim()),
      z.string().optional().nullable(),
    ),

    experience: z
      .union([z.string(), z.number()])
      .transform((val) => String(val).trim())
      .refine((val) => val.length > 0, "Укажите опыт работы"),

    description: z.preprocess(
      (val) =>
        val === null || val === undefined || String(val).trim() === ""
          ? null
          : String(val).trim(),
      z
        .string()
        .max(1000, "Описание не должно превышать 1000 символов")
        .nullable()
        .optional(),
    ),
    categoryIds: z
      .array(z.string().min(1))
      .min(1, "Выберите хотя бы одну категорию услуг"),
  })
  .superRefine((data, ctx) => {
    if (data.hasVehicle) {
      if (!data.vehicleModel || data.vehicleModel.trim().length === 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["vehicleModel"],
          message: "Укажите марку и модель автомобиля",
        });
      }
      if (!data.vehicleNumber || data.vehicleNumber.trim().length === 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["vehicleNumber"],
          message: "Укажите госномер автомобиля",
        });
      }
    }
  });

const Step3IdentitySchema = z.object({
  dateOfBirth: z
    .string()
    .trim()
    .min(1, "Укажите дату рождения")
    .refine(
      (val) => !Number.isNaN(Date.parse(val)),
      "Некорректный формат даты рождения",
    ),
  passportNumber: z
    .string()
    .trim()
    .min(6, "Введите корректные серию и номер паспорта")
    .max(30, "Слишком длинный номер документа"),
  idDocumentFrontUrl: z
    .string()
    .trim()
    .url("Загрузите фото главной страницы паспорта"),
  idDocumentBackUrl: z.preprocess(
    (val) => (val === "" || val === null ? undefined : String(val).trim()),
    z.string().url("Некорректная ссылка на фото").nullable().optional(),
  ),
  selfieWithIdUrl: z.string().trim().url("Загрузите селфи с паспортом"),
  driversLicenseUrl: z.preprocess(
    (val) => (val === "" || val === null ? undefined : String(val).trim()),
    z.string().url("Некорректная ссылка на фото").nullable().optional(),
  ),
});

const Step4FinancialSchema = z.object({
  taxId: z.preprocess(
    (val) =>
      val === null || val === undefined || String(val).trim() === ""
        ? undefined
        : String(val).trim(),
    z
      .string()
      .regex(/^\d{10}(\d{2})?$/, "ИНН должен содержать 10 или 12 цифр")
      .optional(),
  ),
  payoutDetails: z.preprocess(
    (val) =>
      val === null || val === undefined || String(val).trim() === ""
        ? undefined
        : String(val).trim(),
    z.string().max(500, "Слишком длинное описание реквизитов").optional(),
  ),
  bankName: z.string().min(2, "Укажите название банка").optional().nullable(),
  bankBik: z
    .string()
    .length(9, "БИК должен содержать ровно 9 цифр")
    .optional()
    .nullable(),
  checkingAccount: z
    .string()
    .length(20, "Расчетный счет должен содержать 20 цифр")
    .optional()
    .nullable(),
  correspondentAccount: z
    .string()
    .length(20, "Корреспондентский счет должен содержать 20 цифр")
    .optional()
    .nullable(),
});

const UpdateProfileSchema = z.object({
  firstName: z.string().trim().min(1).optional(),
  middleName: z.preprocess(
    (val) => (val === "" || val === null ? null : String(val).trim()),
    z.string().nullable().optional(),
  ),
  lastName: z.string().trim().min(1).optional(),
  city: z.string().trim().min(1).optional(),
  address: z.string().trim().min(1).optional(),
  hasVehicle: z.boolean().optional(),
  vehicleModel: z.preprocess(
    (val) => (val === "" || val === null ? null : String(val).trim()),
    z.string().nullable().optional(),
  ),
  vehicleNumber: z.preprocess(
    (val) => (val === "" || val === null ? null : String(val).trim()),
    z.string().nullable().optional(),
  ),
  experience: z
    .union([z.string(), z.number()])
    .transform((val) => String(val).trim())
    .optional(),
  description: z.preprocess(
    (val) =>
      val === null || val === undefined || String(val).trim() === ""
        ? null
        : String(val).trim(),
    z
      .string()
      .max(1000, "Описание не должно превышать 1000 символов")
      .nullable()
      .optional(),
  ),
  gender: z.enum(["MALE", "FEMALE"]).nullable().optional(),
  image: z.string().url().nullable().optional(),
  backgroundImage: z.string().url().nullable().optional(),
  categoryIds: z.array(z.string().min(1)).optional(),

  legalType: z.enum(["SELF_EMPLOYED", "IP", "OOO"]).optional(),
  inn: z
    .string()
    .refine((val) => val.length === 10 || val.length === 12, {
      message: "ИНН должен содержать 10 или 12 цифр",
    })
    .optional()
    .nullable(),
  companyName: z.string().optional().nullable(),
  bankName: z.string().optional().nullable(),
  bankBik: z
    .string()
    .length(9, "БИК должен содержать ровно 9 цифр")
    .optional()
    .nullable(),
  checkingAccount: z
    .string()
    .length(20, "Расчетный счет должен содержать 20 цифр")
    .optional()
    .nullable(),
  correspondentAccount: z
    .string()
    .length(20, "Корр. счет должен содержать 20 цифр")
    .optional()
    .nullable(),
});

const JobFilterSchema = z.object({
  status: z.enum(["ACCEPTED", "COMPLETED", "CANCELLED"]).optional(),
});

const WorkerIdParamSchema = z.object({ workerId: z.string().uuid() });

const UpdateAuthStatusSchema = z.object({
  authStatus: z.enum(["PENDING", "ACTIVE", "BLOCKED", "DELETED"]),
});

const UpdateModStatusSchema = z.object({
  moderationStatus: z.enum(["INCOMPLETE", "PENDING", "APPROVED", "REJECTED"]),
  rejectionReason: z.string().optional().nullable(),
});

const AdminWorkerListQuerySchema = z.object({
  page: z.string().regex(/^\d+$/).default("1"),
  limit: z.string().regex(/^\d+$/).default("20"),
  authStatus: z.string().optional(),
  moderationStatus: z.string().optional(),
});

const VerifyProfileContactSchema = z.object({
  type: z.enum(["EMAIL", "MOBILE"]),
  target: z.string().trim().min(1, "Укажите контакт для подтверждения"),
  otp: z.string().trim().min(4, "Введите код подтверждения"),
});

const ResendProfileContactOtpSchema = z.object({
  type: z.enum(["EMAIL", "MOBILE"]),
  target: z.string().trim().min(1, "Укажите контакт"),
});

const WorkerUploadUrlSchema = z.object({
  folder: z.string().trim().min(1, "Укажите папку назначения"),
  fileName: z.string().trim().min(1, "Укажите имя файла"),
  entityId: z.string().trim().optional(),
});

class HttpError extends Error {
  constructor(
    public readonly statusCode: number,
    message: string,
  ) {
    super(message);
  }
}

export default async function workerRoutes(fastify: FastifyInstance) {
  // ========================================================
  // WORKER CONTROL (Routes accessed by Worker)
  // ========================================================

  fastify.register(async function (workerRoutes) {
    workerRoutes.addHook("preHandler", verifyAuth);
    workerRoutes.addHook("preHandler", requireRole(["WORKER"]));

    // --------------------------------------------------------
    // GET /profile : Returns Full Worker Profile
    // --------------------------------------------------------
    workerRoutes.get(
      "/profile",
      async (req: FastifyRequest, reply: FastifyReply) => {
        try {
          const userId = String(req.userId);

          const [user, worker, categories] = await Promise.all([
            db
              .selectFrom("users")
              .select(["id", "email", "mobile", "name", "image", "auth_status"])
              .where("id", "=", userId)
              .executeTakeFirst(),

            db
              .selectFrom("workers")
              .selectAll()
              .where("user_id", "=", userId)
              .executeTakeFirst(),

            db
              .selectFrom("worker_categories")
              .select("category_id")
              .where("worker_id", "=", userId)
              .execute(),
          ]);

          if (!user || !worker) {
            return reply.status(404).send({ error: "Профиль не найден" });
          }

          return reply.status(200).send({
            ...user,
            ...worker,
            categoryIds: categories.map((c) => c.category_id),
          });
        } catch (error: any) {
          req.log.error(error, "Get Worker Profile Error");
          return reply.status(500).send({ error: "Ошибка загрузки профиля" });
        }
      },
    );
    // --------------------------------------------------------
    // PATCH /profile : Updates Worker Profile
    // --------------------------------------------------------
    workerRoutes.patch<{ Body: z.infer<typeof UpdateProfileSchema> }>(
      "/profile",
      async (req: FastifyRequest, reply: FastifyReply) => {
        try {
          const userId = String(req.userId);
          const data = UpdateProfileSchema.parse(req.body);

          await db.transaction().execute(async (tx) => {
            // 1. Update `users` table if name or avatar changed
            const userUpdate: Record<string, any> = {};

            if (data.firstName !== undefined || data.lastName !== undefined) {
              // We need the existing name parts if one is missing from the payload
              const existingWorker = await tx
                .selectFrom("workers")
                .select(["first_name", "last_name", "middle_name"])
                .where("user_id", "=", userId)
                .executeTakeFirst();

              const fName = data.firstName ?? existingWorker?.first_name ?? "";
              const mName =
                data.middleName !== undefined
                  ? data.middleName
                  : (existingWorker?.middle_name ?? "");
              const lName = data.lastName ?? existingWorker?.last_name ?? "";

              userUpdate.name = [fName, mName, lName]
                .filter(Boolean)
                .join(" ")
                .trim();
            }

            if (data.image !== undefined) {
              userUpdate.image = data.image;
            }

            if (Object.keys(userUpdate).length > 0) {
              await tx
                .updateTable("users")
                .set(userUpdate)
                .where("id", "=", userId)
                .execute();
            }

            // 2. Update `workers` table (Identity, Professional, Legal, Financial)
            const workerUpdate: Record<string, any> = {};

            // Identity
            if (data.firstName !== undefined)
              workerUpdate.first_name = data.firstName;
            if (data.middleName !== undefined)
              workerUpdate.middle_name = data.middleName;
            if (data.lastName !== undefined)
              workerUpdate.last_name = data.lastName;
            if (data.gender !== undefined) workerUpdate.gender = data.gender;
            if (data.backgroundImage !== undefined)
              workerUpdate.background_image = data.backgroundImage;

            // Legal & Banking
            if (data.legalType !== undefined)
              workerUpdate.legal_type = data.legalType;
            if (data.inn !== undefined) workerUpdate.inn = data.inn;
            if (data.companyName !== undefined)
              workerUpdate.company_name = data.companyName;
            if (data.bankName !== undefined)
              workerUpdate.bank_name = data.bankName;
            if (data.bankBik !== undefined)
              workerUpdate.bank_bik = data.bankBik;
            if (data.checkingAccount !== undefined)
              workerUpdate.checking_account = data.checkingAccount;
            if (data.correspondentAccount !== undefined)
              workerUpdate.correspondent_account = data.correspondentAccount;

            // Professional & Vehicle
            if (data.city !== undefined) workerUpdate.city = data.city;
            if (data.address !== undefined) workerUpdate.address = data.address;
            if (data.experience !== undefined)
              workerUpdate.experience = data.experience;
            if (data.description !== undefined)
              workerUpdate.description = data.description;

            if (data.hasVehicle !== undefined) {
              workerUpdate.has_vehicle = data.hasVehicle;
              if (!data.hasVehicle) {
                workerUpdate.vehicle_model = null;
                workerUpdate.vehicle_number = null;
              }
            }
            if (data.vehicleModel !== undefined && data.hasVehicle !== false) {
              workerUpdate.vehicle_model = data.vehicleModel;
            }
            if (data.vehicleNumber !== undefined && data.hasVehicle !== false) {
              workerUpdate.vehicle_number =
                data.vehicleNumber?.toUpperCase() ?? null;
            }

            if (Object.keys(workerUpdate).length > 0) {
              await tx
                .updateTable("workers")
                .set(workerUpdate)
                .where("user_id", "=", userId)
                .execute();
            }

            // 3. Update `worker_categories` if provided
            if (data.categoryIds !== undefined) {
              const uniqueCategoryIds = Array.from(new Set(data.categoryIds));
              await tx
                .deleteFrom("worker_categories")
                .where("worker_id", "=", userId)
                .execute();

              if (uniqueCategoryIds.length > 0) {
                await tx
                  .insertInto("worker_categories")
                  .values(
                    uniqueCategoryIds.map((categoryId) => ({
                      worker_id: userId,
                      category_id: categoryId,
                    })),
                  )
                  .execute();
              }
            }
          });

          // Invalidate caching so Admin Dashboard, Maps, and Profile fetch fresh data
          await Promise.all([
            invalidateKeys(`worker:${userId}`),
            invalidatePattern("workers:admin:*"),
          ]);

          return reply
            .status(200)
            .send({ message: "Профиль успешно обновлен" });
        } catch (error: any) {
          if (error instanceof z.ZodError) {
            return reply.status(400).send({
              error: error.issues[0]?.message || "Ошибка валидации данных",
              details: error.issues,
            });
          }
          req.log.error(error, "Update Worker Profile Error");
          return reply.status(500).send({ error: "Ошибка обновления профиля" });
        }
      },
    );

    // --------------------------------------------------------
    // GET /onboarding/status : Single Source of Truth
    // --------------------------------------------------------
    workerRoutes.get(
      "/onboarding/status",
      async (req: FastifyRequest, reply: FastifyReply) => {
        try {
          const userId = String(req.userId);

          const worker = await db
            .selectFrom("workers")
            .select([
              "city",
              "address",
              "experience",
              "description",
              "passport_number",
              "id_document_front_url",
              "selfie_with_id_url",
              "tax_id",
              "payout_details",
              "moderation_status",
              "rejection_reason",
            ])
            .where("user_id", "=", userId)
            .executeTakeFirst();

          if (!worker) {
            return reply.status(200).send({
              currentStep: 2,
              onboardingStep: 2,
              moderationStatus: "INCOMPLETE",
              rejectionReason: null,
            });
          }

          const step2Done = Boolean(
            worker.city &&
            worker.city.trim().length > 0 &&
            worker.address &&
            worker.address.trim().length > 0 &&
            worker.experience &&
            worker.experience.trim().length > 0,
          );

          const step3Done = Boolean(
            worker.passport_number &&
            worker.passport_number.trim().length > 0 &&
            worker.id_document_front_url &&
            worker.id_document_front_url.trim().length > 0 &&
            worker.selfie_with_id_url &&
            worker.selfie_with_id_url.trim().length > 0,
          );

          let currentStep = 2;
          if (step2Done) currentStep = 3;
          if (step2Done && step3Done) currentStep = 4;

          // If Step 2 or Step 3 is not yet filled, always report "INCOMPLETE"
          // even if the DB column default is 'PENDING'
          let moderationStatus: string =
            worker.moderation_status || "INCOMPLETE";
          if (!step2Done || !step3Done) {
            if (
              moderationStatus !== "REJECTED" &&
              moderationStatus !== "APPROVED"
            ) {
              moderationStatus = "INCOMPLETE";
            }
          } else if (
            moderationStatus === "PENDING" ||
            moderationStatus === "APPROVED"
          ) {
            currentStep = 5;
          }

          return reply.status(200).send({
            currentStep,
            onboardingStep: currentStep,
            moderationStatus,
            rejectionReason: worker.rejection_reason ?? null,
          });
        } catch (error: any) {
          req.log.error(error, "Get Onboarding Status Error");
          return reply.status(500).send({ error: "Ошибка получения статуса" });
        }
      },
    );

    // --------------------------------------------------------
    // STEP 2: Legal Type, Professional Profile Info & Categories
    // --------------------------------------------------------
    workerRoutes.post<{ Body: z.infer<typeof Step2ProfessionalSchema> }>(
      "/onboarding/step-2",
      async (req: FastifyRequest, reply: FastifyReply) => {
        try {
          const userId = String(req.userId);
          const data = Step2ProfessionalSchema.parse(req.body);

          const uniqueCategoryIds = Array.from(new Set(data.categoryIds));

          await db.transaction().execute(async (tx) => {
            // 1. Check if worker record already exists
            const existingWorker = await tx
              .selectFrom("workers")
              .select(["user_id", "moderation_status"])
              .where("user_id", "=", userId)
              .executeTakeFirst();

            const workerPayload = {
              // New Legal Fields
              legal_type: data.legalType,
              inn: data.inn,
              company_name:
                data.legalType !== "SELF_EMPLOYED"
                  ? (data.companyName ?? null)
                  : null,

              // Existing Professional Fields
              city: data.city,
              address: data.address ?? null,
              has_vehicle: data.hasVehicle,
              vehicle_model: data.hasVehicle
                ? (data.vehicleModel ?? null)
                : null,
              vehicle_number: data.hasVehicle
                ? (data.vehicleNumber?.toUpperCase() ?? null)
                : null,
              experience: data.experience,
              description: data.description ?? null,
            };

            if (existingWorker) {
              await tx
                .updateTable("workers")
                .set(workerPayload)
                .where("user_id", "=", userId)
                .execute();
            } else {
              await tx
                .insertInto("workers")
                .values({
                  user_id: userId,
                  ...workerPayload,
                })
                .execute();
            }

            // 2. Link Categories securely
            await tx
              .deleteFrom("worker_categories")
              .where("worker_id", "=", userId)
              .execute();

            if (uniqueCategoryIds.length > 0) {
              const categoryInserts = uniqueCategoryIds.map(
                (categoryId: string) => ({
                  worker_id: userId,
                  category_id: categoryId,
                }),
              );
              await tx
                .insertInto("worker_categories")
                .values(categoryInserts)
                .execute();
            }
          });

          // Invalidate caching so Admin sees the updated categories/profile
          await invalidatePattern("workers:admin:*");

          return reply
            .status(200)
            .send({ message: "Шаг 2 успешно сохранен", nextStep: 3 });
        } catch (error: any) {
          if (error instanceof z.ZodError) {
            req.log.warn(
              { issues: error.issues, body: req.body },
              "Step 2 Validation Error",
            );
            return reply.status(400).send({
              error: error.issues[0]?.message || "Ошибка проверки данных",
              details: error.issues,
            });
          }
          req.log.error(error, "Worker Onboarding Step 2 Error");
          return reply.status(500).send({ error: "Внутренняя ошибка сервера" });
        }
      },
    );

    // --------------------------------------------------------
    // STEP 3: KYC / Identity Verification
    // --------------------------------------------------------
    workerRoutes.post<{ Body: z.infer<typeof Step3IdentitySchema> }>(
      "/onboarding/step-3",
      async (req: FastifyRequest, reply: FastifyReply) => {
        try {
          const userId = String(req.userId);
          const data = Step3IdentitySchema.parse(req.body);

          const existingWorker = await db
            .selectFrom("workers")
            .select(["moderation_status"])
            .where("user_id", "=", userId)
            .executeTakeFirst();

          const nextModStatus =
            existingWorker?.moderation_status === "APPROVED"
              ? "APPROVED"
              : "INCOMPLETE";

          await db
            .updateTable("workers")
            .set({
              date_of_birth: new Date(data.dateOfBirth),
              passport_number: data.passportNumber,
              id_document_front_url: data.idDocumentFrontUrl,
              id_document_back_url: data.idDocumentBackUrl ?? null,
              selfie_with_id_url: data.selfieWithIdUrl,
              drivers_license_url: data.driversLicenseUrl ?? null,
              moderation_status: nextModStatus,
            })
            .where("user_id", "=", userId)
            .execute();

          return reply
            .status(200)
            .send({ message: "Шаг 3 успешно сохранен", nextStep: 4 });
        } catch (error: any) {
          if (error instanceof z.ZodError) {
            req.log.warn(
              { issues: error.issues, body: req.body },
              "Step 3 Validation Error",
            );
            return reply.status(400).send({
              error: error.issues[0]?.message || "Ошибка проверки документов",
              details: error.issues,
            });
          }
          req.log.error(error, "Worker Onboarding Step 3 Error");
          return reply.status(500).send({ error: "Внутренняя ошибка сервера" });
        }
      },
    );

    // --------------------------------------------------------
    // STEP 4: Financial Info & Final Submission (or Payout Update)
    // --------------------------------------------------------
    workerRoutes.post<{ Body: z.infer<typeof Step4FinancialSchema> }>(
      "/onboarding/step-4",
      async (req: FastifyRequest, reply: FastifyReply) => {
        try {
          const userId = String(req.userId);
          const data = Step4FinancialSchema.parse(req.body ?? {});

          const existingWorker = await db
            .selectFrom("workers")
            .select(["moderation_status"])
            .where("user_id", "=", userId)
            .executeTakeFirst();

          if (!existingWorker) {
            return reply
              .status(404)
              .send({ error: "Профиль исполнителя не найден" });
          }

          const isAlreadyApproved =
            existingWorker.moderation_status === "APPROVED";

          const updatePayload = {
            bank_name: data.bankName ?? null,
            bank_bik: data.bankBik ?? null,
            checking_account: data.checkingAccount ?? null,
            correspondent_account: data.correspondentAccount ?? null,
          };

          if (isAlreadyApproved) {
            // If already approved, just update the banking fields without changing status
            await db
              .updateTable("workers")
              .set(updatePayload)
              .where("user_id", "=", userId)
              .execute();

            return reply.status(200).send({
              message: "Платежные реквизиты успешно обновлены",
              isApprovedUpdate: true,
              moderationStatus: "APPROVED",
            });
          }

          // If it's the initial onboarding, update fields and change status to PENDING
          await db.transaction().execute(async (tx) => {
            await tx
              .updateTable("workers")
              .set({
                ...updatePayload,
                moderation_status: "PENDING",
                rejection_reason: null, // Clear any previous rejection reasons
              })
              .where("user_id", "=", userId)
              .execute();
          });

          // Invalidate caching so Admin sees the updated status
          await invalidatePattern("workers:admin:*");

          try {
            // You can create a helper 'notifyAdmins' function if not already present
            await notifyAdmins({
              title: "Новый исполнитель ожидает проверки",
              body: "Завершена 4-этапная регистрация. Документы ожидают модерации.",
              type: "SYSTEM",
              data: { workerId: userId },
            });
          } catch (notifErr) {
            req.log.warn(notifErr, "Failed to notify admins on Step 4");
          }

          return reply.status(200).send({
            message:
              "Регистрация завершена. Ваш профиль отправлен на проверку администратору.",
            isApprovedUpdate: false,
            moderationStatus: "PENDING",
          });
        } catch (error: any) {
          if (error instanceof z.ZodError) {
            req.log.warn(
              { issues: error.issues, body: req.body },
              "Step 4 Validation Error",
            );
            return reply.status(400).send({
              error: error.issues[0]?.message || "Ошибка проверки реквизитов",
              details: error.issues,
            });
          }
          req.log.error(error, "Worker Onboarding Step 4 Error");
          return reply.status(500).send({ error: "Внутренняя ошибка сервера" });
        }
      },
    );

    // --------------------------------------------------------
    // POST /profile/verify-contact : Verify New Email or Mobile OTP
    // --------------------------------------------------------
    workerRoutes.post<{ Body: z.infer<typeof VerifyProfileContactSchema> }>(
      "/profile/verify-contact",
      async (req: FastifyRequest, reply: FastifyReply) => {
        try {
          const userId = String(req.userId);
          const { type, target, otp } = VerifyProfileContactSchema.parse(
            req.body,
          );

          let normalizedTarget = target.trim();
          if (type === "EMAIL") {
            normalizedTarget = normalizedTarget.toLowerCase();
          } else {
            normalizedTarget = normalizedTarget.replace(/\D/g, "");
            if (normalizedTarget.length === 10) {
              normalizedTarget = "7" + normalizedTarget;
            } else if (
              normalizedTarget.length === 11 &&
              normalizedTarget.startsWith("8")
            ) {
              normalizedTarget = "7" + normalizedTarget.slice(1);
            }
          }

          // 1. Check Redis for `profile_otp:${normalizedTarget}`
          const redisKey = `profile_otp:${normalizedTarget}`;
          const cachedOtp = await redis.get(redisKey);

          if (!cachedOtp || cachedOtp !== otp) {
            return reply
              .status(400)
              .send({ error: "Неверный или просроченный код подтверждения" });
          }

          // 2. Update user record as verified
          const nowIso = new Date().toISOString();
          const updatePayload =
            type === "EMAIL"
              ? {
                  email: normalizedTarget,
                  email_verified: nowIso,
                  updated_at: new Date(),
                }
              : {
                  mobile: normalizedTarget,
                  mobile_verified: nowIso,
                  updated_at: new Date(),
                };

          await db
            .updateTable("users")
            .set(updatePayload as any)
            .where("id", "=", userId)
            .execute();

          // 3. Delete used OTP key
          await redis.del(redisKey);

          return reply.status(200).send({
            message:
              type === "EMAIL"
                ? "Email успешно подтвержден"
                : "Номер телефона успешно подтвержден",
            type,
            verifiedAt: nowIso,
          });
        } catch (error: any) {
          if (error instanceof z.ZodError) {
            return reply.status(400).send({ error: error.issues[0]?.message });
          }
          req.log.error(error, "Verify Profile Contact Error");
          return reply.status(500).send({ error: "Внутренняя ошибка сервера" });
        }
      },
    );

    // --------------------------------------------------------
    // POST /profile/resend-contact-otp : Resend Contact OTP (50s cooldown)
    // --------------------------------------------------------
    workerRoutes.post<{ Body: z.infer<typeof ResendProfileContactOtpSchema> }>(
      "/profile/resend-contact-otp",
      async (req: FastifyRequest, reply: FastifyReply) => {
        try {
          const { type, target } = ResendProfileContactOtpSchema.parse(
            req.body,
          );

          let normalizedTarget = target.trim();
          if (type === "EMAIL") {
            normalizedTarget = normalizedTarget.toLowerCase();
          } else {
            normalizedTarget = normalizedTarget.replace(/\D/g, "");
            if (normalizedTarget.length === 10) {
              normalizedTarget = "7" + normalizedTarget;
            } else if (
              normalizedTarget.length === 11 &&
              normalizedTarget.startsWith("8")
            ) {
              normalizedTarget = "7" + normalizedTarget.slice(1);
            }
          }

          const cooldownKey = `profile_otp_cooldown:${normalizedTarget}`;
          const remainingTtl = await redis.ttl(cooldownKey);
          if (remainingTtl > 0) {
            return reply.status(429).send({
              error: `Повторная отправка возможна через ${remainingTtl} сек.`,
            });
          }

          const otp = generateOTP();
          await Promise.all([
            redis.set(`profile_otp:${normalizedTarget}`, otp, "EX", 300),
            redis.set(cooldownKey, "1", "EX", 50),
          ]);

          await dispatchOTP(type === "EMAIL", normalizedTarget, otp);

          return reply.status(200).send({
            message: "Новый код подтверждения отправлен",
            cooldownSeconds: 50,
          });
        } catch (error: any) {
          if (error instanceof z.ZodError) {
            return reply.status(400).send({ error: error.issues[0]?.message });
          }
          req.log.error(error, "Resend Profile Contact OTP Error");
          return reply
            .status(500)
            .send({ error: "Не удалось отправить код повторно" });
        }
      },
    );

    // --------------------------------------------------------
    // POST /profile/upload-url : Generate MinIO Presigned URL
    // --------------------------------------------------------
    workerRoutes.post<{ Body: z.infer<typeof WorkerUploadUrlSchema> }>(
      "/profile/upload-url",
      async (req: FastifyRequest, reply: FastifyReply) => {
        try {
          const userId = String(req.userId);
          const { folder, fileName, entityId } = WorkerUploadUrlSchema.parse(
            req.body,
          );

          const result = await generatePresignedUrl(
            userId,
            fileName,
            folder,
            "WORKER",
            entityId,
          );

          return reply.status(200).send(result);
        } catch (error: any) {
          req.log.error(error, "Generate Upload URL Error");
          if (error instanceof z.ZodError) {
            return reply.status(400).send({
              error: error.issues[0]?.message || "Неверные параметры загрузки",
            });
          }
          return reply.status(400).send({
            error:
              error.message || "Не удалось сгенерировать ссылку для загрузки",
          });
        }
      },
    );

    // --------------------------------------------------------
    // WORKER: GET MY JOBS (CACHED)
    // --------------------------------------------------------
    workerRoutes.get<{ Querystring: z.infer<typeof JobFilterSchema> }>(
      "/jobs",
      async (req: FastifyRequest, reply: FastifyReply) => {
        try {
          const workerId = String(req.userId);
          const { status } = JobFilterSchema.parse(req.query);

          const cacheKey = status ? `status:${status}` : "all";

          const jobs = await fetchCached(
            `jobs:worker:${workerId}`,
            cacheKey,
            async () => {
              let query = db
                .selectFrom("jobs")
                .leftJoin("users", "jobs.customer_id", "users.id")
                .select([
                  "jobs.id",
                  "jobs.description",
                  // "jobs.waste_type", // Assuming this was removed
                  "jobs.budget",
                  "jobs.city",
                  "jobs.pickup_address",
                  "jobs.status",
                  "jobs.payment_status",
                  "jobs.created_at",
                  "users.name as customer_name",
                  "users.mobile as customer_mobile",
                ])
                .where("jobs.worker_id", "=", workerId)
                .orderBy("jobs.created_at", "desc");

              if (status) {
                query = query.where("jobs.status", "=", status as any);
              }

              return await query.execute();
            },
          );

          return reply.status(200).send(jobs);
        } catch (error: any) {
          req.log.error(error, "Worker Get Jobs Error");
          return reply.status(500).send({ error: "Внутренняя ошибка сервера" });
        }
      },
    );

    // --------------------------------------------------------
    // WORKER: GET FINANCE / EARNINGS & PAYMENTS
    // --------------------------------------------------------
    fastify.get(
      "/finance",
      async (req: FastifyRequest, reply: FastifyReply) => {
        try {
          const workerId = String(req.userId);

          // Fetch Total Earned and Total Paid Out
          const [earningsData, payoutsData] = await Promise.all([
            db
              .selectFrom("payments")
              .select((eb) => [eb.fn.sum("net_amount").as("total_earned")])
              .where("worker_id", "=", workerId)
              .where("status", "=", "CAPTURED") // Changed PAId to CAPTURED based on types
              .executeTakeFirst(),

            db
              .selectFrom("payment_transactions")
              .leftJoin(
                "payments",
                "payment_transactions.payment_id",
                "payments.id",
              )
              .select((eb) => [
                eb.fn.sum("payment_transactions.amount").as("total_paid"),
              ])
              .where("payments.worker_id", "=", workerId)
              .where("payment_transactions.type", "=", "PAYOUT")
              .where("payment_transactions.status", "=", "SUCCESS")
              .executeTakeFirst(),
          ]);

          const totalEarned = Number(earningsData?.total_earned || 0);
          const totalPaidOut = Number(payoutsData?.total_paid || 0);
          const availableBalance = totalEarned - totalPaidOut; // FIX: Corrected subtraction syntax

          // Fetch Payment History (List of completed jobs paid by customers + payouts from admin)
          const history = await db
            .selectFrom("payments")
            .leftJoin(
              "payment_transactions",
              "payments.id",
              "payment_transactions.payment_id",
            )
            .select([
              "payment_transactions.id",
              "payment_transactions.type", // CHARGE (from customer) or PAYOUT (from admin)
              "payment_transactions.amount",
              "payment_transactions.created_at",
              "payments.job_id",
            ])
            .where("payments.worker_id", "=", workerId)
            .where("payment_transactions.status", "=", "SUCCESS")
            .orderBy("payment_transactions.created_at", "desc")
            .limit(50) // Return last 50 transactions
            .execute();

          return reply.status(200).send({
            balance: {
              available: availableBalance,
              totalEarned,
              totalPaidOut,
            },
            history,
          });
        } catch (error: any) {
          req.log.error(error, "Worker Finance Error");
          return reply.status(500).send({ error: "Внутренняя ошибка сервера" });
        }
      },
    );
    // --------------------------------------------------------------------------
    //   WORKER / ADMIN : Immutable Ledger History
    // --------------------------------------------------------------------------
    fastify.get(
      "/:workerId/ledger",
      { preHandler: [verifyAuth] },
      async (req: FastifyRequest, reply: FastifyReply) => {
        try {
          const requesterId = String(req.userId);
          const { workerId } = WorkerIdParamSchema.parse(req.params);
          const isAdmin =
            req.userRole === "ADMINISTRATOR" || req.userRole === "SUPPORT";

          if (!isAdmin && requesterId !== workerId) {
            throw new HttpError(403, "Forbidden");
          }

          const [wallet, entries] = await Promise.all([
            db
              .selectFrom("worker_wallets")
              .selectAll()
              .where("worker_id", "=", workerId)
              .executeTakeFirst(),
            db
              .selectFrom("worker_wallet_ledger")
              .selectAll()
              .where("worker_id", "=", workerId)
              .orderBy("created_at", "desc")
              .limit(100)
              .execute(),
          ]);

          return reply.status(200).send({
            wallet: wallet ?? {
              worker_id: workerId,
              balance_kopeks: "0",
              debt_limit_kopeks: "-300000",
              can_accept_cash: true,
              manual_cash_ban: false,
              debt_blocked_at: null,
            },
            entries,
          });
        } catch (error: unknown) {
          if (error instanceof z.ZodError) {
            return reply.status(400).send({
              error: "Некорректный ID заказа",
              details: error.issues[0]?.message,
            });
          }
          req.log.error(error, "Worker Ledger Error");
          return reply.status(500).send({ error: "Внутренняя ошибка сервера" });
        }
      },
    );
  });

  // ========================================================
  // ADMIN CONTROL OVER WORKERS (Routes accessed by Admin)
  // ========================================================
  fastify.register(async function (adminRoutes) {
    adminRoutes.addHook("preHandler", verifyAuth);
    adminRoutes.addHook(
      "preHandler",
      requireRole(["ADMINISTRATOR", "SUPPORT"]),
    );

    // --------------------------------------------------------
    // ADMIN: GET WORKER STATS
    // --------------------------------------------------------
    adminRoutes.get("/admin/stats", async (req, reply) => {
      try {
        const stats = await fetchCached("workers:admin", "stats", async () => {
          const rawStats = await db
            .selectFrom("workers")
            .innerJoin("users", "workers.user_id", "users.id")
            .select((eb) => [
              eb.fn
                .sum(
                  sql<number>`CASE WHEN workers.moderation_status = 'PENDING' THEN 1 ELSE 0 END`,
                )
                .as("pending_moderation"),
              eb.fn
                .sum(
                  sql<number>`CASE WHEN users.auth_status = 'ACTIVE' AND workers.moderation_status = 'APPROVED' THEN 1 ELSE 0 END`,
                )
                .as("active"),
              eb.fn
                .sum(
                  sql<number>`CASE WHEN users.auth_status = 'BLOCKED' THEN 1 ELSE 0 END`,
                )
                .as("blocked"),
              eb.fn
                .sum(
                  sql<number>`CASE WHEN workers.moderation_status = 'REJECTED' THEN 1 ELSE 0 END`,
                )
                .as("rejected"),
            ])
            .executeTakeFirst();

          return {
            PENDING_MODERATION: Number(rawStats?.pending_moderation || 0),
            ACTIVE: Number(rawStats?.active || 0),
            BLOCKED: Number(rawStats?.blocked || 0),
            REJECTED: Number(rawStats?.rejected || 0),
          };
        });

        return reply.send({ data: stats });
      } catch (error) {
        req.log.error(error, "Admin Worker Stats Error");
        return reply.status(500).send({ error: "Внутренняя ошибка сервера" });
      }
    });

    // --------------------------------------------------------
    // ADMIN: PAGINATED CACHED WORKERS LIST (WITH FILTERS)
    // --------------------------------------------------------
    adminRoutes.get<{
      Querystring: z.infer<typeof AdminWorkerListQuerySchema>;
    }>("/admin/list", async (req, reply) => {
      try {
        const { page, limit, authStatus, moderationStatus } =
          AdminWorkerListQuerySchema.parse(req.query);

        const pageNum = parseInt(page, 10);
        const limitNum = parseInt(limit, 10);
        const offset = (pageNum - 1) * limitNum;

        const cacheId = `list:page:${pageNum}:limit:${limitNum}:auth:${authStatus || "all"}:mod:${moderationStatus || "all"}`;

        let query = db
          .selectFrom("users as u")
          .innerJoin("workers as w", "u.id", "w.user_id")
          .select([
            "u.id",
            "u.name",
            "u.mobile",
            "u.auth_status",
            "u.image",
            "w.moderation_status",
            "w.has_vehicle",
            "w.vehicle_model",
            "w.vehicle_number",
          ])
          .where("u.role", "=", "WORKER");

        let countQuery = db
          .selectFrom("users as u")
          .innerJoin("workers as w", "u.id", "w.user_id")
          .select((eb) => eb.fn.count("u.id").as("count"))
          .where("u.role", "=", "WORKER");

        if (authStatus) {
          query = query.where("u.auth_status", "=", authStatus as any);
          countQuery = countQuery.where(
            "u.auth_status",
            "=",
            authStatus as any,
          );
        }
        if (moderationStatus) {
          query = query.where(
            "w.moderation_status",
            "=",
            moderationStatus as any,
          );
          countQuery = countQuery.where(
            "w.moderation_status",
            "=",
            moderationStatus as any,
          );
        }

        const result = await fetchCached("workers:admin", cacheId, async () => {
          const [workers, countResult] = await Promise.all([
            query
              .orderBy("u.created_at", "desc")
              .limit(limitNum)
              .offset(offset)
              .execute(),
            countQuery.executeTakeFirst(),
          ]);

          return {
            data: workers,
            meta: {
              total: Number(countResult?.count || 0),
              page: pageNum,
              limit: limitNum,
            },
          };
        });

        return reply.send(result);
      } catch (error: any) {
        if (error instanceof z.ZodError) {
          return reply.status(400).send({
            error: "Неверные параметры запроса",
            details: error.issues,
          });
        }
        req.log.error(error, "Admin Worker List Error");
        return reply
          .status(500)
          .send({ error: "Ошибка при загрузке списка мастеров" });
      }
    });

    // --------------------------------------------------------
    // ADMIN: GET ACTIVE & APPROVED WORKERS (For Assignment Modal)
    // Supports optional `?jobId=...` or `?categoryIds=id1,id2`
    // to strictly filter workers registered under ALL job categories & subcategories
    // --------------------------------------------------------
    adminRoutes.get<{
      Querystring: {
        jobId?: string;
        categoryIds?: string;
      };
    }>("/admin/active", async (req, reply) => {
      try {
        const rawJobId = req.query.jobId?.trim();
        const rawCategoryIds = req.query.categoryIds?.trim();

        const cacheKey = rawJobId
          ? `active_list:job:${rawJobId}`
          : rawCategoryIds
            ? `active_list:cats:${rawCategoryIds}`
            : "active_list:all";

        const workers = await fetchCached(
          "workers:admin",
          cacheKey,
          async () => {
            const requiredCategoryIdsSet = new Set<string>();
            const requiredCategoryNamesSet = new Set<string>();

            // 1. If explicit categoryIds were passed in query (?categoryIds=id1,id2)
            if (rawCategoryIds) {
              for (const part of rawCategoryIds.split(",")) {
                const clean = part.trim();
                if (clean) requiredCategoryIdsSet.add(clean);
              }
            }

            // 2. If jobId was passed, inspect the job's category and subcategories
            if (rawJobId) {
              const job = await db
                .selectFrom("jobs")
                .selectAll()
                .where("id", "=", rawJobId)
                .executeTakeFirst();

              if (job) {
                const rawJob = job as Record<string, any>;

                if (rawJob.category_id) {
                  requiredCategoryIdsSet.add(String(rawJob.category_id));
                }
                if (rawJob.subcategory_id) {
                  requiredCategoryIdsSet.add(String(rawJob.subcategory_id));
                }
                if (Array.isArray(rawJob.subcategory_ids)) {
                  for (const subId of rawJob.subcategory_ids) {
                    if (subId) requiredCategoryIdsSet.add(String(subId));
                  }
                }

                // Also check if the job stores category/subcategory names directly
                if (rawJob.category_name) {
                  requiredCategoryNamesSet.add(
                    String(rawJob.category_name).trim().toLowerCase(),
                  );
                }
                if (rawJob.subcategory_name) {
                  for (const part of String(rawJob.subcategory_name).split(
                    ",",
                  )) {
                    const clean = part.trim().toLowerCase();
                    if (clean) requiredCategoryNamesSet.add(clean);
                  }
                }

                // Optional: Check join table `job_subcategories` if present in schema
                try {
                  const jobSubRows = await (db as any)
                    .selectFrom("job_subcategories")
                    .select("category_id")
                    .where("job_id", "=", rawJobId)
                    .execute();
                  for (const row of jobSubRows) {
                    if (row.category_id) {
                      requiredCategoryIdsSet.add(String(row.category_id));
                    }
                  }
                } catch (_) {
                  // Ignore if job_subcategories table does not exist
                }
              }
            }

            const requiredCategoryIds = Array.from(requiredCategoryIdsSet);

            // 3. Relational Division: Find worker_ids that registered for ALL required category IDs
            let eligibleWorkerIds: string[] | null = null;

            if (requiredCategoryIds.length > 0) {
              const matchedWorkers = await db
                .selectFrom("worker_categories")
                .select("worker_id")
                .where("category_id", "in", requiredCategoryIds)
                .groupBy("worker_id")
                .having(
                  (eb) => eb.fn.count<number>("category_id").distinct(),
                  "=",
                  requiredCategoryIds.length,
                )
                .execute();

              eligibleWorkerIds = matchedWorkers.map((r) =>
                String(r.worker_id),
              );

              if (eligibleWorkerIds.length === 0) {
                return [];
              }
            }

            // 4. Query active & approved workers
            let workerQuery = db
              .selectFrom("users as u")
              .innerJoin("workers as w", "u.id", "w.user_id")
              .select([
                "u.id",
                "u.name",
                "u.mobile",
                "u.image",
                "u.auth_status",
                "w.first_name",
                "w.last_name",
                "w.city",
                "w.moderation_status",
                "w.has_vehicle",
                "w.rating",
              ])
              .where("u.role", "=", "WORKER")
              .where("u.auth_status", "=", "ACTIVE")
              .where("w.moderation_status", "=", "APPROVED");

            if (eligibleWorkerIds !== null) {
              workerQuery = workerQuery.where("u.id", "in", eligibleWorkerIds);
            }

            const activeWorkers = await workerQuery
              .orderBy("w.rating", "desc")
              .orderBy("u.name", "asc")
              .execute();

            if (activeWorkers.length === 0) {
              return [];
            }

            // 5. Fetch each worker's registered categories & subcategories
            const workerIds = activeWorkers.map((w) => String(w.id));
            const workerCategoryRows = await db
              .selectFrom("worker_categories as wc")
              .innerJoin("categories as c", "c.id", "wc.category_id")
              .select([
                "wc.worker_id",
                "c.id as category_id",
                "c.name as category_name",
              ])
              .where("wc.worker_id", "in", workerIds)
              .execute();

            const categoriesByWorker = new Map<
              string,
              { ids: string[]; names: string[] }
            >();

            for (const row of workerCategoryRows) {
              const wId = String(row.worker_id);
              if (!categoriesByWorker.has(wId)) {
                categoriesByWorker.set(wId, { ids: [], names: [] });
              }
              categoriesByWorker.get(wId)!.ids.push(String(row.category_id));
              categoriesByWorker
                .get(wId)!
                .names.push(String(row.category_name));
            }

            // 6. Map workers and apply fallback name-matching if job only stored category names
            const enrichedWorkers = activeWorkers
              .map((w) => {
                const wId = String(w.id);
                const catInfo = categoriesByWorker.get(wId) ?? {
                  ids: [],
                  names: [],
                };
                const displayName =
                  [w.first_name, w.last_name]
                    .filter(Boolean)
                    .join(" ")
                    .trim() ||
                  w.name ||
                  "Исполнитель";

                return {
                  id: w.id,
                  name: displayName,
                  mobile: w.mobile,
                  image: w.image,
                  avatarUrl: w.image,
                  city: w.city,
                  auth_status: w.auth_status,
                  moderation_status: w.moderation_status,
                  has_vehicle: w.has_vehicle,
                  hasVehicle: Boolean(w.has_vehicle),
                  rating: Number(w.rating ?? 5.0),
                  categoryIds: catInfo.ids,
                  categoryNames: catInfo.names,
                };
              })
              .filter((w) => {
                // If we already filtered by IDs, keep all matched rows
                if (
                  requiredCategoryIds.length > 0 ||
                  requiredCategoryNamesSet.size === 0
                ) {
                  return true;
                }
                // Fallback: if job only had category/subcategory names, verify worker has all of them
                const workerLowerNames = new Set(
                  w.categoryNames.map((n) => n.trim().toLowerCase()),
                );
                for (const reqName of requiredCategoryNamesSet) {
                  if (!workerLowerNames.has(reqName)) return false;
                }
                return true;
              });

            return enrichedWorkers;
          },
        );

        return reply.send(workers);
      } catch (error) {
        req.log.error(error, "Admin Get Active Workers Error");
        return reply
          .status(500)
          .send({ message: "Ошибка получения списка мастеров" });
      }
    });
    // --------------------------------------------------------
    // ADMIN: GET SINGLE WORKER DETAIL & STATS
    // --------------------------------------------------------
    adminRoutes.get<{ Params: z.infer<typeof WorkerIdParamSchema> }>(
      "/admin/:workerId",
      async (req, reply) => {
        try {
          const { workerId } = WorkerIdParamSchema.parse(req.params);

          const [worker, categories, stats] = await Promise.all([
            db
              .selectFrom("users as u")
              .leftJoin("workers as w", "u.id", "w.user_id")
              .select([
                "u.id",
                "u.name",
                "u.email",
                "u.mobile",
                "u.image",
                "u.auth_status",
                "u.created_at",
                "w.first_name",
                "w.last_name",
                "w.middle_name",
                "w.city",
                "w.address",
                "w.has_vehicle",
                "w.vehicle_model",
                "w.vehicle_number",
                "w.passport_number",
                "w.experience",
                "w.description",
                "w.id_document_front_url",
                "w.id_document_back_url",
                "w.selfie_with_id_url",
                "w.drivers_license_url",
                "w.date_of_birth",
                "w.gender",
                "w.moderation_status",
                "w.rejection_reason",
                "w.rating",

                // 🆕 Legacy financial fields
                "w.tax_id",
                "w.payout_details",

                // 🆕 New Legal Fields (Step 2)
                "w.legal_type",
                "w.inn",
                "w.company_name",

                // 🆕 New Banking Fields (Step 4)
                "w.bank_name",
                "w.bank_bik",
                "w.checking_account",
                "w.correspondent_account",
              ])
              .where("u.id", "=", workerId)
              .where("u.role", "=", "WORKER")
              .executeTakeFirst(),

            // 2. Worker Categories
            db
              .selectFrom("worker_categories")
              .innerJoin(
                "categories",
                "worker_categories.category_id",
                "categories.id",
              )
              .select([
                "categories.id",
                "categories.name",
                "categories.slug",
                "categories.image",
                "categories.icon",
                "categories.parent_id",
              ])
              .where("worker_categories.worker_id", "=", workerId)
              .execute(),

            // 3. Aggregated Stats (Total Completed Jobs & Earnings)
            db
              .selectFrom("jobs")
              .select((eb) => [
                eb.fn.count("id").as("total_jobs_completed"),
                eb.fn.sum("budget").as("total_income"),
              ])
              .where("worker_id", "=", workerId)
              .where("status", "=", "COMPLETED")
              .executeTakeFirst(),
          ]);

          if (!worker) {
            return reply
              .status(404)
              .send({ error: "Профиль исполнителя не найден" });
          }

          return reply.send({
            data: {
              ...worker,
              categories,
              totalJobsCompleted: Number(stats?.total_jobs_completed || 0),
              totalIncome: Number(stats?.total_income || 0),
            },
          });
        } catch (error: any) {
          if (error instanceof z.ZodError) {
            return reply.status(400).send({
              error: error.issues[0]?.message || "Неверный формат ID мастера",
            });
          }
          req.log.error(error, "Admin Get Single Worker Error");
          return reply.status(500).send({
            error: "Внутренняя ошибка сервера при получении данных мастера",
          });
        }
      },
    );

    // --------------------------------------------------------
    // ADMIN: UPDATE AUTH STATUS
    // --------------------------------------------------------
    adminRoutes.patch<{
      Params: z.infer<typeof WorkerIdParamSchema>;
      Body: z.infer<typeof UpdateAuthStatusSchema>;
    }>("/admin/:workerId/auth-status", async (req, reply) => {
      try {
        const { workerId } = WorkerIdParamSchema.parse(req.params);
        const { authStatus } = UpdateAuthStatusSchema.parse(req.body);

        const updated = await db
          .updateTable("users")
          .set({ auth_status: authStatus, updated_at: new Date() })
          .where("id", "=", workerId)
          .where("role", "=", "WORKER")
          .returning(["id"])
          .executeTakeFirst();

        if (!updated)
          return reply.status(404).send({ error: "Мастер не найден" });

        await Promise.all([
          invalidateKeys(`user:${workerId}`),
          invalidatePattern("workers:admin:*"),
        ]);

        return reply.send({
          message: "Статус авторизации обновлен",
          authStatus,
        });
      } catch (error: any) {
        if (error instanceof z.ZodError)
          return reply.status(400).send({ error: error.issues[0].message });
        req.log.error(error);
        return reply.status(500).send({ message: "Ошибка сервера" });
      }
    });

    // --------------------------------------------------------
    // ADMIN: UPDATE MODERATION STATUS
    // --------------------------------------------------------
    adminRoutes.patch<{
      Params: z.infer<typeof WorkerIdParamSchema>;
      Body: z.infer<typeof UpdateModStatusSchema>;
    }>("/admin/:workerId/moderation-status", async (req, reply) => {
      try {
        const { workerId } = WorkerIdParamSchema.parse(req.params);
        const { moderationStatus, rejectionReason } =
          UpdateModStatusSchema.parse(req.body);

        const userCheck = await db
          .selectFrom("users")
          .select("id")
          .where("id", "=", workerId)
          .where("role", "=", "WORKER")
          .executeTakeFirst();

        if (!userCheck) {
          return reply
            .status(404)
            .send({ error: "Пользователь не найден или не является мастером" });
        }

        if (moderationStatus === "REJECTED" && !rejectionReason) {
          return reply
            .status(400)
            .send({ error: "Необходимо указать причину отказа" });
        }

        const updated = await db
          .updateTable("workers")
          .set({
            moderation_status: moderationStatus as any,
            rejection_reason:
              moderationStatus === "REJECTED" ? rejectionReason : null,
          })
          .where("user_id", "=", workerId)
          .returning(["user_id"])
          .executeTakeFirst();

        if (!updated) {
          return reply.status(404).send({ error: "Анкета мастера не найдена" });
        }

        await Promise.all([
          invalidateKeys(`user:${workerId}`),
          invalidatePattern("workers:admin:*"),
        ]);

        if (["APPROVED", "REJECTED"].includes(moderationStatus)) {
          await notifyUser({
            userId: workerId,
            title: "Модерация профиля",
            body:
              moderationStatus === "APPROVED"
                ? "Ваш профиль успешно прошел проверку. Вы можете принимать заказы!"
                : `Профиль отклонен. Причина: ${rejectionReason}`,
            type: "INFO",
            data: { type: "PROFILE_UPDATE" },
          });
        }

        return reply.send({
          message: "Статус модерации обновлен",
          moderationStatus,
        });
      } catch (error: any) {
        if (error instanceof z.ZodError) {
          return reply.status(400).send({ error: error.issues[0].message });
        }
        req.log.error(error, "Admin Worker Moderation Update Error");
        return reply.status(500).send({ message: "Ошибка сервера" });
      }
    });
  });
}
