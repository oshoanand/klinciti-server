import { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import crypto from "node:crypto";
import { z } from "zod";
import { db } from "../db/index.js";
import { verifyAuth, AuthenticatedRequest } from "../middlewares/auth.js";
import { redis } from "../libs/redis.js";
import { exchangeOAuthCode } from "../auth/oauth-providers.js";
import {
  generateOTP,
  validateIdentifier,
  normalizeIdentifier,
  dispatchOTP,
} from "../utils/helper.js";
import { markOAuthCompletedInCache } from "../middlewares/require-completed-oauth.js";

const MAX_OTP_ATTEMPTS = 5;

// ==========================================
//  TYPES & ZOD SCHEMAS
// ==========================================

const IDENTIFIER_ERROR =
  "Введите корректный email или номер телефона (начинается с 7 или 8, 10 цифр)";

const AuthSchema = z.object({
  identifier: z
    .string()
    .min(1)
    .refine(validateIdentifier, { message: IDENTIFIER_ERROR }),
  password: z
    .string()
    .min(8, "Пароль должен содержать минимум 8 символов")
    .regex(/^[a-zA-Z0-9]+$/, "Только латинские буквы и цифры"),
});

const RegisterSchema = z.object({
  firstName: z.string().min(2, "Имя слишком короткое"),
  middleName: z.string().nullable().optional(),
  lastName: z.string().min(2, "Фамилия слишком короткая"),
  identifier: z
    .string()
    .min(1)
    .refine(validateIdentifier, { message: IDENTIFIER_ERROR }),
  password: z
    .string()
    .min(8, "Минимум 8 символов")
    .regex(/^[a-zA-Z0-9]+$/, "Только латинские буквы и цифры"),
  termsAccepted: z.literal(true, {
    message: "Необходимо принять пользовательское соглашение",
  }),
  role: z.enum(["CUSTOMER", "WORKER", "ADMINISTRATOR"]).default("CUSTOMER"),
});

const VerifyOtpSchema = z.preprocess(
  (raw: any) => {
    if (typeof raw !== "object" || raw === null) return raw;
    return {
      ...raw,
      // Accept 'identifier', or fallback to 'mobile', 'phone', or 'email'
      identifier: (raw.identifier ?? raw.mobile ?? raw.phone ?? raw.email ?? "")
        .toString()
        .trim(),
      otp: (raw.otp ?? raw.code ?? "").toString().trim(),
      // Default to "AUTH" if Flutter omits context or sends lowercase
      context: raw.context ? String(raw.context).toUpperCase() : "AUTH",
    };
  },
  z.object({
    identifier: z
      .string()
      .min(1, "Укажите email или номер телефона")
      .refine((val) => {
        const cleaned = val.replace(/[^\d+@a-zA-Z._-]/g, "");
        const isEmail = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleaned);
        const digitsOnly = val.replace(/\D/g, "");
        const isPhone =
          digitsOnly.length === 11 &&
          (digitsOnly.startsWith("7") || digitsOnly.startsWith("8"));
        return isEmail || isPhone;
      }, "Введите корректный email или номер телефона (начинается с 7 или 8, 10 цифр после кода)"),
    otp: z.string().min(4, "Введите код подтверждения"),
    context: z.enum(["AUTH", "REGISTER", "RESET"]).default("AUTH"),
  }),
);

const ForgotPasswordSchema = z.object({
  identifier: z
    .string()
    .min(1)
    .refine(validateIdentifier, { message: IDENTIFIER_ERROR }),
});

const ResetPasswordSchema = z.object({
  identifier: z
    .string()
    .min(1)
    .refine(validateIdentifier, { message: IDENTIFIER_ERROR }),
  otp: z.string().length(6, "Код должен содержать 6 цифр"),
  newPassword: z
    .string()
    .min(8, "Минимум 8 символов")
    .regex(/^[a-zA-Z0-9]+$/, "Только латинские буквы и цифры"),
});

const ProfileOtpSchema = z.object({
  secondaryIdentifier: z
    .string()
    .min(1)
    .refine(validateIdentifier, { message: IDENTIFIER_ERROR }),
  missingMethod: z.enum(["email", "phone"]),
});

const VerifyProfileOtpSchema = z.object({
  secondaryIdentifier: z
    .string()
    .min(1)
    .refine(validateIdentifier, { message: IDENTIFIER_ERROR }),
  missingMethod: z.enum(["email", "phone"]),
  otp: z.string().length(6, "Код должен содержать 6 цифр"),
});

const ResendOtpSchema = z.preprocess(
  (raw: any) => {
    if (typeof raw !== "object" || raw === null) return raw;
    return {
      ...raw,
      identifier: (raw.identifier ?? raw.mobile ?? raw.phone ?? raw.email ?? "")
        .toString()
        .trim(),
      context: raw.context ? String(raw.context).toUpperCase() : "AUTH",
    };
  },
  z.object({
    identifier: z
      .string()
      .min(1, "Укажите email или номер телефона")
      .refine((val) => {
        const cleaned = val.replace(/[^\d+@a-zA-Z._-]/g, "");
        const isEmail = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleaned);
        const digitsOnly = val.replace(/\D/g, "");
        const isPhone =
          digitsOnly.length === 11 &&
          (digitsOnly.startsWith("7") || digitsOnly.startsWith("8"));
        return isEmail || isPhone;
      }, "Введите корректный email или номер телефона (начинается с 7 или 8, 10 цифр)"),
    context: z.enum(["AUTH", "REGISTER", "RESET"]).default("AUTH"),
  }),
);

const OAuthExchangeSchema = z.object({
  provider: z.enum(["YANDEX", "VK", "MAIL_RU"]),
  code: z.string().min(1),
  redirectUri: z.string().min(1),
  codeVerifier: z.string().optional(),
  deviceId: z.string().optional(),
  state: z.string().optional(),
  termsAccepted: z.boolean().optional(),
});

const RussianMobileSchema = z
  .string()
  .trim()
  .refine((val) => /^(7|8)\d{10}$/.test(val.replace(/[\s\-\(\)\+]/g, "")), {
    message: "Введите корректный российский номер телефона",
  });

const SendOAuthPhoneOtpSchema = z.object({
  mobile: RussianMobileSchema,
});

const CompleteOAuthSchema = z.object({
  mobile: RussianMobileSchema.optional(),
  otp: z
    .string()
    .trim()
    .regex(/^\d{6}$/, "Код должен состоять из 6 цифр")
    .optional(),
  termsAccepted: z.boolean(),
});

function timingSafeOtpMatch(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

// ==========================================
// FASTIFY ROUTES
// ==========================================

export default async function authRoutes(fastify: FastifyInstance) {
  // --------------------------------------------------------
  //  CUSTOMER/ WORKER REGISTER
  // --------------------------------------------------------

  fastify.post<{ Body: z.infer<typeof RegisterSchema> }>(
    "/register",
    async (req: FastifyRequest, reply: FastifyReply) => {
      try {
        const {
          identifier,
          password,
          termsAccepted,
          firstName,
          middleName,
          lastName,
          role,
        } = RegisterSchema.parse(req.body);

        const normalizedId = normalizeIdentifier(identifier);
        const isEmail = normalizedId.includes("@");
        const fullName = [lastName, firstName, middleName]
          .filter(Boolean)
          .join(" ");
        const hashedPassword = await bcrypt.hash(password, 10);

        const user = await db.transaction().execute(async (tx) => {
          // 1. Check if user already exists
          const existingUser = await tx
            .selectFrom("users")
            .selectAll()

            .where(isEmail ? "email" : "mobile", "=", normalizedId)
            .forUpdate()
            .executeTakeFirst();

          if (existingUser) {
            // A. User exists. Are they already verified?
            const isVerified = isEmail
              ? existingUser.email_verified !== null
              : existingUser.mobile_verified !== null;

            if (isVerified) throw new Error("USER_ALREADY_EXISTS");

            // B. Unverified user. Update their data and role (in case they made a mistake initially)
            const updatedUser = await tx
              .updateTable("users")
              .set({
                password: hashedPassword,
                terms_accepted: termsAccepted,
                name: fullName,
                role: role,
                updated_at: new Date(),
              })
              .where("id", "=", existingUser.id)
              .returningAll()
              .executeTakeFirstOrThrow();

            // C. Update specific profile tables
            if (role === "CUSTOMER") {
              const profile = await tx
                .selectFrom("customers")
                .select("id")
                .where("user_id", "=", existingUser.id)
                .executeTakeFirst();
              if (profile) {
                await tx
                  .updateTable("customers")
                  .set({
                    first_name: firstName || null,
                    middle_name: middleName || null,
                    last_name: lastName || null,
                  })
                  .where("user_id", "=", existingUser.id)
                  .execute();
              } else {
                await tx
                  .insertInto("customers")
                  .values({
                    user_id: existingUser.id,
                    first_name: firstName || null,
                    middle_name: middleName || null,
                    last_name: lastName || null,
                  })
                  .execute();
              }
            } else if (role === "WORKER") {
              const profile = await tx
                .selectFrom("workers")
                .select("id")
                .where("user_id", "=", existingUser.id)
                .executeTakeFirst();
              if (profile) {
                await tx
                  .updateTable("workers")
                  .set({
                    first_name: firstName || null,
                    middle_name: middleName || null,
                    last_name: lastName || null,
                  })
                  .where("user_id", "=", existingUser.id)
                  .execute();
              } else {
                await tx
                  .insertInto("workers")
                  .values({
                    user_id: existingUser.id,
                    first_name: firstName || null,
                    middle_name: middleName || null,
                    last_name: lastName || null,
                    has_vehicle: false,
                    moderation_status: "INCOMPLETE",
                  })
                  .execute();
              }
            }

            return updatedUser;
          } else {
            // 2. Insert completely new User
            const newUser = await tx
              .insertInto("users")
              .values({
                email: isEmail ? normalizedId : null,
                mobile: !isEmail ? normalizedId : null,
                password: hashedPassword,
                name: fullName,
                role: role,
                terms_accepted: termsAccepted,
                auth_status: "PENDING",
              })
              .returningAll()
              .executeTakeFirstOrThrow();

            // 3. Create initial profile based on Role
            if (role === "CUSTOMER") {
              await tx
                .insertInto("customers")
                .values({
                  user_id: newUser.id,
                  first_name: firstName || null,
                  middle_name: middleName || null,
                  last_name: lastName || null,
                })
                .execute();
            } else if (role === "WORKER") {
              await tx
                .insertInto("workers")
                .values({
                  user_id: newUser.id,
                  first_name: firstName || null,
                  middle_name: middleName || null,
                  last_name: lastName || null,
                  has_vehicle: false, // Default
                  moderation_status: "INCOMPLETE", // Requires Step 2, 3, and 4
                })
                .execute();
            }

            return newUser;
          }
        });

        // 4. Dispatch verification OTP
        const otp = generateOTP();
        await redis.set(`otp:${normalizedId}`, otp, "EX", 300);
        await dispatchOTP(isEmail, normalizedId, otp);

        return reply.status(201).send({
          message: "Регистрация успешна. Код отправлен.",
          userId: user.id,
          role: user.role,
        });
      } catch (error: any) {
        if (error.message === "USER_ALREADY_EXISTS") {
          return reply
            .status(400)
            .send({ error: "Пользователь с такими данными уже существует!" });
        }
        if (error instanceof z.ZodError) {
          // Safely return the first Zod error message
          return reply.status(400).send({ error: error.issues[0]?.message });
        }
        req.log.error(error, "Registration Error");
        return reply.status(500).send({ error: "Внутренняя ошибка сервера" });
      }
    },
  );

  // --------------------------------------------------------
  // CUSTOMER/WORKER LOGIN
  // --------------------------------------------------------

  fastify.post<{ Body: z.infer<typeof AuthSchema> }>(
    "/login",
    async (req, reply) => {
      try {
        const { identifier, password } = AuthSchema.parse(req.body);
        const normalizedId = normalizeIdentifier(identifier);
        const isEmail = normalizedId.includes("@");

        // 1. Fetch User and BOTH potential profiles using aliases
        const user = await db
          .selectFrom("users")
          .leftJoin("customers", "users.id", "customers.user_id")
          .leftJoin("workers", "users.id", "workers.user_id")
          .select([
            "users.id",
            "users.password",
            "users.role",
            "users.email",
            "users.mobile",
            "users.image",
            "users.auth_status",
            "users.email_verified",
            "users.mobile_verified",

            // Customer profile fields
            "customers.first_name as c_first",
            "customers.last_name as c_last",
            "customers.middle_name as c_mid",

            // Worker profile fields
            "workers.first_name as w_first",
            "workers.last_name as w_last",
            "workers.middle_name as w_mid",
            "workers.moderation_status",
          ])
          .where(isEmail ? "users.email" : "users.mobile", "=", normalizedId)
          .executeTakeFirst();

        // 2. Validate Credentials
        if (!user || !user.password) {
          return reply.status(401).send({ error: "Неверный логин или пароль" });
        }

        const validPassword = await bcrypt.compare(password, user.password);
        if (!validPassword) {
          return reply.status(401).send({ error: "Неверный логин или пароль" });
        }

        // 3. Ensure role is allowed for this endpoint
        if (user.role !== "CUSTOMER" && user.role !== "WORKER") {
          return reply.status(403).send({
            error:
              "Доступ запрещен. Это приложение только для клиентов и исполнителей.",
          });
        }

        // 4. Handle Deletions and Role-Based Blocking
        if (user.auth_status === "DELETED") {
          return reply.status(403).send({ error: "Аккаунт удален" });
        }

        if (user.auth_status === "BLOCKED") {
          if (user.role === "WORKER") {
            // Workers are BLOCKED by default until approved.
            // We MUST allow them to login if they are INCOMPLETE or PENDING or REJECTED so they can finish onboarding.

            if (user.moderation_status === "APPROVED") {
              // If they are approved but BLOCKED, a human admin manually banned them.
              return reply
                .status(403)
                .send({ error: "Аккаунт заблокирован администратором" });
            }
          } else {
            // Customers don't have moderation states, so BLOCKED means strictly banned.
            return reply.status(403).send({ error: "Аккаунт заблокирован" });
          }
        }

        // 5. Verify Phone / Email (OTP Check)
        const isVerified = isEmail
          ? user.email_verified !== null
          : user.mobile_verified !== null;

        if (!isVerified) {
          const otp = generateOTP();
          await redis.set(`otp:${normalizedId}`, otp, "EX", 300);
          await dispatchOTP(isEmail, normalizedId, otp);

          return reply.status(200).send({
            id: user.id,
            needsVerification: true,
            method: isEmail ? "email" : "mobile",
          });
        }

        // 6. Generate Session Token
        const token = jwt.sign(
          { id: user.id, role: user.role },
          process.env.JWT_SECRET || "supersecretjwtkey",
          { expiresIn: "30d" },
        );

        // 7. Format dynamic name based on role
        const firstName =
          user.role === "CUSTOMER" ? user.c_first : user.w_first;
        const middleName = user.role === "CUSTOMER" ? user.c_mid : user.w_mid;
        const lastName = user.role === "CUSTOMER" ? user.c_last : user.w_last;
        const formattedName =
          `${lastName || ""} ${firstName || ""} ${middleName || ""}`.trim();

        // 8. Send Successful Response
        return reply.status(200).send({
          token,
          user: {
            id: user.id,
            role: user.role,
            email: user.email,
            mobile: user.mobile,
            image: user.image,
            name: formattedName,
            needsVerification: false,
            // Expose moderation status for frontend routing (e.g., redirect to "Waiting for Approval" screen)
            moderationStatus:
              user.role === "WORKER" ? user.moderation_status : undefined,
          },
        });
      } catch (error: any) {
        if (error instanceof z.ZodError) {
          // Safely return the first Zod error message
          return reply.status(400).send({ error: error.issues[0]?.message });
        }
        req.log.error(error, "Login Error");
        return reply.status(500).send({ error: "Внутренняя ошибка сервера" });
      }
    },
  );

  // --------------------------------------------------------
  //  ADMIN LOGIN
  // --------------------------------------------------------
  fastify.post<{ Body: z.infer<typeof AuthSchema> }>(
    "/admin/login",
    async (req, reply) => {
      try {
        const { identifier, password } = AuthSchema.parse(req.body);
        const normalizedId = normalizeIdentifier(identifier);
        const isEmail = normalizedId.includes("@");

        const user = await db
          .selectFrom("users")
          .leftJoin("admins", "users.id", "admins.user_id")
          .select([
            "users.id",
            "users.email",
            "users.mobile",
            "users.password",
            "users.role",
            "users.image",
            "users.auth_status",
            "users.email_verified",
            "users.mobile_verified",
            "admins.first_name",
            "admins.last_name",
            "admins.middle_name",
          ])
          .where(isEmail ? "users.email" : "users.mobile", "=", normalizedId)
          .executeTakeFirst();

        console.log(user);
        console.log(user?.password);

        if (!user || !user.password) {
          return reply.status(401).send({ error: "Неверный логин или пароль" });
        }

        if (user.role !== "ADMINISTRATOR") {
          req.log.warn(
            `Unauthorized access attempt to Admin portal by role: ${user.role}`,
          );
          return reply.status(403).send({
            error: "Отказано в доступе: требуются права администратора",
          });
        }

        if (user.auth_status === "BLOCKED" || user.auth_status === "DELETED") {
          return reply
            .status(403)
            .send({ error: "Аккаунт заблокирован или удален" });
        }

        const isPasswordValid = await bcrypt.compare(password, user.password);
        console.log(isPasswordValid);
        if (!isPasswordValid) {
          return reply.status(401).send({ error: "Неверный логин или пароль" });
        }

        // Verify Phone / Email (OTP Check)
        const isVerified = isEmail
          ? user.email_verified !== null
          : user.mobile_verified !== null;

        if (!isVerified) {
          const otp = generateOTP();
          await redis.set(`otp:${normalizedId}`, otp, "EX", 300);
          await dispatchOTP(isEmail, normalizedId, otp);

          return reply.status(200).send({
            id: user.id,
            needsVerification: true,
            method: isEmail ? "email" : "mobile",
          });
        }

        //  Generate Session Token
        const token = jwt.sign(
          { id: user.id, role: user.role },
          process.env.JWT_SECRET || "supersecretjwtkey",
          { expiresIn: "30d" },
        );

        //  Send Successful Response
        return reply.status(200).send({
          token,
          user: {
            id: user.id,
            role: user.role,
            email: user.email,
            mobile: user.mobile,
            image: user.image,
            name: `${user.last_name || ""} ${user.first_name || ""} ${user.middle_name || ""}`.trim(),
            needsVerification: false,
          },
        });
      } catch (error: any) {
        if (error instanceof z.ZodError) {
          return reply
            .status(400)
            .send({ error: "Validation Error", details: error.message });
        }
        req.log.error("Admin Login Error:", error);
        return reply.status(500).send({ error: "Внутренняя ошибка сервера" });
      }
    },
  );
  // --------------------------------------------------------
  // VERIFY OTP (AUTH, REGISTER, RESET)
  // --------------------------------------------------------
  fastify.post<{ Body: z.infer<typeof VerifyOtpSchema> }>(
    "/verify-otp",
    async (req, reply) => {
      try {
        const { identifier, otp, context } = VerifyOtpSchema.parse(req.body);
        const normalizedId = normalizeIdentifier(identifier);
        const isEmail = normalizedId.includes("@");

        const redisKey =
          context === "RESET"
            ? `reset_otp:${normalizedId}`
            : `otp:${normalizedId}`;
        const attemptsKey = `otp_attempts:${redisKey}`;

        const cachedOtp = await redis.get(redisKey);

        if (!cachedOtp) {
          return reply
            .status(400)
            .send({ error: "Неверный или просроченный код" });
        }

        if (!timingSafeOtpMatch(cachedOtp, otp)) {
          const attempts = await redis.incr(attemptsKey);
          if (attempts === 1) {
            await redis.expire(attemptsKey, 600);
          }

          if (attempts >= MAX_OTP_ATTEMPTS) {
            await redis.del(redisKey, attemptsKey);
            return reply.status(429).send({
              error:
                "Превышено число попыток. Запросите новый код подтверждения.",
            });
          }

          return reply
            .status(400)
            .send({ error: "Неверный или просроченный код" });
        }

        if (context === "RESET") {
          await redis.del(attemptsKey);
          return reply.status(200).send({ message: "Код подтвержден" });
        }

        const nowIso = new Date().toISOString();
        const updatedUser = await db
          .updateTable("users")
          .set(
            isEmail
              ? {
                  email_verified: nowIso,
                  auth_status: "ACTIVE",
                  updated_at: nowIso,
                }
              : {
                  mobile_verified: nowIso,
                  auth_status: "ACTIVE",
                  updated_at: nowIso,
                },
          )
          .where(isEmail ? "email" : "mobile", "=", normalizedId)
          .returningAll()
          .executeTakeFirst();

        if (!updatedUser) {
          return reply.status(404).send({ error: "Пользователь не найден" });
        }

        await redis.del(redisKey, attemptsKey);

        const jwtSecret = process.env.JWT_SECRET;
        if (!jwtSecret && process.env.NODE_ENV === "production") {
          throw new Error("JWT_SECRET must be set in production");
        }

        const token = jwt.sign(
          { id: updatedUser.id, role: updatedUser.role },
          jwtSecret || "supersecretjwtkey",
          { expiresIn: "30d" },
        );

        return reply.status(200).send({
          message: "Успешная верификация",
          token,
          user: {
            id: updatedUser.id,
            email: updatedUser.email,
            mobile: updatedUser.mobile,
            name: updatedUser.name,
            role: updatedUser.role,
            auth_status: updatedUser.auth_status,
            moderationStatus:
              (updatedUser as any).moderation_status ?? "INCOMPLETE",
            onboardingStep: (updatedUser as any).onboarding_step ?? 1,
          },
        });
      } catch (error: any) {
        if (error instanceof z.ZodError) {
          const firstIssue =
            error.issues[0]?.message || "Ошибка валидации данных";
          req.log.warn(
            { issues: error.issues, body: req.body },
            "Verify OTP Validation Failed",
          );
          return reply.status(400).send({
            error: firstIssue,
            details: error.issues,
          });
        }
        req.log.error(error, "Verify OTP Error");
        return reply.status(500).send({ error: "Внутренняя ошибка сервера" });
      }
    },
  );

  // --------------------------------------------------------
  // RESEND OTP (AUTH, REGISTER, RESET) WITH 50s COOLDOWN
  // --------------------------------------------------------
  fastify.post<{ Body: z.infer<typeof ResendOtpSchema> }>(
    "/resend-otp",
    async (req, reply) => {
      try {
        const { identifier, context } = ResendOtpSchema.parse(req.body);
        const normalizedId = normalizeIdentifier(identifier);
        const isEmail = normalizedId.includes("@");

        // 1. Check 50-second server-side rate-limit cooldown in Redis
        const cooldownKey = `otp_cooldown:${normalizedId}`;
        const remainingTtl = await redis.ttl(cooldownKey);

        if (remainingTtl > 0) {
          return reply.status(429).send({
            error: `Повторная отправка возможна через ${remainingTtl} сек.`,
            retryAfter: remainingTtl,
          });
        }

        // 2. Verify user exists in DB before dispatching OTP
        const user = await db
          .selectFrom("users")
          .select(["id", "name", "email", "mobile", "auth_status"])
          .where(isEmail ? "email" : "mobile", "=", normalizedId)
          .executeTakeFirst();

        if (!user) {
          return reply.status(404).send({
            error: "Пользователь с такими данными не найден",
          });
        }

        // 3. Generate a cryptographically secure 6-digit OTP
        const otp = generateOTP();

        const redisKey =
          context === "RESET"
            ? `reset_otp:${normalizedId}`
            : `otp:${normalizedId}`;
        const attemptsKey = `otp_attempts:${redisKey}`;

        // 4. Reserve cooldown & store OTP before dispatching (prevents concurrent spam)
        await Promise.all([
          redis.set(redisKey, otp, "EX", 600),
          redis.set(cooldownKey, "1", "EX", 50),
          redis.del(attemptsKey),
        ]);

        try {
          await dispatchOTP(isEmail, normalizedId, otp);
        } catch (dispatchError) {
          // Roll back cooldown & unused OTP if sms-gate.app / email failed
          await redis.del(cooldownKey, redisKey);
          throw dispatchError;
        }

        req.log.info(
          {
            identifier: normalizedId,
            context,
            channel: isEmail ? "email" : "sms",
          },
          "OTP resent successfully",
        );

        return reply.status(200).send({
          message: "Новый код подтверждения успешно отправлен",
          cooldownSeconds: 50,
        });
      } catch (error: any) {
        if (error instanceof z.ZodError) {
          const firstIssue =
            error.issues[0]?.message || "Некорректные данные запроса";
          return reply.status(400).send({
            error: firstIssue,
            details: error.issues,
          });
        }
        req.log.error(error, "Resend OTP Error");
        return reply
          .status(500)
          .send({ error: "Не удалось отправить код повторно" });
      }
    },
  );

  // --------------------------------------------------------
  //  REQUEST PROFILE OTP (Link Secondary Email / Phone)
  // --------------------------------------------------------
  fastify.post<{ Body: z.infer<typeof ProfileOtpSchema> }>(
    "/request-profile-otp",
    { preHandler: [verifyAuth] },
    async (req: FastifyRequest, reply: FastifyReply) => {
      try {
        const userId = req.userId;
        if (!userId) {
          return reply.status(401).send({ error: "Unauthorized" });
        }

        const { secondaryIdentifier, missingMethod } = ProfileOtpSchema.parse(
          req.body,
        );
        const normalizedId = normalizeIdentifier(secondaryIdentifier);

        const existingUser = await db
          .selectFrom("users")
          .select("id")
          .where(
            missingMethod === "email" ? "email" : "mobile",
            "=",
            normalizedId,
          )
          .executeTakeFirst();

        if (existingUser) {
          const msg = `${
            missingMethod === "email" ? "Email" : "Телефон"
          } уже привязан к другому аккаунту`;
          return reply.status(400).send({ error: msg, message: msg });
        }

        const otp = generateOTP();
        await redis.set(`profile_otp:${normalizedId}`, otp, "EX", 300);

        await dispatchOTP(missingMethod === "email", normalizedId, otp);

        return reply.status(200).send({ message: "Код отправлен" });
      } catch (error: any) {
        if (error instanceof z.ZodError) {
          return reply.status(400).send({ error: error.message });
        }
        req.log.error("Request Profile OTP Error:", error);
        return reply.status(500).send({ error: "Внутренняя ошибка сервера" });
      }
    },
  );

  // --------------------------------------------------------
  // VERIFY PROFILE OTP (Confirm Secondary Email / Phone)
  // --------------------------------------------------------
  fastify.post<{ Body: z.infer<typeof VerifyProfileOtpSchema> }>(
    "/verify-profile-otp",
    { preHandler: [verifyAuth] },
    async (req: FastifyRequest, reply: FastifyReply) => {
      try {
        const userId = req.userId;
        if (!userId) {
          return reply.status(401).send({ error: "Unauthorized" });
        }

        const { secondaryIdentifier, missingMethod, otp } =
          VerifyProfileOtpSchema.parse(req.body);
        const normalizedId = normalizeIdentifier(secondaryIdentifier);

        const cachedOtp = await redis.get(`profile_otp:${normalizedId}`);
        if (!cachedOtp || cachedOtp !== otp) {
          return reply
            .status(400)
            .send({ error: "Неверный или просроченный код" });
        }

        const nowIso = new Date().toISOString();
        await db
          .updateTable("users")
          .set(
            missingMethod === "email"
              ? {
                  email: normalizedId,
                  email_verified: nowIso,
                  updated_at: nowIso,
                }
              : {
                  mobile: normalizedId,
                  mobile_verified: nowIso,
                  updated_at: nowIso,
                },
          )
          .where("id", "=", String(userId))
          .execute();

        await redis.del(`profile_otp:${normalizedId}`);

        return reply.status(200).send({
          message: `${
            missingMethod === "email" ? "Email" : "Телефон"
          } успешно подтвержден и привязан`,
        });
      } catch (error: any) {
        if (error instanceof z.ZodError) {
          return reply.status(400).send({ error: error.message });
        }
        req.log.error("Verify Profile OTP Error:", error);
        return reply.status(500).send({ error: "Внутренняя ошибка сервера" });
      }
    },
  );

  // --------------------------------------------------------
  // FORGOT PASSWORD
  // --------------------------------------------------------
  fastify.post<{ Body: z.infer<typeof ForgotPasswordSchema> }>(
    "/forgot-password",
    async (req, reply) => {
      try {
        const { identifier } = ForgotPasswordSchema.parse(req.body);
        const normalizedId = normalizeIdentifier(identifier);
        const isEmail = normalizedId.includes("@");

        const user = await db
          .selectFrom("users")
          .select(["id", "auth_status"])
          .where(isEmail ? "email" : "mobile", "=", normalizedId)
          .executeTakeFirst();

        if (!user) {
          return reply.status(404).send({ error: "Пользователь не найден" });
        }
        if (user.auth_status === "BLOCKED") {
          return reply.status(403).send({ error: "Аккаунт заблокирован" });
        }

        const otp = generateOTP();
        await redis.set(`reset_otp:${normalizedId}`, otp, "EX", 300);

        await dispatchOTP(isEmail, normalizedId, otp);

        return reply
          .status(200)
          .send({ message: "Код для сброса пароля отправлен" });
      } catch (error: any) {
        if (error instanceof z.ZodError) {
          return reply.status(400).send({ error: error.message });
        }
        req.log.error("Forgot Password Error:", error);
        return reply.status(500).send({ error: "Внутренняя ошибка сервера" });
      }
    },
  );

  // --------------------------------------------------------
  //  RESET PASSWORD
  // --------------------------------------------------------
  fastify.post<{ Body: z.infer<typeof ResetPasswordSchema> }>(
    "/reset-password",
    async (req, reply) => {
      try {
        const { identifier, otp, newPassword } = ResetPasswordSchema.parse(
          req.body,
        );
        const normalizedId = normalizeIdentifier(identifier);
        const isEmail = normalizedId.includes("@");

        const cachedOtp = await redis.get(`reset_otp:${normalizedId}`);
        if (!cachedOtp || cachedOtp !== otp) {
          return reply
            .status(400)
            .send({ error: "Сессия сброса истекла или код неверен" });
        }

        const hashedPassword = await bcrypt.hash(newPassword, 10);

        await db
          .updateTable("users")
          .set({
            password: hashedPassword,
            updated_at: new Date().toISOString(),
          })
          .where(isEmail ? "email" : "mobile", "=", normalizedId)
          .execute();

        await redis.del(`reset_otp:${normalizedId}`);

        return reply.status(200).send({ message: "Пароль успешно изменен" });
      } catch (error: any) {
        if (error instanceof z.ZodError) {
          return reply.status(400).send({ error: error.message });
        }
        req.log.error("Reset Password Error:", error);
        return reply.status(500).send({ error: "Внутренняя ошибка сервера" });
      }
    },
  );

  // --------------------------------------------------------
  // OAUTH LOGIN / REGISTER (YANDEX ID, VK ID, MAIL.RU)
  // Uses existing NextAuth-compatible `accounts` table
  // --------------------------------------------------------
  fastify.post<{ Body: z.infer<typeof OAuthExchangeSchema> }>(
    "/oauth/exchange",
    async (req, reply) => {
      try {
        const payload = OAuthExchangeSchema.parse(req.body);
        const oauth = await exchangeOAuthCode(payload);
        const nowIso = new Date().toISOString();

        const user = await db.transaction().execute(async (trx) => {
          // 1. Lookup existing link in `accounts`
          const existingAccount = await trx
            .selectFrom("accounts")
            .select(["id", "user_id", "refresh_token"])
            .where("provider", "=", oauth.providerKey)
            .where("provider_account_id", "=", oauth.providerAccountId)
            .executeTakeFirst();

          let matchedUser = existingAccount
            ? await trx
                .selectFrom("users")
                .selectAll()
                .where("id", "=", existingAccount.user_id)
                .where("deleted_at", "is", null)
                .executeTakeFirst()
            : undefined;

          // 2. Fallback account linking by verified mobile or email
          if (!matchedUser && oauth.mobile && oauth.mobileVerified) {
            matchedUser = await trx
              .selectFrom("users")
              .selectAll()
              .where("mobile", "=", oauth.mobile)
              .where("deleted_at", "is", null)
              .executeTakeFirst();
          }

          if (!matchedUser && oauth.email && oauth.emailVerified) {
            matchedUser = await trx
              .selectFrom("users")
              .selectAll()
              .where("email", "=", oauth.email)
              .where("deleted_at", "is", null)
              .executeTakeFirst();
          }

          const upsertAccountRow = async (userId: string) => {
            await trx
              .insertInto("accounts")
              .values({
                user_id: userId,
                type: oauth.tokens.type,
                provider: oauth.providerKey,
                provider_account_id: oauth.providerAccountId,
                access_token: oauth.tokens.accessToken,
                refresh_token:
                  oauth.tokens.refreshToken ??
                  existingAccount?.refresh_token ??
                  null,
                expires_at: oauth.tokens.expiresAt,
                token_type: oauth.tokens.tokenType,
                scope: oauth.tokens.scope,
                id_token: oauth.tokens.idToken,
                session_state: oauth.tokens.sessionState,
              })
              .onConflict((oc) =>
                oc.columns(["provider", "provider_account_id"]).doUpdateSet({
                  access_token: oauth.tokens.accessToken,
                  refresh_token:
                    oauth.tokens.refreshToken ??
                    existingAccount?.refresh_token ??
                    null,
                  expires_at: oauth.tokens.expiresAt,
                  token_type: oauth.tokens.tokenType,
                  scope: oauth.tokens.scope,
                  id_token: oauth.tokens.idToken,
                  session_state: oauth.tokens.sessionState,
                }),
              )
              .execute();
          };

          // 3a. Existing user -> verify role, backfill missing profile fields, upsert `accounts`
          if (matchedUser) {
            if (matchedUser.role !== "CUSTOMER") {
              throw new Error("ROLE_MISMATCH");
            }

            await upsertAccountRow(matchedUser.id);

            const hasMobile = Boolean(matchedUser.mobile || oauth.mobile);
            const hasTerms = Boolean(
              matchedUser.terms_accepted || payload.termsAccepted,
            );

            return await trx
              .updateTable("users")
              .set({
                email: matchedUser.email ?? oauth.email,
                mobile: matchedUser.mobile ?? oauth.mobile,
                name: matchedUser.name ?? oauth.fullName,
                image: matchedUser.image ?? oauth.avatarUrl,
                email_verified:
                  matchedUser.email_verified ??
                  (oauth.emailVerified ? nowIso : null),
                mobile_verified:
                  matchedUser.mobile_verified ??
                  (oauth.mobileVerified ? nowIso : null),
                terms_accepted: hasTerms,
                oauth_completed:
                  matchedUser.oauth_completed || (hasMobile && hasTerms),
                auth_status: "ACTIVE",
                updated_at: nowIso,
              })
              .where("id", "=", matchedUser.id)
              .returningAll()
              .executeTakeFirstOrThrow();
          }

          // 3b. New Customer -> create `users`, `customers`, and `accounts`
          const hasMobile = Boolean(oauth.mobile);
          const hasTerms = Boolean(payload.termsAccepted);

          const createdUser = await trx
            .insertInto("users")
            .values({
              email: oauth.email,
              mobile: oauth.mobile,
              name: oauth.fullName,
              password: null,
              image: oauth.avatarUrl,
              role: "CUSTOMER",
              email_verified: oauth.emailVerified ? nowIso : null,
              mobile_verified: oauth.mobileVerified ? nowIso : null,
              terms_accepted: hasTerms,
              auth_status: "ACTIVE",
              oauth_completed: hasMobile && hasTerms,
              auth_provider: oauth.providerKey,
              updated_at: nowIso,
            })
            .returningAll()
            .executeTakeFirstOrThrow();

          await trx
            .insertInto("customers")
            .values({
              user_id: createdUser.id,
              first_name: oauth.firstName,
              middle_name: null,
              last_name: oauth.lastName,
              city: null,
              address: null,
              description: null,
              background_image: null,
              date_of_birth: oauth.dateOfBirth
                ? oauth.dateOfBirth.toISOString()
                : null,
              gender: oauth.gender,
              default_payment_method: "CARD",
            })
            .execute();

          await upsertAccountRow(createdUser.id);

          return createdUser;
        });

        const jwtSecret = process.env.JWT_SECRET;
        if (!jwtSecret && process.env.NODE_ENV === "production") {
          throw new Error("JWT_SECRET must be set in production");
        }

        const token = jwt.sign(
          { id: user.id, role: user.role },
          jwtSecret || "supersecretjwtkey",
          { expiresIn: "30d" },
        );

        return reply.status(200).send({
          message: "Успешный вход",
          token,
          requiresOnboarding: !user.oauth_completed,
          user: {
            id: user.id,
            email: user.email,
            mobile: user.mobile,
            name: user.name,
            image: user.image,
            role: user.role,
            auth_status: user.auth_status,
            auth_provider: user.auth_provider,
            oauth_completed: user.oauth_completed,
            terms_accepted: user.terms_accepted,
          },
        });
      } catch (error: any) {
        if (error instanceof z.ZodError) {
          return reply.status(400).send({
            error: error.issues[0]?.message || "Ошибка валидации данных",
            details: error.issues,
          });
        }
        if (error instanceof Error && error.message === "ROLE_MISMATCH") {
          return reply.status(403).send({
            error:
              "Этот аккаунт зарегистрирован как исполнитель. Используйте приложение для исполнителей.",
          });
        }
        req.log.error(error, "OAuth Exchange Error");
        return reply
          .status(401)
          .send({ error: "Не удалось выполнить вход через внешний сервис" });
      }
    },
  );

  // --------------------------------------------------------
  // SEND SMS OTP TO VERIFY PHONE FOR OAUTH CUSTOMER
  // --------------------------------------------------------
  fastify.post<{ Body: z.infer<typeof SendOAuthPhoneOtpSchema> }>(
    "/oauth/send-phone-otp",
    { preHandler: [verifyAuth] },
    async (req, reply) => {
      try {
        const userId = String(req.userId!);
        const { mobile } = SendOAuthPhoneOtpSchema.parse(req.body);
        const normalizedMobile = normalizeIdentifier(mobile);

        // 1. Check 50s cooldown on both user and target phone (anti-SMS toll fraud)
        const userCooldownKey = `oauth_phone_cooldown:${userId}`;
        const phoneCooldownKey = `otp_cooldown:${normalizedMobile}`;
        const [userTtl, phoneTtl] = await Promise.all([
          redis.ttl(userCooldownKey),
          redis.ttl(phoneCooldownKey),
        ]);
        const remainingTtl = Math.max(userTtl, phoneTtl);

        if (remainingTtl > 0) {
          return reply.status(429).send({
            error: `Повторная отправка возможна через ${remainingTtl} сек.`,
            retryAfter: remainingTtl,
          });
        }

        // 2. Verify active customer exists
        const currentUser = await db
          .selectFrom("users")
          .select(["id", "role", "mobile", "mobile_verified"])
          .where("id", "=", userId)
          .where("deleted_at", "is", null)
          .executeTakeFirst();

        if (!currentUser) {
          return reply.status(404).send({ error: "Пользователь не найден" });
        }
        if (currentUser.role !== "CUSTOMER") {
          return reply.status(403).send({ error: "Доступ запрещен" });
        }

        // 3. Reject if another active account already owns this mobile number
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

        // 4. Generate & store OTP scoped to (userId + mobile) for 10 minutes
        const otp = generateOTP();
        const otpKey = `oauth_phone_otp:${userId}:${normalizedMobile}`;
        const attemptsKey = `oauth_phone_attempts:${userId}:${normalizedMobile}`;

        await Promise.all([
          redis.set(otpKey, otp, "EX", 600),
          redis.set(userCooldownKey, "1", "EX", 50),
          redis.set(phoneCooldownKey, "1", "EX", 50),
          redis.del(attemptsKey),
        ]);

        try {
          await dispatchOTP(false, normalizedMobile, otp);
        } catch (dispatchError) {
          await redis.del(otpKey, userCooldownKey, phoneCooldownKey);
          throw dispatchError;
        }

        req.log.info(
          { userId, mobile: normalizedMobile },
          "OAuth phone verification OTP sent",
        );

        return reply.status(200).send({
          message: "Код подтверждения отправлен по SMS",
          cooldownSeconds: 50,
        });
      } catch (error: unknown) {
        if (error instanceof z.ZodError) {
          return reply.status(400).send({
            error: error.issues[0]?.message || "Некорректный номер телефона",
            details: error.issues,
          });
        }
        req.log.error(error, "Send OAuth Phone OTP Error");
        return reply
          .status(500)
          .send({ error: "Не удалось отправить SMS с кодом" });
      }
    },
  );

  // --------------------------------------------------------
  // COMPLETE OAUTH ONBOARDING (VERIFY PHONE + ACCEPT TERMS)
  // --------------------------------------------------------
  fastify.patch<{ Body: z.infer<typeof CompleteOAuthSchema> }>(
    "/oauth/complete",
    { preHandler: [verifyAuth] },
    async (req, reply) => {
      try {
        const userId = String(req.userId!);
        const body = CompleteOAuthSchema.parse(req.body);

        const currentUser = await db
          .selectFrom("users")
          .selectAll()
          .where("id", "=", userId)
          .where("deleted_at", "is", null)
          .executeTakeFirst();

        if (!currentUser) {
          return reply.status(404).send({ error: "Пользователь не найден" });
        }
        if (currentUser.role !== "CUSTOMER") {
          return reply.status(403).send({ error: "Доступ запрещен" });
        }

        if (!currentUser.terms_accepted && !body.termsAccepted) {
          return reply.status(400).send({
            error: "Необходимо принять Пользовательское соглашение",
          });
        }

        const normalizedInputMobile = body.mobile
          ? normalizeIdentifier(body.mobile)
          : null;

        const hasVerifiedMobile = Boolean(
          currentUser.mobile && currentUser.mobile_verified,
        );
        const isChangingMobile =
          normalizedInputMobile !== null &&
          normalizedInputMobile !== currentUser.mobile;
        const needsPhoneVerification = !hasVerifiedMobile || isChangingMobile;

        const nowIso = new Date().toISOString();
        let finalMobile = currentUser.mobile;
        let finalMobileVerified = currentUser.mobile_verified;
        let otpKeyToDelete: string | null = null;
        let attemptsKeyToDelete: string | null = null;

        if (needsPhoneVerification) {
          if (!normalizedInputMobile) {
            return reply.status(400).send({
              error: "Укажите номер телефона для завершения регистрации",
            });
          }
          if (!body.otp) {
            return reply.status(400).send({
              error: "Введите 6-значный код из SMS",
            });
          }

          const otpKey = `oauth_phone_otp:${userId}:${normalizedInputMobile}`;
          const attemptsKey = `oauth_phone_attempts:${userId}:${normalizedInputMobile}`;
          const cachedOtp = await redis.get(otpKey);

          if (!cachedOtp) {
            return reply
              .status(400)
              .send({ error: "Неверный или просроченный код" });
          }

          if (!timingSafeOtpMatch(cachedOtp, body.otp)) {
            const attempts = await redis.incr(attemptsKey);
            if (attempts === 1) {
              await redis.expire(attemptsKey, 600);
            }
            if (attempts >= MAX_OTP_ATTEMPTS) {
              await redis.del(otpKey, attemptsKey);
              return reply.status(429).send({
                error:
                  "Превышено число попыток. Запросите новый код подтверждения.",
              });
            }
            return reply
              .status(400)
              .send({ error: "Неверный или просроченный код" });
          }

          // Re-check uniqueness right before writing (prevents race condition)
          const existingOwner = await db
            .selectFrom("users")
            .select(["id"])
            .where("mobile", "=", normalizedInputMobile)
            .where("id", "!=", userId)
            .where("deleted_at", "is", null)
            .executeTakeFirst();

          if (existingOwner) {
            return reply.status(409).send({
              error: "Этот номер телефона уже привязан к другому аккаунту",
            });
          }

          finalMobile = normalizedInputMobile;
          finalMobileVerified = nowIso;
          otpKeyToDelete = otpKey;
          attemptsKeyToDelete = attemptsKey;
        }

        const updatedUser = await db
          .updateTable("users")
          .set({
            mobile: finalMobile,
            mobile_verified: finalMobileVerified,
            terms_accepted: true,
            oauth_completed: true,
            auth_status: "ACTIVE",
            updated_at: nowIso,
          })
          .where("id", "=", userId)
          .returningAll()
          .executeTakeFirstOrThrow();

        await markOAuthCompletedInCache(userId);

        if (otpKeyToDelete && attemptsKeyToDelete) {
          await redis.del(otpKeyToDelete, attemptsKeyToDelete);
        }

        return reply.status(200).send({
          message: "Регистрация успешно завершена",
          user: {
            id: updatedUser.id,
            email: updatedUser.email,
            mobile: updatedUser.mobile,
            name: updatedUser.name,
            image: updatedUser.image,
            role: updatedUser.role,
            auth_status: updatedUser.auth_status,
            auth_provider: updatedUser.auth_provider,
            terms_accepted: updatedUser.terms_accepted,
            oauth_completed: updatedUser.oauth_completed,
          },
        });
      } catch (error: any) {
        if (error instanceof z.ZodError) {
          return reply.status(400).send({
            error: error.issues[0]?.message || "Ошибка валидации данных",
            details: error.issues,
          });
        }
        // PostgreSQL unique_violation fallback on users.mobile
        if (error?.code === "23505") {
          return reply.status(409).send({
            error: "Этот номер телефона уже привязан к другому аккаунту",
          });
        }
        req.log.error(error, "Complete OAuth Error");
        return reply
          .status(500)
          .send({ error: "Не удалось завершить регистрацию" });
      }
    },
  );
}
