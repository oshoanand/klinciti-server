import { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import crypto from "node:crypto";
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
import { cashSettingsService } from "../services/cash-settings.service.js";

const MAX_OTP_ATTEMPTS = 5;

const STRICT_EMAIL_REGEX =
  /^[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)+$/;

function timingSafeOtpMatch(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

// ========================================================
// SCHEMAS
// ========================================================

const Step2ProfessionalSchema = z
  .object({
    legalType: z.enum(["SELF_EMPLOYED", "IP", "OOO"]),
    inn: z
      .string()
      .trim()
      .regex(/^\d{10}(\d{2})?$/, "ИНН должен содержать 10 или 12 цифр"),
    companyName: z.string().trim().optional().nullable(),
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

// Helper for strict Russian digit strings (9-digit BIK, 20-digit accounts)
const optionalTrimmedString = z.preprocess((val) => {
  if (typeof val !== "string") return val;
  const trimmed = val.trim();
  return trimmed.length === 0 ? undefined : trimmed;
}, z.string().optional());

export const Step4FinancialSchema = z
  .object({
    skip: z.boolean().optional().default(false),
    taxId: optionalTrimmedString,
    payoutDetails: optionalTrimmedString,
    bankName: optionalTrimmedString,
    bankBik: optionalTrimmedString,
    checkingAccount: optionalTrimmedString,
    correspondentAccount: optionalTrimmedString,
  })
  .superRefine((data, ctx) => {
    const hasAnyBankField = Boolean(
      data.bankName ||
      data.bankBik ||
      data.checkingAccount ||
      data.correspondentAccount,
    );

    // Optional during onboarding: skip: true or completely empty payload is valid
    if (data.skip || !hasAnyBankField) return;

    // If the worker started entering bank details, require all 4 fields to be valid
    if (
      !data.bankName ||
      data.bankName.length < 2 ||
      data.bankName.length > 160
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["bankName"],
        message: "Укажите корректное название банка",
      });
    }
    if (!data.bankBik || !/^\d{9}$/.test(data.bankBik)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["bankBik"],
        message: "БИК должен содержать ровно 9 цифр",
      });
    }
    if (!data.checkingAccount || !/^\d{20}$/.test(data.checkingAccount)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["checkingAccount"],
        message: "Номер счёта должен содержать ровно 20 цифр",
      });
    }
    if (
      !data.correspondentAccount ||
      !/^\d{20}$/.test(data.correspondentAccount)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["correspondentAccount"],
        message: "Корр. счёт должен содержать ровно 20 цифр",
      });
    }
  });

const UpdateProfileSchema = z.object({
  email: z
    .string()
    .trim()
    .max(254, "Email слишком длинный")
    .transform((v) => (v === "" ? null : v.toLowerCase()))
    .nullable()
    .optional()
    .refine(
      (v) =>
        v === undefined ||
        v === null ||
        (!v.includes("..") &&
          STRICT_EMAIL_REGEX.test(v) &&
          /^[a-zA-Z]{2,}$/.test(v.split(".").pop() ?? "")),
      { message: "Введите корректный Email" },
    ),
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
  gender: z.enum(["MALE", "FEMALE", "OTHER"]).nullable().optional(),
  image: z.string().url().nullable().optional(),
  backgroundImage: z.string().url().nullable().optional(),
  categoryIds: z.array(z.string().min(1)).optional(),

  legalType: z.enum(["SELF_EMPLOYED", "IP", "OOO"]).optional(),
  inn: z
    .string()
    .trim()
    .regex(/^\d{10}(\d{2})?$/, "ИНН должен содержать 10 или 12 цифр")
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
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  authStatus: z.enum(["PENDING", "ACTIVE", "BLOCKED", "DELETED"]).optional(),
  moderationStatus: z
    .enum(["INCOMPLETE", "PENDING", "APPROVED", "REJECTED"])
    .optional(),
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

function normalizeContactTarget(
  type: "EMAIL" | "MOBILE",
  target: string,
): string {
  const trimmed = target.trim();
  if (type === "EMAIL") return trimmed.toLowerCase();
  let digits = trimmed.replace(/\D/g, "");
  if (digits.length === 10) digits = "7" + digits;
  else if (digits.length === 11 && digits.startsWith("8")) {
    digits = "7" + digits.slice(1);
  }
  return digits;
}

const getAuthenticatedUserId = (req: FastifyRequest): string =>
  typeof req.userId === "string" || typeof req.userId === "number"
    ? String(req.userId).trim()
    : "";

const hasText = (val: string | null | undefined): boolean =>
  typeof val === "string" && val.trim().length > 0;

const LedgerQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).optional().default(50),
  offset: z.coerce.number().int().min(0).max(10_000).optional().default(0),
});

export default async function workerRoutes(fastify: FastifyInstance) {
  // --------------------------------------------------------
  // 1. GET /api/workers/:workerId/ledger
  // Shared WORKER / ADMIN / SUPPORT route
  // --------------------------------------------------------
  fastify.get(
    "/:workerId/ledger",
    {
      preHandler: [
        verifyAuth,
        requireRole(["WORKER", "ADMINISTRATOR", "SUPPORT"]),
      ],
    },
    async (req: FastifyRequest, reply: FastifyReply) => {
      try {
        const requesterId = String(req.userId);
        const { workerId } = WorkerIdParamSchema.parse(req.params);
        const { limit, offset } = LedgerQuerySchema.parse(req.query ?? {});
        const activeRole = req.activeRole ?? req.userRole;
        const isAdmin =
          activeRole === "ADMINISTRATOR" || activeRole === "SUPPORT";

        if (!isAdmin && requesterId !== workerId) {
          throw new HttpError(403, "Доступ запрещён");
        }

        const [workerExists, settings, wallet, entries] = await Promise.all([
          db
            .selectFrom("users")
            .select(["id"])
            .where("id", "=", workerId)
            .where("deleted_at", "is", null)
            .executeTakeFirst(),
          cashSettingsService.getConfig(),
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
            .limit(limit)
            .offset(offset)
            .execute(),
        ]);

        if (!workerExists) {
          throw new HttpError(404, "Исполнитель не найден");
        }

        const effectiveWallet = wallet ?? {
          worker_id: workerId,
          balance_kopeks: 0,
          debt_limit_kopeks: settings.defaultDebtLimitKopeks,
          can_accept_cash: settings.cashEnabled,
          manual_cash_ban: false,
          debt_blocked_at: null,
          debt_since: null,
        };

        return reply.status(200).send({
          wallet: effectiveWallet,
          entries,
          meta: {
            limit,
            offset,
            count: entries.length,
            hasMore: entries.length === limit,
          },
        });
      } catch (error: unknown) {
        if (error instanceof HttpError) {
          return reply.status(error.statusCode).send({ error: error.message });
        }
        if (error instanceof z.ZodError) {
          return reply.status(400).send({
            error: error.issues[0]?.message || "Некорректные параметры запроса",
          });
        }
        req.log.error(error, "Worker Ledger Error");
        return reply.status(500).send({ error: "Внутренняя ошибка сервера" });
      }
    },
  );
  // ========================================================
  // WORKER CONTROL (Routes accessed by Worker)
  // ========================================================
  fastify.register(async function (workerOnlyRoutes) {
    workerOnlyRoutes.addHook("preHandler", verifyAuth);
    workerOnlyRoutes.addHook("preHandler", requireRole(["WORKER"]));

    // --------------------------------------------------------
    // GET /profile : Returns Full Worker Profile (preserves users.id)
    // --------------------------------------------------------
    workerOnlyRoutes.get(
      "/profile",
      async (req: FastifyRequest, reply: FastifyReply) => {
        try {
          const userId = String(req.userId);

          const [user, worker, categories] = await Promise.all([
            db
              .selectFrom("users")
              .select([
                "id",
                "email",
                "mobile",
                "name",
                "image",
                "role",
                "roles",
                "auth_status",
                "email_verified",
                "mobile_verified",
              ])
              .where("id", "=", userId)
              .where("deleted_at", "is", null)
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

          const { id: workerProfileId, ...workerFields } = worker;

          return reply.status(200).send({
            ...workerFields,
            ...user,
            id: user.id,
            workerProfileId,
            activeRole: "WORKER",
            categoryIds: categories.map((c) => c.category_id),
          });
        } catch (error: unknown) {
          req.log.error(error, "Get Worker Profile Error");
          return reply.status(500).send({ error: "Ошибка загрузки профиля" });
        }
      },
    );

    // --------------------------------------------------------
    // PATCH /profile : Updates Worker Profile + Triggers Email OTP When Changed
    // --------------------------------------------------------
    workerOnlyRoutes.patch<{ Body: z.infer<typeof UpdateProfileSchema> }>(
      "/profile",
      async (req: FastifyRequest, reply: FastifyReply) => {
        try {
          const userId = String(req.userId);
          const data = UpdateProfileSchema.parse(req.body);

          const currentUser = await db
            .selectFrom("users")
            .select(["id", "email", "mobile"])
            .where("id", "=", userId)
            .where("deleted_at", "is", null)
            .executeTakeFirst();

          if (!currentUser) {
            return reply.status(404).send({ error: "Профиль не найден" });
          }

          // Determine whether email is being cleared or changed (requiring OTP)
          let pendingEmailToVerify: string | null = null;
          let shouldClearEmail = false;

          if (data.email !== undefined) {
            const currentEmail =
              currentUser.email?.trim().toLowerCase() ?? null;
            const requestedEmail = data.email
              ? normalizeContactTarget("EMAIL", data.email)
              : null;

            if (requestedEmail === null && currentEmail !== null) {
              if (!currentUser.mobile || !currentUser.mobile.trim()) {
                return reply.status(400).send({
                  error:
                    "Нельзя удалить Email, пока к аккаунту не привязан номер телефона",
                });
              }
              shouldClearEmail = true;
            } else if (
              requestedEmail !== null &&
              requestedEmail !== currentEmail
            ) {
              const existingOwner = await db
                .selectFrom("users")
                .select(["id"])
                .where("email", "=", requestedEmail)
                .where("id", "!=", userId)
                .where("deleted_at", "is", null)
                .executeTakeFirst();

              if (existingOwner) {
                return reply.status(409).send({
                  error: "Этот Email уже привязан к другому аккаунту",
                });
              }

              pendingEmailToVerify = requestedEmail;
            }
          }

          await db.transaction().execute(async (tx) => {
            const userUpdate: Record<string, unknown> = {};

            if (
              data.firstName !== undefined ||
              data.lastName !== undefined ||
              data.middleName !== undefined
            ) {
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

              userUpdate.name = [lName, fName, mName]
                .filter(Boolean)
                .join(" ")
                .trim();
            }

            if (data.image !== undefined) {
              userUpdate.image = data.image;
            }

            if (shouldClearEmail) {
              userUpdate.email = null;
              userUpdate.email_verified = null;
            }

            if (Object.keys(userUpdate).length > 0) {
              userUpdate.updated_at = new Date();
              await tx
                .updateTable("users")
                .set(userUpdate)
                .where("id", "=", userId)
                .execute();
            }

            const workerUpdate: Record<string, unknown> = {};

            if (data.firstName !== undefined)
              workerUpdate.first_name = data.firstName;
            if (data.middleName !== undefined)
              workerUpdate.middle_name = data.middleName;
            if (data.lastName !== undefined)
              workerUpdate.last_name = data.lastName;
            if (data.gender !== undefined) workerUpdate.gender = data.gender;
            if (data.backgroundImage !== undefined)
              workerUpdate.background_image = data.backgroundImage;

            if (data.legalType !== undefined) {
              workerUpdate.legal_type = data.legalType;
              if (data.legalType === "SELF_EMPLOYED") {
                workerUpdate.company_name = null;
              }
            }
            if (data.inn !== undefined) workerUpdate.inn = data.inn;
            if (
              data.companyName !== undefined &&
              data.legalType !== "SELF_EMPLOYED"
            ) {
              workerUpdate.company_name = data.companyName;
            }
            if (data.bankName !== undefined)
              workerUpdate.bank_name = data.bankName;
            if (data.bankBik !== undefined)
              workerUpdate.bank_bik = data.bankBik;
            if (data.checkingAccount !== undefined)
              workerUpdate.checking_account = data.checkingAccount;
            if (data.correspondentAccount !== undefined)
              workerUpdate.correspondent_account = data.correspondentAccount;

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

          await Promise.all([
            invalidateKeys(`worker:${userId}`),
            invalidatePattern("workers:admin:*"),
          ]);

          // Dispatch Email OTP outside the DB transaction so profile edits persist even if SMTP is slow
          let emailOtpSent = false;
          let cooldownSeconds = 50;

          if (pendingEmailToVerify) {
            const otpKey = `profile_otp:${userId}:${pendingEmailToVerify}`;
            const cooldownKey = `profile_otp_cooldown:${userId}:${pendingEmailToVerify}`;
            const remainingTtl = await redis.ttl(cooldownKey);

            if (remainingTtl > 0) {
              emailOtpSent = true;
              cooldownSeconds = remainingTtl;
            } else {
              const otp = generateOTP();
              await Promise.all([
                redis.set(otpKey, otp, "EX", 300),
                redis.set(cooldownKey, "1", "EX", 50),
                redis.del(`otp_attempts:${otpKey}`),
              ]);

              try {
                await dispatchOTP(true, pendingEmailToVerify, otp);
                emailOtpSent = true;
              } catch (dispatchErr) {
                await redis.del(otpKey, cooldownKey);
                req.log.error(dispatchErr, "Profile Email OTP Dispatch Error");
                return reply.status(200).send({
                  message:
                    "Профиль сохранён, но не удалось отправить код на Email. Попробуйте ещё раз.",
                  emailOtpSent: false,
                });
              }
            }
          }

          return reply.status(200).send({
            message: emailOtpSent
              ? "Профиль сохранён. Введите код из письма для подтверждения Email."
              : "Профиль успешно обновлён",
            emailOtpSent,
            ...(emailOtpSent
              ? { pendingEmail: pendingEmailToVerify, cooldownSeconds }
              : {}),
          });
        } catch (error: any) {
          if (error instanceof z.ZodError) {
            return reply.status(400).send({
              error: error.issues[0]?.message || "Ошибка валидации данных",
              details: error.issues,
            });
          }
          if (error?.code === "23505") {
            return reply.status(409).send({
              error: "Этот Email уже привязан к другому аккаунту",
            });
          }
          if (error?.code === "23503") {
            return reply.status(400).send({
              error: "Выбрана недействительная категория услуг",
            });
          }
          req.log.error(error, "Update Worker Profile Error");
          return reply.status(500).send({ error: "Ошибка обновления профиля" });
        }
      },
    );

    // --------------------------------------------------------
    // POST /profile/verify-contact : Verify New Email or Mobile OTP
    // --------------------------------------------------------
    workerOnlyRoutes.post<{ Body: z.infer<typeof VerifyProfileContactSchema> }>(
      "/profile/verify-contact",
      async (req: FastifyRequest, reply: FastifyReply) => {
        try {
          const userId = String(req.userId);
          const { type, target, otp } = VerifyProfileContactSchema.parse(
            req.body,
          );
          const normalizedTarget = normalizeContactTarget(type, target);

          const redisKey = `profile_otp:${userId}:${normalizedTarget}`;
          const attemptsKey = `otp_attempts:${redisKey}`;
          const cachedOtp = await redis.get(redisKey);

          if (!cachedOtp) {
            return reply
              .status(400)
              .send({ error: "Неверный или просроченный код подтверждения" });
          }

          if (!timingSafeOtpMatch(cachedOtp, otp)) {
            const attempts = await redis.incr(attemptsKey);
            if (attempts === 1) await redis.expire(attemptsKey, 300);
            if (attempts >= MAX_OTP_ATTEMPTS) {
              await redis.del(redisKey, attemptsKey);
              return reply.status(429).send({
                error: "Превышено число попыток. Запросите новый код.",
              });
            }
            return reply
              .status(400)
              .send({ error: "Неверный или просроченный код подтверждения" });
          }

          // Reject if another active account owns this email/mobile
          const existingOwner = await db
            .selectFrom("users")
            .select(["id"])
            .where(type === "EMAIL" ? "email" : "mobile", "=", normalizedTarget)
            .where("id", "!=", userId)
            .where("deleted_at", "is", null)
            .executeTakeFirst();

          if (existingOwner) {
            return reply.status(409).send({
              error:
                type === "EMAIL"
                  ? "Этот Email уже привязан к другому аккаунту"
                  : "Этот номер телефона уже привязан к другому аккаунту",
            });
          }

          const now = new Date();
          const nowIso = now.toISOString();
          await db
            .updateTable("users")
            .set(
              type === "EMAIL"
                ? {
                    email: normalizedTarget,
                    email_verified: nowIso,
                    updated_at: now,
                  }
                : {
                    mobile: normalizedTarget,
                    mobile_verified: nowIso,
                    updated_at: now,
                  },
            )
            .where("id", "=", userId)
            .execute();

          await Promise.all([
            redis.del(
              redisKey,
              attemptsKey,
              `profile_otp_cooldown:${userId}:${normalizedTarget}`,
            ),
            invalidateKeys(`worker:${userId}`),
            invalidatePattern("workers:admin:*"),
          ]);

          return reply.status(200).send({
            message:
              type === "EMAIL"
                ? "Email успешно подтвержден"
                : "Номер телефона успешно подтвержден",
            type,
            target: normalizedTarget,
            verifiedAt: nowIso,
          });
        } catch (error: any) {
          if (error instanceof z.ZodError) {
            return reply.status(400).send({ error: error.issues[0]?.message });
          }
          if (error?.code === "23505") {
            return reply.status(409).send({
              error: "Эти данные уже привязаны к другому аккаунту",
            });
          }
          req.log.error(error, "Verify Profile Contact Error");
          return reply.status(500).send({ error: "Внутренняя ошибка сервера" });
        }
      },
    );

    // --------------------------------------------------------
    // POST /profile/resend-contact-otp : Resend Contact OTP (50s cooldown)
    // --------------------------------------------------------
    workerOnlyRoutes.post<{
      Body: z.infer<typeof ResendProfileContactOtpSchema>;
    }>(
      "/profile/resend-contact-otp",
      async (req: FastifyRequest, reply: FastifyReply) => {
        try {
          const userId = String(req.userId);
          const { type, target } = ResendProfileContactOtpSchema.parse(
            req.body,
          );
          const normalizedTarget = normalizeContactTarget(type, target);

          const existingOwner = await db
            .selectFrom("users")
            .select(["id"])
            .where(type === "EMAIL" ? "email" : "mobile", "=", normalizedTarget)
            .where("id", "!=", userId)
            .where("deleted_at", "is", null)
            .executeTakeFirst();

          if (existingOwner) {
            return reply.status(409).send({
              error:
                type === "EMAIL"
                  ? "Этот Email уже привязан к другому аккаунту"
                  : "Этот номер телефона уже привязан к другому аккаунту",
            });
          }

          const cooldownKey = `profile_otp_cooldown:${userId}:${normalizedTarget}`;
          const remainingTtl = await redis.ttl(cooldownKey);
          if (remainingTtl > 0) {
            return reply.status(429).send({
              error: `Повторная отправка возможна через ${remainingTtl} сек.`,
              retryAfter: remainingTtl,
            });
          }

          const otp = generateOTP();
          const otpKey = `profile_otp:${userId}:${normalizedTarget}`;
          await Promise.all([
            redis.set(otpKey, otp, "EX", 300),
            redis.set(cooldownKey, "1", "EX", 50),
            redis.del(`otp_attempts:${otpKey}`),
          ]);

          try {
            await dispatchOTP(type === "EMAIL", normalizedTarget, otp);
          } catch (dispatchErr) {
            // Do not lock out the user for 50s if SMTP/SMS delivery failed
            await redis.del(otpKey, cooldownKey);
            throw dispatchErr;
          }

          return reply.status(200).send({
            message: "Новый код подтверждения отправлен",
            cooldownSeconds: 50,
          });
        } catch (error: unknown) {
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
    // GET /onboarding/status : Single Source of Truth
    // --------------------------------------------------------
    workerOnlyRoutes.get(
      "/onboarding/status",
      async (req: FastifyRequest, reply: FastifyReply) => {
        try {
          const userId =
            typeof req.userId === "string" || typeof req.userId === "number"
              ? String(req.userId).trim()
              : "";

          if (!userId) {
            return reply.status(401).send({ error: "Необходима авторизация" });
          }

          const row = await db
            .selectFrom("users")
            .leftJoin("workers", "workers.user_id", "users.id")
            .select([
              "users.id as user_id",
              "users.auth_status as auth_status",
              "workers.user_id as worker_user_id",
              "workers.city",
              "workers.address",
              "workers.experience",
              "workers.passport_number",
              "workers.id_document_front_url",
              "workers.selfie_with_id_url",
              "workers.moderation_status",
              "workers.onboarding_completed",
              "workers.rejection_reason",
            ])
            .where("users.id", "=", userId)
            .executeTakeFirst();

          if (!row) {
            return reply.status(403).send({
              code: "ACCOUNT_DELETED",
              error: "Аккаунт не найден или удалён",
            });
          }

          const authStatus = String(row.auth_status ?? "PENDING")
            .trim()
            .toUpperCase();

          reply.header("Cache-Control", "no-store");

          if (!row.worker_user_id) {
            return reply.status(200).send({
              currentStep: 2,
              onboardingStep: 2,
              onboardingCompleted: false,
              moderationStatus: "INCOMPLETE",
              authStatus,
              rejectionReason: null,
            });
          }

          const hasText = (val: string | null | undefined): boolean =>
            typeof val === "string" && val.trim().length > 0;

          const step2Done =
            hasText(row.city) &&
            hasText(row.address) &&
            hasText(row.experience);

          const step3Done =
            hasText(row.passport_number) &&
            hasText(row.id_document_front_url) &&
            hasText(row.selfie_with_id_url);

          let moderationStatus = String(row.moderation_status ?? "INCOMPLETE")
            .trim()
            .toUpperCase();

          if (
            (!step2Done || !step3Done) &&
            moderationStatus !== "REJECTED" &&
            moderationStatus !== "APPROVED"
          ) {
            moderationStatus = "INCOMPLETE";
          }

          let currentStep = 2;
          if (moderationStatus === "APPROVED") {
            currentStep = 5;
          } else if (step2Done && step3Done) {
            currentStep = moderationStatus === "PENDING" ? 5 : 4;
          } else if (step2Done) {
            currentStep = 3;
          }

          const onboardingCompleted =
            moderationStatus === "APPROVED" ||
            moderationStatus === "PENDING" ||
            (Boolean(row.onboarding_completed) && step2Done && step3Done);

          return reply.status(200).send({
            currentStep,
            onboardingStep: currentStep,
            onboardingCompleted,
            moderationStatus,
            authStatus,
            rejectionReason: row.rejection_reason ?? null,
          });
        } catch (error: unknown) {
          req.log.error(error, "Get Onboarding Status Error");
          return reply.status(500).send({ error: "Ошибка получения статуса" });
        }
      },
    );

    // --------------------------------------------------------
    // STEP 2: Legal Type, Professional Profile Info & Categories
    // --------------------------------------------------------
    workerOnlyRoutes.post<{ Body: z.infer<typeof Step2ProfessionalSchema> }>(
      "/onboarding/step-2",
      async (req: FastifyRequest, reply: FastifyReply) => {
        try {
          const userId = getAuthenticatedUserId(req);
          if (!userId) {
            return reply.status(401).send({ error: "Необходима авторизация" });
          }

          const data = Step2ProfessionalSchema.parse(req.body);
          const uniqueCategoryIds = Array.from(new Set(data.categoryIds));

          await db.transaction().execute(async (tx) => {
            const existingWorker = await tx
              .selectFrom("workers")
              .select(["user_id"])
              .where("user_id", "=", userId)
              .executeTakeFirst();

            const workerPayload = {
              legal_type: data.legalType,
              inn: data.inn.trim(),
              company_name:
                data.legalType !== "SELF_EMPLOYED"
                  ? (data.companyName?.trim() ?? null)
                  : null,
              city: data.city.trim(),
              address: data.address?.trim() ?? null,
              has_vehicle: data.hasVehicle,
              vehicle_model: data.hasVehicle
                ? (data.vehicleModel?.trim() ?? null)
                : null,
              vehicle_number: data.hasVehicle
                ? (data.vehicleNumber?.trim().toUpperCase() ?? null)
                : null,
              experience: data.experience.trim(),
              description: data.description?.trim() ?? null,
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
                  moderation_status: "INCOMPLETE",
                  onboarding_completed: false,
                  ...workerPayload,
                })
                .execute();
            }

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
          });

          await invalidatePattern("workers:admin:*");

          return reply
            .status(200)
            .send({ message: "Шаг 2 успешно сохранён", nextStep: 3 });
        } catch (error: unknown) {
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
          if ((error as { code?: string })?.code === "23503") {
            return reply.status(400).send({
              error: "Выбрана несуществующая категория услуг",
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
    workerOnlyRoutes.post<{ Body: z.infer<typeof Step3IdentitySchema> }>(
      "/onboarding/step-3",
      async (req: FastifyRequest, reply: FastifyReply) => {
        try {
          const userId = getAuthenticatedUserId(req);
          if (!userId) {
            return reply.status(401).send({ error: "Необходима авторизация" });
          }

          const data = Step3IdentitySchema.parse(req.body);

          const parsedDob = new Date(data.dateOfBirth);
          if (Number.isNaN(parsedDob.getTime())) {
            return reply
              .status(400)
              .send({ error: "Некорректная дата рождения" });
          }
          const cutoff18 = new Date();
          cutoff18.setFullYear(cutoff18.getFullYear() - 18);
          if (parsedDob > cutoff18) {
            return reply.status(400).send({
              error: "Исполнитель должен быть старше 18 лет",
            });
          }

          const existingWorker = await db
            .selectFrom("workers")
            .select(["user_id", "moderation_status"])
            .where("user_id", "=", userId)
            .executeTakeFirst();

          if (!existingWorker) {
            return reply.status(400).send({
              error: "Сначала заполните данные профиля на шаге 2",
            });
          }

          const nextModStatus =
            existingWorker.moderation_status === "APPROVED"
              ? "APPROVED"
              : "INCOMPLETE";

          await db
            .updateTable("workers")
            .set({
              date_of_birth: parsedDob,
              passport_number: data.passportNumber.trim(),
              id_document_front_url: data.idDocumentFrontUrl.trim(),
              id_document_back_url: data.idDocumentBackUrl?.trim() ?? null,
              selfie_with_id_url: data.selfieWithIdUrl.trim(),
              drivers_license_url: data.driversLicenseUrl?.trim() ?? null,
              moderation_status: nextModStatus,
            })
            .where("user_id", "=", userId)
            .execute();

          await invalidatePattern("workers:admin:*");

          return reply
            .status(200)
            .send({ message: "Шаг 3 успешно сохранён", nextStep: 4 });
        } catch (error: unknown) {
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
    // STEP 4: Optional Financial Info & Final Submission
    // --------------------------------------------------------
    workerOnlyRoutes.post<{ Body: z.infer<typeof Step4FinancialSchema> }>(
      "/onboarding/step-4",
      async (req: FastifyRequest, reply: FastifyReply) => {
        try {
          const userId = getAuthenticatedUserId(req);
          if (!userId) {
            return reply.status(401).send({ error: "Необходима авторизация" });
          }

          const data = Step4FinancialSchema.parse(req.body ?? {});

          const existingWorker = await db
            .selectFrom("workers")
            .select([
              "city",
              "address",
              "experience",
              "passport_number",
              "id_document_front_url",
              "selfie_with_id_url",
              "moderation_status",
              "onboarding_completed_at",
            ])
            .where("user_id", "=", userId)
            .executeTakeFirst();

          if (!existingWorker) {
            return reply
              .status(404)
              .send({ error: "Профиль исполнителя не найден" });
          }

          const isAlreadyApproved =
            existingWorker.moderation_status === "APPROVED";
          const hasBankDetails =
            !data.skip &&
            Boolean(
              data.bankName &&
              data.bankBik &&
              data.checkingAccount &&
              data.correspondentAccount,
            );

          // Approved workers opening this screen are explicitly editing payout details
          if (isAlreadyApproved && !hasBankDetails) {
            return reply.status(400).send({
              error: "Заполните все банковские реквизиты для обновления",
            });
          }

          // Guard against premature onboarding completion before Steps 2 & 3 are filled
          if (!isAlreadyApproved) {
            const step2Done =
              hasText(existingWorker.city) &&
              hasText(existingWorker.address) &&
              hasText(existingWorker.experience);
            const step3Done =
              hasText(existingWorker.passport_number) &&
              hasText(existingWorker.id_document_front_url) &&
              hasText(existingWorker.selfie_with_id_url);

            if (!step2Done || !step3Done) {
              return reply.status(400).send({
                error: !step2Done
                  ? "Сначала заполните данные профиля (Шаг 2)"
                  : "Сначала загрузите документы удостоверения личности (Шаг 3)",
              });
            }
          }

          const now = new Date();
          const bankFields = hasBankDetails
            ? {
                bank_name: data.bankName!,
                bank_bik: data.bankBik!,
                checking_account: data.checkingAccount!,
                correspondent_account: data.correspondentAccount!,
              }
            : {};

          const updatePayload = {
            ...(data.taxId !== undefined ? { tax_id: data.taxId } : {}),
            ...(data.payoutDetails !== undefined
              ? { payout_details: data.payoutDetails }
              : {}),
            ...bankFields,
            onboarding_completed: true,
            onboarding_completed_at:
              existingWorker.onboarding_completed_at ?? now,
          };

          if (isAlreadyApproved) {
            await db
              .updateTable("workers")
              .set(updatePayload)
              .where("user_id", "=", userId)
              .execute();

            await invalidatePattern("workers:admin:*");

            return reply.status(200).send({
              message: "Платёжные реквизиты успешно обновлены",
              isApprovedUpdate: true,
              skippedBankDetails: false,
              onboardingCompleted: true,
              moderationStatus: "APPROVED",
            });
          }

          const wasAlreadyPending =
            existingWorker.moderation_status === "PENDING";

          await db.transaction().execute(async (tx) => {
            await tx
              .updateTable("workers")
              .set({
                ...updatePayload,
                moderation_status: "PENDING",
                rejection_reason: null,
              })
              .where("user_id", "=", userId)
              .execute();

            await tx
              .insertInto("worker_wallets")
              .values({ worker_id: userId })
              .onConflict((oc) => oc.column("worker_id").doNothing())
              .execute();
          });

          await invalidatePattern("workers:admin:*");

          if (!wasAlreadyPending) {
            try {
              await notifyAdmins({
                title: "Новый исполнитель ожидает проверки",
                body: hasBankDetails
                  ? "Завершена регистрация исполнителя с реквизитами. Документы ожидают модерации."
                  : "Завершена регистрация исполнителя (реквизиты пропущены). Документы ожидают модерации.",
                type: "SYSTEM",
                data: { workerId: userId },
              });
            } catch (notifErr) {
              req.log.warn(notifErr, "Failed to notify admins on Step 4");
            }
          }

          return reply.status(200).send({
            message: hasBankDetails
              ? "Регистрация завершена. Ваш профиль отправлен на проверку администратору."
              : "Анкета отправлена на проверку. Банковские реквизиты можно добавить позже в профиле.",
            isApprovedUpdate: false,
            skippedBankDetails: !hasBankDetails,
            onboardingCompleted: true,
            moderationStatus: "PENDING",
          });
        } catch (error: unknown) {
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
    // POST /profile/upload-url : Generate MinIO Presigned URL
    // --------------------------------------------------------
    workerOnlyRoutes.post<{ Body: z.infer<typeof WorkerUploadUrlSchema> }>(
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
        } catch (error: unknown) {
          req.log.error(error, "Generate Upload URL Error");
          if (error instanceof z.ZodError) {
            return reply.status(400).send({
              error: error.issues[0]?.message || "Неверные параметры загрузки",
            });
          }
          const msg = error instanceof Error ? error.message : null;
          return reply.status(400).send({
            error: msg || "Не удалось сгенерировать ссылку для загрузки",
          });
        }
      },
    );

    // --------------------------------------------------------
    // WORKER: GET MY JOBS (CACHED)
    // --------------------------------------------------------
    workerOnlyRoutes.get<{ Querystring: z.infer<typeof JobFilterSchema> }>(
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
                query = query.where("jobs.status", "=", status);
              }

              return await query.execute();
            },
          );

          return reply.status(200).send(jobs);
        } catch (error: unknown) {
          if (error instanceof z.ZodError) {
            return reply.status(400).send({ error: error.issues[0]?.message });
          }
          req.log.error(error, "Worker Get Jobs Error");
          return reply.status(500).send({ error: "Внутренняя ошибка сервера" });
        }
      },
    );

    // --------------------------------------------------------
    // WORKER: GET FINANCE / EARNINGS & PAYMENTS (Authenticated!)
    // --------------------------------------------------------
    workerOnlyRoutes.get(
      "/finance",
      async (req: FastifyRequest, reply: FastifyReply) => {
        try {
          const workerId = String(req.userId);

          const [earningsData, payoutsData, history] = await Promise.all([
            db
              .selectFrom("payments")
              .select((eb) => [eb.fn.sum("net_amount").as("total_earned")])
              .where("worker_id", "=", workerId)
              .where("status", "in", ["PAID", "CAPTURED"])
              .executeTakeFirst(),

            db
              .selectFrom("payment_transactions")
              .innerJoin(
                "payments",
                "payment_transactions.payment_id",
                "payments.id",
              )
              .select((eb) => [
                eb.fn.sum("payment_transactions.amount").as("total_paid"),
              ])
              .where("payments.worker_id", "=", workerId)
              .where("payment_transactions.type", "=", "PAYOUT")
              .where("payment_transactions.status", "in", [
                "SUCCESS",
                "COMPLETED",
              ])
              .executeTakeFirst(),

            db
              .selectFrom("payments")
              .innerJoin(
                "payment_transactions",
                "payments.id",
                "payment_transactions.payment_id",
              )
              .select([
                "payment_transactions.id",
                "payment_transactions.type",
                "payment_transactions.amount",
                "payment_transactions.created_at",
                "payments.job_id",
              ])
              .where("payments.worker_id", "=", workerId)
              .where("payment_transactions.status", "in", [
                "SUCCESS",
                "COMPLETED",
                "CONFIRMED",
              ])
              .orderBy("payment_transactions.created_at", "desc")
              .limit(50)
              .execute(),
          ]);

          const totalEarned = Number(earningsData?.total_earned || 0);
          const totalPaidOut = Number(payoutsData?.total_paid || 0);
          const availableBalance = totalEarned - totalPaidOut;

          return reply.status(200).send({
            balance: {
              available: availableBalance,
              totalEarned,
              totalPaidOut,
            },
            history,
          });
        } catch (error: unknown) {
          req.log.error(error, "Worker Finance Error");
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
            .where("users.deleted_at", "is", null)
            .where(sql<boolean>`'WORKER' = ANY(users.roles)`)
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
      } catch (error: unknown) {
        req.log.error(error, "Admin Worker Stats Error");
        return reply.status(500).send({ error: "Внутренняя ошибка сервера" });
      }
    });

    // --------------------------------------------------------
    // ADMIN: PAGINATED CACHED WORKERS LIST (INCLUDES DUAL-ROLE WORKERS)
    // --------------------------------------------------------
    adminRoutes.get<{
      Querystring: z.infer<typeof AdminWorkerListQuerySchema>;
    }>("/admin/list", async (req, reply) => {
      try {
        const { page, limit, authStatus, moderationStatus } =
          AdminWorkerListQuerySchema.parse(req.query);

        const offset = (page - 1) * limit;
        const cacheId = `list:page:${page}:limit:${limit}:auth:${authStatus || "all"}:mod:${moderationStatus || "all"}`;

        let query = db
          .selectFrom("users as u")
          .innerJoin("workers as w", "u.id", "w.user_id")
          .select([
            "u.id",
            "u.name",
            "u.mobile",
            "u.auth_status",
            "u.image",
            "u.roles",
            "w.moderation_status",
            "w.onboarding_completed",
            "w.has_vehicle",
            "w.vehicle_model",
            "w.vehicle_number",
          ])
          .where("u.deleted_at", "is", null)
          .where(sql<boolean>`'WORKER' = ANY(u.roles)`);

        let countQuery = db
          .selectFrom("users as u")
          .innerJoin("workers as w", "u.id", "w.user_id")
          .select((eb) => eb.fn.count("u.id").as("count"))
          .where("u.deleted_at", "is", null)
          .where(sql<boolean>`'WORKER' = ANY(u.roles)`);

        if (authStatus) {
          query = query.where("u.auth_status", "=", authStatus);
          countQuery = countQuery.where("u.auth_status", "=", authStatus);
        }
        if (moderationStatus) {
          query = query.where("w.moderation_status", "=", moderationStatus);
          countQuery = countQuery.where(
            "w.moderation_status",
            "=",
            moderationStatus,
          );
        }

        const result = await fetchCached("workers:admin", cacheId, async () => {
          const [workers, countResult] = await Promise.all([
            query
              .orderBy("u.created_at", "desc")
              .limit(limit)
              .offset(offset)
              .execute(),
            countQuery.executeTakeFirst(),
          ]);

          return {
            data: workers,
            meta: {
              total: Number(countResult?.count || 0),
              page,
              limit,
            },
          };
        });

        return reply.send(result);
      } catch (error: unknown) {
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
    // Includes dual-role workers & excludes job.customer_id to prevent self-assignment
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
            let jobCustomerId: string | null = null;

            if (rawCategoryIds) {
              for (const part of rawCategoryIds.split(",")) {
                const clean = part.trim();
                if (clean) requiredCategoryIdsSet.add(clean);
              }
            }

            if (rawJobId) {
              const job = await db
                .selectFrom("jobs")
                .selectAll()
                .where("id", "=", rawJobId)
                .executeTakeFirst();

              if (job) {
                jobCustomerId = String(job.customer_id);
                const rawJob = job as Record<string, unknown>;

                if (rawJob.category_id) {
                  requiredCategoryIdsSet.add(String(rawJob.category_id));
                }
                if (Array.isArray(rawJob.subcategory_ids)) {
                  for (const subId of rawJob.subcategory_ids) {
                    if (subId) requiredCategoryIdsSet.add(String(subId));
                  }
                }
              }
            }

            const requiredCategoryIds = Array.from(requiredCategoryIdsSet);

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
              if (eligibleWorkerIds.length === 0) return [];
            }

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
              .where("u.deleted_at", "is", null)
              .where(sql<boolean>`'WORKER' = ANY(u.roles)`)
              .where("u.auth_status", "=", "ACTIVE")
              .where("w.moderation_status", "=", "APPROVED");

            if (jobCustomerId) {
              workerQuery = workerQuery.where("u.id", "!=", jobCustomerId);
            }

            if (eligibleWorkerIds !== null) {
              workerQuery = workerQuery.where("u.id", "in", eligibleWorkerIds);
            }

            const activeWorkers = await workerQuery
              .orderBy("w.rating", "desc")
              .orderBy("u.name", "asc")
              .execute();

            if (activeWorkers.length === 0) return [];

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

            return activeWorkers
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
                if (
                  requiredCategoryIds.length > 0 ||
                  requiredCategoryNamesSet.size === 0
                ) {
                  return true;
                }
                const workerLowerNames = new Set(
                  w.categoryNames.map((n) => n.trim().toLowerCase()),
                );
                for (const reqName of requiredCategoryNamesSet) {
                  if (!workerLowerNames.has(reqName)) return false;
                }
                return true;
              });
          },
        );

        return reply.send(workers);
      } catch (error: unknown) {
        req.log.error(error, "Admin Get Active Workers Error");
        return reply
          .status(500)
          .send({ error: "Ошибка получения списка мастеров" });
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
              .innerJoin("workers as w", "u.id", "w.user_id")
              .select([
                "u.id",
                "u.name",
                "u.email",
                "u.mobile",
                "u.image",
                "u.roles",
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
                "w.onboarding_completed",
                "w.onboarding_completed_at",
                "w.rejection_reason",
                "w.rating",
                "w.tax_id",
                "w.payout_details",
                "w.legal_type",
                "w.inn",
                "w.company_name",
                "w.bank_name",
                "w.bank_bik",
                "w.checking_account",
                "w.correspondent_account",
              ])
              .where("u.id", "=", workerId)
              .where("u.deleted_at", "is", null)
              .where(sql<boolean>`'WORKER' = ANY(u.roles)`)
              .executeTakeFirst(),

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
        } catch (error: unknown) {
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
          .where("deleted_at", "is", null)
          .where(sql<boolean>`'WORKER' = ANY(roles)`)
          .returning(["id"])
          .executeTakeFirst();

        if (!updated) {
          return reply.status(404).send({ error: "Мастер не найден" });
        }

        await Promise.all([
          invalidateKeys(`user:${workerId}`),
          invalidatePattern("workers:admin:*"),
        ]);

        return reply.send({
          message: "Статус авторизации обновлен",
          authStatus,
        });
      } catch (error: unknown) {
        if (error instanceof z.ZodError) {
          return reply.status(400).send({ error: error.issues[0]?.message });
        }
        req.log.error(error, "Admin Update Worker Auth Status Error");
        return reply.status(500).send({ error: "Ошибка сервера" });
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
          .where("deleted_at", "is", null)
          .where(sql<boolean>`'WORKER' = ANY(roles)`)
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
            moderation_status: moderationStatus,
            ...(moderationStatus === "APPROVED"
              ? { onboarding_completed: true }
              : {}),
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
            appContext: "WORKER",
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
      } catch (error: unknown) {
        if (error instanceof z.ZodError) {
          return reply.status(400).send({ error: error.issues[0]?.message });
        }
        req.log.error(error, "Admin Worker Moderation Update Error");
        return reply.status(500).send({ error: "Ошибка сервера" });
      }
    });
  });
}
