import { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { sql } from "kysely";
import { randomUUID } from "crypto";
import { db } from "../db/index.js";
import type { PaymentStatus } from "../db/types.js";
import { verifyAuth, requireRole } from "../middlewares/auth.js";
import { notifyUser, notifyAdmins } from "../services/notification.js";
import {
  redis,
  fetchCached,
  invalidatePattern,
  invalidateKeys,
} from "../libs/redis.js";
import { generatePresignedUrl } from "../libs/minio.js";
import { logAuditEvent } from "../services/audit.js";
import { workerWalletService } from "../services/worker-wallet.service.js";
import { requireCompletedOAuth } from "../middlewares/require-completed-oauth.js";
import {
  cashSettingsService,
  type PlatformCashConfig,
} from "../services/cash-settings.service.js";
import { toAuditDevicePayload } from "../utils/client-device.js";
import { sendPaidJobReviewPrompts } from "../services/review.service.js";

class HttpError extends Error {
  constructor(
    public readonly statusCode: number,
    message: string,
    public readonly code?: string,
  ) {
    super(message);
  }
}

// ========================================================
// CONSTANTS & ZOD SCHEMAS
// ========================================================
const UUID_REGEX =
  /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

const MAX_CASH_ORDER_KOPEKS = 1_000_000; // 10,000.00 RUB cap for cash orders

const PAYMENT_PENDING_STATUSES: PaymentStatus[] = [
  "PENDING",
  "CASH_DUE",
  "FAILED",
  "CANCELED",
];

const PAID_STATUSES: PaymentStatus[] = [
  "PAID",
  "CAPTURED",
  "AUTHORIZED",
  "CASH_CONFIRMED",
];

const WorkerReportCashUnpaidSchema = z.object({
  reason: z
    .string()
    .trim()
    .min(10, "Опишите ситуацию подробнее (минимум 10 символов)")
    .max(1000, "Описание не должно превышать 1000 символов"),
});

const JobIdParamSchema = z.object({
  jobId: z.string().regex(UUID_REGEX, "Invalid UUID format"),
});

const DisputeJobSchema = z.object({
  reason: z
    .string()
    .trim()
    .min(5, "Укажите причину спора (минимум 5 символов)")
    .max(1000, "Описание причины слишком длинное"),
});

const BroadcastJobSchema = z.object({
  customMessage: z.preprocess(
    (val) => (val === "" || val === null ? undefined : String(val).trim()),
    z.string().max(300, "Сообщение слишком длинное").optional(),
  ),
  onlySameCity: z.boolean().default(false),
});

const UpdatePaymentStatusSchema = z.object({
  paymentStatus: z.enum(["PENDING", "PAID"]),
});

const JobStatusUpdateSchema = z.object({
  status: z.enum([
    "PENDING",
    "ACCEPTED",
    "ONGOING",
    "COMPLETED",
    "CANCELLED",
    "REFUSED",
    "DISPUTED",
  ]),
  workerId: z.string().regex(UUID_REGEX).optional().nullable(),
});

const CustomerConfirmCashSchema = z.object({
  confirmed: z.boolean(),
  disputeReason: z.string().trim().min(5).max(500).optional(),
});

// Payment method is NOT collected at job creation; chosen after job completion
const CreateJobSchema = z.object({
  description: z.string().min(10, "Описание должно быть не менее 10 символов"),
  categoryId: z.string().regex(UUID_REGEX, "Укажите категорию услуги"),
  subcategoryIds: z
    .array(z.string().uuid("Неверный ID подкатегории"))
    .min(1, "Выберите хотя бы одну подкатегорию"),
  timing: z.enum(["asap", "today", "week", "flexible"]),
  photos: z.array(z.string().url()).min(1, "Добавьте хотя бы одно фото"),
  budget: z
    .number()
    .positive("Бюджет должен быть больше 0")
    .optional()
    .nullable(),
  pickup_address: z.string().min(5, "Укажите полный адрес"),
  city: z.string().trim().min(2).optional(),
  total_amount_kopeks: z.number().int().nonnegative().optional(),
});

const UpdateJobSchema = z.object({
  description: z
    .string()
    .min(10, "Описание должно быть не менее 10 символов")
    .optional(),
  categoryId: z.string().regex(UUID_REGEX, "Укажите категорию услуги"),
  subcategoryIds: z
    .array(z.string().uuid("Неверный ID подкатегории"))
    .min(1, "Выберите хотя бы одну подкатегорию"),
  timing: z.enum(["asap", "today", "week", "flexible"]).optional(),
  photos: z
    .array(z.string().url())
    .min(1, "Добавьте хотя бы одно фото")
    .optional(),
  budget: z
    .number()
    .positive("Бюджет должен быть больше 0")
    .optional()
    .nullable(),
  pickup_address: z.string().min(5, "Укажите полный адрес").optional(),
  city: z.string().trim().min(2).optional(),
  total_amount_kopeks: z.number().int().nonnegative().optional(),
});

const NegotiateJobSchema = z.object({
  newBudget: z.number().positive("Новая цена должна быть больше 0"),
});

const AssignJobSchema = z.object({
  workerId: z.string().uuid("Неверный ID работника").nullable().optional(),
});

const PaginationSchema = z.object({
  page: z.string().regex(/^\d+$/).optional().default("1"),
  limit: z.string().regex(/^\d+$/).optional().default("10"),
});

const AcceptJobSchema = z.object({
  agreedBudget: z.number().min(0, "Стоимость не может быть отрицательной"),
  commentary: z.string().min(1, "Комментарий обязателен"),
});

const CompleteJobSchema = z.object({
  photos: z
    .array(z.string().url())
    .min(1, "Необходимо загрузить хотя бы одно фото результата"),
  commentary: z.string().optional(),
});

const UserStatusPaginationSchema = z.object({
  status: z
    .enum([
      "ALL",
      "PENDING",
      "ACCEPTED",
      "ONGOING",
      "COMPLETED",
      "CANCELLED",
      "REFUSED",
      "DISPUTED",
      "PAYMENT_PENDING",
      "PAID",
    ])
    .default("ALL"),
  page: z.string().optional().default("1"),
  limit: z.string().optional().default("20"),
});

const AdminStatusPaginationSchema = z.object({
  status: z
    .enum([
      "ALL",
      "PENDING",
      "ACCEPTED",
      "ONGOING",
      "COMPLETED",
      "CANCELLED",
      "REFUSED",
      "DISPUTED",
      "PAYMENT_PENDING",
      "PAID",
      "SLA_BREACHED",
    ])
    .default("ALL"),
  page: z.string().optional().default("1"),
  limit: z.string().optional().default("20"),
});

// ========================================================
// SHARED SQL PREDICATES & FINANCIAL HELPERS
// ========================================================

const PAYMENT_PENDING_SQL = sql<number>`CASE
  WHEN status = 'COMPLETED'
   AND (payment_status IS NULL OR payment_status IN ('PENDING', 'CASH_DUE', 'FAILED', 'CANCELED'))
  THEN 1 ELSE 0
END`;

const PAID_SQL = sql<number>`CASE
  WHEN status = 'COMPLETED'
   AND payment_status IN ('PAID', 'CAPTURED', 'AUTHORIZED', 'CASH_CONFIRMED')
  THEN 1 ELSE 0
END`;

async function computeFinancials(
  budgetRub: number | null | undefined,
  explicitKopeks?: number,
): Promise<{ totalAmountKopeks: number; platformCommissionKopeks: number }> {
  const totalAmountKopeks =
    explicitKopeks !== undefined && explicitKopeks > 0
      ? explicitKopeks
      : budgetRub && budgetRub > 0
        ? Math.round(budgetRub * 100)
        : 0;

  if (totalAmountKopeks <= 0) {
    return { totalAmountKopeks: 0, platformCommissionKopeks: 0 };
  }

  const settings = await db
    .selectFrom("platform_finance_settings")
    .select(["default_commission_bps"])
    .where("id", "=", 1)
    .executeTakeFirst();

  const bps = settings?.default_commission_bps ?? 1000;
  const platformCommissionKopeks = Math.round(
    (totalAmountKopeks * bps) / 10_000,
  );

  return { totalAmountKopeks, platformCommissionKopeks };
}

async function invalidateJobCaches(params: {
  customerId?: string | null;
  workerIds?: Array<string | null | undefined>;
}) {
  const tasks: Promise<unknown>[] = [invalidatePattern("jobs:admin:*")];

  if (params.customerId) {
    tasks.push(
      invalidateKeys(`jobs:customer:${params.customerId}`),
      invalidatePattern(`jobs:customer:${params.customerId}:*`),
    );
  }

  const uniqueWorkerIds = Array.from(
    new Set((params.workerIds ?? []).filter((id): id is string => Boolean(id))),
  );

  for (const workerId of uniqueWorkerIds) {
    tasks.push(
      invalidateKeys(`jobs:worker:${workerId}`),
      invalidatePattern(`jobs:worker:${workerId}:*`),
    );
  }

  await Promise.all(tasks);
}

const publishEvent = async (
  eventType: string,
  payload: Record<string, unknown>,
  req: FastifyRequest,
): Promise<void> => {
  try {
    await redis.xadd(
      "system_events",
      "MAXLEN",
      "~",
      "10000",
      "*",
      "event_type",
      eventType,
      "payload",
      JSON.stringify(payload),
    );
  } catch (err: unknown) {
    req.log.warn(err, `Failed to publish ${eventType}`);
  }
};

function isPaidStatus(status: PaymentStatus | null | undefined): boolean {
  return status != null && PAID_STATUSES.includes(status);
}

// --------------------------------------------------------
// SHARED HELPER: VALIDATE ASSIGNABLE WORKER (DUAL-ROLE SAFE)
// --------------------------------------------------------
async function validateAssignableWorker(
  workerId: string,
  customerId: string | null,
): Promise<{ ok: true } | { ok: false; error: string }> {
  // Anti-fraud guard: dual-role user cannot fulfill their own job
  if (customerId && workerId === customerId) {
    return {
      ok: false,
      error: "Нельзя назначить клиента исполнителем на его собственный заказ",
    };
  }

  const worker = await db
    .selectFrom("users as u")
    .innerJoin("workers as w", "w.user_id", "u.id")
    .select(["u.id", "u.auth_status", "w.moderation_status"])
    .where("u.id", "=", workerId)
    .where("u.deleted_at", "is", null)
    .where(sql<boolean>`'WORKER' = ANY(u.roles)`)
    .executeTakeFirst();

  if (!worker) {
    return {
      ok: false,
      error: "Указанный пользователь не является мастером",
    };
  }

  if (
    worker.auth_status !== "ACTIVE" ||
    worker.moderation_status !== "APPROVED"
  ) {
    return {
      ok: false,
      error: "Исполнитель не активен или не прошел модерацию",
    };
  }

  return { ok: true };
}

// ========================================================
// ROUTES
// ========================================================
export default async function jobRoutes(fastify: FastifyInstance) {
  // ========================================================
  // CUSTOMER APP CONTROL (Routes accessed by the Customer)
  // ========================================================
  fastify.register(async (customerRoutes) => {
    customerRoutes.addHook("preHandler", verifyAuth);
    customerRoutes.addHook("preHandler", requireRole(["CUSTOMER"]));

    // --------------------------------------------------------
    // GENERATE PRESIGNED URL FOR JOB PHOTOS
    // --------------------------------------------------------
    customerRoutes.post<{ Body: { fileName: string } }>(
      "/presigned-url",
      async (req, reply) => {
        try {
          const userId = String(req.userId!);
          const { fileName } = req.body ?? {};

          if (!fileName || typeof fileName !== "string") {
            return reply.status(400).send({ error: "fileName is required" });
          }

          const tempEntityId = randomUUID();

          const urlData = await generatePresignedUrl(
            userId,
            fileName,
            "jobs",
            "CUSTOMER",
            tempEntityId,
          );

          return reply.status(200).send(urlData);
        } catch (error: unknown) {
          req.log.error(error, "Generate Presigned URL Error");
          return reply.status(500).send({ error: "Failed to generate URL" });
        }
      },
    );

    // --------------------------------------------------------
    // POST A NEW JOB (No payment method required yet)
    // --------------------------------------------------------
    customerRoutes.post<{ Body: z.infer<typeof CreateJobSchema> }>(
      "/create",
      { preHandler: [requireCompletedOAuth] },
      async (req, reply) => {
        try {
          const userId = String(req.userId!);
          const body = CreateJobSchema.parse(req.body);
          const devicePayload = toAuditDevicePayload(req.clientDevice);

          const financials = await computeFinancials(
            body.budget,
            body.total_amount_kopeks,
          );

          const newJob = await db
            .insertInto("jobs")
            .values({
              customer_id: userId,
              category_id: body.categoryId,
              subcategory_ids: body.subcategoryIds,
              description: body.description,
              jobs_photos: body.photos,
              budget: body.budget || 0,
              pickup_address: body.pickup_address,
              city: body.city || "Не указан",
              total_amount_kopeks: financials.totalAmountKopeks,
              platform_commission_kopeks: financials.platformCommissionKopeks,
              status: "PENDING",
              payment_status: "PENDING",
              timing: body.timing,
              client_meta: devicePayload ? JSON.stringify(devicePayload) : null,
            })
            .returningAll()
            .executeTakeFirstOrThrow();

          await invalidateJobCaches({ customerId: userId });

          await logAuditEvent("JOB_CREATED_BY_CUSTOMER", {
            jobId: newJob.id,
            customerId: userId,
            budget: newJob.budget,
            totalAmountKopeks: Number(newJob.total_amount_kopeks ?? 0),
            city: newJob.city,
            categoryId: newJob.category_id,
            ...(devicePayload ? { device: devicePayload } : {}),
            timestamp: new Date().toISOString(),
          });

          try {
            const categoryIds = Array.from(
              new Set([body.categoryId, ...body.subcategoryIds]),
            ).filter(Boolean);

            const cats =
              categoryIds.length > 0
                ? await db
                    .selectFrom("categories")
                    .select("name")
                    .where("id", "in", categoryIds)
                    .execute()
                : [];

            const serviceNames = cats.map((c) => c.name).join(", ");
            const budgetLabel =
              body.budget && body.budget > 0
                ? `${body.budget} ₽`
                : "Договорной";

            await Promise.allSettled([
              notifyAdmins({
                title: "Новая заявка",
                body: `Услуги: ${serviceNames || "Не указаны"}. Бюджет: ${budgetLabel}.`,
                type: "SYSTEM",
                data: { jobId: newJob.id, type: "JOB" },
              }),
              notifyUser({
                userId,
                appContext: "CUSTOMER",
                title: "Заявка опубликована",
                body: "Ваша заявка успешно создана. Ожидайте предложений от исполнителей.",
                type: "INFO",
                data: { jobId: newJob.id, type: "JOB" },
              }),
            ]);
          } catch (err) {
            req.log.error(err, "Failed to dispatch job creation notifications");
          }

          return reply.status(201).send(newJob);
        } catch (error: unknown) {
          if (error instanceof z.ZodError) {
            return reply.status(400).send({
              error: error.issues[0]?.message || "Ошибка валидации",
              details: error.issues,
            });
          }
          req.log.error(error, "Create Job Error");
          return reply.status(500).send({ error: "Внутренняя ошибка сервера" });
        }
      },
    );

    // --------------------------------------------------------
    // GET JOB HISTORY (LEGACY LIST - CACHED)
    // --------------------------------------------------------
    customerRoutes.get("/customer/list", async (req, reply) => {
      try {
        const userId = String(req.userId!);

        const jobs = await fetchCached("jobs:customer", userId, async () => {
          return await db
            .selectFrom("jobs")
            .selectAll()
            .where("customer_id", "=", userId)
            .where("status", "!=", "CANCELLED")
            .orderBy("created_at", "desc")
            .execute();
        });

        return reply.status(200).send(jobs);
      } catch (error: unknown) {
        req.log.error(error, "Get Customer Jobs Error");
        return reply.status(500).send({ error: "Внутренняя ошибка сервера" });
      }
    });

    // --------------------------------------------------------
    // GET JOB STATS COUNTERS (CACHED PER CUSTOMER)
    // --------------------------------------------------------
    customerRoutes.get("/for-customer/by-stats", async (req, reply) => {
      try {
        const userId = String(req.userId!);

        const stats = await fetchCached(
          `jobs:customer:${userId}`,
          "stats",
          async () => {
            const groupedStats = await db
              .selectFrom("jobs")
              .select(["status", (eb) => eb.fn.count("id").as("count")])
              .where("customer_id", "=", userId)
              .groupBy("status")
              .execute();

            const paymentStats = await db
              .selectFrom("jobs")
              .select((eb) => [
                eb.fn.sum(PAYMENT_PENDING_SQL).as("payment_pending_count"),
                eb.fn.sum(PAID_SQL).as("paid_count"),
              ])
              .where("customer_id", "=", userId)
              .executeTakeFirst();

            const formattedStats: Record<string, number> = {
              PENDING: 0,
              ACCEPTED: 0,
              ONGOING: 0,
              DISPUTED: 0,
              COMPLETED: 0,
              CANCELLED: 0,
              REFUSED: 0,
              PAYMENT_PENDING: Number(paymentStats?.payment_pending_count || 0),
              PAID: Number(paymentStats?.paid_count || 0),
            };

            for (const row of groupedStats) {
              if (row.status) {
                formattedStats[row.status] = Number(row.count);
              }
            }

            return formattedStats;
          },
        );

        return reply.status(200).send({ data: stats });
      } catch (error: unknown) {
        req.log.error(error, "Customer Get Job Stats Error");
        return reply.status(500).send({ error: "Внутренняя ошибка сервера" });
      }
    });

    // --------------------------------------------------------
    // GET JOBS BY STATUS PAGINATED (CACHED PER CUSTOMER)
    // --------------------------------------------------------
    customerRoutes.get<{
      Querystring: z.infer<typeof UserStatusPaginationSchema>;
    }>("/for-customer/by-status", async (req, reply) => {
      try {
        const userId = String(req.userId!);
        const { status, page, limit } = UserStatusPaginationSchema.parse(
          req.query,
        );

        const pageNum = Math.max(1, parseInt(page, 10) || 1);
        const limitNum = Math.min(100, Math.max(1, parseInt(limit, 10) || 20));
        const offset = (pageNum - 1) * limitNum;

        const cacheId = `status:${status}:page:${pageNum}:limit:${limitNum}`;

        const result = await fetchCached(
          `jobs:customer:${userId}`,
          cacheId,
          async () => {
            let query = db
              .selectFrom("jobs")
              .leftJoin("users as c", "jobs.customer_id", "c.id")
              .leftJoin("users as w", "jobs.worker_id", "w.id")
              .leftJoin("categories as cat", "jobs.category_id", "cat.id")
              .leftJoin("categories as subcat", (join) =>
                join.on(sql<boolean>`subcat.id = ANY(jobs.subcategory_ids)`),
              )
              .select([
                "jobs.id",
                "jobs.description",
                "jobs.budget",
                "jobs.city",
                "jobs.pickup_address",
                "jobs.status",
                "jobs.payment_status",
                "jobs.payment_method",
                "jobs.total_amount_kopeks",
                "jobs.platform_commission_kopeks",
                "jobs.worker_cash_confirmed_at",
                "jobs.customer_cash_confirmed_at",
                "jobs.cash_dispute_reason",
                "jobs.timing",
                "jobs.created_at",
                "jobs.updated_at",
                "jobs.worker_id",
                "jobs.jobs_photos as photos",
                "c.mobile as customer_mobile",
                "c.name as customer_name",
                "c.image as customer_image",
                "w.mobile as worker_mobile",
                "w.name as worker_name",
                "w.image as worker_image",
                "cat.name as category_name",
                sql<string>`string_agg(DISTINCT subcat.name, ', ')`.as(
                  "subcategory_name",
                ),
              ])
              .where("jobs.customer_id", "=", userId);

            let countQuery = db
              .selectFrom("jobs")
              .select((eb) => eb.fn.count("id").as("count"))
              .where("jobs.customer_id", "=", userId);

            if (status === "PAYMENT_PENDING") {
              query = query
                .where("jobs.status", "=", "COMPLETED")
                .where((eb) =>
                  eb.or([
                    eb("jobs.payment_status", "is", null),
                    eb("jobs.payment_status", "in", PAYMENT_PENDING_STATUSES),
                  ]),
                );

              countQuery = countQuery
                .where("jobs.status", "=", "COMPLETED")
                .where((eb) =>
                  eb.or([
                    eb("jobs.payment_status", "is", null),
                    eb("jobs.payment_status", "in", PAYMENT_PENDING_STATUSES),
                  ]),
                );
            } else if (status === "PAID") {
              query = query
                .where("jobs.status", "=", "COMPLETED")
                .where("jobs.payment_status", "in", PAID_STATUSES);

              countQuery = countQuery
                .where("jobs.status", "=", "COMPLETED")
                .where("jobs.payment_status", "in", PAID_STATUSES);
            } else if (status !== "ALL") {
              query = query.where("jobs.status", "=", status);
              countQuery = countQuery.where("jobs.status", "=", status);
            }

            const [jobs, totalCount] = await Promise.all([
              query
                .groupBy([
                  "jobs.id",
                  "c.mobile",
                  "c.name",
                  "c.image",
                  "w.mobile",
                  "w.name",
                  "w.image",
                  "cat.name",
                ])
                .orderBy("jobs.created_at", "desc")
                .limit(limitNum)
                .offset(offset)
                .execute(),

              countQuery.executeTakeFirst(),
            ]);

            const total = Number(totalCount?.count || 0);
            const totalPages = Math.ceil(total / limitNum);

            return {
              data: jobs,
              meta: {
                total,
                page: pageNum,
                limit: limitNum,
                totalPages,
                hasMore: pageNum < totalPages,
                status,
              },
            };
          },
        );

        return reply.status(200).send(result);
      } catch (error: unknown) {
        if (error instanceof z.ZodError) {
          return reply.status(400).send({
            error: "Неверные параметры запроса",
            details: error.issues[0]?.message,
          });
        }
        req.log.error(error, "Customer Get Jobs By Status Error");
        return reply.status(500).send({ error: "Внутренняя ошибка сервера" });
      }
    });

    // --------------------------------------------------------------------------
    // Select CASH payment (allowed at any point before settlement, regardless
    // of the assigned worker's wallet/cash-block status)
    // --------------------------------------------------------------------------
    customerRoutes.post<{
      Params: z.infer<typeof JobIdParamSchema>;
    }>(
      "/:jobId/select-cash-payment",
      { preHandler: [requireCompletedOAuth] },
      async (req, reply) => {
        try {
          const userId = String(req.userId!);
          const { jobId } = JobIdParamSchema.parse(req.params);
          const cashConfig = await cashSettingsService.getConfig();

          if (!cashConfig.cashEnabled) {
            return reply.status(403).send({
              error: "Оплата наличными временно отключена администратором.",
              code: "CASH_UNAVAILABLE",
            });
          }

          const result = await db.transaction().execute(async (tx) => {
            const job = await tx
              .selectFrom("jobs")
              .select([
                "id",
                "customer_id",
                "worker_id",
                "status",
                "budget",
                "payment_method",
                "payment_status",
                "total_amount_kopeks",
                "platform_commission_kopeks",
              ])
              .where("id", "=", jobId)
              .forUpdate()
              .executeTakeFirst();

            if (!job) throw new HttpError(404, "Заказ не найден");
            if (job.customer_id !== userId) {
              throw new HttpError(403, "Нет доступа");
            }

            if (
              job.status === "CANCELLED" ||
              job.status === "REFUSED" ||
              job.status === "DISPUTED"
            ) {
              throw new HttpError(
                400,
                "Изменение способа оплаты недоступно для этого статуса заказа",
              );
            }

            if (isPaidStatus(job.payment_status)) {
              throw new HttpError(400, "Заказ уже оплачен");
            }

            if (job.payment_status === "DISPUTED") {
              throw new HttpError(
                409,
                "По этому заказу открыт спор по оплате. Дождитесь решения администратора.",
              );
            }

            // Prevent race with an already-authorized or captured online card payment
            const settledCardPayment = await tx
              .selectFrom("payments")
              .select(["id", "status"])
              .where("job_id", "=", job.id)
              .where("status", "in", [
                "AUTHORIZED",
                "PAID",
                "CAPTURED",
                "PARTIALLY_REFUNDED",
              ])
              .executeTakeFirst();

            if (settledCardPayment) {
              throw new HttpError(
                409,
                "Оплата по карте уже обрабатывается или завершена.",
              );
            }

            const isCompleted = job.status === "COMPLETED";
            const targetPaymentStatus = isCompleted
              ? "CASH_DUE"
              : job.payment_status;

            // Idempotent replay check
            if (
              job.payment_method === "CASH" &&
              job.payment_status === targetPaymentStatus
            ) {
              const existingTotal =
                Number(job.total_amount_kopeks) > 0
                  ? Number(job.total_amount_kopeks)
                  : Math.round(Number(job.budget) * 100);

              return {
                alreadySelected: true,
                jobId: job.id,
                jobStatus: job.status,
                customerId: job.customer_id,
                workerId: job.worker_id,
                totalKopeks: Number.isFinite(existingTotal) ? existingTotal : 0,
                commissionKopeks: Number(job.platform_commission_kopeks) || 0,
                paymentStatus: targetPaymentStatus,
              };
            }

            const totalKopeks =
              Number(job.total_amount_kopeks) > 0
                ? Number(job.total_amount_kopeks)
                : Math.round(Number(job.budget) * 100);

            if (
              isCompleted &&
              (!Number.isFinite(totalKopeks) || totalKopeks <= 0)
            ) {
              throw new HttpError(400, "Сумма заказа не указана");
            }

            const safeTotalKopeks =
              Number.isFinite(totalKopeks) && totalKopeks > 0 ? totalKopeks : 0;

            if (
              safeTotalKopeks > 0 &&
              safeTotalKopeks > cashConfig.maxCashOrderKopeks
            ) {
              const maxCashRub = Math.round(
                cashConfig.maxCashOrderKopeks / 100,
              );
              throw new HttpError(
                400,
                `Оплата наличными доступна только для заказов до ${maxCashRub} ₽. Оплатите картой.`,
                "CASH_UNAVAILABLE",
              );
            }

            const storedCommission = Number(job.platform_commission_kopeks);
            const commissionKopeks =
              storedCommission > 0
                ? storedCommission
                : safeTotalKopeks > 0
                  ? workerWalletService.computeCashCommissionKopeksSync(
                      safeTotalKopeks,
                      cashConfig,
                    ).commissionKopeks
                  : 0;

            // Industry best practice: NEVER block the customer based on the
            // assigned worker's internal wallet/cash-block status. Commission
            // debt is settled via worker_wallets + future PAYOUT_OFFSET.
            await tx
              .updateTable("jobs")
              .set({
                payment_method: "CASH",
                ...(isCompleted ? { payment_status: "CASH_DUE" } : {}),
                ...(safeTotalKopeks > 0
                  ? {
                      total_amount_kopeks: safeTotalKopeks,
                      platform_commission_kopeks: commissionKopeks,
                    }
                  : {}),
                updated_at: new Date(),
              })
              .where("id", "=", job.id)
              .execute();

            return {
              alreadySelected: false,
              jobId: job.id,
              jobStatus: job.status,
              customerId: job.customer_id,
              workerId: job.worker_id,
              totalKopeks: safeTotalKopeks,
              commissionKopeks,
              paymentStatus: targetPaymentStatus,
            };
          });

          if (!result.alreadySelected) {
            await invalidateJobCaches({
              customerId: result.customerId,
              workerIds: [result.workerId],
            }).catch((err: unknown) => {
              req.log.warn(
                err,
                "Failed to invalidate caches after cash switch",
              );
            });

            if (result.workerId) {
              const isCompleted = result.jobStatus === "COMPLETED";

              await notifyUser({
                userId: result.workerId,
                appContext: "WORKER",
                title: isCompleted
                  ? "Клиент выбрал оплату наличными"
                  : "Способ оплаты изменён на наличные",
                body: isCompleted
                  ? `Заказ #${result.jobId.slice(0, 8)}: получите ${(result.totalKopeks / 100).toFixed(0)} ₽ наличными и нажмите «Наличные получены».`
                  : `Клиент по заказу #${result.jobId.slice(0, 8)} выбрал оплату наличными после завершения работы.`,
                type: isCompleted ? "ALERT" : "INFO",
                dedupeKey: `worker_cash_selected:${result.jobId}:${result.jobStatus}`,
                data: {
                  jobId: result.jobId,
                  url: `/jobs/detail/${result.jobId}`,
                  subType: isCompleted
                    ? "WORKER_CASH_COLLECTION_REQUIRED"
                    : "PAYMENT_METHOD_CHANGED",
                },
              }).catch((err: unknown) => {
                req.log.warn(err, "Failed to notify worker of cash selection");
              });

              // Silent risk observability when a customer switches to cash on a
              // worker whose cash-accept flag is blocked (never exposed to customer)
              void (async () => {
                try {
                  const wallet = await db
                    .selectFrom("worker_wallets")
                    .select([
                      "balance_kopeks",
                      "debt_limit_kopeks",
                      "can_accept_cash",
                      "manual_cash_ban",
                    ])
                    .where("worker_id", "=", result.workerId!)
                    .executeTakeFirst();

                  if (
                    wallet &&
                    (!wallet.can_accept_cash || wallet.manual_cash_ban)
                  ) {
                    const currentBalance = Number(wallet.balance_kopeks) || 0;
                    const debtLimit =
                      Number(wallet.debt_limit_kopeks) ||
                      cashConfig.defaultDebtLimitKopeks;
                    const projectedBalance =
                      currentBalance - result.commissionKopeks;

                    await logAuditEvent(
                      "CUSTOMER_CASH_SWITCH_ON_BLOCKED_WORKER",
                      {
                        jobId: result.jobId,
                        customerId: result.customerId,
                        workerId: result.workerId,
                        jobStatus: result.jobStatus,
                        totalKopeks: result.totalKopeks,
                        commissionKopeks: result.commissionKopeks,
                        workerBalanceKopeks: currentBalance,
                        projectedBalanceKopeks: projectedBalance,
                        debtLimitKopeks: debtLimit,
                        manualCashBan: wallet.manual_cash_ban,
                        timestamp: new Date().toISOString(),
                      },
                    );

                    // Escalate to admins only if manual ban is active or projected debt breaches 2x limit
                    const exceedsRiskCeiling =
                      debtLimit < 0 && projectedBalance < debtLimit * 2;
                    if (wallet.manual_cash_ban || exceedsRiskCeiling) {
                      await notifyAdmins({
                        title: "Оплата наличными у мастера с ограничением",
                        body: `Клиент переключил заказ #${result.jobId.slice(0, 8)} на наличные (${(result.totalKopeks / 100).toFixed(0)} ₽). Прогноз баланса мастера: ${(projectedBalance / 100).toFixed(0)} ₽.`,
                        type: "WARNING",
                        data: {
                          jobId: result.jobId,
                          workerId: result.workerId,
                          projectedBalanceKopeks: projectedBalance,
                        },
                      });
                    }
                  }
                } catch (auditErr: unknown) {
                  req.log.warn(
                    auditErr,
                    "Failed to log blocked-worker cash switch audit",
                  );
                }
              })();
            }
          }

          return reply.status(200).send({
            paymentMethod: "CASH",
            paymentStatus: result.paymentStatus,
          });
        } catch (error: unknown) {
          if (error instanceof HttpError) {
            return reply.status(error.statusCode).send({
              error: error.message,
              ...(error.code ? { code: error.code } : {}),
            });
          }
          if (error instanceof z.ZodError) {
            return reply.status(400).send({
              error: "Неверные параметры запроса",
              details: error.issues[0]?.message,
            });
          }
          req.log.error(error, "Customer Select Cash Payment Error");
          return reply.status(500).send({ error: "Внутренняя ошибка сервера" });
        }
      },
    );

    // --------------------------------------------------------
    // MARK COMPLETED OR ONGOING JOB AS DISPUTED (CUSTOMER ARBITRATION)
    // --------------------------------------------------------
    // --------------------------------------------------------
    // MARK COMPLETED OR ONGOING JOB AS DISPUTED (CUSTOMER ARBITRATION)
    // --------------------------------------------------------
    customerRoutes.post<{
      Params: z.infer<typeof JobIdParamSchema>;
      Body: z.infer<typeof DisputeJobSchema>;
    }>(
      "/:jobId/dispute",
      { preHandler: [requireCompletedOAuth] },
      async (req, reply) => {
        try {
          const userId = String(req.userId!);
          const { jobId } = JobIdParamSchema.parse(req.params);
          const { reason } = DisputeJobSchema.parse(req.body);
          const cleanReason = reason.trim();

          const outcome = await db.transaction().execute(async (tx) => {
            const job = await tx
              .selectFrom("jobs")
              .select([
                "id",
                "customer_id",
                "worker_id",
                "status",
                "payment_method",
                "payment_status",
                "worker_cash_confirmed_at",
                "cash_dispute_reason",
              ])
              .where("id", "=", jobId)
              .where("customer_id", "=", userId)
              .forUpdate()
              .executeTakeFirst();

            if (!job) {
              throw new HttpError(404, "Заявка не найдена");
            }

            if (job.status === "DISPUTED") {
              throw new HttpError(409, "Спор по этому заказу уже открыт.");
            }

            if (job.status !== "COMPLETED" && job.status !== "ONGOING") {
              throw new HttpError(
                400,
                "Открыть спор можно только по активному или завершенному заказу.",
              );
            }

            if (isPaidStatus(job.payment_status)) {
              throw new HttpError(
                400,
                "Невозможно открыть спор: заказ уже оплачен.",
              );
            }

            // Guard against racing an authorized/captured online payment
            const activeCardPayment = await tx
              .selectFrom("payments")
              .select(["id"])
              .where("job_id", "=", job.id)
              .where("status", "in", [
                "AUTHORIZED",
                "PAID",
                "CAPTURED",
                "PARTIALLY_REFUNDED",
              ])
              .executeTakeFirst();

            if (activeCardPayment) {
              throw new HttpError(
                409,
                "Оплата по карте уже обрабатывается или завершена. Для возврата обратитесь в поддержку.",
              );
            }

            const isCashDispute = job.payment_method === "CASH";
            const isCounterDisputeOnWorkerUnpaid =
              isCashDispute &&
              job.payment_status === "DISPUTED" &&
              Boolean(
                job.cash_dispute_reason?.startsWith("[WORKER_REPORTS_UNPAID]"),
              );

            if (
              job.payment_status === "DISPUTED" &&
              !isCounterDisputeOnWorkerUnpaid
            ) {
              throw new HttpError(
                409,
                "Спор по оплате этого заказа уже открыт.",
              );
            }

            // Preserve worker's original claim when customer submits a counter-statement
            const combinedCashReason = isCounterDisputeOnWorkerUnpaid
              ? `${job.cash_dispute_reason} | [CUSTOMER_COUNTER_DISPUTE] ${cleanReason}`.slice(
                  0,
                  2000,
                )
              : cleanReason;

            const updatedJob = await tx
              .updateTable("jobs")
              .set({
                status: "DISPUTED",
                ...(isCashDispute
                  ? {
                      payment_status: "DISPUTED",
                      cash_dispute_reason: combinedCashReason,
                    }
                  : {}),
                updated_at: new Date(),
              })
              .where("id", "=", jobId)
              .returningAll()
              .executeTakeFirstOrThrow();

            return {
              updatedJob,
              workerId: job.worker_id,
              paymentMethod: job.payment_method,
              previousPaymentStatus: job.payment_status,
              workerCashConfirmed: Boolean(job.worker_cash_confirmed_at),
              isCashDispute,
              isCounterDisputeOnWorkerUnpaid,
              effectiveReason: isCashDispute ? combinedCashReason : cleanReason,
            };
          });

          const postCommitTasks: Promise<unknown>[] = [
            invalidateJobCaches({
              customerId: userId,
              workerIds: outcome.workerId ? [outcome.workerId] : [],
            }),
            logAuditEvent("JOB_DISPUTED_BY_CUSTOMER", {
              jobId,
              customerId: userId,
              workerId: outcome.workerId,
              paymentMethod: outcome.paymentMethod,
              previousPaymentStatus: outcome.previousPaymentStatus,
              workerCashConfirmed: outcome.workerCashConfirmed,
              isCounterDispute: outcome.isCounterDisputeOnWorkerUnpaid,
              reason: outcome.effectiveReason,
              timestamp: new Date().toISOString(),
            }),
            notifyAdmins({
              title: outcome.isCashDispute
                ? outcome.workerCashConfirmed
                  ? "Спор по наличным (комиссия уже списана)"
                  : "Спор по оплате наличными"
                : "Открыт спор по заказу",
              body: `Клиент оспорил заказ #${jobId.slice(0, 8)}. Причина: ${outcome.effectiveReason}`,
              type: outcome.isCashDispute ? "ALERT" : "SYSTEM",
              data: {
                jobId,
                type: "JOB_DISPUTE",
                workerCashConfirmed: outcome.workerCashConfirmed,
                ...(outcome.isCashDispute
                  ? {
                      subType: "ADMIN_CASH_DISPUTE",
                      url: "/admin/cash-monitor",
                    }
                  : { url: `/jobs/detail/${jobId}` }),
              },
            }),
          ];

          if (outcome.workerId) {
            postCommitTasks.push(
              notifyUser({
                userId: outcome.workerId,
                appContext: "WORKER",
                title: outcome.isCashDispute
                  ? "Спор по оплате наличными"
                  : "По заказу открыт спор",
                body: `Клиент открыл спор по заказу #${jobId.slice(0, 8)}. Причина: ${cleanReason}`,
                type: "WARNING",
                data: {
                  jobId,
                  type: "JOB_DISPUTE",
                  ...(outcome.isCashDispute
                    ? { subType: "ADMIN_CASH_DISPUTE" }
                    : {}),
                  url: `/jobs/detail/${jobId}`,
                },
              }),
            );
          }

          await Promise.allSettled(postCommitTasks);

          return reply.status(200).send({
            message: "Спор успешно открыт. Администратор свяжется с вами.",
            data: outcome.updatedJob,
          });
        } catch (error: unknown) {
          if (error instanceof HttpError) {
            return reply.status(error.statusCode).send({
              error: error.message,
              ...(error.code ? { code: error.code } : {}),
            });
          }
          if (error instanceof z.ZodError) {
            return reply.status(400).send({
              error: error.issues[0]?.message || "Ошибка валидации",
              details: error.issues,
            });
          }
          req.log.error(error, "Dispute Job Error");
          return reply.status(500).send({ error: "Внутренняя ошибка сервера" });
        }
      },
    );

    // --------------------------------------------------------------------------
    // Confirm cash paid OR open cash dispute
    // --------------------------------------------------------------------------
    customerRoutes.post<{
      Params: z.infer<typeof JobIdParamSchema>;
    }>("/:jobId/customer-confirm-cash", async (req, reply) => {
      try {
        const userId = String(req.userId!);
        const { jobId } = JobIdParamSchema.parse(req.params);
        const { confirmed, disputeReason } = CustomerConfirmCashSchema.parse(
          req.body,
        );

        const outcome = await db.transaction().execute(async (tx) => {
          const job = await tx
            .selectFrom("jobs")
            .select([
              "id",
              "customer_id",
              "worker_id",
              "status",
              "payment_method",
              "payment_status",
              "worker_cash_confirmed_at",
              "customer_cash_confirmed_at",
            ])
            .where("id", "=", jobId)
            .forUpdate()
            .executeTakeFirst();

          if (!job) throw new HttpError(404, "Заказ не найден");
          if (job.customer_id !== userId) {
            throw new HttpError(403, "Нет доступа");
          }
          if (job.payment_method !== "CASH") {
            throw new HttpError(400, "Заказ не является наличным");
          }
          if (job.status !== "COMPLETED" && job.status !== "DISPUTED") {
            throw new HttpError(
              400,
              "Действие доступно только после завершения работы мастером",
            );
          }

          if (confirmed) {
            if (
              job.payment_status === "DISPUTED" ||
              job.status === "DISPUTED"
            ) {
              throw new HttpError(
                400,
                "По оплате открыт спор. Дождитесь решения администратора.",
              );
            }
            if (!job.worker_cash_confirmed_at) {
              throw new HttpError(
                400,
                "Сначала мастер должен подтвердить получение наличных в своем приложении",
              );
            }

            const alreadyConfirmed =
              Boolean(job.customer_cash_confirmed_at) &&
              job.payment_status === "CASH_CONFIRMED";

            if (!alreadyConfirmed) {
              const now = new Date();
              await tx
                .updateTable("jobs")
                .set({
                  payment_status: "CASH_CONFIRMED",
                  customer_cash_confirmed_at: now,
                  updated_at: now,
                })
                .where("id", "=", jobId)
                .execute();
            }

            return {
              mode: "CONFIRMED" as const,
              alreadyConfirmed,
              customerId: job.customer_id,
              workerId: job.worker_id,
              reason: null,
            };
          }

          // Dispute branch guards
          if (job.payment_status === "CASH_CONFIRMED") {
            throw new HttpError(400, "Оплата наличными уже подтверждена");
          }
          if (job.payment_status === "DISPUTED" || job.status === "DISPUTED") {
            throw new HttpError(409, "Спор по этому заказу уже открыт");
          }

          const reason = disputeReason?.trim() || "Спор по оплате наличными";

          await tx
            .updateTable("jobs")
            .set({
              status: "DISPUTED",
              payment_status: "DISPUTED",
              cash_dispute_reason: reason,
              updated_at: new Date(),
            })
            .where("id", "=", jobId)
            .execute();

          return {
            mode: "DISPUTED" as const,
            alreadyConfirmed: false,
            customerId: job.customer_id,
            workerId: job.worker_id,
            reason,
          };
        });

        await invalidateJobCaches({
          customerId: outcome.customerId,
          workerIds: outcome.workerId ? [outcome.workerId] : [],
        });

        if (outcome.mode === "CONFIRMED") {
          if (!outcome.alreadyConfirmed) {
            await logAuditEvent("CUSTOMER_CONFIRMED_CASH_PAYMENT", {
              jobId,
              customerId: userId,
              workerId: outcome.workerId,
              timestamp: new Date().toISOString(),
            });

            if (outcome.workerId) {
              await notifyUser({
                userId: outcome.workerId,
                appContext: "WORKER",
                title: "Оплата наличными подтверждена",
                body: `Клиент подтвердил передачу наличных по заказу #${jobId.slice(0, 8)}.`,
                type: "INFO",
                dedupeKey: `worker_cash_confirmed:${jobId}`,
                data: {
                  jobId,
                  type: "JOB",
                  subType: "CASH_CONFIRMED",
                  url: `/jobs/detail/${jobId}`,
                },
              });
            }

            // Unlock optional two-sided review prompts for both Customer & Worker
            if (outcome.customerId && outcome.workerId) {
              void (async () => {
                try {
                  const users = await db
                    .selectFrom("users")
                    .select(["id", "name"])
                    .where("id", "in", [outcome.customerId!, outcome.workerId!])
                    .execute();

                  const nameMap = new Map(users.map((u) => [u.id, u.name]));

                  await sendPaidJobReviewPrompts({
                    jobId,
                    customerId: outcome.customerId,
                    workerId: outcome.workerId,
                    customerName: nameMap.get(outcome.customerId!) ?? null,
                    workerName: nameMap.get(outcome.workerId!) ?? null,
                  });
                } catch (promptErr: unknown) {
                  req.log.warn(
                    promptErr,
                    "Failed to dispatch cash-paid review prompts",
                  );
                }
              })();
            }
          }

          return reply.status(200).send({
            status: "CASH_CONFIRMED",
            paymentStatus: "CASH_CONFIRMED",
            message:
              "Оплата наличными подтверждена! Теперь вы можете оставить отзыв.",
          });
        }

        await logAuditEvent("CUSTOMER_OPENED_CASH_DISPUTE", {
          jobId,
          customerId: userId,
          workerId: outcome.workerId,
          reason: outcome.reason,
          timestamp: new Date().toISOString(),
        });

        await Promise.allSettled([
          ...(outcome.workerId
            ? [
                notifyUser({
                  userId: outcome.workerId,
                  appContext: "WORKER",
                  title: "Спор по оплате наличными",
                  body: `Клиент открыл спор по заказу #${jobId.slice(0, 8)}: ${outcome.reason}`,
                  type: "ALERT",
                  dedupeKey: `worker_cash_dispute:${jobId}`,
                  data: {
                    jobId,
                    type: "JOB",
                    subType: "ADMIN_CASH_DISPUTE",
                    url: `/jobs/detail/${jobId}`,
                  },
                }),
              ]
            : []),
          // Single admin notification path via commissionNotificationConsumer
          publishEvent(
            "ADMIN_CASH_DISPUTE",
            {
              jobId,
              customerId: userId,
              userId,
              workerId: outcome.workerId,
              reason: outcome.reason,
            },
            req,
          ),
        ]);

        return reply.status(200).send({
          status: "DISPUTED",
          paymentStatus: "DISPUTED",
          message:
            "Спор по оплате наличными открыт. Администратор свяжется с вами.",
        });
      } catch (error: unknown) {
        if (error instanceof HttpError) {
          return reply.status(error.statusCode).send({
            error: error.message,
            ...(error.code ? { code: error.code } : {}),
          });
        }
        if (error instanceof z.ZodError) {
          return reply.status(400).send({
            error: "Неверные параметры запроса",
            details: error.issues[0]?.message,
          });
        }
        req.log.error(error, "Customer confirm cash error");
        return reply.status(500).send({ error: "Внутренняя ошибка сервера" });
      }
    });

    // --------------------------------------------------------
    // GET SINGLE JOB DETAIL (ACCURATE LIVE CASH ELIGIBILITY FOR CHECKOUT)
    // --------------------------------------------------------
    customerRoutes.get<{ Params: z.infer<typeof JobIdParamSchema> }>(
      "/:jobId",
      async (req, reply) => {
        try {
          const userId = String(req.userId!);
          const { jobId } = JobIdParamSchema.parse(req.params);

          const job = await db
            .selectFrom("jobs")
            .leftJoin("users as w", "jobs.worker_id", "w.id")
            .leftJoin("workers as wp", "jobs.worker_id", "wp.user_id")
            .leftJoin("categories as cat", "jobs.category_id", "cat.id")
            .leftJoin("categories as subcat", (join) =>
              join.on(sql<boolean>`subcat.id = ANY(jobs.subcategory_ids)`),
            )
            .select([
              "jobs.id",
              "jobs.customer_id",
              "jobs.worker_id",
              "jobs.category_id",
              "jobs.subcategory_ids",
              "jobs.description",
              "jobs.budget",
              "jobs.city",
              "jobs.pickup_address",
              "jobs.status",
              "jobs.payment_status",
              "jobs.payment_method",
              "jobs.total_amount_kopeks",
              "jobs.platform_commission_kopeks",
              "jobs.worker_cash_confirmed_at",
              "jobs.customer_cash_confirmed_at",
              "jobs.cash_dispute_reason",
              "jobs.timing",
              "jobs.created_at",
              "jobs.updated_at",
              "jobs.completed_at",
              "jobs.jobs_photos as photos",
              "jobs.worker_comment",
              "jobs.completion_photos",
              "jobs.completion_comment",
              "w.name as worker_name",
              "w.image as worker_image",
              "w.mobile as worker_mobile",
              "wp.rating as worker_rating",
              "cat.name as category_name",
              sql<string>`string_agg(DISTINCT subcat.name, ', ')`.as(
                "subcategory_name",
              ),
            ])
            .where("jobs.id", "=", jobId)
            .where("jobs.customer_id", "=", userId)
            .groupBy([
              "jobs.id",
              "w.name",
              "w.image",
              "w.mobile",
              "wp.rating",
              "cat.name",
            ])
            .executeTakeFirst();

          if (!job) {
            return reply.status(404).send({ error: "Заявка не найдена" });
          }

          const totalKopeks =
            Number(job.total_amount_kopeks) > 0
              ? Number(job.total_amount_kopeks)
              : Math.round(Number(job.budget) * 100);

          let workerCanAcceptCash = false;
          let cashUnavailableReason: string | null = null;

          if (totalKopeks > MAX_CASH_ORDER_KOPEKS) {
            cashUnavailableReason = `Оплата наличными доступна только для заказов до ${(MAX_CASH_ORDER_KOPEKS / 100).toFixed(0)} ₽.`;
          } else if (job.worker_id) {
            const projectedCommission =
              Number(job.platform_commission_kopeks) > 0
                ? Number(job.platform_commission_kopeks)
                : (
                    await workerWalletService.calculateCashCommissionKopeks(
                      totalKopeks,
                    )
                  ).commissionKopeks;

            const eligibility =
              await workerWalletService.assertWorkerCanAcceptCash(
                job.worker_id,
                projectedCommission,
              );
            workerCanAcceptCash = eligibility.allowed;
            cashUnavailableReason = eligibility.allowed
              ? null
              : (eligibility.reason ??
                "Оплата наличными недоступна для этого исполнителя.");
          }

          return reply.status(200).send({
            data: {
              ...job,
              worker_can_accept_cash: workerCanAcceptCash,
              cash_unavailable_reason: cashUnavailableReason,
            },
          });
        } catch (error: unknown) {
          if (error instanceof z.ZodError) {
            return reply.status(400).send({
              error: error.issues[0]?.message || "Неверный формат ID заявки",
            });
          }
          req.log.error(error, "Get Single Job Error");
          return reply.status(500).send({ error: "Внутренняя ошибка сервера" });
        }
      },
    );

    // --------------------------------------------------------
    // UPDATE PENDING JOB
    // --------------------------------------------------------
    customerRoutes.patch<{
      Params: z.infer<typeof JobIdParamSchema>;
      Body: z.infer<typeof UpdateJobSchema>;
    }>(
      "/:jobId",
      { preHandler: [requireCompletedOAuth] },
      async (req, reply) => {
        try {
          const userId = String(req.userId!);
          const { jobId } = JobIdParamSchema.parse(req.params);
          const body = UpdateJobSchema.parse(req.body);

          const existingJob = await db
            .selectFrom("jobs")
            .select(["id", "status", "budget"])
            .where("id", "=", jobId)
            .where("customer_id", "=", userId)
            .executeTakeFirst();

          if (!existingJob) {
            return reply.status(404).send({ error: "Заявка не найдена" });
          }

          if (existingJob.status !== "PENDING") {
            return reply.status(403).send({
              error:
                "Редактирование запрещено. Заявка уже в работе, отменена или завершена.",
            });
          }

          const shouldRecalcFinancials =
            body.budget !== undefined || body.total_amount_kopeks !== undefined;
          const nextBudget =
            body.budget !== undefined ? body.budget || 0 : existingJob.budget;
          const financials = shouldRecalcFinancials
            ? await computeFinancials(nextBudget, body.total_amount_kopeks)
            : null;

          const updatedJob = await db
            .updateTable("jobs")
            .set({
              ...(body.description !== undefined && {
                description: body.description,
              }),
              ...(body.categoryId !== undefined && {
                category_id: body.categoryId,
              }),
              ...(body.subcategoryIds !== undefined && {
                subcategory_ids: body.subcategoryIds,
              }),
              ...(body.photos !== undefined && { jobs_photos: body.photos }),
              ...(body.budget !== undefined && { budget: body.budget || 0 }),
              ...(body.pickup_address !== undefined && {
                pickup_address: body.pickup_address,
              }),
              ...(body.city !== undefined && { city: body.city }),
              ...(body.timing !== undefined && { timing: body.timing }),
              ...(financials && {
                total_amount_kopeks: financials.totalAmountKopeks,
                platform_commission_kopeks: financials.platformCommissionKopeks,
              }),
              updated_at: sql`now()`,
            })
            .where("id", "=", jobId)
            .returningAll()
            .executeTakeFirstOrThrow();

          await invalidateJobCaches({ customerId: userId });

          return reply.status(200).send(updatedJob);
        } catch (error: unknown) {
          if (error instanceof z.ZodError) {
            return reply.status(400).send({
              error: error.issues[0]?.message || "Ошибка валидации",
              details: error.issues,
            });
          }
          req.log.error(error, "Update Job Error");
          return reply.status(500).send({ error: "Внутренняя ошибка сервера" });
        }
      },
    );

    // --------------------------------------------------------
    // SOFT DELETE (CANCEL) PENDING JOB
    // --------------------------------------------------------
    customerRoutes.delete<{ Params: z.infer<typeof JobIdParamSchema> }>(
      "/:jobId",
      async (req, reply) => {
        try {
          const userId = String(req.userId!);
          const { jobId } = JobIdParamSchema.parse(req.params);

          const job = await db
            .selectFrom("jobs")
            .select(["id", "status", "worker_id"])
            .where("id", "=", jobId)
            .where("customer_id", "=", userId)
            .executeTakeFirst();

          if (!job) {
            return reply.status(404).send({ error: "Заявка не найдена" });
          }

          if (job.status !== "PENDING") {
            return reply.status(403).send({
              error:
                "Невозможно удалить заявку: исполнитель уже назначен или работа завершена.",
            });
          }

          await db
            .updateTable("jobs")
            .set({
              status: "CANCELLED",
              updated_at: sql`now()`,
            })
            .where("id", "=", jobId)
            .execute();

          await invalidateJobCaches({
            customerId: userId,
            workerIds: [job.worker_id],
          });

          return reply
            .status(200)
            .send({ message: "Заявка отменена и удалена из активных" });
        } catch (error: unknown) {
          if (error instanceof z.ZodError) {
            return reply.status(400).send({
              error: error.issues[0]?.message || "Неверный формат ID заявки",
            });
          }
          req.log.error(error, "Delete Job Error");
          return reply.status(500).send({ error: "Внутренняя ошибка сервера" });
        }
      },
    );
  });

  // ========================================================
  // WORKER APP CONTROL (Routes accessed by the Worker)
  // ========================================================
  fastify.register(async function (workerOnlyRoutes) {
    workerOnlyRoutes.addHook("preHandler", verifyAuth);
    workerOnlyRoutes.addHook("preHandler", requireRole(["WORKER"]));

    // --------------------------------------------------------
    // WORKER: GET JOB STATS COUNTERS (CACHED PER WORKER)
    // --------------------------------------------------------
    workerOnlyRoutes.get("/for-worker/by-stats", async (req, reply) => {
      try {
        const userId = String(req.userId!);

        const stats = await fetchCached(
          `jobs:worker:${userId}`,
          "stats",
          async () => {
            const groupedStats = await db
              .selectFrom("jobs")
              .select(["status", (eb) => eb.fn.count("id").as("count")])
              .where("worker_id", "=", userId)
              .groupBy("status")
              .execute();

            const paymentStats = await db
              .selectFrom("jobs")
              .select((eb) => [
                eb.fn.sum(PAYMENT_PENDING_SQL).as("payment_pending_count"),
                eb.fn.sum(PAID_SQL).as("paid_count"),
              ])
              .where("worker_id", "=", userId)
              .executeTakeFirst();

            const formattedStats: Record<string, number> = {
              PENDING: 0,
              ACCEPTED: 0,
              ONGOING: 0,
              DISPUTED: 0,
              COMPLETED: 0,
              CANCELLED: 0,
              REFUSED: 0,
              PAYMENT_PENDING: Number(paymentStats?.payment_pending_count || 0),
              PAID: Number(paymentStats?.paid_count || 0),
            };

            for (const row of groupedStats) {
              if (row.status) {
                formattedStats[row.status] = Number(row.count);
              }
            }

            return formattedStats;
          },
        );

        return reply.status(200).send({ data: stats });
      } catch (error: unknown) {
        req.log.error(error, "Worker Get Job Stats Error");
        return reply.status(500).send({ error: "Внутренняя ошибка сервера" });
      }
    });

    // --------------------------------------------------------
    // WORKER: GET JOBS BY STATUS PAGINATED (CACHED PER WORKER)
    // --------------------------------------------------------
    workerOnlyRoutes.get<{
      Querystring: z.infer<typeof UserStatusPaginationSchema>;
    }>("/for-worker/by-status", async (req, reply) => {
      try {
        const userId = String(req.userId!);
        const { status, page, limit } = UserStatusPaginationSchema.parse(
          req.query,
        );

        const pageNum = Math.max(1, parseInt(page, 10) || 1);
        const limitNum = Math.min(100, Math.max(1, parseInt(limit, 10) || 20));
        const offset = (pageNum - 1) * limitNum;

        const cacheId = `status:${status}:page:${pageNum}:limit:${limitNum}`;

        const result = await fetchCached(
          `jobs:worker:${userId}`,
          cacheId,
          async () => {
            let query = db
              .selectFrom("jobs")
              .leftJoin("users as c", "jobs.customer_id", "c.id")
              .leftJoin("users as w", "jobs.worker_id", "w.id")
              .leftJoin("categories as cat", "jobs.category_id", "cat.id")
              .leftJoin("categories as subcat", (join) =>
                join.on(sql<boolean>`subcat.id = ANY(jobs.subcategory_ids)`),
              )
              .select([
                "jobs.id",
                "jobs.description",
                "jobs.budget",
                "jobs.city",
                "jobs.pickup_address",
                "jobs.status",
                "jobs.payment_status",
                "jobs.payment_method",
                "jobs.total_amount_kopeks",
                "jobs.platform_commission_kopeks",
                "jobs.worker_cash_confirmed_at",
                "jobs.customer_cash_confirmed_at",
                "jobs.cash_dispute_reason",
                "jobs.timing",
                "jobs.created_at",
                "jobs.jobs_photos as photos",
                "c.mobile as customer_mobile",
                "c.name as customer_name",
                "c.image as customer_image",
                "w.name as worker_name",
                "cat.name as category_name",
                sql<string>`string_agg(DISTINCT subcat.name, ', ')`.as(
                  "subcategory_name",
                ),
              ])
              .where("jobs.worker_id", "=", userId);

            let countQuery = db
              .selectFrom("jobs")
              .select((eb) => eb.fn.count("id").as("count"))
              .where("jobs.worker_id", "=", userId);

            if (status === "PAYMENT_PENDING") {
              query = query
                .where("jobs.status", "=", "COMPLETED")
                .where((eb) =>
                  eb.or([
                    eb("jobs.payment_status", "is", null),
                    eb("jobs.payment_status", "in", PAYMENT_PENDING_STATUSES),
                  ]),
                );
              countQuery = countQuery
                .where("jobs.status", "=", "COMPLETED")
                .where((eb) =>
                  eb.or([
                    eb("jobs.payment_status", "is", null),
                    eb("jobs.payment_status", "in", PAYMENT_PENDING_STATUSES),
                  ]),
                );
            } else if (status === "PAID") {
              query = query
                .where("jobs.status", "=", "COMPLETED")
                .where("jobs.payment_status", "in", PAID_STATUSES);
              countQuery = countQuery
                .where("jobs.status", "=", "COMPLETED")
                .where("jobs.payment_status", "in", PAID_STATUSES);
            } else if (status !== "ALL") {
              query = query.where("jobs.status", "=", status);
              countQuery = countQuery.where("jobs.status", "=", status);
            }

            const [jobs, totalCount] = await Promise.all([
              query
                .groupBy([
                  "jobs.id",
                  "c.mobile",
                  "c.name",
                  "c.image",
                  "w.name",
                  "cat.name",
                ])
                .orderBy("jobs.created_at", "desc")
                .limit(limitNum)
                .offset(offset)
                .execute(),

              countQuery.executeTakeFirst(),
            ]);

            const total = Number(totalCount?.count || 0);
            const totalPages = Math.ceil(total / limitNum);

            return {
              data: jobs,
              meta: {
                total,
                page: pageNum,
                limit: limitNum,
                totalPages,
                hasMore: pageNum < totalPages,
                status,
              },
            };
          },
        );

        return reply.status(200).send(result);
      } catch (error: unknown) {
        if (error instanceof z.ZodError) {
          return reply.status(400).send({
            error: "Неверные параметры запроса",
            details: error.issues[0]?.message,
          });
        }
        req.log.error(error, "Worker Get Jobs By Status Error");
        return reply.status(500).send({ error: "Внутренняя ошибка сервера" });
      }
    });

    // --------------------------------------------------------
    // WORKER: GET SINGLE JOB DETAILS
    // --------------------------------------------------------
    workerOnlyRoutes.get<{ Params: z.infer<typeof JobIdParamSchema> }>(
      "/for-worker/single/:jobId",
      async (req, reply) => {
        try {
          const userId = String(req.userId!);
          const { jobId } = JobIdParamSchema.parse(req.params);

          const job = await db
            .selectFrom("jobs")
            .leftJoin("users as c", "jobs.customer_id", "c.id")
            .leftJoin("categories as cat", "jobs.category_id", "cat.id")
            .leftJoin("categories as subcat", (join) =>
              join.on(sql<boolean>`subcat.id = ANY(jobs.subcategory_ids)`),
            )
            .select([
              "jobs.id",
              "jobs.description",
              "jobs.budget",
              "jobs.city",
              "jobs.pickup_address",
              "jobs.status",
              "jobs.payment_status",
              "jobs.payment_method",
              "jobs.total_amount_kopeks",
              "jobs.platform_commission_kopeks",
              "jobs.worker_cash_confirmed_at",
              "jobs.customer_cash_confirmed_at",
              "jobs.cash_dispute_reason",
              "jobs.timing",
              "jobs.created_at",
              "jobs.completed_at",
              "jobs.jobs_photos as photos",
              "jobs.worker_comment",
              "jobs.completion_photos",
              "jobs.completion_comment",
              "jobs.customer_id",
              "c.mobile as customer_mobile",
              "c.name as customer_name",
              "c.image as customer_image",
              "cat.name as category_name",
              sql<string>`string_agg(DISTINCT subcat.name, ', ')`.as(
                "subcategory_name",
              ),
            ])
            .where("jobs.id", "=", jobId)
            .where("jobs.worker_id", "=", userId)
            .groupBy(["jobs.id", "c.id", "cat.id"])
            .executeTakeFirst();

          if (!job) {
            return reply.status(404).send({ error: "Заказ не найден" });
          }

          return reply.status(200).send(job);
        } catch (error: unknown) {
          if (error instanceof z.ZodError) {
            return reply.status(400).send({
              error: "Некорректный ID заказа",
              details: error.issues[0]?.message,
            });
          }
          req.log.error(error, "Worker Get Job Details Error");
          return reply
            .status(500)
            .send({ error: "Ошибка получения деталей заказа" });
        }
      },
    );

    // --------------------------------------------------------
    // WORKER: ACCEPT JOB (WITH SELF-BOOKING & CASH-BLOCK GUARDS)
    // --------------------------------------------------------
    workerOnlyRoutes.patch<{
      Params: z.infer<typeof JobIdParamSchema>;
      Body: z.infer<typeof AcceptJobSchema>;
    }>("/for-worker/:jobId/accept", async (req, reply) => {
      try {
        const { jobId } = JobIdParamSchema.parse(req.params);
        const workerId = String(req.userId!);
        const { agreedBudget, commentary } = AcceptJobSchema.parse(req.body);

        const existingJob = await db
          .selectFrom("jobs")
          .select(["id", "customer_id", "payment_method"])
          .where("id", "=", jobId)
          .where("worker_id", "=", workerId)
          .where("status", "=", "ACCEPTED")
          .executeTakeFirst();

        if (!existingJob) {
          return reply.status(400).send({
            error: "Заказ не найден, недоступен для принятия или отозван.",
          });
        }

        if (existingJob.customer_id === workerId) {
          return reply.status(400).send({
            error: "Нельзя принять собственный заказ.",
          });
        }

        if (existingJob.payment_method === "CASH") {
          const wallet = await db
            .selectFrom("worker_wallets")
            .select(["can_accept_cash", "manual_cash_ban"])
            .where("worker_id", "=", workerId)
            .executeTakeFirst();

          if (wallet && (!wallet.can_accept_cash || wallet.manual_cash_ban)) {
            return reply.status(403).send({
              code: "CASH_BLOCKED",
              error: wallet.manual_cash_ban
                ? "Прием наличных заказов ограничен администратором. Обратитесь в поддержку."
                : "Прием наличных заказов приостановлен из-за лимита задолженности. Погасите комиссию в кошельке.",
            });
          }
        }

        const financials = await computeFinancials(agreedBudget);

        const job = await db
          .updateTable("jobs")
          .set({
            status: "ONGOING",
            budget: agreedBudget,
            total_amount_kopeks: financials.totalAmountKopeks,
            platform_commission_kopeks: financials.platformCommissionKopeks,
            worker_comment: commentary,
            updated_at: sql`now()`,
          })
          .where("id", "=", jobId)
          .where("worker_id", "=", workerId)
          .where("status", "=", "ACCEPTED")
          .returning(["id", "customer_id", "budget"])
          .executeTakeFirst();

        if (!job) {
          return reply.status(400).send({
            error: "Заказ не найден, недоступен для принятия или отозван.",
          });
        }

        await logAuditEvent("JOB_ACCEPTED_BY_WORKER", {
          jobId: job.id,
          workerId,
          customerId: job.customer_id,
          agreedBudget,
          totalAmountKopeks: financials.totalAmountKopeks,
          platformCommissionKopeks: financials.platformCommissionKopeks,
          commentary,
          timestamp: new Date().toISOString(),
        });

        await invalidateJobCaches({
          customerId: job.customer_id,
          workerIds: [workerId],
        });

        await Promise.allSettled([
          notifyUser({
            userId: job.customer_id,
            appContext: "CUSTOMER",
            title: "Заказ в работе",
            body: `Мастер приступил к работе. Итоговая стоимость: ${job.budget} руб.`,
            type: "ALERT",
            data: { jobId: job.id, type: "JOB", url: `/jobs/detail/${job.id}` },
          }),
          notifyAdmins({
            title: "Заказ взят в работу",
            body: `Мастер согласовал стоимость ${job.budget} руб. и принял заказ. Комментарий: ${commentary}`,
            type: "INFO",
            data: { jobId: job.id, type: "JOB", url: `/jobs/detail/${job.id}` },
          }),
        ]);

        return reply.status(200).send({
          message: "Заказ принят в работу",
          status: "ONGOING",
          budget: job.budget,
        });
      } catch (error: unknown) {
        if (error instanceof z.ZodError) {
          return reply.status(400).send({
            error: "Ошибка валидации",
            details: error.issues[0]?.message,
          });
        }
        req.log.error(error, "Worker Accept Job Error");
        return reply.status(500).send({ error: "Внутренняя ошибка сервера" });
      }
    });

    // --------------------------------------------------------
    // WORKER: REJECT JOB (RETURNS JOB TO PENDING QUEUE)
    // --------------------------------------------------------
    workerOnlyRoutes.patch<{ Params: z.infer<typeof JobIdParamSchema> }>(
      "/for-worker/:jobId/reject",
      async (req, reply) => {
        try {
          const { jobId } = JobIdParamSchema.parse(req.params);
          const workerId = String(req.userId!);

          const job = await db
            .updateTable("jobs")
            .set({
              worker_id: null,
              status: "PENDING",
              updated_at: sql`now()`,
            })
            .where("id", "=", jobId)
            .where("worker_id", "=", workerId)
            .where("status", "=", "ACCEPTED")
            .returning(["id", "customer_id"])
            .executeTakeFirst();

          if (!job) {
            return reply.status(400).send({ error: "Действие недоступно." });
          }

          await logAuditEvent("JOB_REJECTED_BY_WORKER", {
            jobId: job.id,
            workerId,
            newStatus: "PENDING",
            timestamp: new Date().toISOString(),
          });

          await invalidateJobCaches({
            customerId: job.customer_id,
            workerIds: [workerId],
          });

          await notifyAdmins({
            title: "Отказ мастера",
            body: `Мастер отказался от заказа #${jobId.slice(0, 8)}. Заявка возвращена в поиск.`,
            type: "SYSTEM",
            data: { jobId: job.id, workerId, url: `/jobs/detail/${job.id}` },
          });

          return reply.status(200).send({ message: "Вы отказались от заказа" });
        } catch (error: unknown) {
          if (error instanceof z.ZodError) {
            return reply.status(400).send({
              error: "Некорректный ID заказа",
              details: error.issues[0]?.message,
            });
          }
          req.log.error(error, "Worker Reject Job Error");
          return reply.status(500).send({ error: "Внутренняя ошибка сервера" });
        }
      },
    );

    // --------------------------------------------------------
    // WORKER: MARK JOB AS COMPLETED (PRESERVES EXISTING PAYMENT STATUS)
    // --------------------------------------------------------
    workerOnlyRoutes.patch<{
      Params: z.infer<typeof JobIdParamSchema>;
      Body: z.infer<typeof CompleteJobSchema>;
    }>("/for-worker/:jobId/complete", async (req, reply) => {
      try {
        const { jobId } = JobIdParamSchema.parse(req.params);
        const { photos, commentary } = CompleteJobSchema.parse(req.body);
        const workerId = String(req.userId!);

        const existingJob = await db
          .selectFrom("jobs")
          .select([
            "id",
            "customer_id",
            "budget",
            "payment_status",
            "payment_method",
            "total_amount_kopeks",
            "platform_commission_kopeks",
          ])
          .where("id", "=", jobId)
          .where("worker_id", "=", workerId)
          .where("status", "=", "ONGOING")
          .executeTakeFirst();

        if (!existingJob) {
          return reply
            .status(400)
            .send({ error: "Заказ не найден или недоступен для завершения." });
        }

        const needsFinancials =
          Number(existingJob.total_amount_kopeks) <= 0 &&
          existingJob.budget > 0;
        const financials = needsFinancials
          ? await computeFinancials(existingJob.budget)
          : null;

        const preservedStatuses = new Set([
          "PAID",
          "CAPTURED",
          "AUTHORIZED",
          "CASH_CONFIRMED",
          "CASH_DUE",
        ]);
        const nextPaymentStatus =
          existingJob.payment_status &&
          preservedStatuses.has(existingJob.payment_status)
            ? existingJob.payment_status
            : existingJob.payment_method === "CASH"
              ? "CASH_DUE"
              : "PENDING";

        const job = await db
          .updateTable("jobs")
          .set({
            status: "COMPLETED",
            payment_status: nextPaymentStatus,
            completion_photos: photos,
            completion_comment: commentary || null,
            completed_at: sql`now()`,
            ...(financials && {
              total_amount_kopeks: financials.totalAmountKopeks,
              platform_commission_kopeks: financials.platformCommissionKopeks,
            }),
            updated_at: sql`now()`,
          })
          .where("id", "=", jobId)
          .where("worker_id", "=", workerId)
          .where("status", "=", "ONGOING")
          .returning(["id", "customer_id", "budget"])
          .executeTakeFirst();

        if (!job) {
          return reply
            .status(400)
            .send({ error: "Заказ не найден или недоступен для завершения." });
        }

        await logAuditEvent("JOB_COMPLETED_BY_WORKER", {
          jobId: job.id,
          workerId,
          customerId: job.customer_id,
          photosCount: photos.length,
          commentary,
          timestamp: new Date().toISOString(),
        });

        await invalidateJobCaches({
          customerId: job.customer_id,
          workerIds: [workerId],
        });

        await Promise.allSettled([
          notifyUser({
            userId: job.customer_id,
            appContext: "CUSTOMER",
            title: "Работа завершена",
            body: `Мастер завершил работу. К оплате: ${job.budget} руб. Выберите способ оплаты в приложении.`,
            type: "ALERT",
            data: {
              jobId: job.id,
              type: "JOB_PAYMENT_REQUIRED",
              url: `/jobs/detail/${job.id}`,
            },
          }),
          notifyAdmins({
            title: "Заказ выполнен",
            body: `Заказ #${job.id.slice(0, 8)} завершен. Ожидается выбор оплаты от клиента.`,
            type: "INFO",
            data: { jobId: job.id, url: `/jobs/detail/${job.id}` },
          }),
        ]);

        return reply
          .status(200)
          .send({ message: "Заказ успешно завершен", status: "COMPLETED" });
      } catch (error: unknown) {
        if (error instanceof z.ZodError) {
          return reply
            .status(400)
            .send({ error: error.issues[0]?.message || "Ошибка валидации" });
        }
        req.log.error(error, "Worker Complete Job Error");
        return reply.status(500).send({ error: "Внутренняя ошибка сервера" });
      }
    });

    // --------------------------------------------------------
    // WORKER: MARK JOB AS DISPUTED
    // --------------------------------------------------------
    workerOnlyRoutes.patch<{ Params: z.infer<typeof JobIdParamSchema> }>(
      "/for-worker/:jobId/dispute",
      async (req, reply) => {
        try {
          const { jobId } = JobIdParamSchema.parse(req.params);
          const workerId = String(req.userId!);

          const existing = await db
            .selectFrom("jobs")
            .select(["id", "customer_id", "payment_status", "payment_method"])
            .where("id", "=", jobId)
            .where("worker_id", "=", workerId)
            .where("status", "in", ["ONGOING", "COMPLETED"])
            .executeTakeFirst();

          if (!existing) {
            return reply
              .status(400)
              .send({ error: "Действие недоступно для этого заказа." });
          }

          const isCashDispute = existing.payment_method === "CASH";

          const job = await db
            .updateTable("jobs")
            .set({
              status: "DISPUTED",
              ...(isCashDispute ? { payment_status: "DISPUTED" } : {}),
              updated_at: sql`now()`,
            })
            .where("id", "=", jobId)
            .where("worker_id", "=", workerId)
            .where("status", "in", ["ONGOING", "COMPLETED"])
            .returning([
              "id",
              "customer_id",
              "payment_status",
              "payment_method",
            ])
            .executeTakeFirst();

          if (!job) {
            return reply
              .status(400)
              .send({ error: "Действие недоступно для этого заказа." });
          }

          await logAuditEvent("JOB_DISPUTED_BY_WORKER", {
            jobId: job.id,
            workerId,
            customerId: job.customer_id,
            previousPaymentStatus: existing.payment_status,
            previousPaymentMethod: existing.payment_method,
            timestamp: new Date().toISOString(),
          });

          await invalidateJobCaches({
            customerId: job.customer_id,
            workerIds: [workerId],
          });

          let adminMsg = `Мастер открыл спор по заказу #${job.id.slice(0, 8)}.`;
          if (
            (existing.payment_status === "PAID" ||
              existing.payment_status === "CASH_CONFIRMED") &&
            existing.payment_method === "CASH"
          ) {
            adminMsg = `Спор из-за оплаты: Клиент отметил оплату наличными, но мастер открыл спор.`;
          }

          await Promise.allSettled([
            notifyUser({
              userId: job.customer_id,
              appContext: "CUSTOMER",
              title: "Спор по заказу",
              body: "Мастер открыл спор по вашему заказу. Администратор скоро свяжется с вами.",
              type: "ALERT",
              data: {
                jobId: job.id,
                type: "JOB",
                url: `/jobs/detail/${job.id}`,
              },
            }),
            notifyAdmins({
              title: isCashDispute ? "Спор по оплате наличными" : "Открыт спор",
              body: adminMsg,
              type: "ALERT",
              data: {
                jobId: job.id,
                workerId,
                ...(isCashDispute
                  ? {
                      subType: "ADMIN_CASH_DISPUTE",
                      url: "/admin/cash-monitor",
                    }
                  : { url: `/jobs/detail/${job.id}` }),
              },
            }),
          ]);

          return reply.status(200).send({
            message: "Спор открыт. Ожидайте администратора.",
            status: "DISPUTED",
          });
        } catch (error: unknown) {
          if (error instanceof z.ZodError) {
            return reply.status(400).send({
              error: "Некорректный ID заказа",
              details: error.issues[0]?.message,
            });
          }
          req.log.error(error, "Worker Dispute Job Error");
          return reply.status(500).send({ error: "Внутренняя ошибка сервера" });
        }
      },
    );

    // --------------------------------------------------------------------------
    // WORKER: Confirm cash received -> atomically debit platform commission
    // --------------------------------------------------------------------------
    const handleWorkerConfirmCash = async (
      req: FastifyRequest<{ Params: z.infer<typeof JobIdParamSchema> }>,
      reply: FastifyReply,
    ) => {
      try {
        const workerId = String(req.userId!);
        const { jobId } = JobIdParamSchema.parse(req.params);

        // Pre-fetch settings outside DB transaction to avoid nested pool queries
        const cashConfig = await cashSettingsService.getConfig();

        const outcome = await db.transaction().execute(async (tx) => {
          const job = await tx
            .selectFrom("jobs")
            .select([
              "id",
              "worker_id",
              "customer_id",
              "status",
              "payment_method",
              "payment_status",
              "budget",
              "total_amount_kopeks",
              "platform_commission_kopeks",
              "worker_cash_confirmed_at",
            ])
            .where("id", "=", jobId)
            .forUpdate()
            .executeTakeFirst();

          if (!job) throw new HttpError(404, "Заказ не найден");
          if (job.worker_id !== workerId) {
            throw new HttpError(403, "Нет доступа к этому заказу");
          }
          if (job.customer_id === workerId) {
            throw new HttpError(
              400,
              "Нельзя подтвердить оплату по собственному заказу",
            );
          }
          if (job.payment_method !== "CASH") {
            throw new HttpError(400, "Заказ не предполагает оплату наличными");
          }
          if (job.status !== "COMPLETED") {
            throw new HttpError(400, "Сначала завершите выполнение заказа");
          }
          if (job.payment_status === "DISPUTED") {
            throw new HttpError(
              409,
              "По оплате открыт спор. Дождитесь решения администратора.",
            );
          }
          if (
            job.payment_status === "PAID" ||
            job.payment_status === "CAPTURED" ||
            job.payment_status === "AUTHORIZED" ||
            job.payment_status === "REFUNDED"
          ) {
            throw new HttpError(400, "Заказ уже оплачен онлайн");
          }

          // Guard against an in-flight or settled card payment in `payments`
          const activeCardPayment = await tx
            .selectFrom("payments")
            .select(["id"])
            .where("job_id", "=", job.id)
            .where("status", "in", [
              "AUTHORIZED",
              "PAID",
              "CAPTURED",
              "PARTIALLY_REFUNDED",
            ])
            .executeTakeFirst();

          if (activeCardPayment) {
            throw new HttpError(
              409,
              "По этому заказу уже обрабатывается или завершена оплата картой.",
            );
          }

          let totalKopeks = Number(job.total_amount_kopeks);
          if (totalKopeks <= 0 && Number(job.budget) > 0) {
            totalKopeks = Math.round(Number(job.budget) * 100);
          }

          if (!Number.isFinite(totalKopeks) || totalKopeks <= 0) {
            throw new HttpError(400, "Сумма заказа не указана");
          }

          const storedCommission = Number(job.platform_commission_kopeks);
          const commissionKopeks =
            storedCommission > 0
              ? storedCommission
              : workerWalletService.computeCashCommissionKopeksSync(
                  totalKopeks,
                  cashConfig,
                ).commissionKopeks;

          // Always book CASH_COMMISSION_DEBIT unconditionally (even if worker is cash-blocked)
          const walletSnapshot =
            commissionKopeks > 0
              ? await workerWalletService.applyLedgerEntryInTx(
                  tx,
                  {
                    workerId,
                    jobId: job.id,
                    entryType: "CASH_COMMISSION_DEBIT",
                    amountKopeks: -commissionKopeks,
                    idempotencyKey: `cash_comm:${job.id}`,
                    createdBy: workerId,
                    note: `Комиссия платформы за наличный заказ #${job.id.slice(0, 8)}`,
                    metadata: { totalAmountKopeks: totalKopeks },
                  },
                  cashConfig,
                )
              : null;

          const firstConfirmation = !job.worker_cash_confirmed_at;
          if (firstConfirmation) {
            const now = new Date();
            await tx
              .updateTable("jobs")
              .set({
                total_amount_kopeks: totalKopeks,
                platform_commission_kopeks: commissionKopeks,
                worker_cash_confirmed_at: now,
                payment_status:
                  job.payment_status === "CASH_CONFIRMED"
                    ? "CASH_CONFIRMED"
                    : "CASH_DUE",
                updated_at: now,
              })
              .where("id", "=", job.id)
              .execute();
          }

          return {
            jobId: job.id,
            customerId: job.customer_id,
            totalKopeks,
            commissionKopeks,
            firstConfirmation,
            walletSnapshot,
          };
        });

        // Isolate post-commit side effects so a transient Redis/push error never returns 500
        await Promise.allSettled([
          invalidateJobCaches({
            customerId: outcome.customerId,
            workerIds: [workerId],
          }),
          outcome.walletSnapshot
            ? workerWalletService.publishPostCommitEvents(
                outcome.walletSnapshot,
              )
            : Promise.resolve(),
          outcome.firstConfirmation
            ? logAuditEvent("WORKER_CASH_CONFIRMED", {
                jobId: outcome.jobId,
                workerId,
                customerId: outcome.customerId,
                totalKopeks: outcome.totalKopeks,
                commissionKopeks: outcome.commissionKopeks,
                walletBalanceAfterKopeks:
                  outcome.walletSnapshot?.balanceKopeks ?? null,
                timestamp: new Date().toISOString(),
              })
            : Promise.resolve(),
          outcome.firstConfirmation
            ? publishEvent(
                "CUSTOMER_CASH_CONFIRM_REQUIRED",
                {
                  jobId: outcome.jobId,
                  customerId: outcome.customerId,
                  appContext: "CUSTOMER",
                  amountKopeks: outcome.totalKopeks,
                },
                req,
              )
            : Promise.resolve(),
        ]);

        return reply.status(200).send({
          message: "Оплата наличными зафиксирована",
          wallet: outcome.walletSnapshot,
        });
      } catch (error: unknown) {
        if (error instanceof HttpError) {
          return reply.status(error.statusCode).send({
            error: error.message,
            ...(error.code ? { code: error.code } : {}),
          });
        }
        if (error instanceof z.ZodError) {
          return reply.status(400).send({
            error: "Некорректный ID заказа",
            details: error.issues[0]?.message,
          });
        }
        req.log.error(error, "Worker cash confirm Error");
        return reply.status(500).send({ error: "Внутренняя ошибка сервера" });
      }
    };

    workerOnlyRoutes.post<{ Params: z.infer<typeof JobIdParamSchema> }>(
      "/:jobId/worker-confirm-cash",
      handleWorkerConfirmCash,
    );
    workerOnlyRoutes.patch<{ Params: z.infer<typeof JobIdParamSchema> }>(
      "/:jobId/worker-confirm-cash",
      handleWorkerConfirmCash,
    );

    // --------------------------------------------------------------------------
    // WORKER: Report that customer did NOT hand over cash -> opens payment dispute
    // without debiting commission. Keeps jobs.status = "COMPLETED" so customer
    // can self-resolve immediately by paying via card (Safe Deal) or counter-dispute.
    // --------------------------------------------------------------------------
    workerOnlyRoutes.post<{
      Params: z.infer<typeof JobIdParamSchema>;
      Body: z.infer<typeof WorkerReportCashUnpaidSchema>;
    }>("/:jobId/worker-report-cash-unpaid", async (req, reply) => {
      try {
        const workerId = String(req.userId!);
        const { jobId } = JobIdParamSchema.parse(req.params);
        const { reason } = WorkerReportCashUnpaidSchema.parse(req.body);

        const outcome = await db.transaction().execute(async (tx) => {
          const job = await tx
            .selectFrom("jobs")
            .select([
              "id",
              "worker_id",
              "customer_id",
              "status",
              "payment_method",
              "payment_status",
              "budget",
              "total_amount_kopeks",
              "worker_cash_confirmed_at",
              "customer_cash_confirmed_at",
              "cash_dispute_reason",
            ])
            .where("id", "=", jobId)
            .forUpdate()
            .executeTakeFirst();

          if (!job) throw new HttpError(404, "Заказ не найден");
          if (job.worker_id !== workerId) {
            throw new HttpError(403, "Нет доступа к этому заказу");
          }
          if (job.customer_id === workerId) {
            throw new HttpError(
              400,
              "Нельзя открыть спор по собственному заказу",
            );
          }
          if (job.status !== "COMPLETED") {
            throw new HttpError(
              400,
              "Сообщить об отсутствии оплаты можно только после завершения работы",
            );
          }
          if (job.payment_method !== "CASH") {
            throw new HttpError(400, "Заказ не предполагает оплату наличными");
          }
          if (isPaidStatus(job.payment_status)) {
            throw new HttpError(400, "Заказ уже оплачен");
          }
          if (job.worker_cash_confirmed_at) {
            throw new HttpError(
              400,
              "Вы уже подтвердили получение наличных по этому заказу. Если возникла ошибка, обратитесь в поддержку.",
            );
          }

          // Prevent opening a non-payment dispute if a card payment is already authorized/captured
          const activeCardPayment = await tx
            .selectFrom("payments")
            .select(["id"])
            .where("job_id", "=", job.id)
            .where("status", "in", [
              "AUTHORIZED",
              "PAID",
              "CAPTURED",
              "PARTIALLY_REFUNDED",
            ])
            .executeTakeFirst();

          if (activeCardPayment) {
            throw new HttpError(
              409,
              "Клиент уже оплачивает заказ банковской картой.",
            );
          }

          // Idempotent replay if this worker already reported non-payment
          if (job.payment_status === "DISPUTED") {
            if (
              job.cash_dispute_reason?.startsWith("[WORKER_REPORTS_UNPAID]")
            ) {
              return {
                alreadyReported: true,
                jobId: job.id,
                customerId: job.customer_id,
                totalKopeks:
                  Number(job.total_amount_kopeks) > 0
                    ? Number(job.total_amount_kopeks)
                    : Math.round(Number(job.budget) * 100),
                disputeReason: job.cash_dispute_reason,
              };
            }
            throw new HttpError(409, "По оплате этого заказа уже открыт спор.");
          }

          const totalKopeks =
            Number(job.total_amount_kopeks) > 0
              ? Number(job.total_amount_kopeks)
              : Math.round(Number(job.budget) * 100);
          const formattedReason = `[WORKER_REPORTS_UNPAID] ${reason}`;

          await tx
            .updateTable("jobs")
            .set({
              payment_status: "DISPUTED",
              cash_dispute_reason: formattedReason,
              updated_at: new Date(),
            })
            .where("id", "=", job.id)
            .execute();

          return {
            alreadyReported: false,
            jobId: job.id,
            customerId: job.customer_id,
            totalKopeks: Number.isFinite(totalKopeks) ? totalKopeks : 0,
            disputeReason: formattedReason,
          };
        });

        if (!outcome.alreadyReported) {
          const amountRub = (outcome.totalKopeks / 100).toFixed(0);

          await Promise.allSettled([
            invalidateJobCaches({
              customerId: outcome.customerId,
              workerIds: [workerId],
            }),
            logAuditEvent("WORKER_REPORTED_CASH_UNPAID", {
              jobId: outcome.jobId,
              workerId,
              customerId: outcome.customerId,
              totalKopeks: outcome.totalKopeks,
              reason,
              timestamp: new Date().toISOString(),
            }),
            notifyUser({
              userId: outcome.customerId,
              appContext: "CUSTOMER",
              title: "Мастер сообщил об отсутствии оплаты",
              body: `По заказу #${outcome.jobId.slice(0, 8)} (${amountRub} ₽) мастер отметил, что наличные не получены. Вы можете оплатить заказ картой в приложении или оспорить статус.`,
              type: "ALERT",
              dedupeKey: `worker_cash_unpaid:${outcome.jobId}`,
              data: {
                jobId: outcome.jobId,
                type: "JOB_DISPUTE",
                subType: "WORKER_REPORTS_UNPAID",
                url: `/jobs/detail/${outcome.jobId}`,
              },
            }),
            notifyAdmins({
              title: "Мастер сообщил о неоплате наличных",
              body: `Заказ #${outcome.jobId.slice(0, 8)} (${amountRub} ₽). Причина: ${reason}`,
              type: "ALERT",
              data: {
                jobId: outcome.jobId,
                workerId,
                customerId: outcome.customerId,
                subType: "ADMIN_CASH_DISPUTE",
                url: "/admin/cash-monitor",
              },
            }),
          ]);
        }

        return reply.status(200).send({
          message:
            "Сообщение о неоплате зафиксировано. Клиенту предложено оплатить заказ картой, администратор уведомлён.",
          paymentStatus: "DISPUTED",
          cashDisputeReason: outcome.disputeReason,
        });
      } catch (error: unknown) {
        if (error instanceof HttpError) {
          return reply.status(error.statusCode).send({
            error: error.message,
            ...(error.code ? { code: error.code } : {}),
          });
        }
        if (error instanceof z.ZodError) {
          return reply.status(400).send({
            error: error.issues[0]?.message || "Ошибка валидации",
            details: error.issues,
          });
        }
        req.log.error(error, "Worker Report Cash Unpaid Error");
        return reply.status(500).send({ error: "Внутренняя ошибка сервера" });
      }
    });
  });

  // ========================================================
  // ADMIN CONTROL (Routes accessed by Administrator / Support)
  // ========================================================
  fastify.register(async function (adminRoutes) {
    adminRoutes.addHook("preHandler", verifyAuth);
    adminRoutes.addHook(
      "preHandler",
      requireRole(["ADMINISTRATOR", "SUPPORT"]),
    );

    const ALLOWED_TRANSITIONS: Record<string, string[]> = {
      PENDING: ["ACCEPTED", "CANCELLED", "REFUSED"],
      ACCEPTED: ["ONGOING", "CANCELLED", "PENDING"],
      ONGOING: ["COMPLETED", "CANCELLED", "DISPUTED"],
      DISPUTED: ["COMPLETED", "CANCELLED"],
      COMPLETED: [],
      CANCELLED: [],
      REFUSED: ["PENDING"],
    };

    const isValidTransition = (
      currentStatus: string,
      newStatus: string,
    ): boolean => {
      if (currentStatus === newStatus) return true;
      const allowed = ALLOWED_TRANSITIONS[currentStatus] || [];
      return allowed.includes(newStatus);
    };

    // --------------------------------------------------------
    // ADMIN: GET ALL JOBS PAGINATED (CACHED)
    // --------------------------------------------------------
    adminRoutes.get<{ Querystring: z.infer<typeof PaginationSchema> }>(
      "/all",
      async (req, reply) => {
        try {
          const { page, limit } = PaginationSchema.parse(req.query);
          const pageNum = Math.max(1, parseInt(page, 10) || 1);
          const limitNum = Math.min(
            100,
            Math.max(1, parseInt(limit, 10) || 20),
          );
          const offset = (pageNum - 1) * limitNum;

          const cacheId = `page:${pageNum}:limit:${limitNum}`;
          const result = await fetchCached("jobs:admin", cacheId, async () => {
            const [jobs, totalCount] = await Promise.all([
              db
                .selectFrom("jobs")
                .leftJoin("users as c", "jobs.customer_id", "c.id")
                .leftJoin("users as w", "jobs.worker_id", "w.id")
                .leftJoin("workers as wp", "jobs.worker_id", "wp.user_id")
                .leftJoin("categories as cat", "jobs.category_id", "cat.id")
                .leftJoin("categories as subcat", (join) =>
                  join.on(sql<boolean>`subcat.id = ANY(jobs.subcategory_ids)`),
                )
                .select([
                  "jobs.id",
                  "jobs.description",
                  "jobs.budget",
                  "jobs.city",
                  "jobs.pickup_address",
                  "jobs.timing",
                  "jobs.status",
                  "jobs.payment_status",
                  "jobs.payment_method",
                  "jobs.total_amount_kopeks",
                  "jobs.platform_commission_kopeks",
                  "jobs.worker_cash_confirmed_at",
                  "jobs.customer_cash_confirmed_at",
                  "jobs.cash_dispute_reason",
                  "jobs.created_at",
                  "jobs.completed_at",
                  "jobs.last_broadcast_at",
                  "jobs.jobs_photos as photos",
                  "jobs.completion_photos",
                  "jobs.customer_id",
                  "jobs.worker_id",
                  "jobs.category_id",
                  "jobs.subcategory_ids",
                  "c.mobile as customer_mobile",
                  "c.name as customer_name",
                  "c.image as customer_image",
                  "w.mobile as worker_mobile",
                  sql<string | null>`COALESCE(
                    NULLIF(BTRIM(CONCAT_WS(' ', wp.first_name, wp.last_name)), ''),
                    w.name
                  )`.as("worker_name"),
                  "w.image as worker_image",
                  "cat.name as category_name",
                  sql<
                    string | null
                  >`string_agg(DISTINCT subcat.name, ', ' ORDER BY subcat.name)`.as(
                    "subcategory_name",
                  ),
                ])
                .groupBy(["jobs.id", "c.id", "w.id", "wp.id", "cat.id"])
                .orderBy("jobs.created_at", "desc")
                .limit(limitNum)
                .offset(offset)
                .execute(),

              db
                .selectFrom("jobs")
                .select((eb) => eb.fn.count("id").as("count"))
                .executeTakeFirst(),
            ]);

            const total = Number(totalCount?.count || 0);
            const totalPages = Math.ceil(total / limitNum);

            return {
              data: jobs,
              meta: {
                total,
                page: pageNum,
                limit: limitNum,
                totalPages,
                hasMore: pageNum < totalPages,
              },
            };
          });

          return reply.status(200).send(result);
        } catch (error: unknown) {
          if (error instanceof z.ZodError) {
            return reply.status(400).send({
              error: "Неверные параметры пагинации",
              details: error.issues[0]?.message,
            });
          }
          req.log.error(error, "Admin Get Jobs Error");
          return reply.status(500).send({ error: "Внутренняя ошибка сервера" });
        }
      },
    );

    // --------------------------------------------------------
    // ADMIN: GET JOB STATS COUNTERS (CACHED)
    // --------------------------------------------------------
    adminRoutes.get("/stats", async (req, reply) => {
      try {
        const stats = await fetchCached("jobs:admin", "stats", async () => {
          const groupedStats = await db
            .selectFrom("jobs")
            .select(["status", (eb) => eb.fn.count("id").as("count")])
            .groupBy("status")
            .execute();

          const extraStats = await db
            .selectFrom("jobs")
            .select((eb) => [
              eb.fn.sum(PAYMENT_PENDING_SQL).as("payment_pending_count"),
              eb.fn.sum(PAID_SQL).as("paid_count"),
              eb.fn
                .sum(
                  sql<number>`CASE WHEN status = 'PENDING' AND worker_id IS NULL AND created_at <= NOW() - INTERVAL '15 minutes' THEN 1 ELSE 0 END`,
                )
                .as("sla_breached_count"),
            ])
            .executeTakeFirst();

          const formattedStats: Record<string, number> = {
            PENDING: 0,
            ACCEPTED: 0,
            ONGOING: 0,
            DISPUTED: 0,
            COMPLETED: 0,
            CANCELLED: 0,
            REFUSED: 0,
            PAYMENT_PENDING: Number(extraStats?.payment_pending_count || 0),
            PAID: Number(extraStats?.paid_count || 0),
            SLA_BREACHED: Number(extraStats?.sla_breached_count || 0),
          };

          for (const row of groupedStats) {
            if (row.status) {
              formattedStats[row.status] = Number(row.count);
            }
          }

          return formattedStats;
        });

        return reply.status(200).send({ data: stats });
      } catch (error: unknown) {
        req.log.error(error, "Admin Get Job Stats Error");
        return reply.status(500).send({ error: "Внутренняя ошибка сервера" });
      }
    });

    // --------------------------------------------------------
    // ADMIN: GET JOBS BY STATUS PAGINATED (CACHED)
    // --------------------------------------------------------
    adminRoutes.get<{
      Querystring: z.infer<typeof AdminStatusPaginationSchema>;
    }>("/by-status", async (req, reply) => {
      try {
        const { status, page, limit } = AdminStatusPaginationSchema.parse(
          req.query,
        );
        const pageNum = Math.max(1, parseInt(page, 10) || 1);
        const limitNum = Math.min(100, Math.max(1, parseInt(limit, 10) || 20));
        const offset = (pageNum - 1) * limitNum;

        const cacheId = `status:${status}:page:${pageNum}:limit:${limitNum}`;

        const result = await fetchCached("jobs:admin", cacheId, async () => {
          let query = db
            .selectFrom("jobs")
            .leftJoin("users as c", "jobs.customer_id", "c.id")
            .leftJoin("users as w", "jobs.worker_id", "w.id")
            .leftJoin("workers as wp", "jobs.worker_id", "wp.user_id")
            .leftJoin("categories as cat", "jobs.category_id", "cat.id")
            .leftJoin("categories as subcat", (join) =>
              join.on(sql<boolean>`subcat.id = ANY(jobs.subcategory_ids)`),
            )
            .select([
              "jobs.id",
              "jobs.description",
              "jobs.budget",
              "jobs.city",
              "jobs.pickup_address",
              "jobs.timing",
              "jobs.status",
              "jobs.payment_status",
              "jobs.payment_method",
              "jobs.total_amount_kopeks",
              "jobs.platform_commission_kopeks",
              "jobs.worker_cash_confirmed_at",
              "jobs.customer_cash_confirmed_at",
              "jobs.cash_dispute_reason",
              "jobs.created_at",
              "jobs.completed_at",
              "jobs.last_broadcast_at",
              "jobs.jobs_photos as photos",
              "jobs.completion_photos",
              "jobs.customer_id",
              "jobs.worker_id",
              "jobs.category_id",
              "jobs.subcategory_ids",
              "c.mobile as customer_mobile",
              "c.name as customer_name",
              "c.image as customer_image",
              "w.mobile as worker_mobile",
              sql<string | null>`COALESCE(
                NULLIF(BTRIM(CONCAT_WS(' ', wp.first_name, wp.last_name)), ''),
                w.name
              )`.as("worker_name"),
              "w.image as worker_image",
              "cat.name as category_name",
              sql<
                string | null
              >`string_agg(DISTINCT subcat.name, ', ' ORDER BY subcat.name)`.as(
                "subcategory_name",
              ),
            ]);

          let countQuery = db
            .selectFrom("jobs")
            .select((eb) => eb.fn.count("id").as("count"));

          if (status === "PAYMENT_PENDING") {
            query = query
              .where("jobs.status", "=", "COMPLETED")
              .where((eb) =>
                eb.or([
                  eb("jobs.payment_status", "is", null),
                  eb("jobs.payment_status", "in", PAYMENT_PENDING_STATUSES),
                ]),
              );
            countQuery = countQuery
              .where("jobs.status", "=", "COMPLETED")
              .where((eb) =>
                eb.or([
                  eb("jobs.payment_status", "is", null),
                  eb("jobs.payment_status", "in", PAYMENT_PENDING_STATUSES),
                ]),
              );
          } else if (status === "PAID") {
            query = query
              .where("jobs.status", "=", "COMPLETED")
              .where("jobs.payment_status", "in", PAID_STATUSES);
            countQuery = countQuery
              .where("jobs.status", "=", "COMPLETED")
              .where("jobs.payment_status", "in", PAID_STATUSES);
          } else if (status === "SLA_BREACHED") {
            query = query
              .where("jobs.status", "=", "PENDING")
              .where("jobs.worker_id", "is", null)
              .where(
                sql<boolean>`jobs.created_at <= NOW() - INTERVAL '15 minutes'`,
              );
            countQuery = countQuery
              .where("jobs.status", "=", "PENDING")
              .where("jobs.worker_id", "is", null)
              .where(
                sql<boolean>`jobs.created_at <= NOW() - INTERVAL '15 minutes'`,
              );
          } else if (status !== "ALL") {
            query = query.where("jobs.status", "=", status);
            countQuery = countQuery.where("jobs.status", "=", status);
          }

          const [jobs, totalCount] = await Promise.all([
            query
              .groupBy(["jobs.id", "c.id", "w.id", "wp.id", "cat.id"])
              .orderBy(
                "jobs.created_at",
                status === "SLA_BREACHED" ? "asc" : "desc",
              )
              .limit(limitNum)
              .offset(offset)
              .execute(),

            countQuery.executeTakeFirst(),
          ]);

          const total = Number(totalCount?.count || 0);
          const totalPages = Math.ceil(total / limitNum);

          return {
            data: jobs,
            meta: {
              total,
              page: pageNum,
              limit: limitNum,
              totalPages,
              hasMore: pageNum < totalPages,
              status,
            },
          };
        });

        return reply.status(200).send(result);
      } catch (error: unknown) {
        if (error instanceof z.ZodError) {
          return reply.status(400).send({
            error: "Неверные параметры запроса",
            details: error.issues[0]?.message,
          });
        }
        req.log.error(error, "Admin Get Jobs By Status Error");
        return reply.status(500).send({ error: "Внутренняя ошибка сервера" });
      }
    });

    // --------------------------------------------------------
    // ADMIN: NEGOTIATE JOB PRICE
    // --------------------------------------------------------
    adminRoutes.patch<{
      Params: z.infer<typeof JobIdParamSchema>;
      Body: z.infer<typeof NegotiateJobSchema>;
    }>("/admin/:jobId/negotiate", async (req, reply) => {
      try {
        const { jobId } = JobIdParamSchema.parse(req.params);
        const { newBudget } = NegotiateJobSchema.parse(req.body);

        const financials = await computeFinancials(newBudget);

        const job = await db
          .updateTable("jobs")
          .set({
            budget: newBudget,
            total_amount_kopeks: financials.totalAmountKopeks,
            platform_commission_kopeks: financials.platformCommissionKopeks,
            updated_at: sql`now()`,
          })
          .where("id", "=", jobId)
          .where("status", "=", "PENDING")
          .returning(["id", "customer_id", "budget"])
          .executeTakeFirst();

        if (!job) {
          return reply
            .status(404)
            .send({ error: "Заявка не найдена или уже в работе" });
        }

        await logAuditEvent("JOB_PRICE_NEGOTIATED_BY_ADMIN", {
          jobId: job.id,
          adminId: req.userId,
          newBudget,
          totalAmountKopeks: financials.totalAmountKopeks,
          platformCommissionKopeks: financials.platformCommissionKopeks,
          timestamp: new Date().toISOString(),
        });

        await invalidateJobCaches({ customerId: job.customer_id });

        await notifyUser({
          userId: job.customer_id,
          appContext: "CUSTOMER",
          title: "Изменение стоимости",
          body: `Администратор оценил вашу заявку в ${newBudget} руб. Ожидайте назначения работника.`,
          type: "INFO",
          data: { jobId: job.id },
        });

        return reply
          .status(200)
          .send({ message: "Цена обновлена", budget: job.budget });
      } catch (error: unknown) {
        if (error instanceof z.ZodError) {
          return reply.status(400).send({ error: error.issues[0]?.message });
        }
        req.log.error(error, "Negotiate Job Error");
        return reply.status(500).send({ error: "Внутренняя ошибка сервера" });
      }
    });

    // --------------------------------------------------------
    // ADMIN: UPDATE JOB STATUS (AND OPTIONAL WORKER ASSIGNMENT)
    // --------------------------------------------------------
    adminRoutes.patch<{
      Params: z.infer<typeof JobIdParamSchema>;
      Body: z.infer<typeof JobStatusUpdateSchema>;
    }>("/admin/:jobId/status", async (req, reply) => {
      try {
        const { jobId } = JobIdParamSchema.parse(req.params);
        const { status, workerId } = JobStatusUpdateSchema.parse(req.body);

        const existingJob = await db
          .selectFrom("jobs")
          .select(["id", "customer_id", "worker_id", "budget", "status"])
          .where("id", "=", jobId)
          .executeTakeFirst();

        if (!existingJob) {
          return reply.status(404).send({ error: "Заказ не найден" });
        }

        if (!isValidTransition(existingJob.status, status)) {
          return reply.status(400).send({
            error: `Недопустимый переход статуса из ${existingJob.status} в ${status}`,
          });
        }

        // Resolve target worker_id:
        // - Moving back to PENDING without a new worker clears stale worker_id
        // - ACCEPTED / ONGOING require an assigned worker
        const nextWorkerId: string | null | undefined =
          workerId !== undefined
            ? workerId || null
            : status === "PENDING"
              ? null
              : undefined;

        const effectiveWorkerId =
          nextWorkerId !== undefined ? nextWorkerId : existingJob.worker_id;

        if (
          (status === "ACCEPTED" || status === "ONGOING") &&
          !effectiveWorkerId
        ) {
          return reply.status(400).send({
            error:
              "Для перевода заказа в этот статус необходимо назначить исполнителя",
          });
        }

        if (nextWorkerId) {
          const check = await validateAssignableWorker(
            nextWorkerId,
            existingJob.customer_id,
          );
          if (!check.ok) {
            return reply.status(400).send({ error: check.error });
          }
        }

        // Optimistic lock on existingJob.status prevents concurrent overwrite races
        const updatedJob = await db
          .updateTable("jobs")
          .set({
            status,
            ...(nextWorkerId !== undefined && { worker_id: nextWorkerId }),
            ...(status === "COMPLETED" &&
              existingJob.status !== "COMPLETED" && {
                completed_at: sql`now()`,
              }),
            updated_at: sql`now()`,
          })
          .where("id", "=", jobId)
          .where("status", "=", existingJob.status)
          .returning(["id", "customer_id", "worker_id", "budget", "status"])
          .executeTakeFirst();

        if (!updatedJob) {
          return reply.status(409).send({
            error:
              "Статус заказа был изменен другим пользователем. Обновите страницу.",
          });
        }

        const workerChanged = updatedJob.worker_id !== existingJob.worker_id;
        const eventType =
          updatedJob.worker_id && workerChanged
            ? "WORKER_ASSIGNED_BY_ADMIN"
            : !updatedJob.worker_id && existingJob.worker_id
              ? "WORKER_UNASSIGNED_BY_ADMIN"
              : "JOB_STATUS_CHANGED_BY_ADMIN";

        await logAuditEvent(eventType, {
          jobId,
          adminId: req.userId,
          previousStatus: existingJob.status,
          newStatus: status,
          previousWorkerId: existingJob.worker_id ?? null,
          workerAssigned: updatedJob.worker_id ?? null,
          timestamp: new Date().toISOString(),
        });

        await invalidateJobCaches({
          customerId: updatedJob.customer_id,
          workerIds: [existingJob.worker_id, updatedJob.worker_id],
        });

        try {
          // 1. Notify newly assigned worker
          if (updatedJob.worker_id && workerChanged) {
            await notifyUser({
              userId: updatedJob.worker_id,
              appContext: "WORKER",
              title: "Вам назначен новый заказ!",
              body: updatedJob.budget
                ? `Сумма заказа: ${updatedJob.budget} ₽. Откройте приложение для просмотра деталей.`
                : "Откройте приложение для просмотра деталей заказа.",
              type: "ALERT",
              data: { jobId: updatedJob.id, status },
            });
          }

          // 2. Notify previous worker if removed, replaced, or job cancelled
          if (
            existingJob.worker_id &&
            (workerChanged ||
              (status === "CANCELLED" && existingJob.status !== "CANCELLED"))
          ) {
            await notifyUser({
              userId: existingJob.worker_id,
              appContext: "WORKER",
              title:
                status === "CANCELLED" ? "Заказ отменен" : "Вы сняты с заказа",
              body:
                status === "CANCELLED"
                  ? "Назначенный вам заказ был отменен администратором."
                  : "Администратор переназначил или снял вас с этого заказа.",
              type: "INFO",
              data: { jobId: updatedJob.id, status },
            });
          }

          // 3. Notify customer
          if (updatedJob.customer_id) {
            const customerMsg =
              status === "ACCEPTED" && updatedJob.worker_id
                ? "На ваш заказ назначен исполнитель!"
                : status === "CANCELLED"
                  ? "Ваш заказ был отменен администратором."
                  : status === "COMPLETED"
                    ? "Ваш заказ успешно выполнен! Выберите способ оплаты в приложении."
                    : `Статус вашего заказа обновлен: ${status}`;

            await notifyUser({
              userId: updatedJob.customer_id,
              appContext: "CUSTOMER",
              title: "Обновление по заказу",
              body: customerMsg,
              type: "INFO",
              data: { jobId: updatedJob.id, status },
            });
          }
        } catch (notifErr) {
          req.log.warn(notifErr, "Notification error on status update");
        }

        return reply.status(200).send({
          message: "Статус заказа обновлен",
          data: updatedJob,
        });
      } catch (error: unknown) {
        if (error instanceof z.ZodError) {
          return reply.status(400).send({
            error: error.issues[0]?.message || "Неверные данные",
          });
        }
        req.log.error(error, "Admin Update Job Status Error");
        return reply.status(500).send({ error: "Ошибка обновления статуса" });
      }
    });

    // --------------------------------------------------------
    // ADMIN: ASSIGN / REVOKE WORKER
    // --------------------------------------------------------
    adminRoutes.patch<{
      Params: z.infer<typeof JobIdParamSchema>;
      Body: z.infer<typeof AssignJobSchema>;
    }>("/admin/:jobId/assign", async (req, reply) => {
      try {
        const { jobId } = JobIdParamSchema.parse(req.params);
        const { workerId } = AssignJobSchema.parse(req.body);

        const currentJob = await db
          .selectFrom("jobs")
          .select(["id", "status", "customer_id", "worker_id", "budget"])
          .where("id", "=", jobId)
          .executeTakeFirst();

        if (!currentJob) {
          return reply.status(404).send({ error: "Заявка не найдена" });
        }

        if (
          currentJob.status !== "PENDING" &&
          currentJob.status !== "ACCEPTED"
        ) {
          return reply.status(400).send({
            error:
              "Назначить или отозвать мастера можно только для заявок в статусе PENDING или ACCEPTED",
          });
        }

        // Case A: Revoking a worker
        if (!workerId) {
          if (!currentJob.worker_id && currentJob.status === "PENDING") {
            return reply.status(200).send({
              message: "На заявку не назначен мастер",
              data: currentJob,
            });
          }

          const revokedJob = await db
            .updateTable("jobs")
            .set({
              worker_id: null,
              status: "PENDING",
              updated_at: sql`now()`,
            })
            .where("id", "=", jobId)
            .where("status", "=", currentJob.status)
            .returning(["id", "customer_id", "worker_id", "budget", "status"])
            .executeTakeFirst();

          if (!revokedJob) {
            return reply.status(409).send({
              error:
                "Статус заявки изменился во время операции. Обновите страницу.",
            });
          }

          await logAuditEvent("WORKER_UNASSIGNED_BY_ADMIN", {
            jobId,
            adminId: req.userId,
            previousWorkerId: currentJob.worker_id,
            newStatus: "PENDING",
            timestamp: new Date().toISOString(),
          });

          await invalidateJobCaches({
            customerId: currentJob.customer_id,
            workerIds: [currentJob.worker_id],
          });

          try {
            if (currentJob.worker_id) {
              await notifyUser({
                userId: currentJob.worker_id,
                appContext: "WORKER",
                title: "Вы сняты с заказа",
                body: "Администратор снял вас с назначенного заказа.",
                type: "INFO",
                data: { jobId: revokedJob.id, status: "PENDING" },
              });
            }
          } catch (notifErr) {
            req.log.warn(notifErr, "Notification error on worker revoke");
          }

          return reply.status(200).send({
            message: "Мастер успешно отозван",
            data: revokedJob,
          });
        }

        // Idempotent guard: already assigned to this exact worker
        if (
          workerId === currentJob.worker_id &&
          currentJob.status === "ACCEPTED"
        ) {
          return reply.status(200).send({
            message: "Этот мастер уже назначен на заявку",
            data: currentJob,
          });
        }

        // Case B: Validate and assign new worker
        const check = await validateAssignableWorker(
          workerId,
          currentJob.customer_id,
        );
        if (!check.ok) {
          return reply.status(400).send({ error: check.error });
        }

        const job = await db
          .updateTable("jobs")
          .set({
            worker_id: workerId,
            status: "ACCEPTED",
            updated_at: sql`now()`,
          })
          .where("id", "=", jobId)
          .where("status", "=", currentJob.status)
          .returning(["id", "customer_id", "worker_id", "budget", "status"])
          .executeTakeFirst();

        if (!job) {
          return reply.status(409).send({
            error:
              "Статус заявки изменился во время назначения. Обновите страницу.",
          });
        }

        await logAuditEvent("WORKER_ASSIGNED_BY_ADMIN", {
          jobId,
          adminId: req.userId,
          previousWorkerId: currentJob.worker_id ?? null,
          workerAssigned: workerId,
          newStatus: "ACCEPTED",
          timestamp: new Date().toISOString(),
        });

        await invalidateJobCaches({
          customerId: job.customer_id,
          workerIds: [currentJob.worker_id, workerId],
        });

        try {
          await notifyUser({
            userId: workerId,
            appContext: "WORKER",
            title: "Новый заказ",
            body: job.budget
              ? `Вам назначен новый заказ на сумму ${job.budget} ₽.`
              : "Вам назначен новый заказ. Откройте приложение для просмотра деталей.",
            type: "ALERT",
            data: { jobId: job.id, status: "ACCEPTED" },
          });

          // Notify replaced worker if reassigning from another worker
          if (currentJob.worker_id && currentJob.worker_id !== workerId) {
            await notifyUser({
              userId: currentJob.worker_id,
              appContext: "WORKER",
              title: "Заказ переназначен",
              body: "Администратор передал этот заказ другому исполнителю.",
              type: "INFO",
              data: { jobId: job.id, status: "ACCEPTED" },
            });
          }

          if (job.customer_id) {
            await notifyUser({
              userId: job.customer_id,
              appContext: "CUSTOMER",
              title: "Назначен исполнитель",
              body: "На ваш заказ назначен исполнитель!",
              type: "INFO",
              data: { jobId: job.id, status: "ACCEPTED" },
            });
          }
        } catch (notifErr) {
          req.log.warn(notifErr, "Notification error on worker assign");
        }

        return reply.status(200).send({
          message: "Мастер успешно назначен",
          data: job,
        });
      } catch (error: unknown) {
        if (error instanceof z.ZodError) {
          return reply.status(400).send({
            error: error.issues[0]?.message || "Неверные данные",
          });
        }
        req.log.error(error, "Assign Job Error");
        return reply.status(500).send({ error: "Внутренняя ошибка сервера" });
      }
    });

    // --------------------------------------------------------
    // ADMIN: BROADCAST PUSH TO ELIGIBLE WORKERS (SLA / URGENT DISPATCH)
    // --------------------------------------------------------
    adminRoutes.post<{
      Params: z.infer<typeof JobIdParamSchema>;
      Body: z.infer<typeof BroadcastJobSchema>;
    }>("/admin/:jobId/broadcast", async (req, reply) => {
      try {
        const { jobId } = JobIdParamSchema.parse(req.params);
        const { customMessage, onlySameCity } = BroadcastJobSchema.parse(
          req.body ?? {},
        );

        const job = await db
          .selectFrom("jobs")
          .leftJoin("categories as cat", "jobs.category_id", "cat.id")
          .select([
            "jobs.id",
            "jobs.customer_id",
            "jobs.status",
            "jobs.budget",
            "jobs.city",
            "jobs.pickup_address",
            "jobs.category_id",
            "jobs.subcategory_ids",
            "jobs.last_broadcast_at",
            "cat.name as category_name",
          ])
          .where("jobs.id", "=", jobId)
          .executeTakeFirst();

        if (!job) {
          return reply.status(404).send({ error: "Заказ не найден" });
        }

        if (job.status !== "PENDING") {
          return reply.status(400).send({
            error:
              "Рассылка доступна только для заказов в статусе поиска (PENDING)",
          });
        }

        if (job.last_broadcast_at) {
          const elapsedMs =
            Date.now() - new Date(job.last_broadcast_at).getTime();
          if (elapsedMs < 60_000) {
            const waitSec = Math.ceil((60_000 - elapsedMs) / 1000);
            return reply.status(429).send({
              error: `Повторная рассылка будет доступна через ${waitSec} сек.`,
            });
          }
        }

        const requiredCategoryIdsSet = new Set<string>();
        if (job.category_id) {
          requiredCategoryIdsSet.add(String(job.category_id));
        }
        if (Array.isArray(job.subcategory_ids)) {
          for (const subId of job.subcategory_ids) {
            if (subId) requiredCategoryIdsSet.add(String(subId));
          }
        }
        const requiredCategoryIds = Array.from(requiredCategoryIdsSet);

        let eligibleWorkerIds: string[] | null = null;
        if (requiredCategoryIds.length > 0) {
          const matched = await db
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

          eligibleWorkerIds = matched.map((r) => String(r.worker_id));
          if (eligibleWorkerIds.length === 0) {
            return reply.status(200).send({
              message: "Нет подходящих мастеров по категориям этого заказа",
              sentCount: 0,
            });
          }
        }

        // Supports dual-role workers & never broadcasts a job to its own customer
        let workerQuery = db
          .selectFrom("users as u")
          .innerJoin("workers as w", "u.id", "w.user_id")
          .select(["u.id", "w.city"])
          .where("u.deleted_at", "is", null)
          .where(sql<boolean>`'WORKER' = ANY(u.roles)`)
          .where("u.auth_status", "=", "ACTIVE")
          .where("w.moderation_status", "=", "APPROVED")
          .where("u.id", "!=", job.customer_id);

        if (eligibleWorkerIds !== null) {
          workerQuery = workerQuery.where("u.id", "in", eligibleWorkerIds);
        }

        if (onlySameCity && job.city && job.city.trim().length > 0) {
          workerQuery = workerQuery.where(
            sql<boolean>`LOWER(BTRIM(w.city)) = LOWER(BTRIM(${job.city}))`,
          );
        }

        const targetWorkers = await workerQuery.execute();

        if (targetWorkers.length === 0) {
          return reply.status(200).send({
            message: "Подходящие активные мастера не найдены",
            sentCount: 0,
          });
        }

        await db
          .updateTable("jobs")
          .set({
            last_broadcast_at: sql`now()`,
            updated_at: sql`now()`,
          })
          .where("id", "=", jobId)
          .execute();

        const title = `🔥 Срочный заказ: ${job.category_name || "Услуга"}`;
        const priceText = job.budget ? `${job.budget} ₽` : "Договорная";
        const body =
          customMessage ||
          `Доступен заказ (${priceText})${job.pickup_address ? ` по адресу: ${job.pickup_address}` : ""}. Откройте приложение для деталей!`;

        await Promise.allSettled(
          targetWorkers.map((w) =>
            notifyUser({
              userId: String(w.id),
              appContext: "WORKER",
              title,
              body,
              type: "ALERT",
              data: {
                type: "JOB_BROADCAST",
                jobId: String(job.id),
              },
            }),
          ),
        );

        await logAuditEvent("JOB_BROADCAST_SENT_BY_ADMIN", {
          jobId,
          adminId: req.userId,
          sentCount: targetWorkers.length,
          onlySameCity,
          customMessage: customMessage ?? null,
          timestamp: new Date().toISOString(),
        });

        await invalidatePattern("jobs:admin:*");

        return reply.status(200).send({
          message: `Push-уведомление отправлено ${targetWorkers.length} мастерам`,
          sentCount: targetWorkers.length,
        });
      } catch (error: unknown) {
        if (error instanceof z.ZodError) {
          return reply.status(400).send({
            error: error.issues[0]?.message || "Ошибка параметров рассылки",
          });
        }
        req.log.error(error, "Admin Broadcast Job Error");
        return reply
          .status(500)
          .send({ error: "Ошибка при отправке рассылки мастерам" });
      }
    });

    // --------------------------------------------------------
    // ADMIN: VERIFY COMPLETION PHOTOS & UPDATE PAYMENT STATUS (NON-CASH)
    // --------------------------------------------------------
    adminRoutes.patch<{
      Params: z.infer<typeof JobIdParamSchema>;
      Body: z.infer<typeof UpdatePaymentStatusSchema>;
    }>("/admin/:jobId/payment-status", async (req, reply) => {
      try {
        const { jobId } = JobIdParamSchema.parse(req.params);
        const { paymentStatus } = UpdatePaymentStatusSchema.parse(req.body);

        const existingJob = await db
          .selectFrom("jobs")
          .select(["id", "payment_method"])
          .where("id", "=", jobId)
          .executeTakeFirst();

        if (!existingJob) {
          return reply.status(404).send({ error: "Заказ не найден" });
        }

        if (existingJob.payment_method === "CASH") {
          return reply.status(400).send({
            error:
              "Для наличных заказов используйте раздел «Наличные и комиссия» (подтверждение наличных или урегулирование спора).",
          });
        }

        const updatedJob = await db
          .updateTable("jobs")
          .set({
            payment_status: paymentStatus,
            updated_at: sql`now()`,
          })
          .where("id", "=", jobId)
          .returning([
            "id",
            "customer_id",
            "worker_id",
            "budget",
            "payment_status",
          ])
          .executeTakeFirst();

        if (!updatedJob) {
          return reply.status(404).send({ error: "Заказ не найден" });
        }

        await logAuditEvent(
          paymentStatus === "PAID"
            ? "JOB_PAID_BY_CUSTOMER"
            : "JOB_PAYMENT_REVERTED_BY_ADMIN",
          {
            jobId,
            adminId: req.userId,
            paymentStatus,
            timestamp: new Date().toISOString(),
          },
        );

        await invalidateJobCaches({
          customerId: updatedJob.customer_id,
          workerIds: [updatedJob.worker_id],
        });

        if (paymentStatus === "PAID" && updatedJob.worker_id) {
          try {
            await notifyUser({
              userId: String(updatedJob.worker_id),
              appContext: "WORKER",
              title: "Оплата заказа подтверждена",
              body: `Администратор проверил фотоотчет и подтвердил оплату заказа (${updatedJob.budget ?? 0} ₽).`,
              type: "INFO",
              data: { jobId },
            });
          } catch {
            // Non-blocking notification failure
          }
        }

        return reply.status(200).send({
          message:
            paymentStatus === "PAID"
              ? "Фотоотчет проверен, оплата подтверждена"
              : "Статус оплаты возвращен в ожидание",
          paymentStatus: updatedJob.payment_status,
        });
      } catch (error: unknown) {
        if (error instanceof z.ZodError) {
          return reply.status(400).send({ error: error.issues[0]?.message });
        }
        req.log.error(error, "Admin Update Payment Status Error");
        return reply
          .status(500)
          .send({ error: "Ошибка обновления статуса оплаты" });
      }
    });

    // --------------------------------------------------------
    // ADMIN: UNASSIGN WORKER
    // --------------------------------------------------------
    adminRoutes.patch<{ Params: z.infer<typeof JobIdParamSchema> }>(
      "/admin/:jobId/unassign",
      async (req, reply) => {
        try {
          const { jobId } = JobIdParamSchema.parse(req.params);

          const existingJob = await db
            .selectFrom("jobs")
            .select(["id", "status", "customer_id", "worker_id"])
            .where("id", "=", jobId)
            .executeTakeFirst();

          if (!existingJob) {
            return reply.status(404).send({ error: "Заказ не найден" });
          }

          if (
            existingJob.status === "COMPLETED" ||
            existingJob.status === "CANCELLED"
          ) {
            return reply.status(400).send({
              error:
                "Невозможно снять исполнителя с завершенного или отмененного заказа",
            });
          }

          const updatedJob = await db
            .updateTable("jobs")
            .set({
              worker_id: null,
              status: "PENDING",
              updated_at: sql`now()`,
            })
            .where("id", "=", jobId)
            .returning(["id", "customer_id"])
            .executeTakeFirst();

          if (!updatedJob) {
            return reply.status(404).send({ error: "Заказ не найден" });
          }

          await logAuditEvent("WORKER_UNASSIGNED_BY_ADMIN", {
            jobId,
            adminId: req.userId,
            previousWorkerId: existingJob.worker_id,
            newStatus: "PENDING",
            timestamp: new Date().toISOString(),
          });

          await invalidateJobCaches({
            customerId: existingJob.customer_id,
            workerIds: [existingJob.worker_id],
          });

          if (existingJob.worker_id) {
            try {
              await notifyUser({
                userId: existingJob.worker_id,
                appContext: "WORKER",
                title: "Вы сняты с заказа",
                body: "Администратор снял вас с выполнения заказа.",
                type: "INFO",
                data: { jobId },
              });
            } catch {
              // Non-blocking notification failure
            }
          }

          return reply
            .status(200)
            .send({ message: "Исполнитель снят с заказа" });
        } catch (error: unknown) {
          if (error instanceof z.ZodError) {
            return reply.status(400).send({ error: error.issues[0]?.message });
          }
          req.log.error(error, "Admin Unassign Worker Error");
          return reply
            .status(500)
            .send({ error: "Ошибка при снятии исполнителя" });
        }
      },
    );

    // --------------------------------------------------------
    // ADMIN: GET JOB AUDIT LOGS
    // --------------------------------------------------------
    adminRoutes.get<{ Params: z.infer<typeof JobIdParamSchema> }>(
      "/admin/:jobId/audit-logs",
      async (req, reply) => {
        try {
          const { jobId } = JobIdParamSchema.parse(req.params);

          const logs = await db
            .selectFrom("audit_logs")
            .selectAll()
            .where(sql<string>`payload->>'jobId'`, "=", jobId)
            .orderBy("created_at", "desc")
            .execute();

          return reply.status(200).send({ data: logs });
        } catch (error: unknown) {
          if (error instanceof z.ZodError) {
            return reply.status(400).send({ error: error.issues[0]?.message });
          }
          req.log.error(error, "Fetch Job Audit Logs Error");
          return reply.status(500).send({ error: "Внутренняя ошибка сервера" });
        }
      },
    );

    // --------------------------------------------------------
    // ADMIN: GET SINGLE JOB DETAILS
    // --------------------------------------------------------
    adminRoutes.get<{ Params: z.infer<typeof JobIdParamSchema> }>(
      "/admin/:jobId",
      async (req, reply) => {
        try {
          const { jobId } = JobIdParamSchema.parse(req.params);

          const job = await db
            .selectFrom("jobs")
            .leftJoin("users as c", "jobs.customer_id", "c.id")
            .leftJoin("users as w", "jobs.worker_id", "w.id")
            .leftJoin("workers as wp", "jobs.worker_id", "wp.user_id")
            .leftJoin("categories as cat", "jobs.category_id", "cat.id")
            .leftJoin("categories as subcat", (join) =>
              join.on(sql<boolean>`subcat.id = ANY(jobs.subcategory_ids)`),
            )
            .select([
              "jobs.id",
              "jobs.description",
              "jobs.budget",
              "jobs.city",
              "jobs.pickup_address",
              "jobs.status",
              "jobs.payment_status",
              "jobs.payment_method",
              "jobs.total_amount_kopeks",
              "jobs.platform_commission_kopeks",
              "jobs.worker_cash_confirmed_at",
              "jobs.customer_cash_confirmed_at",
              "jobs.cash_dispute_reason",
              "jobs.timing",
              "jobs.created_at",
              "jobs.completed_at",
              "jobs.last_broadcast_at",
              "jobs.jobs_photos as photos",
              "jobs.completion_photos",
              "jobs.customer_id",
              "jobs.worker_id",
              "jobs.category_id",
              "jobs.subcategory_ids",
              "c.mobile as customer_mobile",
              "c.name as customer_name",
              "c.image as customer_image",
              "w.mobile as worker_mobile",
              sql<string | null>`COALESCE(
                NULLIF(BTRIM(CONCAT_WS(' ', wp.first_name, wp.last_name)), ''),
                w.name
              )`.as("worker_name"),
              "w.image as worker_image",
              "cat.name as category_name",
              sql<
                string | null
              >`string_agg(DISTINCT subcat.name, ', ' ORDER BY subcat.name)`.as(
                "subcategory_name",
              ),
            ])
            .where("jobs.id", "=", jobId)
            .groupBy(["jobs.id", "c.id", "w.id", "wp.id", "cat.id"])
            .executeTakeFirst();

          if (!job) {
            return reply.status(404).send({ error: "Заказ не найден" });
          }

          return reply.status(200).send(job);
        } catch (error: unknown) {
          if (error instanceof z.ZodError) {
            return reply.status(400).send({
              error: error.issues[0]?.message || "Некорректный ID заказа",
            });
          }
          req.log.error(error, "Admin Get Job Details Error");
          return reply
            .status(500)
            .send({ error: "Ошибка получения деталей заказа" });
        }
      },
    );
  });
}
