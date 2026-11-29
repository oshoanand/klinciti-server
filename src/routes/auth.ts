import { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import crypto from "node:crypto";
import { z } from "zod";
import { db } from "../db/index.js";
import type { AppContext, UserRole } from "../db/types.js";
import { verifyAuth } from "../middlewares/auth.js";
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
const OTP_TTL_SECONDS = 600;
const RESEND_COOLDOWN_SECONDS = 50;

type MobileAppContext = "CUSTOMER" | "WORKER";

interface PendingRoleUpgrade {
  userId: string;
  targetRole: MobileAppContext;
  firstName: string;
  middleName: string | null;
  lastName: string;
  /** Only set when upgrading a passwordless OAuth account */
  hashedPassword: string | null;
}

// ==========================================
// HELPERS
// ==========================================

function getJwtSecret(): string {
  const secret = process.env.JWT_SECRET;
  if (!secret && process.env.NODE_ENV === "production") {
    throw new Error("JWT_SECRET must be set in production");
  }
  return secret || "supersecretjwtkey";
}

function getUserRoles(user: {
  role: UserRole;
  roles?: UserRole[] | null;
}): UserRole[] {
  const list =
    Array.isArray(user.roles) && user.roles.length > 0
      ? user.roles
      : [user.role];
  return Array.from(new Set(list));
}

function signAuthToken(params: {
  id: string;
  activeRole: AppContext;
  roles: UserRole[];
}): string {
  return jwt.sign(
    {
      id: params.id,
      userId: params.id,
      role: params.activeRole,
      activeRole: params.activeRole,
      roles: params.roles,
    },
    getJwtSecret(),
    { expiresIn: "30d" },
  );
}

function extractHeaderAppContext(
  req: FastifyRequest,
): MobileAppContext | undefined {
  const raw = req.headers["x-app-context"];
  const val = Array.isArray(raw) ? raw[0] : raw;
  if (!val) return undefined;
  const upper = val.trim().toUpperCase();
  if (upper === "CUSTOMER" || upper === "WORKER") return upper;
  return undefined;
}

function roleNotEnabledMessage(targetRole: MobileAppContext): string {
  return targetRole === "WORKER"
    ? "Этот аккаунт не зарегистрирован как исполнитель. Пройдите регистрацию исполнителя с этим же номером телефона."
    : "Этот аккаунт не зарегистрирован как клиент. Пройдите регистрацию в приложении клиента с этим же номером телефона.";
}

function timingSafeOtpMatch(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function formatFullName(
  lastName?: string | null,
  firstName?: string | null,
  middleName?: string | null,
  fallback?: string | null,
): string {
  const built = [lastName, firstName, middleName]
    .filter(Boolean)
    .join(" ")
    .trim();
  return built || fallback || "";
}

// ==========================================
// TYPES & ZOD SCHEMAS
// ==========================================

const IDENTIFIER_ERROR =
  "Введите корректный email или номер телефона (начинается с 7 или 8, 10 цифр)";

const OptionalMobileAppContextSchema = z.preprocess(
  (raw) => {
    if (typeof raw !== "string") return undefined;
    const upper = raw.trim().toUpperCase();
    return upper === "CUSTOMER" || upper === "WORKER" ? upper : undefined;
  },
  z.enum(["CUSTOMER", "WORKER"]).optional(),
);

const AuthSchema = z.preprocess(
  (raw: any) => {
    if (typeof raw !== "object" || raw === null) return raw;
    return {
      ...raw,
      appContext: raw.appContext ?? raw.app_context ?? raw.role,
    };
  },
  z.object({
    identifier: z
      .string()
      .min(1)
      .refine(validateIdentifier, { message: IDENTIFIER_ERROR }),
    password: z
      .string()
      .min(8, "Пароль должен содержать минимум 8 символов")
      .regex(/^[a-zA-Z0-9]+$/, "Только латинские буквы и цифры"),
    appContext: OptionalMobileAppContextSchema,
  }),
);

const AdminAuthSchema = z.object({
  identifier: z
    .string()
    .min(1)
    .refine(validateIdentifier, { message: IDENTIFIER_ERROR }),
  password: z
    .string()
    .min(8, "Пароль должен содержать минимум 8 символов")
    .regex(/^[a-zA-Z0-9]+$/, "Только латинские буквы и цифры"),
});

// Public registration strictly permits CUSTOMER or WORKER (never ADMINISTRATOR)
const RegisterSchema = z.object({
  firstName: z.string().trim().min(2, "Имя слишком короткое"),
  middleName: z.string().trim().nullable().optional(),
  lastName: z.string().trim().min(2, "Фамилия слишком короткая"),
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
  role: z.enum(["CUSTOMER", "WORKER"]).default("CUSTOMER"),
});

const VerifyOtpSchema = z.preprocess(
  (raw: any) => {
    if (typeof raw !== "object" || raw === null) return raw;
    return {
      ...raw,
      identifier: (raw.identifier ?? raw.mobile ?? raw.phone ?? raw.email ?? "")
        .toString()
        .trim(),
      otp: (raw.otp ?? raw.code ?? "").toString().trim(),
      context: raw.context ? String(raw.context).toUpperCase() : "AUTH",
      appContext: raw.appContext ?? raw.app_context ?? raw.role,
    };
  },
  z.object({
    identifier: z
      .string()
      .min(1, "Укажите email или номер телефона")
      .refine(validateIdentifier, { message: IDENTIFIER_ERROR }),
    otp: z.string().min(4, "Введите код подтверждения"),
    context: z.enum(["AUTH", "REGISTER", "RESET"]).default("AUTH"),
    appContext: OptionalMobileAppContextSchema,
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
      .refine(validateIdentifier, { message: IDENTIFIER_ERROR }),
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
  appContext: z.enum(["CUSTOMER", "WORKER"]).optional(),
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

const ActivateRoleSchema = z.object({
  targetRole: z.enum(["CUSTOMER", "WORKER"]),
  firstName: z.string().trim().min(2).optional(),
  middleName: z.string().trim().nullable().optional(),
  lastName: z.string().trim().min(2).optional(),
  termsAccepted: z.boolean().optional(),
});

// ==========================================
// FASTIFY ROUTES
// ==========================================

export default async function authRoutes(fastify: FastifyInstance) {
  // --------------------------------------------------------
  // UNIFIED CUSTOMER / WORKER REGISTER
  // Supports registering a second role on the same mobile/email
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
        const fullName = formatFullName(lastName, firstName, middleName);
        const hashedPassword = await bcrypt.hash(password, 10);

        const outcome = await db.transaction().execute(async (tx) => {
          const existingUser = await tx
            .selectFrom("users")
            .selectAll()
            .where(isEmail ? "email" : "mobile", "=", normalizedId)
            .where("deleted_at", "is", null)
            .forUpdate()
            .executeTakeFirst();

          if (existingUser) {
            if (existingUser.auth_status === "DELETED") {
              throw new Error("ACCOUNT_DELETED");
            }

            const existingRoles = getUserRoles(existingUser);
            const hasTargetRole = existingRoles.includes(role);
            const isVerified = isEmail
              ? existingUser.email_verified !== null
              : existingUser.mobile_verified !== null;

            // Case A: Already verified AND already registered for this role
            if (isVerified && hasTargetRole) {
              throw new Error("USER_ALREADY_EXISTS");
            }

            // Case B: Verified user adding the second role (e.g. Customer -> Worker or Worker -> Customer)
            if (isVerified && !hasTargetRole) {
              if (existingUser.auth_status === "BLOCKED") {
                if (existingRoles.includes("WORKER")) {
                  const workerRow = await tx
                    .selectFrom("workers")
                    .select(["moderation_status"])
                    .where("user_id", "=", existingUser.id)
                    .executeTakeFirst();
                  if (workerRow?.moderation_status === "APPROVED") {
                    throw new Error("ACCOUNT_BLOCKED");
                  }
                } else {
                  throw new Error("ACCOUNT_BLOCKED");
                }
              }

              // Prevent password takeover if account already has a password
              if (existingUser.password) {
                const passwordMatches = await bcrypt.compare(
                  password,
                  existingUser.password,
                );
                if (!passwordMatches) {
                  throw new Error("EXISTING_ACCOUNT_PASSWORD_MISMATCH");
                }
              }

              const pendingUpgrade: PendingRoleUpgrade = {
                userId: existingUser.id,
                targetRole: role,
                firstName,
                middleName: middleName ?? null,
                lastName,
                hashedPassword: existingUser.password ? null : hashedPassword,
              };

              return {
                userId: existingUser.id,
                role,
                isRoleUpgrade: true,
                pendingUpgrade,
              };
            }

            // Case C: Unverified prior attempt -> refresh registration details
            const nextRoles: UserRole[] = [role];
            const updatedUser = await tx
              .updateTable("users")
              .set({
                password: hashedPassword,
                terms_accepted: termsAccepted,
                name: fullName,
                role,
                roles: nextRoles,
                updated_at: new Date(),
              })
              .where("id", "=", existingUser.id)
              .returningAll()
              .executeTakeFirstOrThrow();

            if (role === "CUSTOMER") {
              await tx
                .insertInto("customers")
                .values({
                  user_id: existingUser.id,
                  first_name: firstName,
                  middle_name: middleName ?? null,
                  last_name: lastName,
                })
                .onConflict((oc) =>
                  oc.column("user_id").doUpdateSet({
                    first_name: firstName,
                    middle_name: middleName ?? null,
                    last_name: lastName,
                  }),
                )
                .execute();
            } else {
              await tx
                .insertInto("workers")
                .values({
                  user_id: existingUser.id,
                  first_name: firstName,
                  middle_name: middleName ?? null,
                  last_name: lastName,
                  has_vehicle: false,
                  moderation_status: "INCOMPLETE",
                  onboarding_completed: false,
                })
                .onConflict((oc) =>
                  oc.column("user_id").doUpdateSet({
                    first_name: firstName,
                    middle_name: middleName ?? null,
                    last_name: lastName,
                  }),
                )
                .execute();

              await tx
                .insertInto("worker_wallets")
                .values({ worker_id: existingUser.id })
                .onConflict((oc) => oc.column("worker_id").doNothing())
                .execute();
            }

            return {
              userId: updatedUser.id,
              role,
              isRoleUpgrade: false,
              pendingUpgrade: null,
            };
          }

          // Case D: Brand new identity (strictly starts with ONLY the requested role)
          const newUser = await tx
            .insertInto("users")
            .values({
              email: isEmail ? normalizedId : null,
              mobile: !isEmail ? normalizedId : null,
              password: hashedPassword,
              name: fullName,
              role,
              roles: [role],
              terms_accepted: termsAccepted,
              auth_status: "PENDING",
              oauth_completed: true,
            })
            .returningAll()
            .executeTakeFirstOrThrow();

          if (role === "CUSTOMER") {
            await tx
              .insertInto("customers")
              .values({
                user_id: newUser.id,
                first_name: firstName,
                middle_name: middleName ?? null,
                last_name: lastName,
              })
              .execute();
          } else {
            await tx
              .insertInto("workers")
              .values({
                user_id: newUser.id,
                first_name: firstName,
                middle_name: middleName ?? null,
                last_name: lastName,
                has_vehicle: false,
                moderation_status: "INCOMPLETE",
                onboarding_completed: false,
              })
              .execute();

            await tx
              .insertInto("worker_wallets")
              .values({ worker_id: newUser.id })
              .onConflict((oc) => oc.column("worker_id").doNothing())
              .execute();
          }

          return {
            userId: newUser.id,
            role,
            isRoleUpgrade: false,
            pendingUpgrade: null,
          };
        });

        // Dispatch verification OTP & persist pending role upgrade if applicable
        const otp = generateOTP();
        const otpKey = `otp:${normalizedId}`;
        const pendingKey = `pending_role_upgrade:${normalizedId}`;

        const redisOps: Promise<unknown>[] = [
          redis.set(otpKey, otp, "EX", OTP_TTL_SECONDS),
          redis.del(`otp_attempts:${otpKey}`),
        ];

        if (outcome.pendingUpgrade) {
          redisOps.push(
            redis.set(
              pendingKey,
              JSON.stringify(outcome.pendingUpgrade),
              "EX",
              OTP_TTL_SECONDS,
            ),
          );
        } else {
          redisOps.push(redis.del(pendingKey));
        }

        await Promise.all(redisOps);
        await dispatchOTP(isEmail, normalizedId, otp);

        return reply.status(201).send({
          message: outcome.isRoleUpgrade
            ? "Аккаунт найден. Подтвердите код, чтобы подключить профиль."
            : "Регистрация успешна. Код отправлен.",
          userId: outcome.userId,
          role: outcome.role,
          isRoleUpgrade: outcome.isRoleUpgrade,
        });
      } catch (error: any) {
        if (error instanceof z.ZodError) {
          return reply.status(400).send({ error: error.issues[0]?.message });
        }
        if (error?.message === "USER_ALREADY_EXISTS") {
          return reply.status(409).send({
            code: "USER_ALREADY_EXISTS",
            error:
              "Пользователь с такими данными уже зарегистрирован. Выполните вход.",
          });
        }
        if (error?.message === "EXISTING_ACCOUNT_PASSWORD_MISMATCH") {
          return reply.status(409).send({
            code: "EXISTING_ACCOUNT_PASSWORD_MISMATCH",
            error:
              "Этот номер или email уже используется. Введите действующий пароль от вашего аккаунта, чтобы добавить новую роль.",
          });
        }
        if (error?.message === "ACCOUNT_BLOCKED") {
          return reply.status(403).send({ error: "Аккаунт заблокирован" });
        }
        if (error?.message === "ACCOUNT_DELETED") {
          return reply.status(403).send({ error: "Аккаунт удален" });
        }
        req.log.error(error, "Registration Error");
        return reply.status(500).send({ error: "Внутренняя ошибка сервера" });
      }
    },
  );

  // --------------------------------------------------------
  // CUSTOMER / WORKER LOGIN (STRICT PER-APP ROLE ENFORCEMENT)
  // --------------------------------------------------------
  fastify.post<{ Body: z.infer<typeof AuthSchema> }>(
    "/login",
    async (req, reply) => {
      try {
        const parsed = AuthSchema.parse(req.body);
        const { identifier, password } = parsed;
        const requestedAppContext =
          parsed.appContext ?? extractHeaderAppContext(req);
        const normalizedId = normalizeIdentifier(identifier);
        const isEmail = normalizedId.includes("@");

        const user = await db
          .selectFrom("users")
          .leftJoin("customers", "users.id", "customers.user_id")
          .leftJoin("workers", "users.id", "workers.user_id")
          .select([
            "users.id",
            "users.password",
            "users.role",
            "users.roles",
            "users.name",
            "users.email",
            "users.mobile",
            "users.image",
            "users.auth_status",
            "users.email_verified",
            "users.mobile_verified",
            "users.oauth_completed",
            "users.terms_accepted",

            // Customer profile
            "customers.id as c_profile_id",
            "customers.first_name as c_first",
            "customers.last_name as c_last",
            "customers.middle_name as c_mid",

            // Worker profile
            "workers.id as w_profile_id",
            "workers.first_name as w_first",
            "workers.last_name as w_last",
            "workers.middle_name as w_mid",
            "workers.moderation_status",
            "workers.onboarding_completed",
          ])
          .where(isEmail ? "users.email" : "users.mobile", "=", normalizedId)
          .where("users.deleted_at", "is", null)
          .executeTakeFirst();

        if (!user || !user.password) {
          return reply.status(401).send({ error: "Неверный логин или пароль" });
        }

        const validPassword = await bcrypt.compare(password, user.password);
        if (!validPassword) {
          return reply.status(401).send({ error: "Неверный логин или пароль" });
        }

        if (user.auth_status === "DELETED") {
          return reply.status(403).send({ error: "Аккаунт удален" });
        }

        const roles = getUserRoles(user);

        // Determine target app context: explicit appContext/header preferred, else fallback to legacy primary role
        const targetRole: MobileAppContext | undefined =
          requestedAppContext ??
          (user.role === "CUSTOMER" || user.role === "WORKER"
            ? user.role
            : undefined);

        if (!targetRole) {
          return reply.status(403).send({
            error:
              "Доступ запрещен. Это приложение только для клиентов и исполнителей.",
          });
        }

        // Enforce strict separation: Customer cannot log into Worker app and vice versa unless both roles are registered
        if (!roles.includes(targetRole)) {
          return reply.status(403).send({
            code: "ROLE_NOT_ENABLED",
            targetRole,
            error: roleNotEnabledMessage(targetRole),
          });
        }

        if (user.auth_status === "BLOCKED") {
          if (targetRole === "WORKER") {
            if (user.moderation_status === "APPROVED") {
              return reply
                .status(403)
                .send({ error: "Аккаунт заблокирован администратором" });
            }
          } else {
            return reply.status(403).send({ error: "Аккаунт заблокирован" });
          }
        }

        // Verify Phone / Email OTP if not yet verified
        const isVerified = isEmail
          ? user.email_verified !== null
          : user.mobile_verified !== null;

        if (!isVerified) {
          const otp = generateOTP();
          const otpKey = `otp:${normalizedId}`;
          await Promise.all([
            redis.set(otpKey, otp, "EX", OTP_TTL_SECONDS),
            redis.del(`otp_attempts:${otpKey}`),
          ]);
          await dispatchOTP(isEmail, normalizedId, otp);

          return reply.status(200).send({
            id: user.id,
            activeRole: targetRole,
            needsVerification: true,
            method: isEmail ? "email" : "mobile",
          });
        }

        const token = signAuthToken({
          id: user.id,
          activeRole: targetRole,
          roles,
        });

        const formattedName =
          targetRole === "CUSTOMER"
            ? formatFullName(user.c_last, user.c_first, user.c_mid, user.name)
            : formatFullName(user.w_last, user.w_first, user.w_mid, user.name);

        const workerOnboardingCompleted = Boolean(
          user.onboarding_completed ??
          (user.moderation_status && user.moderation_status !== "INCOMPLETE"),
        );

        return reply.status(200).send({
          token,
          activeRole: targetRole,
          requiresOnboarding:
            targetRole === "WORKER" ? !workerOnboardingCompleted : false,
          user: {
            id: user.id,
            role: targetRole,
            activeRole: targetRole,
            roles,
            email: user.email,
            mobile: user.mobile,
            image: user.image,
            name: formattedName,
            needsVerification: false,
            moderationStatus:
              targetRole === "WORKER"
                ? (user.moderation_status ?? "INCOMPLETE")
                : undefined,
            onboardingCompleted:
              targetRole === "WORKER" ? workerOnboardingCompleted : undefined,
          },
        });
      } catch (error: any) {
        if (error instanceof z.ZodError) {
          return reply.status(400).send({ error: error.issues[0]?.message });
        }
        req.log.error(error, "Login Error");
        return reply.status(500).send({ error: "Внутренняя ошибка сервера" });
      }
    },
  );

  // --------------------------------------------------------
  // ACTIVATE SECOND ROLE FOR AN ALREADY LOGGED-IN USER
  // Allows a logged-in Customer to activate Worker (or vice versa)
  // --------------------------------------------------------
  fastify.post<{ Body: z.infer<typeof ActivateRoleSchema> }>(
    "/activate-role",
    { preHandler: [verifyAuth] },
    async (req, reply) => {
      try {
        const userId = String(req.userId!);
        const body = ActivateRoleSchema.parse(req.body);
        const { targetRole } = body;

        const result = await db.transaction().execute(async (tx) => {
          const user = await tx
            .selectFrom("users")
            .selectAll()
            .where("id", "=", userId)
            .where("deleted_at", "is", null)
            .forUpdate()
            .executeTakeFirst();

          if (!user) throw new Error("USER_NOT_FOUND");
          if (user.auth_status === "DELETED")
            throw new Error("ACCOUNT_DELETED");

          const existingRoles = getUserRoles(user);
          const nextRoles = Array.from(
            new Set<UserRole>([...existingRoles, targetRole]),
          );

          const updatedUser =
            nextRoles.length !== existingRoles.length
              ? await tx
                  .updateTable("users")
                  .set({
                    roles: nextRoles,
                    terms_accepted:
                      user.terms_accepted || Boolean(body.termsAccepted),
                    updated_at: new Date(),
                  })
                  .where("id", "=", userId)
                  .returningAll()
                  .executeTakeFirstOrThrow()
              : user;

          // Pull fallback name fields from the opposite profile if not passed
          const customerRow = await tx
            .selectFrom("customers")
            .select(["first_name", "middle_name", "last_name"])
            .where("user_id", "=", userId)
            .executeTakeFirst();

          const workerRow = await tx
            .selectFrom("workers")
            .select([
              "id",
              "first_name",
              "middle_name",
              "last_name",
              "moderation_status",
              "onboarding_completed",
            ])
            .where("user_id", "=", userId)
            .executeTakeFirst();

          const firstName =
            body.firstName ??
            customerRow?.first_name ??
            workerRow?.first_name ??
            null;
          const middleName =
            body.middleName ??
            customerRow?.middle_name ??
            workerRow?.middle_name ??
            null;
          const lastName =
            body.lastName ??
            customerRow?.last_name ??
            workerRow?.last_name ??
            null;

          let moderationStatus: string | undefined;
          let onboardingCompleted: boolean | undefined;

          if (targetRole === "CUSTOMER") {
            await tx
              .insertInto("customers")
              .values({
                user_id: userId,
                first_name: firstName,
                middle_name: middleName,
                last_name: lastName,
              })
              .onConflict((oc) => oc.column("user_id").doNothing())
              .execute();
          } else {
            const ensuredWorker =
              workerRow ??
              (await tx
                .insertInto("workers")
                .values({
                  user_id: userId,
                  first_name: firstName,
                  middle_name: middleName,
                  last_name: lastName,
                  has_vehicle: false,
                  moderation_status: "INCOMPLETE",
                  onboarding_completed: false,
                })
                .onConflict((oc) => oc.column("user_id").doNothing())
                .returning([
                  "id",
                  "first_name",
                  "middle_name",
                  "last_name",
                  "moderation_status",
                  "onboarding_completed",
                ])
                .executeTakeFirst());

            await tx
              .insertInto("worker_wallets")
              .values({ worker_id: userId })
              .onConflict((oc) => oc.column("worker_id").doNothing())
              .execute();

            moderationStatus = ensuredWorker?.moderation_status ?? "INCOMPLETE";
            onboardingCompleted = Boolean(ensuredWorker?.onboarding_completed);
          }

          return {
            user: updatedUser,
            roles: nextRoles,
            moderationStatus,
            onboardingCompleted,
          };
        });

        const token = signAuthToken({
          id: result.user.id,
          activeRole: targetRole,
          roles: result.roles,
        });

        return reply.status(200).send({
          message:
            targetRole === "WORKER"
              ? "Профиль исполнителя активирован"
              : "Профиль клиента активирован",
          token,
          activeRole: targetRole,
          requiresOnboarding:
            targetRole === "WORKER" ? !result.onboardingCompleted : false,
          user: {
            id: result.user.id,
            role: targetRole,
            activeRole: targetRole,
            roles: result.roles,
            email: result.user.email,
            mobile: result.user.mobile,
            image: result.user.image,
            name: result.user.name,
            moderationStatus: result.moderationStatus,
            onboardingCompleted: result.onboardingCompleted,
          },
        });
      } catch (error: any) {
        if (error instanceof z.ZodError) {
          return reply.status(400).send({ error: error.issues[0]?.message });
        }
        if (error?.message === "USER_NOT_FOUND") {
          return reply.status(404).send({ error: "Пользователь не найден" });
        }
        if (error?.message === "ACCOUNT_DELETED") {
          return reply.status(403).send({ error: "Аккаунт удален" });
        }
        req.log.error(error, "Activate Role Error");
        return reply.status(500).send({ error: "Внутренняя ошибка сервера" });
      }
    },
  );

  // --------------------------------------------------------
  // ADMIN LOGIN
  // --------------------------------------------------------
  fastify.post<{ Body: z.infer<typeof AdminAuthSchema> }>(
    "/admin/login",
    async (req, reply) => {
      try {
        const { identifier, password } = AdminAuthSchema.parse(req.body);
        const normalizedId = normalizeIdentifier(identifier);
        const isEmail = normalizedId.includes("@");

        const user = await db
          .selectFrom("users")
          .leftJoin("admins", "users.id", "admins.user_id")
          .select([
            "users.id",
            "users.email",
            "users.mobile",
            "users.name",
            "users.password",
            "users.role",
            "users.roles",
            "users.image",
            "users.auth_status",
            "users.email_verified",
            "users.mobile_verified",
            "admins.first_name",
            "admins.last_name",
            "admins.middle_name",
          ])
          .where(isEmail ? "users.email" : "users.mobile", "=", normalizedId)
          .where("users.deleted_at", "is", null)
          .executeTakeFirst();

        if (!user || !user.password) {
          return reply.status(401).send({ error: "Неверный логин или пароль" });
        }

        const roles = getUserRoles(user);
        if (!roles.includes("ADMINISTRATOR")) {
          req.log.warn(
            { userId: user.id, roles },
            "Unauthorized access attempt to Admin portal",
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
        if (!isPasswordValid) {
          return reply.status(401).send({ error: "Неверный логин или пароль" });
        }

        const isVerified = isEmail
          ? user.email_verified !== null
          : user.mobile_verified !== null;

        if (!isVerified) {
          const otp = generateOTP();
          const otpKey = `otp:${normalizedId}`;
          await Promise.all([
            redis.set(otpKey, otp, "EX", OTP_TTL_SECONDS),
            redis.del(`otp_attempts:${otpKey}`),
          ]);
          await dispatchOTP(isEmail, normalizedId, otp);

          return reply.status(200).send({
            id: user.id,
            needsVerification: true,
            method: isEmail ? "email" : "mobile",
          });
        }

        const token = signAuthToken({
          id: user.id,
          activeRole: "ADMINISTRATOR",
          roles,
        });

        return reply.status(200).send({
          token,
          activeRole: "ADMINISTRATOR",
          user: {
            id: user.id,
            role: "ADMINISTRATOR",
            activeRole: "ADMINISTRATOR",
            roles,
            email: user.email,
            mobile: user.mobile,
            image: user.image,
            name: formatFullName(
              user.last_name,
              user.first_name,
              user.middle_name,
              user.name,
            ),
            needsVerification: false,
          },
        });
      } catch (error: any) {
        if (error instanceof z.ZodError) {
          return reply.status(400).send({
            error: error.issues[0]?.message || "Ошибка валидации",
            details: error.issues,
          });
        }
        req.log.error(error, "Admin Login Error");
        return reply.status(500).send({ error: "Внутренняя ошибка сервера" });
      }
    },
  );

  // --------------------------------------------------------
  // VERIFY OTP (AUTH, REGISTER, ROLE UPGRADE, RESET)
  // --------------------------------------------------------
  fastify.post<{ Body: z.infer<typeof VerifyOtpSchema> }>(
    "/verify-otp",
    async (req, reply) => {
      try {
        const parsed = VerifyOtpSchema.parse(req.body);
        const { identifier, otp, context } = parsed;
        const requestedAppContext =
          parsed.appContext ?? extractHeaderAppContext(req);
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
            await redis.expire(attemptsKey, OTP_TTL_SECONDS);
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

        const pendingKey = `pending_role_upgrade:${normalizedId}`;
        const rawPending = await redis.get(pendingKey);
        const pendingUpgrade: PendingRoleUpgrade | null = rawPending
          ? (JSON.parse(rawPending) as PendingRoleUpgrade)
          : null;

        const nowIso = new Date().toISOString();

        const verifiedOutcome = await db.transaction().execute(async (tx) => {
          const existing = await tx
            .selectFrom("users")
            .selectAll()
            .where(isEmail ? "email" : "mobile", "=", normalizedId)
            .where("deleted_at", "is", null)
            .forUpdate()
            .executeTakeFirst();

          if (!existing) throw new Error("USER_NOT_FOUND");
          if (existing.auth_status === "DELETED") {
            throw new Error("ACCOUNT_DELETED");
          }

          let roles = getUserRoles(existing);

          // Apply verified role upgrade (Customer -> Worker or Worker -> Customer)
          if (pendingUpgrade && pendingUpgrade.userId === existing.id) {
            roles = Array.from(
              new Set<UserRole>([...roles, pendingUpgrade.targetRole]),
            );

            if (pendingUpgrade.targetRole === "CUSTOMER") {
              await tx
                .insertInto("customers")
                .values({
                  user_id: existing.id,
                  first_name: pendingUpgrade.firstName,
                  middle_name: pendingUpgrade.middleName,
                  last_name: pendingUpgrade.lastName,
                })
                .onConflict((oc) => oc.column("user_id").doNothing())
                .execute();
            } else {
              await tx
                .insertInto("workers")
                .values({
                  user_id: existing.id,
                  first_name: pendingUpgrade.firstName,
                  middle_name: pendingUpgrade.middleName,
                  last_name: pendingUpgrade.lastName,
                  has_vehicle: false,
                  moderation_status: "INCOMPLETE",
                  onboarding_completed: false,
                })
                .onConflict((oc) => oc.column("user_id").doNothing())
                .execute();

              await tx
                .insertInto("worker_wallets")
                .values({ worker_id: existing.id })
                .onConflict((oc) => oc.column("worker_id").doNothing())
                .execute();
            }
          }

          const targetRole: AppContext =
            pendingUpgrade?.targetRole ??
            requestedAppContext ??
            (existing.role === "ADMINISTRATOR"
              ? "ADMINISTRATOR"
              : existing.role === "WORKER"
                ? "WORKER"
                : "CUSTOMER");

          if (!roles.includes(targetRole)) {
            throw new Error(`ROLE_NOT_ENABLED:${targetRole}`);
          }

          const workerProfile = await tx
            .selectFrom("workers")
            .select(["moderation_status", "onboarding_completed"])
            .where("user_id", "=", existing.id)
            .executeTakeFirst();

          // Never unblock an admin-banned user via OTP verification
          if (existing.auth_status === "BLOCKED") {
            if (
              targetRole !== "WORKER" ||
              workerProfile?.moderation_status === "APPROVED"
            ) {
              throw new Error("ACCOUNT_BLOCKED");
            }
          }

          const nextAuthStatus =
            existing.auth_status === "PENDING"
              ? "ACTIVE"
              : existing.auth_status;

          const updatedUser = await tx
            .updateTable("users")
            .set({
              ...(isEmail
                ? { email_verified: existing.email_verified ?? nowIso }
                : { mobile_verified: existing.mobile_verified ?? nowIso }),
              roles,
              ...(pendingUpgrade?.hashedPassword && !existing.password
                ? { password: pendingUpgrade.hashedPassword }
                : {}),
              auth_status: nextAuthStatus,
              updated_at: nowIso,
            })
            .where("id", "=", existing.id)
            .returningAll()
            .executeTakeFirstOrThrow();

          return {
            user: updatedUser,
            roles,
            activeRole: targetRole,
            workerProfile,
          };
        });

        await redis.del(redisKey, attemptsKey, pendingKey);

        const token = signAuthToken({
          id: verifiedOutcome.user.id,
          activeRole: verifiedOutcome.activeRole,
          roles: verifiedOutcome.roles,
        });

        const isWorkerSession = verifiedOutcome.activeRole === "WORKER";
        const workerModerationStatus =
          verifiedOutcome.workerProfile?.moderation_status ?? "INCOMPLETE";
        const workerOnboardingCompleted = Boolean(
          verifiedOutcome.workerProfile?.onboarding_completed ??
          workerModerationStatus !== "INCOMPLETE",
        );

        return reply.status(200).send({
          message: "Успешная верификация",
          token,
          activeRole: verifiedOutcome.activeRole,
          requiresOnboarding: isWorkerSession
            ? !workerOnboardingCompleted
            : false,
          user: {
            id: verifiedOutcome.user.id,
            email: verifiedOutcome.user.email,
            mobile: verifiedOutcome.user.mobile,
            name: verifiedOutcome.user.name,
            image: verifiedOutcome.user.image,
            role: verifiedOutcome.activeRole,
            activeRole: verifiedOutcome.activeRole,
            roles: verifiedOutcome.roles,
            auth_status: verifiedOutcome.user.auth_status,
            moderationStatus: isWorkerSession
              ? workerModerationStatus
              : undefined,
            onboardingCompleted: isWorkerSession
              ? workerOnboardingCompleted
              : undefined,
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
        if (error?.message === "USER_NOT_FOUND") {
          return reply.status(404).send({ error: "Пользователь не найден" });
        }
        if (error?.message === "ACCOUNT_DELETED") {
          return reply.status(403).send({ error: "Аккаунт удален" });
        }
        if (error?.message === "ACCOUNT_BLOCKED") {
          return reply.status(403).send({ error: "Аккаунт заблокирован" });
        }
        if (
          typeof error?.message === "string" &&
          error.message.startsWith("ROLE_NOT_ENABLED:")
        ) {
          const target = error.message.split(":")[1] as MobileAppContext;
          return reply.status(403).send({
            code: "ROLE_NOT_ENABLED",
            targetRole: target,
            error:
              target === "CUSTOMER" || target === "WORKER"
                ? roleNotEnabledMessage(target)
                : "Доступ запрещен для текущей роли",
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

        const cooldownKey = `otp_cooldown:${normalizedId}`;
        const remainingTtl = await redis.ttl(cooldownKey);

        if (remainingTtl > 0) {
          return reply.status(429).send({
            error: `Повторная отправка возможна через ${remainingTtl} сек.`,
            retryAfter: remainingTtl,
          });
        }

        const user = await db
          .selectFrom("users")
          .select(["id", "name", "email", "mobile", "auth_status"])
          .where(isEmail ? "email" : "mobile", "=", normalizedId)
          .where("deleted_at", "is", null)
          .executeTakeFirst();

        if (!user) {
          return reply.status(404).send({
            error: "Пользователь с такими данными не найден",
          });
        }

        const otp = generateOTP();
        const redisKey =
          context === "RESET"
            ? `reset_otp:${normalizedId}`
            : `otp:${normalizedId}`;
        const attemptsKey = `otp_attempts:${redisKey}`;

        await Promise.all([
          redis.set(redisKey, otp, "EX", OTP_TTL_SECONDS),
          redis.set(cooldownKey, "1", "EX", RESEND_COOLDOWN_SECONDS),
          redis.del(attemptsKey),
        ]);

        try {
          await dispatchOTP(isEmail, normalizedId, otp);
        } catch (dispatchError) {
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
          cooldownSeconds: RESEND_COOLDOWN_SECONDS,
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
  // REQUEST PROFILE OTP (Link Secondary Email / Phone)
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
          .where("id", "!=", String(userId))
          .where("deleted_at", "is", null)
          .executeTakeFirst();

        if (existingUser) {
          const msg = `${
            missingMethod === "email" ? "Email" : "Телефон"
          } уже привязан к другому аккаунту`;
          return reply.status(409).send({ error: msg, message: msg });
        }

        const otp = generateOTP();
        const otpKey = `profile_otp:${userId}:${normalizedId}`;
        await Promise.all([
          redis.set(otpKey, otp, "EX", 300),
          redis.del(`otp_attempts:${otpKey}`),
        ]);

        await dispatchOTP(missingMethod === "email", normalizedId, otp);

        return reply.status(200).send({ message: "Код отправлен" });
      } catch (error: any) {
        if (error instanceof z.ZodError) {
          return reply.status(400).send({
            error: error.issues[0]?.message || "Ошибка валидации",
          });
        }
        req.log.error(error, "Request Profile OTP Error");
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

        const otpKey = `profile_otp:${userId}:${normalizedId}`;
        const attemptsKey = `otp_attempts:${otpKey}`;
        const cachedOtp = await redis.get(otpKey);

        if (!cachedOtp) {
          return reply
            .status(400)
            .send({ error: "Неверный или просроченный код" });
        }

        if (!timingSafeOtpMatch(cachedOtp, otp)) {
          const attempts = await redis.incr(attemptsKey);
          if (attempts === 1) await redis.expire(attemptsKey, 300);
          if (attempts >= MAX_OTP_ATTEMPTS) {
            await redis.del(otpKey, attemptsKey);
            return reply.status(429).send({
              error: "Превышено число попыток. Запросите новый код.",
            });
          }
          return reply
            .status(400)
            .send({ error: "Неверный или просроченный код" });
        }

        const existingOwner = await db
          .selectFrom("users")
          .select("id")
          .where(
            missingMethod === "email" ? "email" : "mobile",
            "=",
            normalizedId,
          )
          .where("id", "!=", String(userId))
          .where("deleted_at", "is", null)
          .executeTakeFirst();

        if (existingOwner) {
          return reply.status(409).send({
            error: `${
              missingMethod === "email" ? "Email" : "Телефон"
            } уже привязан к другому аккаунту`,
          });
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

        await redis.del(otpKey, attemptsKey);

        return reply.status(200).send({
          message: `${
            missingMethod === "email" ? "Email" : "Телефон"
          } успешно подтвержден и привязан`,
        });
      } catch (error: any) {
        if (error instanceof z.ZodError) {
          return reply.status(400).send({
            error: error.issues[0]?.message || "Ошибка валидации",
          });
        }
        if (error?.code === "23505") {
          return reply.status(409).send({
            error: "Эти данные уже привязаны к другому аккаунту",
          });
        }
        req.log.error(error, "Verify Profile OTP Error");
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
          .where("deleted_at", "is", null)
          .executeTakeFirst();

        if (!user) {
          return reply.status(404).send({ error: "Пользователь не найден" });
        }
        if (user.auth_status === "DELETED") {
          return reply.status(403).send({ error: "Аккаунт удален" });
        }

        const otp = generateOTP();
        const resetKey = `reset_otp:${normalizedId}`;
        await Promise.all([
          redis.set(resetKey, otp, "EX", 300),
          redis.del(`otp_attempts:${resetKey}`),
        ]);

        await dispatchOTP(isEmail, normalizedId, otp);

        return reply
          .status(200)
          .send({ message: "Код для сброса пароля отправлен" });
      } catch (error: any) {
        if (error instanceof z.ZodError) {
          return reply.status(400).send({
            error: error.issues[0]?.message || "Ошибка валидации",
          });
        }
        req.log.error(error, "Forgot Password Error");
        return reply.status(500).send({ error: "Внутренняя ошибка сервера" });
      }
    },
  );

  // --------------------------------------------------------
  // RESET PASSWORD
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

        const resetKey = `reset_otp:${normalizedId}`;
        const attemptsKey = `otp_attempts:${resetKey}`;
        const cachedOtp = await redis.get(resetKey);

        if (!cachedOtp) {
          return reply
            .status(400)
            .send({ error: "Сессия сброса истекла или код неверен" });
        }

        if (!timingSafeOtpMatch(cachedOtp, otp)) {
          const attempts = await redis.incr(attemptsKey);
          if (attempts === 1) await redis.expire(attemptsKey, 300);
          if (attempts >= MAX_OTP_ATTEMPTS) {
            await redis.del(resetKey, attemptsKey);
            return reply.status(429).send({
              error: "Превышено число попыток. Запросите новый код сброса.",
            });
          }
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
          .where("deleted_at", "is", null)
          .execute();

        await redis.del(resetKey, attemptsKey);

        return reply.status(200).send({ message: "Пароль успешно изменен" });
      } catch (error: any) {
        if (error instanceof z.ZodError) {
          return reply.status(400).send({
            error: error.issues[0]?.message || "Ошибка валидации",
          });
        }
        req.log.error(error, "Reset Password Error");
        return reply.status(500).send({ error: "Внутренняя ошибка сервера" });
      }
    },
  );

  // --------------------------------------------------------
  // OAUTH LOGIN / REGISTER (YANDEX ID, VK ID, MAIL.RU)
  // Respects users.roles so dual-role users can log into Customer app
  // while Worker-only users cannot enter Customer app without Customer role
  // --------------------------------------------------------
  fastify.post<{ Body: z.infer<typeof OAuthExchangeSchema> }>(
    "/oauth/exchange",
    async (req, reply) => {
      try {
        const { appContext: bodyAppContext, ...oauthPayload } =
          OAuthExchangeSchema.parse(req.body);
        const targetRole: MobileAppContext =
          bodyAppContext ?? extractHeaderAppContext(req) ?? "CUSTOMER";

        const oauth = await exchangeOAuthCode(oauthPayload);
        const nowIso = new Date().toISOString();

        const user = await db.transaction().execute(async (trx) => {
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

          // Existing user: strictly verify they hold targetRole in users.roles
          if (matchedUser) {
            if (matchedUser.auth_status === "DELETED") {
              throw new Error("ACCOUNT_DELETED");
            }
            if (matchedUser.auth_status === "BLOCKED") {
              throw new Error("ACCOUNT_BLOCKED");
            }

            const existingRoles = getUserRoles(matchedUser);
            if (!existingRoles.includes(targetRole)) {
              throw new Error(`ROLE_NOT_ENABLED:${targetRole}`);
            }

            await upsertAccountRow(matchedUser.id);

            const hasMobile = Boolean(matchedUser.mobile || oauth.mobile);
            const hasTerms = Boolean(
              matchedUser.terms_accepted || oauthPayload.termsAccepted,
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

          // New Customer via OAuth (Worker registration requires onboarding form)
          if (targetRole !== "CUSTOMER") {
            throw new Error(`ROLE_NOT_ENABLED:${targetRole}`);
          }

          const hasMobile = Boolean(oauth.mobile);
          const hasTerms = Boolean(oauthPayload.termsAccepted);

          const createdUser = await trx
            .insertInto("users")
            .values({
              email: oauth.email,
              mobile: oauth.mobile,
              name: oauth.fullName,
              password: null,
              image: oauth.avatarUrl,
              role: "CUSTOMER",
              roles: ["CUSTOMER"],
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

        const roles = getUserRoles(user);
        const token = signAuthToken({
          id: user.id,
          activeRole: targetRole,
          roles,
        });

        return reply.status(200).send({
          message: "Успешный вход",
          token,
          activeRole: targetRole,
          requiresOnboarding: !user.oauth_completed,
          user: {
            id: user.id,
            email: user.email,
            mobile: user.mobile,
            name: user.name,
            image: user.image,
            role: targetRole,
            activeRole: targetRole,
            roles,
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
        if (
          typeof error?.message === "string" &&
          error.message.startsWith("ROLE_NOT_ENABLED:")
        ) {
          const target = error.message.split(":")[1] as MobileAppContext;
          return reply.status(403).send({
            code: "ROLE_NOT_ENABLED",
            targetRole: target,
            error: roleNotEnabledMessage(target),
          });
        }
        if (error?.message === "ACCOUNT_BLOCKED") {
          return reply.status(403).send({ error: "Аккаунт заблокирован" });
        }
        if (error?.message === "ACCOUNT_DELETED") {
          return reply.status(403).send({ error: "Аккаунт удален" });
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

        const currentUser = await db
          .selectFrom("users")
          .select(["id", "role", "roles", "mobile", "mobile_verified"])
          .where("id", "=", userId)
          .where("deleted_at", "is", null)
          .executeTakeFirst();

        if (!currentUser) {
          return reply.status(404).send({ error: "Пользователь не найден" });
        }
        if (!getUserRoles(currentUser).includes("CUSTOMER")) {
          return reply.status(403).send({ error: "Доступ запрещен" });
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
        const otpKey = `oauth_phone_otp:${userId}:${normalizedMobile}`;
        const attemptsKey = `oauth_phone_attempts:${userId}:${normalizedMobile}`;

        await Promise.all([
          redis.set(otpKey, otp, "EX", OTP_TTL_SECONDS),
          redis.set(userCooldownKey, "1", "EX", RESEND_COOLDOWN_SECONDS),
          redis.set(phoneCooldownKey, "1", "EX", RESEND_COOLDOWN_SECONDS),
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
          cooldownSeconds: RESEND_COOLDOWN_SECONDS,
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
        if (!getUserRoles(currentUser).includes("CUSTOMER")) {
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
              await redis.expire(attemptsKey, OTP_TTL_SECONDS);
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

        const roles = getUserRoles(updatedUser);

        return reply.status(200).send({
          message: "Регистрация успешно завершена",
          user: {
            id: updatedUser.id,
            email: updatedUser.email,
            mobile: updatedUser.mobile,
            name: updatedUser.name,
            image: updatedUser.image,
            role: "CUSTOMER",
            activeRole: "CUSTOMER",
            roles,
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
