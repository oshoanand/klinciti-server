import { FastifyInstance } from "fastify";
import { z } from "zod";
import { db } from "../db/index.js";
import { sql } from "kysely";
import { verifyAuth, requireRole } from "../middlewares/auth.js";
import { notifyUser, notifyAdmins } from "../services/notification.js";
import {
  fetchCached,
  invalidatePattern,
  invalidateKeys,
} from "../libs/redis.js";
import { generatePresignedUrl } from "../libs/minio.js";
import { randomUUID } from "crypto";
import { logAuditEvent } from "../services/audit.js";

// ========================================================
// ZOD SCHEMAS TO ADD AT THE TOP OF server/src/routes/jobs.ts
// ========================================================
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

const WorkerCompleteJobSchema = z.object({
  completionPhotos: z
    .array(z.string().url("Некорректная ссылка на фото"))
    .min(1, "Загрузите хотя бы одно фото выполненной работы"),
});

const JobIdParamSchema = z.object({
  jobId: z
    .string()
    .regex(
      /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/,
      "Invalid UUID format",
    ),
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
  workerId: z
    .string()
    .regex(
      /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/,
    )
    .optional()
    .nullable(),
});

const CreateJobSchema = z.object({
  description: z.string().min(10, "Описание должно быть не менее 10 символов"),
  categoryId: z
    .string()
    .regex(
      /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/,
      "Укажите категорию услуги",
    ),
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
});

const UpdateJobSchema = z.object({
  description: z
    .string()
    .min(10, "Описание должно быть не менее 10 символов")
    .optional(),
  categoryId: z.string().uuid().optional(),
  subcategoryIds: z.array(z.string().uuid()).min(1).optional(),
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

const StatusPaginationSchema = z.object({
  status: z.enum([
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
  ]),
  page: z.string().default("1"),
  limit: z.string().default("20"),
});

// ==========================================
// ROUTES
// ==========================================

export default async function jobRoutes(fastify: FastifyInstance) {
  // --------------------------------------------------------
  // CUSTOMER: GENERATE PRESIGNED URL FOR JOB PHOTOS
  // --------------------------------------------------------
  fastify.post<{ Body: { fileName: string } }>(
    "/presigned-url",
    { preHandler: [verifyAuth, requireRole(["CUSTOMER"])] },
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
          "jobs",
          "CUSTOMER",
          tempEntityId,
        );

        return reply.status(200).send(urlData);
      } catch (error: any) {
        req.log.error(error, "Generate Presigned URL Error");
        return reply.status(500).send({ error: "Failed to generate URL" });
      }
    },
  );

  // --------------------------------------------------------
  // CUSTOMER: POST A NEW JOB
  // --------------------------------------------------------
  fastify.post<{ Body: z.infer<typeof CreateJobSchema> }>(
    "/create",
    { preHandler: [verifyAuth, requireRole(["CUSTOMER"])] },
    async (req, reply) => {
      try {
        console.log(req.body);
        const userId = String(req.userId!);
        const body = CreateJobSchema.parse(req.body);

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
            city: "Не указан",
            payment_method: null,
            status: "PENDING",
            payment_status: "PENDING",
            timing: body.timing,
          })
          .returningAll()
          .executeTakeFirstOrThrow();

        // 🚀 INVALIDATE CACHES
        await Promise.all([
          invalidateKeys(`jobs:customer:${userId}`),
          invalidatePattern("jobs:admin:*"),
        ]);

        await logAuditEvent("JOB_CREATED_BY_CUSTOMER", {
          jobId: newJob.id,
          customerId: userId,
          budget: newJob.budget,
          city: newJob.city,
          categoryId: newJob.category_id,
          timestamp: new Date().toISOString(),
        });

        // =======================================================
        // GUARANTEED IMMEDIATE NOTIFICATIONS
        // =======================================================
        try {
          // 1. AWAIT the category names
          const cats = await db
            .selectFrom("categories")
            .select("name")
            .where("id", "in", [body.categoryId, ...body.subcategoryIds])
            .execute();

          const serviceNames = cats.map((c) => c.name).join(", ");

          // 2. AWAIT the notification dispatch
          await Promise.allSettled([
            notifyAdmins({
              title: "Новая заявка",
              body: `Услуги: ${serviceNames}. Бюджет: ${body.budget || "Договорной"} руб.`,
              type: "SYSTEM",
              data: { jobId: newJob.id, type: "JOB" },
            }),
            notifyUser({
              userId,
              title: "Заявка опубликована",
              body: "Ваша заявка успешно создана. Ожидайте предложений от исполнителей.",
              type: "INFO",
              data: { jobId: newJob.id, type: "JOB" },
            }),
          ]);
        } catch (err) {
          // Log error but don't fail the job creation
          req.log.error(err, "Failed to dispatch job creation notifications");
        }

        return reply.status(201).send(newJob);
      } catch (error: any) {
        if (error instanceof z.ZodError) {
          return reply
            .status(400)
            .send({ error: error.issues[0]?.message || "Ошибка валидации" });
        }
        req.log.error(error, "Create Job Error");
        return reply.status(500).send({ error: "Внутренняя ошибка сервера" });
      }
    },
  );

  // --------------------------------------------------------
  // CUSTOMER: GET JOB HISTORY (CACHED)
  // --------------------------------------------------------
  fastify.get(
    "/customer/list",
    { preHandler: [verifyAuth, requireRole(["CUSTOMER"])] },
    async (req, reply) => {
      try {
        const userId = String(req.userId!);

        const jobs = await fetchCached("jobs:customer", userId, async () => {
          // You can also join categories here if the frontend requires the names instead of IDs
          return await db
            .selectFrom("jobs")
            .selectAll()
            .where("customer_id", "=", userId)
            .where("status", "!=", "CANCELLED")
            .orderBy("created_at", "desc")
            .execute();
        });

        return reply.status(200).send(jobs);
      } catch (error: any) {
        req.log.error(error, "Get Customer Jobs Error");
        return reply.status(500).send({ error: "Внутренняя ошибка сервера" });
      }
    },
  );

  // --------------------------------------------------------
  // CUSTOMER: GET SINGLE JOB
  // --------------------------------------------------------
  fastify.get<{ Params: { jobId: string } }>(
    "/:jobId",
    { preHandler: [verifyAuth, requireRole(["CUSTOMER"])] },
    async (req, reply) => {
      try {
        const userId = String(req.userId!);
        const { jobId } = req.params;

        const job = await db
          .selectFrom("jobs")
          .selectAll()
          .where("id", "=", jobId)
          .where("customer_id", "=", userId)
          .executeTakeFirst();

        if (!job) {
          return reply.status(404).send({ error: "Заявка не найдена" });
        }

        return reply.status(200).send(job);
      } catch (error: any) {
        req.log.error(error, "Get Single Job Error");
        return reply.status(500).send({ error: "Внутренняя ошибка сервера" });
      }
    },
  );

  // --------------------------------------------------------
  // CUSTOMER: UPDATE PENDING JOB
  // --------------------------------------------------------
  fastify.patch<{
    Params: { jobId: string };
    Body: z.infer<typeof UpdateJobSchema>;
  }>(
    "/:jobId",
    { preHandler: [verifyAuth, requireRole(["CUSTOMER"])] },
    async (req, reply) => {
      try {
        const userId = String(req.userId!);
        const { jobId } = req.params;
        const body = UpdateJobSchema.parse(req.body);

        const existingJob = await db
          .selectFrom("jobs")
          .select(["id", "status"])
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

        const updatedJob = await db
          .updateTable("jobs")
          .set({
            ...(body.description && { description: body.description }),
            ...(body.categoryId && { category_id: body.categoryId }),
            ...(body.subcategoryIds && {
              subcategory_ids: body.subcategoryIds,
            }),
            ...(body.photos && { jobs_photos: body.photos }), // Corrected column name
            ...(body.budget !== undefined && { budget: body.budget || 0 }),
            ...(body.pickup_address && { pickup_address: body.pickup_address }),
            ...(body.timing && { timing: body.timing }),
            updated_at: sql`now()`, // Use sql builder for timestamp
          })
          .where("id", "=", jobId)
          .returningAll()
          .executeTakeFirstOrThrow();

        // 🚀 INVALIDATE CACHES
        await Promise.all([
          invalidateKeys(`jobs:customer:${userId}`),
          invalidatePattern("jobs:admin:*"),
        ]);

        return reply.status(200).send(updatedJob);
      } catch (error: any) {
        if (error instanceof z.ZodError) {
          return reply
            .status(400)
            .send({ error: "Ошибка валидации", details: error.message });
        }
        req.log.error(error, "Update Job Error");
        return reply.status(500).send({ error: "Внутренняя ошибка сервера" });
      }
    },
  );

  // --------------------------------------------------------
  // CUSTOMER: SOFT DELETE JOB
  // --------------------------------------------------------
  fastify.delete<{ Params: { jobId: string } }>(
    "/:jobId",
    { preHandler: [verifyAuth, requireRole(["CUSTOMER"])] },
    async (req, reply) => {
      try {
        const userId = String(req.userId!);
        const { jobId } = req.params;

        const job = await db
          .selectFrom("jobs")
          .select(["id", "status"])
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

        // 🚀 INVALIDATE CACHES
        await Promise.all([
          invalidateKeys(`jobs:customer:${userId}`),
          invalidatePattern("jobs:admin:*"),
        ]);

        return reply.status(200).send({ message: "Заявка удалена из истории" });
      } catch (error: any) {
        req.log.error(error, "Delete Job Error");
        return reply.status(500).send({ error: "Внутренняя ошибка сервера" });
      }
    },
  );

  // ========================================================
  //  WORKER APP CONTROL (Routes accessed by the Worker)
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

        // ✅ Scoped cache namespace to this specific worker
        const stats = await fetchCached(
          `jobs:worker:${userId}`,
          "stats",
          async () => {
            // 1. Group by standard job status for THIS worker only
            const groupedStats = await db
              .selectFrom("jobs")
              .select(["status", (eb) => eb.fn.count("id").as("count")])
              .where("worker_id", "=", userId)
              .groupBy("status")
              .execute();

            // 2. Query virtual payment statuses specifically for THIS worker
            // PAYMENT_PENDING: Job is COMPLETED, but payment is PENDING
            // PAID: Job is COMPLETED, and payment is PAID
            const paymentStats = await db
              .selectFrom("jobs")
              .select((eb) => [
                eb.fn
                  .sum(
                    sql<number>`CASE WHEN status = 'COMPLETED' AND payment_status = 'PENDING' THEN 1 ELSE 0 END`,
                  )
                  .as("payment_pending_count"),
                eb.fn
                  .sum(
                    sql<number>`CASE WHEN status = 'COMPLETED' AND payment_status = 'PAID' THEN 1 ELSE 0 END`,
                  )
                  .as("paid_count"),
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
      } catch (error: any) {
        req.log.error(error, "worker get Job Stats Error");
        return reply.status(500).send({ error: "Внутренняя ошибка сервера" });
      }
    });

    // --------------------------------------------------------
    // WORKER: GET JOBS BY STATUS PAGINATED (CACHED PER WORKER)
    // --------------------------------------------------------
    workerOnlyRoutes.get<{
      Querystring: z.infer<typeof StatusPaginationSchema>;
    }>("/for-worker/by-status", async (req, reply) => {
      try {
        const userId = String(req.userId!);
        const { status, page, limit } = StatusPaginationSchema.parse(req.query);
        const pageNum = parseInt(page, 10);
        const limitNum = parseInt(limit, 10);

        // ✅ Fixed subtraction operator
        const offset = (pageNum - 1) * limitNum;

        const cacheId = `status:${status}:page:${pageNum}:limit:${limitNum}`;

        // ✅ Scoped cache namespace to `jobs:worker:${userId}`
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
              .select((eb) => [
                "jobs.id",
                "jobs.description",
                "jobs.budget",
                "jobs.city",
                "jobs.pickup_address",
                "jobs.status",
                "jobs.payment_status",
                "jobs.timing",
                "jobs.created_at",
                "jobs.jobs_photos as photos",
                "c.mobile as customer_mobile",
                "c.name as customer_name",
                "c.image as customer_image",
                "w.name as worker_name",
                "cat.name as category_name",
                sql<string>`string_agg(subcat.name, ', ')`.as(
                  "subcategory_name",
                ),
              ])
              // ✅ Filter strictly by the authenticated worker
              .where("jobs.worker_id", "=", userId);

            let countQuery = db
              .selectFrom("jobs")
              .select((eb) => eb.fn.count("id").as("count"))
              // ✅ Filter count strictly by the authenticated worker
              .where("jobs.worker_id", "=", userId);

            // Apply dynamic filtering based on virtual vs standard statuses
            if (status === "PAYMENT_PENDING") {
              query = query
                .where("jobs.status", "=", "COMPLETED")
                .where("jobs.payment_status", "=", "PENDING");
              countQuery = countQuery
                .where("jobs.status", "=", "COMPLETED")
                .where("jobs.payment_status", "=", "PENDING");
            } else if (status === "PAID") {
              query = query
                .where("jobs.status", "=", "COMPLETED")
                .where("jobs.payment_status", "=", "PAID");
              countQuery = countQuery
                .where("jobs.status", "=", "COMPLETED")
                .where("jobs.payment_status", "=", "PAID");
            } else {
              query = query.where("jobs.status", "=", status as any);
              countQuery = countQuery.where("jobs.status", "=", status as any);
            }

            // Execute the queries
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

            return {
              data: jobs,
              meta: {
                total: Number(totalCount?.count || 0),
                page: pageNum,
                limit: limitNum,
                status: status,
              },
            };
          },
        );

        return reply.status(200).send(result);
      } catch (error: any) {
        if (error instanceof z.ZodError) {
          return reply.status(400).send({
            error: "Неверные параметры запроса",
            details: error.issues[0]?.message,
          });
        }
        req.log.error(error, "worker Get Jobs By Status Error");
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
            .leftJoin("users as w", "jobs.worker_id", "w.id")
            .leftJoin("categories as cat", "jobs.category_id", "cat.id")
            .leftJoin("categories as subcat", (join) =>
              join.on(sql<boolean>`subcat.id = ANY(jobs.subcategory_ids)`),
            )
            .select((eb) => [
              "jobs.id",
              "jobs.description",
              "jobs.budget",
              "jobs.city",
              "jobs.pickup_address",
              "jobs.status",
              "jobs.payment_status",
              "jobs.payment_method",
              "jobs.timing",
              "jobs.created_at",
              "jobs.jobs_photos as photos",
              "jobs.worker_comment",
              "jobs.completion_photos",
              "jobs.completion_comment",
              "jobs.customer_id", // Needed for chat

              "c.mobile as customer_mobile",
              "c.name as customer_name",
              "c.image as customer_image",

              "cat.name as category_name",
              sql<string>`string_agg(subcat.name, ', ')`.as("subcategory_name"),
            ])
            .where("jobs.id", "=", jobId)
            // ✅ Ensure a worker can only view a job assigned to them
            .where("jobs.worker_id", "=", userId)
            .groupBy(["jobs.id", "c.id", "w.id", "cat.id"])
            .executeTakeFirst();

          if (!job) {
            return reply.status(404).send({ error: "Заказ не найден" });
          }

          return reply.status(200).send(job);
        } catch (error: any) {
          if (error instanceof z.ZodError) {
            return reply.status(400).send({
              error: "Некорректный ID заказа",
              details: error.issues[0]?.message,
            });
          }
          req.log.error(error, "worker Get Job Details Error");
          return reply
            .status(500)
            .send({ error: "Ошибка получения деталей заказа" });
        }
      },
    );

    // --------------------------------------------------------
    // WORKER: ACCEPT JOB
    // --------------------------------------------------------
    workerOnlyRoutes.patch<{
      Params: z.infer<typeof JobIdParamSchema>;
      Body: z.infer<typeof AcceptJobSchema>;
    }>("/for-worker/:jobId/accept", async (req, reply) => {
      try {
        const { jobId } = JobIdParamSchema.parse(req.params);
        const workerId = String(req.userId!);
        const { agreedBudget, commentary } = AcceptJobSchema.parse(req.body);

        // 1. Verify job is ACCEPTED and assigned to THIS worker
        const job = await db
          .updateTable("jobs")
          .set({
            status: "ONGOING",
            budget: agreedBudget, // Overwrite with agreed negotiated cost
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
          commentary,
          timestamp: new Date().toISOString(),
        });

        // 2. INVALIDATE CACHES (Both exact keys and wildcard sub-keys)
        await Promise.all([
          invalidateKeys(`jobs:worker:${workerId}`),
          invalidatePattern(`jobs:worker:${workerId}:*`),
          invalidateKeys(`jobs:customer:${job.customer_id}`),
          invalidatePattern(`jobs:customer:${job.customer_id}:*`),
          invalidatePattern("jobs:admin:*"),
        ]);

        // 3. NOTIFY CUSTOMER
        await notifyUser({
          userId: job.customer_id,
          title: "Заказ в работе",
          body: `Мастер приступил к работе. Итоговая стоимость: ${job.budget} руб.`,
          type: "ALERT",
          data: { jobId: job.id, type: "JOB" },
        });

        // 4. NOTIFY ADMINS
        await notifyAdmins({
          title: "Заказ взят в работу",
          body: `Мастер согласовал стоимость ${job.budget} руб. и принял заказ. Комментарий: ${commentary}`,
          type: "INFO",
          data: { jobId: job.id, type: "JOB" },
        });

        return reply.status(200).send({
          message: "Заказ принят в работу",
          status: "ONGOING",
          budget: job.budget,
        });
      } catch (error: any) {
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
    // WORKER: REJECT JOB
    // --------------------------------------------------------
    workerOnlyRoutes.patch<{ Params: z.infer<typeof JobIdParamSchema> }>(
      "/for-worker/:jobId/reject",
      async (req, reply) => {
        try {
          const { jobId } = JobIdParamSchema.parse(req.params);
          const workerId = String(req.userId!);

          // 1. Unassign worker, leave status as ACCEPTED for Admin to reassign
          const job = await db
            .updateTable("jobs")
            .set({
              worker_id: null,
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
            timestamp: new Date().toISOString(),
          });

          // 2. INVALIDATE CACHES
          await Promise.all([
            invalidateKeys(`jobs:worker:${workerId}`),
            invalidatePattern(`jobs:worker:${workerId}:*`),
            invalidateKeys(`jobs:customer:${job.customer_id}`),
            invalidatePattern(`jobs:customer:${job.customer_id}:*`),
            invalidatePattern("jobs:admin:*"),
          ]);

          // Notify Admin
          await notifyAdmins({
            title: "Отказ мастера",
            body: `Мастер отказался от заказа ${jobId}`,
            type: "SYSTEM",
            data: { jobId: job.id, workerId },
          });

          return reply.status(200).send({ message: "Вы отказались от заказа" });
        } catch (error: any) {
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
    // WORKER: MARK JOB AS COMPLETE JOB
    // --------------------------------------------------------
    workerOnlyRoutes.patch<{
      Params: z.infer<typeof JobIdParamSchema>;
      Body: z.infer<typeof CompleteJobSchema>;
    }>("/for-worker/:jobId/complete", async (req, reply) => {
      try {
        const { jobId } = JobIdParamSchema.parse(req.params);
        const { photos, commentary } = CompleteJobSchema.parse(req.body);
        const workerId = String(req.userId!);

        const job = await db
          .updateTable("jobs")
          .set({
            status: "COMPLETED",
            completion_photos: photos,
            completion_comment: commentary || null,
            updated_at: sql`now()`,
          })
          .where("id", "=", jobId)
          .where("worker_id", "=", workerId)
          .where("status", "=", "ONGOING") // Must be ONGOING to complete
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

        // INVALIDATE CACHES
        await Promise.all([
          invalidateKeys(`jobs:worker:${workerId}`),
          invalidatePattern(`jobs:worker:${workerId}:*`),
          invalidateKeys(`jobs:customer:${job.customer_id}`),
          invalidatePattern(`jobs:customer:${job.customer_id}:*`),
          invalidatePattern("jobs:admin:*"),
        ]);

        // NOTIFY CUSTOMER & ADMIN
        await Promise.all([
          notifyUser({
            userId: job.customer_id,
            title: "Работа завершена",
            body: `Мастер завершил работу. К оплате: ${job.budget} руб. Пожалуйста, произведите оплату.`,
            type: "ALERT",
            data: { jobId: job.id, type: "JOB_PAYMENT_REQUIRED" },
          }),
          notifyAdmins({
            title: "Заказ выполнен",
            body: `Заказ #${job.id} завершен. Ожидается оплата от клиента.`,
            type: "INFO",
            data: { jobId: job.id },
          }),
        ]);

        return reply
          .status(200)
          .send({ message: "Заказ успешно завершен", status: "COMPLETED" });
      } catch (error: any) {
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
    // WORKER: MARK JOB AS DISPUTE JOB
    // --------------------------------------------------------
    workerOnlyRoutes.patch<{ Params: z.infer<typeof JobIdParamSchema> }>(
      "/for-worker/:jobId/dispute",
      async (req, reply) => {
        try {
          const { jobId } = JobIdParamSchema.parse(req.params);
          const workerId = String(req.userId!);

          // Job must be ONGOING or COMPLETED to open a dispute
          const job = await db
            .updateTable("jobs")
            .set({
              status: "DISPUTED",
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
            previousPaymentStatus: job.payment_status,
            previousPaymentMethod: job.payment_method,
            timestamp: new Date().toISOString(),
          });

          // INVALIDATE CACHES
          await Promise.all([
            invalidateKeys(`jobs:worker:${workerId}`),
            invalidatePattern(`jobs:worker:${workerId}:*`),
            invalidateKeys(`jobs:customer:${job.customer_id}`),
            invalidatePattern(`jobs:customer:${job.customer_id}:*`),
            invalidatePattern("jobs:admin:*"),
          ]);

          let adminMsg = `Мастер открыл спор по заказу #${job.id}.`;
          if (job.payment_status === "PAID" && job.payment_method === "CASH") {
            adminMsg = `Спор из-за оплаты: Клиент отметил оплату наличными, но мастер открыл спор.`;
          }

          // NOTIFY CUSTOMER & ADMIN
          await Promise.all([
            notifyUser({
              userId: job.customer_id,
              title: "Спор по заказу",
              body: "Мастер открыл спор по вашему заказу. Администратор скоро свяжется с вами.",
              type: "ALERT",
              data: { jobId: job.id, type: "JOB" },
            }),
            notifyAdmins({
              title: "Открыт спор",
              body: adminMsg,
              type: "ALERT",
              data: { jobId: job.id },
            }),
          ]);

          return reply.status(200).send({
            message: "Спор открыт. Ожидайте администратора.",
            status: "DISPUTED",
          });
        } catch (error: any) {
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
  });

  // --------------------------------------------------------
  // ADMIN CONTROL
  // --------------------------------------------------------
  fastify.register(async function (adminRoutes) {
    adminRoutes.addHook("preHandler", verifyAuth);
    adminRoutes.addHook(
      "preHandler",
      requireRole(["ADMINISTRATOR", "SUPPORT"]),
    );

    // ========================================================
    // STATE MACHINE VALIDATOR
    // ========================================================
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
          const limitNum = Math.max(1, parseInt(limit, 10) || 20);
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

            return {
              data: jobs,
              meta: {
                total: Number(totalCount?.count || 0),
                page: pageNum,
                limit: limitNum,
              },
            };
          });

          return reply.status(200).send(result);
        } catch (error: any) {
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
          // 1. Group by standard job status
          const groupedStats = await db
            .selectFrom("jobs")
            .select(["status", (eb) => eb.fn.count("id").as("count")])
            .groupBy("status")
            .execute();

          // 2. Query virtual payment & SLA breach statuses
          const extraStats = await db
            .selectFrom("jobs")
            .select((eb) => [
              eb.fn
                .sum(
                  sql<number>`CASE WHEN status = 'COMPLETED' AND payment_status = 'PENDING' THEN 1 ELSE 0 END`,
                )
                .as("payment_pending_count"),
              eb.fn
                .sum(
                  sql<number>`CASE WHEN status = 'COMPLETED' AND payment_status = 'PAID' THEN 1 ELSE 0 END`,
                )
                .as("paid_count"),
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
      } catch (error: any) {
        req.log.error(error, "Admin Get Job Stats Error");
        return reply.status(500).send({ error: "Внутренняя ошибка сервера" });
      }
    });

    // --------------------------------------------------------
    // ADMIN: GET JOBS BY STATUS PAGINATED (CACHED)
    // --------------------------------------------------------
    adminRoutes.get<{ Querystring: z.infer<typeof StatusPaginationSchema> }>(
      "/by-status",
      async (req, reply) => {
        try {
          const { status, page, limit } = StatusPaginationSchema.parse(
            req.query,
          );
          const pageNum = Math.max(1, parseInt(page, 10) || 1);
          const limitNum = Math.max(1, parseInt(limit, 10) || 20);
          const offset = (pageNum - 1) * limitNum;

          // Do not cache SLA_BREACHED for long or key it cleanly since time advances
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

            // Apply dynamic filtering based on virtual vs standard statuses
            if (status === "PAYMENT_PENDING") {
              query = query
                .where("jobs.status", "=", "COMPLETED")
                .where("jobs.payment_status", "=", "PENDING");
              countQuery = countQuery
                .where("jobs.status", "=", "COMPLETED")
                .where("jobs.payment_status", "=", "PENDING");
            } else if (status === "PAID") {
              query = query
                .where("jobs.status", "=", "COMPLETED")
                .where("jobs.payment_status", "=", "PAID");
              countQuery = countQuery
                .where("jobs.status", "=", "COMPLETED")
                .where("jobs.payment_status", "=", "PAID");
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
            } else {
              query = query.where("jobs.status", "=", status as any);
              countQuery = countQuery.where("jobs.status", "=", status as any);
            }

            const [jobs, totalCount] = await Promise.all([
              query
                .groupBy(["jobs.id", "c.id", "w.id", "wp.id", "cat.id"])
                .orderBy(
                  status === "SLA_BREACHED"
                    ? "jobs.created_at"
                    : "jobs.created_at",
                  status === "SLA_BREACHED" ? "asc" : "desc",
                )
                .limit(limitNum)
                .offset(offset)
                .execute(),

              countQuery.executeTakeFirst(),
            ]);

            return {
              data: jobs,
              meta: {
                total: Number(totalCount?.count || 0),
                page: pageNum,
                limit: limitNum,
                status,
              },
            };
          });

          return reply.status(200).send(result);
        } catch (error: any) {
          if (error instanceof z.ZodError) {
            return reply.status(400).send({
              error: "Неверные параметры запроса",
              details: error.issues[0]?.message,
            });
          }
          req.log.error(error, "Admin Get Jobs By Status Error");
          return reply.status(500).send({ error: "Внутренняя ошибка сервера" });
        }
      },
    );

    // --------------------------------------------------------
    // ADMIN: NEGOTIATE JOB PRICE
    // --------------------------------------------------------
    adminRoutes.patch<{
      Params: { jobId: string };
      Body: z.infer<typeof NegotiateJobSchema>;
    }>("/admin/:jobId/negotiate", async (req, reply) => {
      try {
        const { jobId } = JobIdParamSchema.parse(req.params);
        const { newBudget } = NegotiateJobSchema.parse(req.body);

        const job = await db
          .updateTable("jobs")
          .set({
            budget: newBudget,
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
          timestamp: new Date().toISOString(),
        });

        await Promise.all([
          invalidateKeys(`jobs:customer:${job.customer_id}`),
          invalidatePattern("jobs:admin:*"),
        ]);

        await notifyUser({
          userId: job.customer_id,
          title: "Изменение стоимости",
          body: `Администратор оценил вашу заявку в ${newBudget} руб. Ожидайте назначения работника.`,
          type: "INFO",
          data: { jobId: job.id },
        });

        return reply
          .status(200)
          .send({ message: "Цена обновлена", budget: job.budget });
      } catch (error: any) {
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

        // 1. Fetch existing job first
        const existingJob = await db
          .selectFrom("jobs")
          .select(["id", "customer_id", "worker_id", "budget", "status"])
          .where("id", "=", jobId)
          .executeTakeFirst();

        if (!existingJob) {
          return reply.status(404).send({ error: "Заказ не найден" });
        }

        // 2. Validate State Machine Transition
        if (!isValidTransition(existingJob.status, status)) {
          return reply.status(400).send({
            error: `Недопустимый переход статуса из ${existingJob.status} в ${status}`,
          });
        }

        // 3. If assigning a worker, verify they exist and are an approved WORKER
        if (workerId) {
          const validWorker = await db
            .selectFrom("users as u")
            .innerJoin("workers as w", "w.user_id", "u.id")
            .select(["u.id", "u.auth_status", "w.moderation_status"])
            .where("u.id", "=", workerId)
            .where("u.role", "=", "WORKER")
            .executeTakeFirst();

          if (!validWorker) {
            return reply
              .status(400)
              .send({ error: "Указанный исполнитель не найден" });
          }
        }

        // 4. Perform Update (set completed_at if transitioning to COMPLETED)
        const updatedJob = await db
          .updateTable("jobs")
          .set({
            status: status as any,
            ...(workerId !== undefined && { worker_id: workerId }),
            ...(status === "COMPLETED" &&
              existingJob.status !== "COMPLETED" && {
                completed_at: sql`now()`,
              }),
            updated_at: sql`now()`,
          })
          .where("id", "=", jobId)
          .returning(["id", "customer_id", "worker_id", "budget", "status"])
          .executeTakeFirst();

        if (!updatedJob) {
          return reply.status(404).send({ error: "Заказ не найден" });
        }

        // 5. Insert Audit Log
        const eventType =
          workerId && workerId !== existingJob.worker_id
            ? "WORKER_ASSIGNED_BY_ADMIN"
            : "JOB_STATUS_CHANGED_BY_ADMIN";

        await db
          .insertInto("audit_logs")
          .values({
            event_type: eventType,
            payload: JSON.stringify({
              jobId,
              adminId: req.userId,
              previousStatus: existingJob.status,
              newStatus: status,
              workerAssigned: workerId ?? updatedJob.worker_id ?? null,
              timestamp: new Date().toISOString(),
            }),
          })
          .execute();

        // 6. Invalidate Admin, Customer, and Worker caches
        const cachePromises: Promise<any>[] = [
          invalidatePattern("jobs:admin:*"),
          invalidateKeys(`jobs:customer:${updatedJob.customer_id}`),
        ];
        if (existingJob.worker_id) {
          cachePromises.push(
            invalidateKeys(`jobs:worker:${existingJob.worker_id}`),
          );
        }
        if (updatedJob.worker_id) {
          cachePromises.push(
            invalidateKeys(`jobs:worker:${updatedJob.worker_id}`),
          );
        }
        await Promise.all(cachePromises);

        // 7. Send Push Notifications (non-blocking)
        try {
          if (workerId && workerId !== existingJob.worker_id) {
            await notifyUser({
              userId: workerId,
              title: "Вам назначен новый заказ!",
              body: updatedJob.budget
                ? `Сумма заказа: ${updatedJob.budget} ₽. Откройте приложение для просмотра деталей.`
                : "Откройте приложение для просмотра деталей заказа.",
              type: "ALERT",
              data: { jobId: updatedJob.id, status },
            });
          }

          if (updatedJob.customer_id) {
            const customerMsg =
              status === "ACCEPTED" && workerId
                ? "На ваш заказ назначен исполнитель!"
                : status === "CANCELLED"
                  ? "Ваш заказ был отменен администратором."
                  : status === "COMPLETED"
                    ? "Ваш заказ успешно выполнен!"
                    : `Статус вашего заказа обновлен: ${status}`;

            await notifyUser({
              userId: updatedJob.customer_id,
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
      } catch (error: any) {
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

        // 1. Fetch job with category and subcategory info
        const job = await db
          .selectFrom("jobs")
          .leftJoin("categories as cat", "jobs.category_id", "cat.id")
          .select([
            "jobs.id",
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

        // Cooldown protection: prevent accidental double-tap within 60 seconds
        if (job.last_broadcast_at) {
          const elapsedMs =
            Date.now() - new Date(job.last_broadcast_at as any).getTime();
          if (elapsedMs < 60_000) {
            const waitSec = Math.ceil((60_000 - elapsedMs) / 1000);
            return reply.status(429).send({
              error: `Повторная рассылка будет доступна через ${waitSec} сек.`,
            });
          }
        }

        // 2. Collect all required category + subcategory IDs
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

        // 3. Relational Division: Find workers registered in ALL required categories/subcategories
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

        // 4. Filter by ACTIVE + APPROVED (and optionally city)
        let workerQuery = db
          .selectFrom("users as u")
          .innerJoin("workers as w", "u.id", "w.user_id")
          .select(["u.id", "w.city"])
          .where("u.role", "=", "WORKER")
          .where("u.auth_status", "=", "ACTIVE")
          .where("w.moderation_status", "=", "APPROVED");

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

        // 5. Update last_broadcast_at & write Audit Log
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

        await db
          .insertInto("audit_logs")
          .values({
            event_type: "JOB_BROADCAST_SENT_BY_ADMIN",
            payload: JSON.stringify({
              jobId,
              adminId: req.userId,
              sentCount: targetWorkers.length,
              onlySameCity,
              customMessage: customMessage ?? null,
              timestamp: new Date().toISOString(),
            }),
          })
          .execute();

        await invalidatePattern("jobs:admin:*");

        return reply.status(200).send({
          message: `Push-уведомление отправлено ${targetWorkers.length} мастерам`,
          sentCount: targetWorkers.length,
        });
      } catch (error: any) {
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
    // ADMIN: VERIFY COMPLETION PHOTOS & UPDATE PAYMENT STATUS
    // --------------------------------------------------------
    adminRoutes.patch<{
      Params: z.infer<typeof JobIdParamSchema>;
      Body: z.infer<typeof UpdatePaymentStatusSchema>;
    }>("/admin/:jobId/payment-status", async (req, reply) => {
      try {
        const { jobId } = JobIdParamSchema.parse(req.params);
        const { paymentStatus } = UpdatePaymentStatusSchema.parse(req.body);

        const updatedJob = await db
          .updateTable("jobs")
          .set({
            payment_status: paymentStatus as any,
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

        await db
          .insertInto("audit_logs")
          .values({
            event_type:
              paymentStatus === "PAID"
                ? "JOB_PAID_BY_CUSTOMER"
                : "JOB_PAYMENT_REVERTED_BY_ADMIN",
            payload: JSON.stringify({
              jobId,
              adminId: req.userId,
              paymentStatus,
              timestamp: new Date().toISOString(),
            }),
          })
          .execute();

        const cacheTasks: Promise<any>[] = [
          invalidatePattern("jobs:admin:*"),
          invalidateKeys(`jobs:customer:${updatedJob.customer_id}`),
        ];
        if (updatedJob.worker_id) {
          cacheTasks.push(
            invalidateKeys(`jobs:worker:${updatedJob.worker_id}`),
          );
        }
        await Promise.all(cacheTasks);

        if (paymentStatus === "PAID" && updatedJob.worker_id) {
          try {
            await notifyUser({
              userId: String(updatedJob.worker_id),
              title: "Оплата заказа подтверждена",
              body: `Администратор проверил фотоотчет и подтвердил оплату заказа (${updatedJob.budget ?? 0} ₽).`,
              type: "INFO",
              data: { jobId },
            });
          } catch (_) {}
        }

        return reply.status(200).send({
          message:
            paymentStatus === "PAID"
              ? "Фотоотчет проверен, оплата подтверждена"
              : "Статус оплаты возвращен в ожидание",
          paymentStatus: updatedJob.payment_status,
        });
      } catch (error: any) {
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
    // ADMIN: ASSIGN/REVOKE WORKER
    // --------------------------------------------------------
    adminRoutes.patch<{
      Params: { jobId: string };
      Body: z.infer<typeof AssignJobSchema>;
    }>("/admin/:jobId/assign", async (req, reply) => {
      try {
        const { jobId } = JobIdParamSchema.parse(req.params);
        const { workerId } = AssignJobSchema.parse(req.body);

        const currentJob = await db
          .selectFrom("jobs")
          .select(["status", "customer_id", "worker_id"])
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
              "Назначить мастера можно только для заявок в статусе PENDING или ACCEPTED",
          });
        }

        // Case A: Revoking a worker
        if (!workerId) {
          await db
            .updateTable("jobs")
            .set({
              worker_id: null,
              status: "PENDING",
              updated_at: sql`now()`,
            })
            .where("id", "=", jobId)
            .execute();

          await logAuditEvent("WORKER_UNASSIGNED_BY_ADMIN", {
            jobId,
            adminId: req.userId,
            previousWorkerId: currentJob.worker_id,
            newStatus: "PENDING",
            timestamp: new Date().toISOString(),
          });

          const invalidationPromises = [
            invalidateKeys(`jobs:customer:${currentJob.customer_id}`),
            invalidatePattern("jobs:admin:*"),
          ];

          if (currentJob.worker_id) {
            invalidationPromises.push(
              invalidateKeys(`jobs:worker:${currentJob.worker_id}`),
            );
          }

          await Promise.all(invalidationPromises);

          return reply.status(200).send({ message: "Мастер успешно отозван" });
        }

        // Case B: Assigning a new worker
        const worker = await db
          .selectFrom("users")
          .select("id")
          .where("id", "=", workerId)
          .where("role", "=", "WORKER")
          .executeTakeFirst();

        if (!worker) {
          return reply
            .status(400)
            .send({ error: "Указанный пользователь не является мастером" });
        }

        const job = await db
          .updateTable("jobs")
          .set({
            worker_id: workerId,
            status: "ACCEPTED",
            updated_at: sql`now()`,
          })
          .where("id", "=", jobId)
          .returning(["id", "customer_id", "budget"])
          .executeTakeFirst();

        if (!job) {
          return reply
            .status(500)
            .send({ error: "Ошибка при обновлении заявки" });
        }

        await logAuditEvent("WORKER_ASSIGNED_BY_ADMIN", {
          jobId,
          adminId: req.userId,
          workerAssigned: workerId,
          newStatus: "ACCEPTED",
          timestamp: new Date().toISOString(),
        });

        const assignmentPromises = [
          invalidateKeys(`jobs:customer:${job.customer_id}`),
          invalidateKeys(`jobs:worker:${workerId}`),
          invalidatePattern("jobs:admin:*"),
        ];

        if (currentJob.worker_id) {
          assignmentPromises.push(
            invalidateKeys(`jobs:worker:${currentJob.worker_id}`),
          );
        }

        await Promise.all(assignmentPromises);

        await notifyUser({
          userId: workerId,
          title: "Новый заказ",
          body: `Вам назначен новый заказ на сумму ${job.budget ?? 0} руб.`,
          type: "ALERT",
          data: { jobId: job.id },
        });

        return reply.status(200).send({
          message: "Мастер успешно назначен",
        });
      } catch (error: any) {
        if (error instanceof z.ZodError) {
          return reply.status(400).send({ error: error.issues[0]?.message });
        }
        req.log.error(error, "Assign Job Error");
        return reply.status(500).send({ error: "Внутренняя ошибка сервера" });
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

          // 1. Fetch current job so we know which worker & customer caches to clear
          const existingJob = await db
            .selectFrom("jobs")
            .select(["id", "customer_id", "worker_id"])
            .where("id", "=", jobId)
            .executeTakeFirst();

          if (!existingJob) {
            return reply.status(404).send({ error: "Заказ не найден" });
          }

          // 2. Unassign worker and revert status to PENDING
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

          // 3. Insert Audit Log for unassignment
          await db
            .insertInto("audit_logs")
            .values({
              event_type: "WORKER_UNASSIGNED_BY_ADMIN",
              payload: JSON.stringify({
                jobId,
                adminId: req.userId,
                previousWorkerId: existingJob.worker_id,
                newStatus: "PENDING",
                timestamp: new Date().toISOString(),
              }),
            })
            .execute();

          // 4. Invalidate Redis caches so UI updates immediately
          const cacheTasks: Promise<any>[] = [
            invalidatePattern("jobs:admin:*"),
            invalidateKeys(`jobs:customer:${existingJob.customer_id}`),
          ];
          if (existingJob.worker_id) {
            cacheTasks.push(
              invalidateKeys(`jobs:worker:${existingJob.worker_id}`),
            );
          }
          await Promise.all(cacheTasks);

          // 5. Notify previous worker (non-blocking)
          if (existingJob.worker_id) {
            try {
              await notifyUser({
                userId: existingJob.worker_id,
                title: "Вы сняты с заказа",
                body: "Администратор снял вас с выполнения заказа.",
                type: "INFO",
                data: { jobId },
              });
            } catch (_) {}
          }

          return reply
            .status(200)
            .send({ message: "Исполнитель снят с заказа" });
        } catch (error: any) {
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
    adminRoutes.get<{
      Params: { jobId: string };
    }>("/admin/:jobId/audit-logs", async (req, reply) => {
      try {
        const { jobId } = z
          .object({
            jobId: z
              .string()
              .regex(
                /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/,
                "Неверный формат ID",
              ),
          })
          .parse(req.params);

        const logs = await db
          .selectFrom("audit_logs")
          .selectAll()
          .where(sql<string>`payload->>'jobId'`, "=", jobId)
          .orderBy("created_at", "desc")
          .execute();

        return reply.status(200).send({ data: logs });
      } catch (error: any) {
        if (error instanceof z.ZodError) {
          return reply.status(400).send({ error: error.issues[0]?.message });
        }
        req.log.error(error, "Fetch Job Audit Logs Error");
        return reply.status(500).send({ error: "Внутренняя ошибка сервера" });
      }
    });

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
        } catch (error: any) {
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
