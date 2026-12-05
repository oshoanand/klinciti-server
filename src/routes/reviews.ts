import { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { sql } from "kysely";
import { z } from "zod";
import { db } from "../db/index.js";
import type {
  Json,
  ReviewDirection,
  ReviewStatus,
  UserRole,
} from "../db/types.js";
import { verifyAuth } from "../middlewares/auth.js";
import { notifyUser } from "../services/notification.js";
import {
  APPEAL_REASONS,
  CUSTOMER_TO_WORKER_TAGS,
  SAFETY_ESCALATION_TAGS,
  WORKER_TO_CUSTOMER_TAGS,
  getReviewSettings,
  isJobFullyPaid,
  notifyAdminsReviewAlert,
  notifyReviewPublishedToWorker,
  recalculateAggregateRating,
} from "../services/review.service.js";

// ============================================================================
// 1. ERRORS, AUTH HELPERS & VALIDATION SCHEMAS
// ============================================================================

class HttpError extends Error {
  constructor(
    public statusCode: number,
    message: string,
    public code?: string,
  ) {
    super(message);
  }
}

const getSafeUserId = (req: FastifyRequest): string => {
  if (!req.userId) throw new HttpError(401, "Unauthorized");
  return String(req.userId);
};

const getEffectiveRole = (req: FastifyRequest): UserRole | undefined => {
  const withActive = req as FastifyRequest & { activeRole?: UserRole };
  return (withActive.activeRole ?? req.userRole) as UserRole | undefined;
};

const assertRole = (req: FastifyRequest, allowed: UserRole[]): UserRole => {
  const role = getEffectiveRole(req);
  if (!role || !allowed.includes(role)) {
    throw new HttpError(403, "Недостаточно прав для выполнения операции");
  }
  return role;
};

function toSafeJson(value: unknown): Json {
  const serialized = JSON.stringify(value ?? {}, (_k, v: unknown) =>
    typeof v === "bigint" ? v.toString() : v,
  );
  return (serialized ? JSON.parse(serialized) : {}) as Json;
}

function isPgUniqueViolation(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    (err as { code?: unknown }).code === "23505"
  );
}

function hasOfficialReply(review: {
  reply_text: string | null;
  reply_hidden?: boolean;
  admin_reply_text: string | null;
}): boolean {
  const hasWorkerReply =
    Boolean(review.reply_text && review.reply_text.trim().length > 0) &&
    review.reply_hidden !== true;
  const hasAdminReply = Boolean(
    review.admin_reply_text && review.admin_reply_text.trim().length > 0,
  );
  return hasWorkerReply || hasAdminReply;
}

function handleRouteError(
  error: unknown,
  req: FastifyRequest,
  reply: FastifyReply,
  context: string,
) {
  if (error instanceof HttpError) {
    return reply.status(error.statusCode).send({
      error: error.message,
      ...(error.code ? { code: error.code } : {}),
    });
  }
  if (error instanceof z.ZodError) {
    return reply.status(400).send({
      error: error.issues[0]?.message ?? "Некорректные данные запроса",
      details: error.issues.map((i) => i.message).join(", "),
    });
  }
  if (isPgUniqueViolation(error)) {
    return reply.status(409).send({
      error: "Вы уже оставили отзыв по этому заказу",
    });
  }
  req.log.error(error, context);
  return reply.status(500).send({ error: "Внутренняя ошибка сервера" });
}

const JobIdParam = z.object({
  jobId: z.string().uuid("Некорректный ID заказа"),
});

const UserIdParam = z.object({
  userId: z.string().uuid("Некорректный ID пользователя"),
});

const ReviewIdParam = z.object({
  reviewId: z.string().uuid("Некорректный ID отзыва"),
});

const PaginationSchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});

const SubmitReviewSchema = z.object({
  jobId: z.string().uuid("Некорректный ID заказа"),
  rating: z.coerce.number().int().min(1).max(5),
  tags: z.array(z.string().trim().min(1).max(40)).max(8).default([]),
  comment: z
    .string()
    .trim()
    .max(1000, "Комментарий не должен превышать 1000 символов")
    .optional()
    .nullable(),
});

const EditReviewSchema = z
  .object({
    rating: z.coerce.number().int().min(1).max(5).optional(),
    tags: z.array(z.string().trim().min(1).max(40)).max(8).optional(),
    comment: z
      .string()
      .trim()
      .max(1000, "Комментарий не должен превышать 1000 символов")
      .nullable()
      .optional(),
  })
  .refine(
    (v) =>
      v.rating !== undefined || v.tags !== undefined || v.comment !== undefined,
    { message: "Укажите оценку, теги или текст для обновления отзыва" },
  );

const ReplySchema = z.object({
  replyText: z
    .string()
    .trim()
    .min(2, "Ответ слишком короткий")
    .max(600, "Ответ не должен превышать 600 символов"),
});

const AppealSchema = z.object({
  reason: z.enum(APPEAL_REASONS),
  details: z
    .string()
    .trim()
    .min(10, "Опишите причину жалобы (минимум 10 символов)")
    .max(1000, "Описание не должно превышать 1000 символов"),
});

const UpdateSettingsSchema = z.object({
  is_enabled: z.boolean().optional(),
  allow_customer_to_worker: z.boolean().optional(),
  allow_worker_to_customer: z.boolean().optional(),
  require_full_payment: z.boolean().optional(),
  double_blind_enabled: z.boolean().optional(),
  pre_moderation_enabled: z.boolean().optional(),
  review_window_days: z.coerce.number().int().min(1).max(90).optional(),
  auto_flag_max_rating: z.coerce.number().int().min(1).max(4).optional(),
  require_comment_on_low_rating: z.boolean().optional(),
  allow_worker_reply: z.boolean().optional(),
  allow_appeals: z.boolean().optional(),
});

const AdminListQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(50).default(20),
  status: z
    .enum(["ALL", "PENDING_MODERATION", "PUBLISHED", "HIDDEN", "REJECTED"])
    .default("ALL"),
  direction: z
    .enum(["ALL", "CUSTOMER_TO_WORKER", "WORKER_TO_CUSTOMER"])
    .default("ALL"),
  appealStatus: z
    .enum(["ALL", "NONE", "PENDING", "UPHELD", "DISMISSED"])
    .default("ALL"),
  flaggedOnly: z.coerce.boolean().default(false),
  includeDeleted: z.coerce.boolean().default(false),
  maxRating: z.coerce.number().int().min(1).max(5).optional(),
  search: z.string().trim().max(100).optional(),
});

const AdminModerateSchema = z.object({
  status: z
    .enum(["PENDING_MODERATION", "PUBLISHED", "HIDDEN", "REJECTED"])
    .optional(),
  isRevealed: z.boolean().optional(),
  excludeFromRating: z.boolean().optional(),
  isPinned: z.boolean().optional(),
  isFlagged: z.boolean().optional(),
  restoreDeleted: z.boolean().optional(),
  comment: z.string().trim().max(1000).nullable().optional(),
  replyHidden: z.boolean().optional(),
  replyText: z.string().trim().max(600).nullable().optional(),
  adminReplyText: z.string().trim().max(600).nullable().optional(),
  adminNote: z.string().trim().max(500).nullable().optional(),
});

const AdminResolveAppealSchema = z.object({
  decision: z.enum(["UPHOLD_HIDE", "UPHOLD_EXCLUDE_RATING", "DISMISS_KEEP"]),
  resolutionNote: z
    .string()
    .trim()
    .min(3, "Укажите комментарий к решению")
    .max(500),
});

// ============================================================================
// 2. FASTIFY REVIEW ROUTES PLUGIN (Mount at `/api/reviews`)
// ============================================================================

export default async function reviewRoutes(
  fastify: FastifyInstance,
): Promise<void> {
  // --------------------------------------------------------------------------
  // POST / : Submit Customer -> Worker OR Worker -> Customer Review
  // Strictly gated by FULL PAYMENT and 100% optional
  // --------------------------------------------------------------------------
  fastify.post(
    "/",
    { preHandler: [verifyAuth] },
    async (req: FastifyRequest, reply: FastifyReply) => {
      try {
        const reviewerId = getSafeUserId(req);
        const activeRole = assertRole(req, ["CUSTOMER", "WORKER"]);

        const settings = await getReviewSettings();
        if (!settings.is_enabled) {
          throw new HttpError(
            403,
            "Система отзывов временно отключена администратором",
          );
        }

        const direction: ReviewDirection =
          activeRole === "CUSTOMER"
            ? "CUSTOMER_TO_WORKER"
            : "WORKER_TO_CUSTOMER";

        if (
          (direction === "CUSTOMER_TO_WORKER" &&
            !settings.allow_customer_to_worker) ||
          (direction === "WORKER_TO_CUSTOMER" &&
            !settings.allow_worker_to_customer)
        ) {
          throw new HttpError(
            403,
            "Отзывы в этом направлении временно отключены",
          );
        }

        const { jobId, rating, tags, comment } = SubmitReviewSchema.parse(
          req.body,
        );

        const allowedTags = new Set<string>(
          direction === "CUSTOMER_TO_WORKER"
            ? CUSTOMER_TO_WORKER_TAGS
            : WORKER_TO_CUSTOMER_TAGS,
        );
        const normalizedTags = Array.from(
          new Set(tags.map((t) => t.toUpperCase())),
        );
        const invalidTag = normalizedTags.find((t) => !allowedTags.has(t));
        if (invalidTag) {
          throw new HttpError(400, `Недопустимый тег оценки: ${invalidTag}`);
        }

        const cleanComment = comment && comment.length > 0 ? comment : null;
        if (
          settings.require_comment_on_low_rating &&
          rating <= settings.auto_flag_max_rating &&
          normalizedTags.length === 0 &&
          (!cleanComment || cleanComment.length < 5)
        ) {
          throw new HttpError(
            400,
            "При низкой оценке выберите причину или напишите короткий комментарий",
          );
        }

        // Load job and verify participant + FULL PAYMENT gate
        const job = await db
          .selectFrom("jobs")
          .select([
            "id",
            "customer_id",
            "worker_id",
            "status",
            "payment_status",
            "completed_at",
            "updated_at",
          ])
          .where("id", "=", jobId)
          .executeTakeFirst();

        if (!job) {
          throw new HttpError(404, "Заказ не найден");
        }

        const isExpectedParticipant =
          direction === "CUSTOMER_TO_WORKER"
            ? job.customer_id === reviewerId
            : job.worker_id === reviewerId;

        if (!isExpectedParticipant) {
          throw new HttpError(403, "Вы не являетесь участником этого заказа");
        }

        if (settings.require_full_payment) {
          if (!isJobFullyPaid(job)) {
            throw new HttpError(
              400,
              "Оставить отзыв можно только после завершения и полной оплаты заказа",
              "PAYMENT_REQUIRED_FOR_REVIEW",
            );
          }
        } else if (job.status !== "COMPLETED") {
          throw new HttpError(
            400,
            "Оценка доступна только после завершения заказа",
          );
        }

        const revieweeId =
          direction === "CUSTOMER_TO_WORKER" ? job.worker_id : job.customer_id;

        if (!revieweeId || revieweeId === reviewerId) {
          throw new HttpError(400, "Невозможно определить получателя отзыва");
        }

        const refDate = job.completed_at ?? job.updated_at;
        const completedMs = refDate ? new Date(refDate).getTime() : Date.now();
        const deadlineMs =
          completedMs + settings.review_window_days * 86_400_000;
        if (Date.now() > deadlineMs) {
          throw new HttpError(
            400,
            `Срок подачи отзыва истек (${settings.review_window_days} дн. после завершения заказа)`,
          );
        }

        const hasSafetyTag = normalizedTags.some((t) =>
          SAFETY_ESCALATION_TAGS.has(t),
        );
        const isFlagged =
          rating <= settings.auto_flag_max_rating || hasSafetyTag;

        const initialStatus: ReviewStatus = settings.pre_moderation_enabled
          ? "PENDING_MODERATION"
          : "PUBLISHED";

        // Atomic insert + double-blind check + rating recalculation
        const result = await db.transaction().execute(async (tx) => {
          const oppositeDir: ReviewDirection =
            direction === "CUSTOMER_TO_WORKER"
              ? "WORKER_TO_CUSTOMER"
              : "CUSTOMER_TO_WORKER";

          const counterpart = await tx
            .selectFrom("job_reviews")
            .select([
              "id",
              "reviewee_id",
              "direction",
              "status",
              "is_revealed",
              "rating",
              "comment",
            ])
            .where("job_id", "=", jobId)
            .where("direction", "=", oppositeDir)
            .where("deleted_at", "is", null)
            .executeTakeFirst();

          const shouldRevealNow =
            !settings.double_blind_enabled || Boolean(counterpart);

          const inserted = await tx
            .insertInto("job_reviews")
            .values({
              job_id: jobId,
              reviewer_id: reviewerId,
              reviewee_id: revieweeId,
              direction,
              rating,
              tags: normalizedTags,
              comment: cleanComment,
              status: initialStatus,
              is_revealed:
                initialStatus === "PUBLISHED" ? shouldRevealNow : false,
              reveal_at: shouldRevealNow ? null : new Date(deadlineMs),
              is_flagged: isFlagged,
            })
            .returningAll()
            .executeTakeFirstOrThrow();

          // Unlock held counterpart review if both sides have now submitted
          let unlockedCounterpart: {
            id: string;
            reviewee_id: string;
            direction: ReviewDirection;
            rating: number;
            comment: string | null;
            averageRating: number;
          } | null = null;

          if (
            counterpart &&
            counterpart.status === "PUBLISHED" &&
            !counterpart.is_revealed &&
            initialStatus === "PUBLISHED"
          ) {
            await tx
              .updateTable("job_reviews")
              .set({ is_revealed: true, updated_at: new Date() })
              .where("id", "=", counterpart.id)
              .execute();

            const counterpartStats = await recalculateAggregateRating(
              tx,
              counterpart.reviewee_id,
              counterpart.direction,
            );

            unlockedCounterpart = {
              id: counterpart.id,
              reviewee_id: counterpart.reviewee_id,
              direction: counterpart.direction,
              rating: counterpart.rating,
              comment: counterpart.comment,
              averageRating: counterpartStats.averageRating,
            };
          }

          const stats =
            initialStatus === "PUBLISHED" && shouldRevealNow
              ? await recalculateAggregateRating(tx, revieweeId, direction)
              : null;

          return {
            review: inserted,
            stats,
            unlockedCounterpart,
          };
        });

        // Non-blocking notifications
        try {
          if (
            direction === "CUSTOMER_TO_WORKER" &&
            result.review.status === "PUBLISHED" &&
            result.review.is_revealed
          ) {
            await notifyReviewPublishedToWorker({
              reviewId: result.review.id,
              jobId,
              workerId: revieweeId,
              rating,
              comment: cleanComment,
              newAverageRating: result.stats?.averageRating ?? 5.0,
            });
          }

          if (
            result.unlockedCounterpart &&
            result.unlockedCounterpart.direction === "CUSTOMER_TO_WORKER"
          ) {
            await notifyReviewPublishedToWorker({
              reviewId: result.unlockedCounterpart.id,
              jobId,
              workerId: result.unlockedCounterpart.reviewee_id,
              rating: result.unlockedCounterpart.rating,
              comment: result.unlockedCounterpart.comment,
              newAverageRating: result.unlockedCounterpart.averageRating,
            });
          }

          if (hasSafetyTag || isFlagged || settings.pre_moderation_enabled) {
            await notifyAdminsReviewAlert({
              reviewId: result.review.id,
              jobId,
              direction,
              rating,
              tags: normalizedTags,
              comment: cleanComment,
              workerId: job.worker_id,
              customerId: job.customer_id,
              reasonType: hasSafetyTag
                ? "SAFETY"
                : isFlagged
                  ? "LOW_RATING"
                  : "PRE_MODERATION",
            });
          }
        } catch (notifErr) {
          req.log.warn(notifErr, "Review notification dispatch warning");
        }

        const responseMessage =
          result.review.status === "PENDING_MODERATION"
            ? "Спасибо! Отзыв отправлен на модерацию."
            : !result.review.is_revealed
              ? "Спасибо! Отзыв сохранен и станет виден после ответа второй стороны или окончания окна оценки."
              : "Спасибо за вашу оценку!";

        return reply.status(201).send({
          message: responseMessage,
          data: {
            review: result.review,
            revieweeStats: result.stats,
          },
        });
      } catch (error: unknown) {
        return handleRouteError(error, req, reply, "Submit Review Error");
      }
    },
  );

  // --------------------------------------------------------------------------
  // GET /job/:jobId/status : Payment Gate, Eligibility, Edit & Reply-Locked Delete
  // --------------------------------------------------------------------------
  fastify.get(
    "/job/:jobId/status",
    { preHandler: [verifyAuth] },
    async (req: FastifyRequest, reply: FastifyReply) => {
      try {
        const userId = getSafeUserId(req);
        const activeRole = getEffectiveRole(req);
        const { jobId } = JobIdParam.parse(req.params);

        const [settings, job] = await Promise.all([
          getReviewSettings(),
          db
            .selectFrom("jobs")
            .select([
              "id",
              "customer_id",
              "worker_id",
              "status",
              "payment_status",
              "completed_at",
              "updated_at",
            ])
            .where("id", "=", jobId)
            .executeTakeFirst(),
        ]);

        if (!job) {
          throw new HttpError(404, "Заказ не найден");
        }

        const isStaff =
          activeRole === "ADMINISTRATOR" || activeRole === "SUPPORT";
        const isCustomer =
          activeRole === "CUSTOMER" && job.customer_id === userId;
        const isWorker = activeRole === "WORKER" && job.worker_id === userId;

        if (!isStaff && !isCustomer && !isWorker) {
          throw new HttpError(403, "Доступ запрещен");
        }

        const reviews = await db
          .selectFrom("job_reviews")
          .selectAll()
          .where("job_id", "=", jobId)
          .where("deleted_at", "is", null)
          .execute();

        const customerToWorker =
          reviews.find((r) => r.direction === "CUSTOMER_TO_WORKER") ?? null;
        const workerToCustomer =
          reviews.find((r) => r.direction === "WORKER_TO_CUSTOMER") ?? null;

        if (isStaff) {
          return reply.status(200).send({
            canReview: false,
            isPaid: isJobFullyPaid(job),
            customerToWorker,
            workerToCustomer,
          });
        }

        const direction: ReviewDirection = isCustomer
          ? "CUSTOMER_TO_WORKER"
          : "WORKER_TO_CUSTOMER";

        const directionAllowed =
          settings.is_enabled &&
          (direction === "CUSTOMER_TO_WORKER"
            ? settings.allow_customer_to_worker
            : settings.allow_worker_to_customer);

        const myReview = isCustomer ? customerToWorker : workerToCustomer;

        // Customer never sees private Worker -> Customer review;
        // Worker sees Customer -> Worker only once PUBLISHED and REVEALED
        const counterpartReview =
          isWorker &&
          customerToWorker &&
          customerToWorker.status === "PUBLISHED" &&
          customerToWorker.is_revealed
            ? customerToWorker
            : null;

        const isPaid = isJobFullyPaid(job);
        const meetsPaymentGate = settings.require_full_payment
          ? isPaid
          : job.status === "COMPLETED";

        const refDate = job.completed_at ?? job.updated_at;
        const withinWindow =
          !refDate ||
          Date.now() - new Date(refDate).getTime() <=
            settings.review_window_days * 86_400_000;

        let blockedReason: string | null = null;
        if (!directionAllowed) {
          blockedReason = "REVIEWS_DISABLED";
        } else if (myReview) {
          blockedReason = "ALREADY_REVIEWED";
        } else if (!meetsPaymentGate) {
          blockedReason = "PAYMENT_REQUIRED";
        } else if (!withinWindow) {
          blockedReason = "WINDOW_EXPIRED";
        }

        const canReview =
          directionAllowed &&
          meetsPaymentGate &&
          withinWindow &&
          Boolean(job.worker_id) &&
          Boolean(job.customer_id) &&
          !myReview;

        const myReviewHasReply = myReview ? hasOfficialReply(myReview) : false;
        const myReviewModeratedOut =
          myReview != null &&
          (myReview.status === "HIDDEN" || myReview.status === "REJECTED");

        const canEdit =
          settings.is_enabled && myReview != null && !myReviewModeratedOut;
        const canDelete =
          settings.is_enabled &&
          myReview != null &&
          !myReviewModeratedOut &&
          !myReviewHasReply;
        const deleteDisabledReason =
          myReview != null && myReviewHasReply ? "REPLY_EXISTS" : null;

        const canReply =
          isWorker &&
          settings.allow_worker_reply &&
          counterpartReview != null &&
          !counterpartReview.reply_text;

        const canAppeal =
          isWorker &&
          settings.allow_appeals &&
          counterpartReview != null &&
          counterpartReview.appeal_status === "NONE";

        return reply.status(200).send({
          canReview,
          isOptional: true,
          isPaid,
          blockedReason,
          direction,
          requireCommentOnLowRating: settings.require_comment_on_low_rating,
          autoFlagMaxRating: settings.auto_flag_max_rating,
          doubleBlindEnabled: settings.double_blind_enabled,
          myReview,
          counterpartReview,
          canEdit,
          canDelete,
          deleteDisabledReason,
          canReply,
          canAppeal,
        });
      } catch (error: unknown) {
        return handleRouteError(error, req, reply, "Job Review Status Error");
      }
    },
  );

  // --------------------------------------------------------------------------
  // PATCH /:reviewId : Edit Own Review (Allowed Even After Worker/Admin Reply)
  // --------------------------------------------------------------------------
  fastify.patch(
    "/:reviewId",
    { preHandler: [verifyAuth] },
    async (req: FastifyRequest, reply: FastifyReply) => {
      try {
        const userId = getSafeUserId(req);
        assertRole(req, ["CUSTOMER", "WORKER"]);
        const { reviewId } = ReviewIdParam.parse(req.params);
        const body = EditReviewSchema.parse(req.body);

        const settings = await getReviewSettings();
        if (!settings.is_enabled) {
          throw new HttpError(
            403,
            "Система отзывов временно отключена администратором",
          );
        }

        const result = await db.transaction().execute(async (tx) => {
          const existing = await tx
            .selectFrom("job_reviews")
            .selectAll()
            .where("id", "=", reviewId)
            .where("deleted_at", "is", null)
            .forUpdate()
            .executeTakeFirst();

          if (!existing) {
            throw new HttpError(404, "Отзыв не найден");
          }
          if (existing.reviewer_id !== userId) {
            throw new HttpError(
              403,
              "Вы можете редактировать только собственный отзыв",
            );
          }
          if (existing.status === "HIDDEN" || existing.status === "REJECTED") {
            throw new HttpError(
              403,
              "Отзыв скрыт модератором и недоступен для редактирования",
            );
          }

          const allowedTags = new Set<string>(
            existing.direction === "CUSTOMER_TO_WORKER"
              ? CUSTOMER_TO_WORKER_TAGS
              : WORKER_TO_CUSTOMER_TAGS,
          );

          const nextRating = body.rating ?? existing.rating;
          const nextTags =
            body.tags !== undefined
              ? Array.from(new Set(body.tags.map((t) => t.toUpperCase())))
              : existing.tags;

          const invalidTag = nextTags.find((t) => !allowedTags.has(t));
          if (invalidTag) {
            throw new HttpError(400, `Недопустимый тег оценки: ${invalidTag}`);
          }

          const nextComment =
            body.comment !== undefined
              ? body.comment && body.comment.length > 0
                ? body.comment
                : null
              : existing.comment;

          if (
            settings.require_comment_on_low_rating &&
            nextRating <= settings.auto_flag_max_rating &&
            nextTags.length === 0 &&
            (!nextComment || nextComment.length < 5)
          ) {
            throw new HttpError(
              400,
              "При низкой оценке выберите причину или напишите короткий комментарий",
            );
          }

          const hasSafetyTag = nextTags.some((t) =>
            SAFETY_ESCALATION_TAGS.has(t),
          );
          const newlyFlagged =
            !existing.is_flagged &&
            (nextRating <= settings.auto_flag_max_rating || hasSafetyTag);
          const nextFlagged = existing.is_flagged || newlyFlagged;

          const now = new Date();
          const updated = await tx
            .updateTable("job_reviews")
            .set({
              rating: nextRating,
              tags: nextTags,
              comment: nextComment,
              is_flagged: nextFlagged,
              is_edited: true,
              edited_at: now,
              updated_at: now,
            })
            .where("id", "=", reviewId)
            .returningAll()
            .executeTakeFirstOrThrow();

          await tx
            .insertInto("review_audit_logs")
            .values({
              review_id: reviewId,
              actor_id: userId,
              action: "EDIT_REVIEW",
              details: toSafeJson({
                before: {
                  rating: existing.rating,
                  tags: existing.tags,
                  comment: existing.comment,
                },
                after: {
                  rating: nextRating,
                  tags: nextTags,
                  comment: nextComment,
                },
              }),
            })
            .execute();

          const stats = await recalculateAggregateRating(
            tx,
            updated.reviewee_id,
            updated.direction,
          );

          return { updated, stats, newlyFlagged, hasSafetyTag };
        });

        if (result.newlyFlagged) {
          await notifyAdminsReviewAlert({
            reviewId: result.updated.id,
            jobId: result.updated.job_id,
            direction: result.updated.direction,
            rating: result.updated.rating,
            tags: result.updated.tags,
            comment: result.updated.comment,
            reasonType: result.hasSafetyTag ? "SAFETY" : "LOW_RATING",
          }).catch(() => {});
        }

        return reply.status(200).send({
          message: "Отзыв обновлен",
          data: {
            review: result.updated,
            revieweeStats: result.stats,
          },
        });
      } catch (error: unknown) {
        return handleRouteError(error, req, reply, "Edit Review Error");
      }
    },
  );

  // --------------------------------------------------------------------------
  // DELETE /:reviewId : Soft-Delete Own Review (Disabled If Worker/Admin Replied)
  // --------------------------------------------------------------------------
  fastify.delete(
    "/:reviewId",
    { preHandler: [verifyAuth] },
    async (req: FastifyRequest, reply: FastifyReply) => {
      try {
        const userId = getSafeUserId(req);
        assertRole(req, ["CUSTOMER", "WORKER"]);
        const { reviewId } = ReviewIdParam.parse(req.params);

        const settings = await getReviewSettings();
        if (!settings.is_enabled) {
          throw new HttpError(
            403,
            "Система отзывов временно отключена администратором",
          );
        }

        const stats = await db.transaction().execute(async (tx) => {
          const existing = await tx
            .selectFrom("job_reviews")
            .selectAll()
            .where("id", "=", reviewId)
            .where("deleted_at", "is", null)
            .forUpdate()
            .executeTakeFirst();

          if (!existing) {
            throw new HttpError(404, "Отзыв не найден");
          }
          if (existing.reviewer_id !== userId) {
            throw new HttpError(
              403,
              "Вы можете удалить только собственный отзыв",
            );
          }
          if (existing.status === "HIDDEN" || existing.status === "REJECTED") {
            throw new HttpError(
              403,
              "Отзыв уже скрыт модератором и не может быть удален",
            );
          }

          // Business rule: once worker or admin has replied, deletion is disabled
          if (hasOfficialReply(existing)) {
            throw new HttpError(
              409,
              "Нельзя удалить отзыв, на который уже ответил мастер или администратор. Вы можете только отредактировать сообщение.",
              "REVIEW_DELETE_LOCKED_BY_REPLY",
            );
          }

          const now = new Date();
          await tx
            .updateTable("job_reviews")
            .set({
              deleted_at: now,
              deleted_by: userId,
              status: "HIDDEN",
              updated_at: now,
            })
            .where("id", "=", reviewId)
            .execute();

          await tx
            .insertInto("review_audit_logs")
            .values({
              review_id: reviewId,
              actor_id: userId,
              action: "SOFT_DELETE_REVIEW",
              details: toSafeJson({
                jobId: existing.job_id,
                direction: existing.direction,
                rating: existing.rating,
              }),
            })
            .execute();

          return recalculateAggregateRating(
            tx,
            existing.reviewee_id,
            existing.direction,
          );
        });

        return reply.status(200).send({
          message: "Отзыв удален",
          data: stats,
        });
      } catch (error: unknown) {
        return handleRouteError(error, req, reply, "Soft Delete Review Error");
      }
    },
  );

  // --------------------------------------------------------------------------
  // POST /:reviewId/reply : Worker Public Reply (Avito Style; Locks Customer Delete)
  // --------------------------------------------------------------------------
  fastify.post(
    "/:reviewId/reply",
    { preHandler: [verifyAuth] },
    async (req: FastifyRequest, reply: FastifyReply) => {
      try {
        const workerId = getSafeUserId(req);
        assertRole(req, ["WORKER"]);
        const { reviewId } = ReviewIdParam.parse(req.params);
        const { replyText } = ReplySchema.parse(req.body);

        const settings = await getReviewSettings();
        if (!settings.is_enabled || !settings.allow_worker_reply) {
          throw new HttpError(403, "Ответы на отзывы временно отключены");
        }

        const updated = await db.transaction().execute(async (tx) => {
          const review = await tx
            .selectFrom("job_reviews")
            .select([
              "id",
              "job_id",
              "reviewer_id",
              "reviewee_id",
              "direction",
              "status",
              "is_revealed",
              "reply_text",
            ])
            .where("id", "=", reviewId)
            .where("deleted_at", "is", null)
            .forUpdate()
            .executeTakeFirst();

          if (!review || review.direction !== "CUSTOMER_TO_WORKER") {
            throw new HttpError(404, "Отзыв не найден");
          }
          if (review.reviewee_id !== workerId) {
            throw new HttpError(403, "Доступ запрещен");
          }
          if (review.status !== "PUBLISHED" || !review.is_revealed) {
            throw new HttpError(
              400,
              "Ответить можно только на опубликованный отзыв",
            );
          }
          if (review.reply_text) {
            throw new HttpError(409, "Вы уже ответили на этот отзыв");
          }

          const now = new Date();
          const saved = await tx
            .updateTable("job_reviews")
            .set({
              reply_text: replyText,
              replied_at: now,
              updated_at: now,
            })
            .where("id", "=", reviewId)
            .returningAll()
            .executeTakeFirstOrThrow();

          await tx
            .insertInto("review_audit_logs")
            .values({
              review_id: reviewId,
              actor_id: workerId,
              action: "WORKER_REPLY_REVIEW",
              details: toSafeJson({ replyText }),
            })
            .execute();

          return saved;
        });

        await notifyUser({
          userId: updated.reviewer_id,
          appContext: "CUSTOMER",
          title: "Мастер ответил на ваш отзыв",
          body: replyText.slice(0, 120),
          type: "INFO",
          urgency: "NORMAL",
          dedupeKey: `review_reply:${updated.id}`,
          data: {
            subType: "REVIEW_REPLY_RECEIVED",
            reviewId: updated.id,
            jobId: updated.job_id,
            url: `/jobs/detail/${updated.job_id}`,
          },
        }).catch(() => {});

        return reply.status(200).send({
          message: "Ответ опубликован",
          data: updated,
        });
      } catch (error: unknown) {
        return handleRouteError(error, req, reply, "Review Reply Error");
      }
    },
  );

  // --------------------------------------------------------------------------
  // POST /:reviewId/appeal : Appeal an Unfair / Rule-Violating Review (Avito Style)
  // --------------------------------------------------------------------------
  fastify.post(
    "/:reviewId/appeal",
    { preHandler: [verifyAuth] },
    async (req: FastifyRequest, reply: FastifyReply) => {
      try {
        const userId = getSafeUserId(req);
        assertRole(req, ["WORKER", "CUSTOMER"]);
        const { reviewId } = ReviewIdParam.parse(req.params);
        const { reason, details } = AppealSchema.parse(req.body);

        const settings = await getReviewSettings();
        if (!settings.allow_appeals) {
          throw new HttpError(403, "Подача жалоб на отзывы временно отключена");
        }

        const updated = await db.transaction().execute(async (tx) => {
          const review = await tx
            .selectFrom("job_reviews")
            .selectAll()
            .where("id", "=", reviewId)
            .where("deleted_at", "is", null)
            .forUpdate()
            .executeTakeFirst();

          if (!review) {
            throw new HttpError(404, "Отзыв не найден");
          }
          if (review.reviewee_id !== userId) {
            throw new HttpError(403, "Обжаловать можно только отзыв о вас");
          }
          if (review.status !== "PUBLISHED" || !review.is_revealed) {
            throw new HttpError(
              400,
              "Обжаловать можно только опубликованный отзыв",
            );
          }
          if (review.appeal_status !== "NONE") {
            throw new HttpError(409, "Жалоба по этому отзыву уже отправлена");
          }

          const now = new Date();
          const saved = await tx
            .updateTable("job_reviews")
            .set({
              appeal_status: "PENDING",
              appeal_reason: reason,
              appeal_details: details,
              appealed_by: userId,
              appealed_at: now,
              is_flagged: true,
              updated_at: now,
            })
            .where("id", "=", reviewId)
            .returningAll()
            .executeTakeFirstOrThrow();

          await tx
            .insertInto("review_audit_logs")
            .values({
              review_id: reviewId,
              actor_id: userId,
              action: "SUBMIT_APPEAL",
              details: toSafeJson({ reason, details }),
            })
            .execute();

          return saved;
        });

        await notifyAdminsReviewAlert({
          reviewId: updated.id,
          jobId: updated.job_id,
          direction: updated.direction,
          rating: updated.rating,
          tags: updated.tags,
          comment: updated.comment,
          reasonType: "APPEAL",
          appealReason: reason,
        }).catch(() => {});

        return reply.status(200).send({
          message: "Жалоба отправлена на рассмотрение модератору",
          data: updated,
        });
      } catch (error: unknown) {
        return handleRouteError(error, req, reply, "Review Appeal Error");
      }
    },
  );

  // --------------------------------------------------------------------------
  // GET /worker/:userId : Public Worker Reviews & Star Breakdown
  // --------------------------------------------------------------------------
  fastify.get(
    "/worker/:userId",
    { preHandler: [verifyAuth] },
    async (req: FastifyRequest, reply: FastifyReply) => {
      try {
        const { userId } = UserIdParam.parse(req.params);
        const { page, limit } = PaginationSchema.parse(req.query ?? {});
        const offset = (page - 1) * limit;

        const [worker, distribution, rows] = await Promise.all([
          db
            .selectFrom("workers")
            .select(["rating", "reviews_count"])
            .where("user_id", "=", userId)
            .executeTakeFirst(),
          db
            .selectFrom("job_reviews")
            .select(["rating", sql<number>`COUNT(*)::int`.as("count")])
            .where("reviewee_id", "=", userId)
            .where("direction", "=", "CUSTOMER_TO_WORKER")
            .where("status", "=", "PUBLISHED")
            .where("is_revealed", "=", true)
            .where("exclude_from_rating", "=", false)
            .where("deleted_at", "is", null)
            .groupBy("rating")
            .execute(),
          db
            .selectFrom("job_reviews as r")
            .innerJoin("users as reviewer", "reviewer.id", "r.reviewer_id")
            .select([
              "r.id",
              "r.job_id",
              "r.rating",
              "r.tags",
              "r.comment",
              "r.is_edited",
              "r.edited_at",
              "r.is_pinned",
              "r.reply_text",
              "r.replied_at",
              "r.reply_hidden",
              "r.admin_reply_text",
              "r.admin_replied_at",
              "r.created_at",
              "reviewer.name as reviewerName",
              "reviewer.image as reviewerAvatar",
            ])
            .where("r.reviewee_id", "=", userId)
            .where("r.direction", "=", "CUSTOMER_TO_WORKER")
            .where("r.status", "=", "PUBLISHED")
            .where("r.is_revealed", "=", true)
            .where("r.deleted_at", "is", null)
            .orderBy("r.is_pinned", "desc")
            .orderBy("r.created_at", "desc")
            .limit(limit)
            .offset(offset)
            .execute(),
        ]);

        const stars: Record<number, number> = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
        for (const d of distribution) {
          stars[d.rating] = Number(d.count);
        }

        return reply.status(200).send({
          summary: {
            averageRating: Number(worker?.rating ?? 5.0),
            reviewsCount: Number(worker?.reviews_count ?? 0),
            distribution: stars,
          },
          data: rows.map((r) => ({
            ...r,
            reply_text: r.reply_hidden ? null : r.reply_text,
          })),
          meta: { page, limit },
        });
      } catch (error: unknown) {
        return handleRouteError(
          error,
          req,
          reply,
          "Fetch Worker Reviews Error",
        );
      }
    },
  );

  // --------------------------------------------------------------------------
  // GET /customer/:userId : Private Customer Trust Profile (Workers & Staff Only)
  // --------------------------------------------------------------------------
  fastify.get(
    "/customer/:userId",
    { preHandler: [verifyAuth] },
    async (req: FastifyRequest, reply: FastifyReply) => {
      try {
        assertRole(req, ["WORKER", "ADMINISTRATOR", "SUPPORT"]);
        const { userId } = UserIdParam.parse(req.params);
        const { page, limit } = PaginationSchema.parse(req.query ?? {});
        const offset = (page - 1) * limit;

        const [customer, rows] = await Promise.all([
          db
            .selectFrom("users")
            .select(["customer_rating", "customer_reviews_count"])
            .where("id", "=", userId)
            .executeTakeFirst(),
          db
            .selectFrom("job_reviews as r")
            .select([
              "r.id",
              "r.rating",
              "r.tags",
              "r.comment",
              "r.is_edited",
              "r.created_at",
            ])
            .where("r.reviewee_id", "=", userId)
            .where("r.direction", "=", "WORKER_TO_CUSTOMER")
            .where("r.status", "=", "PUBLISHED")
            .where("r.is_revealed", "=", true)
            .where("r.deleted_at", "is", null)
            .orderBy("r.created_at", "desc")
            .limit(limit)
            .offset(offset)
            .execute(),
        ]);

        return reply.status(200).send({
          summary: {
            averageRating: Number(customer?.customer_rating ?? 5.0),
            reviewsCount: Number(customer?.customer_reviews_count ?? 0),
          },
          data: rows,
          meta: { page, limit },
        });
      } catch (error: unknown) {
        return handleRouteError(
          error,
          req,
          reply,
          "Fetch Customer Trust Profile Error",
        );
      }
    },
  );

  // ==========================================================================
  // ADMIN FULL CONTROL ENDPOINTS
  // ==========================================================================

  // GET /admin/settings
  fastify.get(
    "/admin/settings",
    { preHandler: [verifyAuth] },
    async (req: FastifyRequest, reply: FastifyReply) => {
      try {
        assertRole(req, ["ADMINISTRATOR", "SUPPORT"]);
        const settings = await getReviewSettings();
        return reply.status(200).send({ data: settings });
      } catch (error: unknown) {
        return handleRouteError(error, req, reply, "Get Review Settings Error");
      }
    },
  );

  // PATCH /admin/settings (Administrator Only)
  fastify.patch(
    "/admin/settings",
    { preHandler: [verifyAuth] },
    async (req: FastifyRequest, reply: FastifyReply) => {
      try {
        assertRole(req, ["ADMINISTRATOR"]);
        const adminId = getSafeUserId(req);
        const patch = UpdateSettingsSchema.parse(req.body);

        const updated = await db
          .updateTable("review_settings")
          .set({
            ...patch,
            updated_by: adminId,
            updated_at: new Date(),
          })
          .where("id", "=", 1)
          .returningAll()
          .executeTakeFirstOrThrow();

        return reply.status(200).send({
          message: "Настройки системы отзывов обновлены",
          data: updated,
        });
      } catch (error: unknown) {
        return handleRouteError(
          error,
          req,
          reply,
          "Update Review Settings Error",
        );
      }
    },
  );

  // GET /admin/stats : Overview KPIs for Admin Moderation Dashboard
  fastify.get(
    "/admin/stats",
    { preHandler: [verifyAuth] },
    async (req: FastifyRequest, reply: FastifyReply) => {
      try {
        assertRole(req, ["ADMINISTRATOR", "SUPPORT"]);
        const stats = await db
          .selectFrom("job_reviews")
          .select([
            sql<number>`COUNT(*) FILTER (WHERE deleted_at IS NULL)::int`.as(
              "total",
            ),
            sql<number>`COUNT(*) FILTER (WHERE deleted_at IS NOT NULL)::int`.as(
              "deletedCount",
            ),
            sql<number>`COUNT(*) FILTER (WHERE deleted_at IS NULL AND status = 'PENDING_MODERATION')::int`.as(
              "pendingModeration",
            ),
            sql<number>`COUNT(*) FILTER (WHERE deleted_at IS NULL AND appeal_status = 'PENDING')::int`.as(
              "pendingAppeals",
            ),
            sql<number>`COUNT(*) FILTER (WHERE deleted_at IS NULL AND is_flagged = true AND status = 'PUBLISHED')::int`.as(
              "flaggedActive",
            ),
            sql<number>`COUNT(*) FILTER (WHERE deleted_at IS NULL AND status = 'HIDDEN')::int`.as(
              "hiddenCount",
            ),
            sql<string>`COALESCE(ROUND(AVG(rating) FILTER (WHERE deleted_at IS NULL AND direction = 'CUSTOMER_TO_WORKER' AND status = 'PUBLISHED' AND exclude_from_rating = false)::numeric, 2), 5.00)`.as(
              "avgWorkerRating",
            ),
            sql<string>`COALESCE(ROUND(AVG(rating) FILTER (WHERE deleted_at IS NULL AND direction = 'WORKER_TO_CUSTOMER' AND status = 'PUBLISHED' AND exclude_from_rating = false)::numeric, 2), 5.00)`.as(
              "avgCustomerRating",
            ),
          ])
          .executeTakeFirstOrThrow();

        return reply.status(200).send({ data: stats });
      } catch (error: unknown) {
        return handleRouteError(error, req, reply, "Admin Review Stats Error");
      }
    },
  );

  // GET /admin/list : Full Admin Review Explorer & Moderation Queue
  fastify.get(
    "/admin/list",
    { preHandler: [verifyAuth] },
    async (req: FastifyRequest, reply: FastifyReply) => {
      try {
        assertRole(req, ["ADMINISTRATOR", "SUPPORT"]);
        const q = AdminListQuerySchema.parse(req.query ?? {});
        const offset = (q.page - 1) * q.limit;

        let query = db
          .selectFrom("job_reviews as r")
          .innerJoin("users as reviewer", "reviewer.id", "r.reviewer_id")
          .innerJoin("users as reviewee", "reviewee.id", "r.reviewee_id")
          .select([
            "r.id",
            "r.job_id",
            "r.direction",
            "r.rating",
            "r.tags",
            "r.comment",
            "r.status",
            "r.is_revealed",
            "r.is_edited",
            "r.edited_at",
            "r.deleted_at",
            "r.exclude_from_rating",
            "r.is_flagged",
            "r.is_pinned",
            "r.reply_text",
            "r.replied_at",
            "r.reply_hidden",
            "r.admin_reply_text",
            "r.admin_replied_at",
            "r.appeal_status",
            "r.appeal_reason",
            "r.appeal_details",
            "r.appeal_resolution_note",
            "r.admin_note",
            "r.created_at",
            "reviewer.id as reviewerId",
            "reviewer.name as reviewerName",
            "reviewer.mobile as reviewerMobile",
            "reviewee.id as revieweeId",
            "reviewee.name as revieweeName",
            "reviewee.mobile as revieweeMobile",
          ]);

        if (!q.includeDeleted) {
          query = query.where("r.deleted_at", "is", null);
        }
        if (q.status !== "ALL") query = query.where("r.status", "=", q.status);
        if (q.direction !== "ALL") {
          query = query.where("r.direction", "=", q.direction);
        }
        if (q.appealStatus !== "ALL") {
          query = query.where("r.appeal_status", "=", q.appealStatus);
        }
        if (q.flaggedOnly) query = query.where("r.is_flagged", "=", true);
        if (q.maxRating !== undefined) {
          query = query.where("r.rating", "<=", q.maxRating);
        }

        if (q.search) {
          const pattern = `%${q.search}%`;
          query = query.where((eb) =>
            eb.or([
              eb("reviewer.name", "ilike", pattern),
              eb("reviewee.name", "ilike", pattern),
              eb("r.comment", "ilike", pattern),
              sql<boolean>`r.job_id::text ILIKE ${pattern}`,
            ]),
          );
        }

        const rows = await query
          .orderBy("r.created_at", "desc")
          .limit(q.limit)
          .offset(offset)
          .execute();

        return reply
          .status(200)
          .send({ data: rows, meta: { page: q.page, limit: q.limit } });
      } catch (error: unknown) {
        return handleRouteError(error, req, reply, "Admin List Reviews Error");
      }
    },
  );

  // PATCH /admin/:reviewId/moderate : Full Moderation Controls + Rating Recalc
  fastify.patch(
    "/admin/:reviewId/moderate",
    { preHandler: [verifyAuth] },
    async (req: FastifyRequest, reply: FastifyReply) => {
      try {
        assertRole(req, ["ADMINISTRATOR", "SUPPORT"]);
        const actorId = getSafeUserId(req);
        const { reviewId } = ReviewIdParam.parse(req.params);
        const body = AdminModerateSchema.parse(req.body);

        const result = await db.transaction().execute(async (tx) => {
          const existing = await tx
            .selectFrom("job_reviews")
            .selectAll()
            .where("id", "=", reviewId)
            .forUpdate()
            .executeTakeFirst();

          if (!existing) {
            throw new HttpError(404, "Отзыв не найден");
          }

          const nextStatus = body.status ?? existing.status;
          const nextRevealed =
            body.isRevealed ??
            (nextStatus === "PUBLISHED" ? true : existing.is_revealed);

          const shouldRestore =
            body.restoreDeleted === true ||
            (existing.deleted_at != null && body.status === "PUBLISHED");

          const now = new Date();
          const updated = await tx
            .updateTable("job_reviews")
            .set({
              status: nextStatus,
              is_revealed: nextRevealed,
              ...(shouldRestore ? { deleted_at: null, deleted_by: null } : {}),
              ...(body.excludeFromRating !== undefined
                ? { exclude_from_rating: body.excludeFromRating }
                : {}),
              ...(body.isPinned !== undefined
                ? { is_pinned: body.isPinned }
                : {}),
              ...(body.isFlagged !== undefined
                ? { is_flagged: body.isFlagged }
                : {}),
              ...(body.comment !== undefined ? { comment: body.comment } : {}),
              ...(body.replyHidden !== undefined
                ? { reply_hidden: body.replyHidden }
                : {}),
              ...(body.replyText !== undefined
                ? { reply_text: body.replyText }
                : {}),
              ...(body.adminReplyText !== undefined
                ? {
                    admin_reply_text: body.adminReplyText,
                    admin_replied_at: body.adminReplyText ? now : null,
                    admin_replied_by: body.adminReplyText ? actorId : null,
                  }
                : {}),
              ...(body.adminNote !== undefined
                ? { admin_note: body.adminNote }
                : {}),
              moderated_by: actorId,
              moderated_at: now,
              updated_at: now,
            })
            .where("id", "=", reviewId)
            .returningAll()
            .executeTakeFirstOrThrow();

          await tx
            .insertInto("review_audit_logs")
            .values({
              review_id: reviewId,
              actor_id: actorId,
              action: "MODERATE_REVIEW",
              details: toSafeJson(body),
            })
            .execute();

          const stats = await recalculateAggregateRating(
            tx,
            updated.reviewee_id,
            updated.direction,
          );

          return { existing, updated, stats };
        });

        // Notify worker if admin just approved/published a pending Customer review
        if (
          result.updated.direction === "CUSTOMER_TO_WORKER" &&
          result.updated.deleted_at == null &&
          result.updated.status === "PUBLISHED" &&
          result.updated.is_revealed &&
          (!result.existing.is_revealed ||
            result.existing.status !== "PUBLISHED")
        ) {
          await notifyReviewPublishedToWorker({
            reviewId: result.updated.id,
            jobId: result.updated.job_id,
            workerId: result.updated.reviewee_id,
            rating: result.updated.rating,
            comment: result.updated.comment,
            newAverageRating: result.stats.averageRating,
          }).catch(() => {});
        }

        return reply.status(200).send({
          message: "Отзыв обновлен, рейтинг пересчитан",
          data: { review: result.updated, stats: result.stats },
        });
      } catch (error: unknown) {
        return handleRouteError(
          error,
          req,
          reply,
          "Admin Moderate Review Error",
        );
      }
    },
  );

  // POST /admin/:reviewId/reply : Official Admin Public Reply (Locks Delete)
  fastify.post(
    "/admin/:reviewId/reply",
    { preHandler: [verifyAuth] },
    async (req: FastifyRequest, reply: FastifyReply) => {
      try {
        assertRole(req, ["ADMINISTRATOR", "SUPPORT"]);
        const adminId = getSafeUserId(req);
        const { reviewId } = ReviewIdParam.parse(req.params);
        const { replyText } = ReplySchema.parse(req.body);

        const updated = await db.transaction().execute(async (tx) => {
          const now = new Date();
          const saved = await tx
            .updateTable("job_reviews")
            .set({
              admin_reply_text: replyText,
              admin_replied_at: now,
              admin_replied_by: adminId,
              updated_at: now,
            })
            .where("id", "=", reviewId)
            .where("deleted_at", "is", null)
            .returningAll()
            .executeTakeFirst();

          if (!saved) {
            throw new HttpError(404, "Отзыв не найден");
          }

          await tx
            .insertInto("review_audit_logs")
            .values({
              review_id: reviewId,
              actor_id: adminId,
              action: "ADMIN_REPLY_REVIEW",
              details: toSafeJson({ replyText }),
            })
            .execute();

          return saved;
        });

        await notifyUser({
          userId: updated.reviewer_id,
          appContext:
            updated.direction === "CUSTOMER_TO_WORKER" ? "CUSTOMER" : "WORKER",
          title: "Администратор ответил на ваш отзыв",
          body: replyText.slice(0, 120),
          type: "INFO",
          urgency: "NORMAL",
          dedupeKey: `review_admin_reply:${updated.id}`,
          data: {
            subType: "REVIEW_ADMIN_REPLY_RECEIVED",
            reviewId: updated.id,
            jobId: updated.job_id,
            url: `/jobs/detail/${updated.job_id}`,
          },
        }).catch(() => {});

        return reply.status(200).send({
          message: "Официальный ответ опубликован",
          data: updated,
        });
      } catch (error: unknown) {
        return handleRouteError(error, req, reply, "Admin Reply Review Error");
      }
    },
  );

  // PATCH /admin/:reviewId/resolve-appeal : Resolve Avito-Style Review Appeal
  fastify.patch(
    "/admin/:reviewId/resolve-appeal",
    { preHandler: [verifyAuth] },
    async (req: FastifyRequest, reply: FastifyReply) => {
      try {
        assertRole(req, ["ADMINISTRATOR", "SUPPORT"]);
        const actorId = getSafeUserId(req);
        const { reviewId } = ReviewIdParam.parse(req.params);
        const { decision, resolutionNote } = AdminResolveAppealSchema.parse(
          req.body,
        );

        const result = await db.transaction().execute(async (tx) => {
          const existing = await tx
            .selectFrom("job_reviews")
            .selectAll()
            .where("id", "=", reviewId)
            .where("deleted_at", "is", null)
            .forUpdate()
            .executeTakeFirst();

          if (!existing) {
            throw new HttpError(404, "Отзыв не найден");
          }

          const isUpheld =
            decision === "UPHOLD_HIDE" || decision === "UPHOLD_EXCLUDE_RATING";

          const now = new Date();
          const updated = await tx
            .updateTable("job_reviews")
            .set({
              appeal_status: isUpheld ? "UPHELD" : "DISMISSED",
              appeal_resolved_by: actorId,
              appeal_resolved_at: now,
              appeal_resolution_note: resolutionNote,
              is_flagged: false,
              ...(decision === "UPHOLD_HIDE" ? { status: "HIDDEN" } : {}),
              ...(decision === "UPHOLD_EXCLUDE_RATING"
                ? { exclude_from_rating: true }
                : {}),
              moderated_by: actorId,
              moderated_at: now,
              updated_at: now,
            })
            .where("id", "=", reviewId)
            .returningAll()
            .executeTakeFirstOrThrow();

          await tx
            .insertInto("review_audit_logs")
            .values({
              review_id: reviewId,
              actor_id: actorId,
              action: `APPEAL_${decision}`,
              details: toSafeJson({ resolutionNote }),
            })
            .execute();

          const stats = await recalculateAggregateRating(
            tx,
            updated.reviewee_id,
            updated.direction,
          );

          return { updated, stats, isUpheld };
        });

        if (result.updated.appealed_by) {
          await notifyUser({
            userId: result.updated.appealed_by,
            appContext:
              result.updated.direction === "CUSTOMER_TO_WORKER"
                ? "WORKER"
                : "CUSTOMER",
            title: result.isUpheld
              ? "Жалоба на отзыв удовлетворена"
              : "Жалоба на отзыв отклонена",
            body: resolutionNote,
            type: "INFO",
            urgency: "NORMAL",
            dedupeKey: `appeal_resolved:${result.updated.id}`,
            data: {
              subType: "REVIEW_APPEAL_RESOLVED",
              reviewId: result.updated.id,
              jobId: result.updated.job_id,
              url: `/jobs/detail/${result.updated.job_id}`,
            },
          }).catch(() => {});
        }

        return reply.status(200).send({
          message: "Решение по жалобе сохранено",
          data: { review: result.updated, stats: result.stats },
        });
      } catch (error: unknown) {
        return handleRouteError(
          error,
          req,
          reply,
          "Admin Resolve Appeal Error",
        );
      }
    },
  );

  // DELETE /admin/:reviewId : Hard Delete (Administrator Only) + Rating Recalc
  fastify.delete(
    "/admin/:reviewId",
    { preHandler: [verifyAuth] },
    async (req: FastifyRequest, reply: FastifyReply) => {
      try {
        assertRole(req, ["ADMINISTRATOR"]);
        const actorId = getSafeUserId(req);
        const { reviewId } = ReviewIdParam.parse(req.params);

        const stats = await db.transaction().execute(async (tx) => {
          const existing = await tx
            .selectFrom("job_reviews")
            .select(["id", "reviewee_id", "direction", "rating", "comment"])
            .where("id", "=", reviewId)
            .forUpdate()
            .executeTakeFirst();

          if (!existing) {
            throw new HttpError(404, "Отзыв не найден");
          }

          await tx
            .insertInto("review_audit_logs")
            .values({
              review_id: null,
              actor_id: actorId,
              action: "DELETE_REVIEW",
              details: toSafeJson(existing),
            })
            .execute();

          await tx
            .deleteFrom("job_reviews")
            .where("id", "=", reviewId)
            .execute();

          return recalculateAggregateRating(
            tx,
            existing.reviewee_id,
            existing.direction,
          );
        });

        return reply.status(200).send({
          message: "Отзыв удален, рейтинг пересчитан",
          data: stats,
        });
      } catch (error: unknown) {
        return handleRouteError(error, req, reply, "Admin Delete Review Error");
      }
    },
  );
}
