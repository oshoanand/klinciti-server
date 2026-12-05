import { sql, type Selectable, type Transaction } from "kysely";
import { db } from "../db/index.js";
import type {
  Database,
  ReviewDirection,
  ReviewSettingsTable,
} from "../db/types.js";
import { notifyAdmins, notifyUser } from "./notification.js";

export type ReviewSettings = Selectable<ReviewSettingsTable>;

export const CUSTOMER_TO_WORKER_TAGS = [
  "PUNCTUAL",
  "THOROUGH",
  "POLITE",
  "CAREFUL",
  "GREAT_COMMUNICATION",
  "LATE",
  "MISSED_SPOTS",
  "RUDE",
] as const;

export const WORKER_TO_CUSTOMER_TAGS = [
  "POLITE_CLIENT",
  "CLEAR_SCOPE",
  "EASY_ACCESS",
  "SAFE_ENVIRONMENT",
  "FAIR_PAYMENT",
  "SCOPE_MISMATCH",
  "ACCESS_ISSUES",
  "ABUSIVE_BEHAVIOR",
  "UNSAFE_ADDRESS",
] as const;

export const APPEAL_REASONS = [
  "FALSE_CLAIMS",
  "INSULTS_OR_THREATS",
  "PERSONAL_DATA",
  "OFF_TOPIC",
  "EXTORTION",
  "OTHER",
] as const;

export const SAFETY_ESCALATION_TAGS = new Set<string>([
  "RUDE",
  "ABUSIVE_BEHAVIOR",
  "UNSAFE_ADDRESS",
]);

const FULLY_PAID_STATUSES = new Set([
  "PAID",
  "SUCCEEDED",
  "CONFIRMED",
  "CASH_CONFIRMED",
  "COMPLETED",
]);

/**
 * Verifies that the job is BOTH completed AND fully paid (T-Bank online or confirmed cash).
 * Adjust column names only if your `jobs` table uses different payment status fields.
 */
export function isJobFullyPaid(job: {
  status?: string | null;
  payment_status?: string | null;
  is_paid?: boolean | null;
  paid_at?: Date | string | null;
}): boolean {
  const jobStatus = String(job.status ?? "")
    .trim()
    .toUpperCase();
  if (jobStatus !== "COMPLETED") return false;

  const payStatus = String(job.payment_status ?? "")
    .trim()
    .toUpperCase();
  if (FULLY_PAID_STATUSES.has(payStatus)) return true;
  if (job.is_paid === true) return true;
  if (job.paid_at != null) return true;

  return false;
}

export async function getReviewSettings(): Promise<ReviewSettings> {
  const row = await db
    .selectFrom("review_settings")
    .selectAll()
    .where("id", "=", 1)
    .executeTakeFirst();

  if (row) return row;

  return db
    .insertInto("review_settings")
    .values({ id: 1 })
    .onConflict((oc) => oc.column("id").doNothing())
    .returningAll()
    .executeTakeFirstOrThrow();
}

/**
 * Atomically recalculates a worker's or customer's rating from published,
 * revealed, non-excluded reviews.
 */
export async function recalculateAggregateRating(
  tx: Transaction<Database>,
  revieweeId: string,
  direction: ReviewDirection,
): Promise<{ averageRating: number; reviewsCount: number }> {
  const agg = await tx
    .selectFrom("job_reviews")
    .select([
      sql<string>`COALESCE(ROUND(AVG(rating)::numeric, 2), 5.00)`.as("avg"),
      sql<number>`COUNT(*)::int`.as("cnt"),
    ])
    .where("reviewee_id", "=", revieweeId)
    .where("direction", "=", direction)
    .where("status", "=", "PUBLISHED")
    .where("is_revealed", "=", true)
    .where("exclude_from_rating", "=", false)
    .where("deleted_at", "is", null)
    .executeTakeFirstOrThrow();

  const reviewsCount = Number(agg.cnt ?? 0);
  const averageRating = reviewsCount > 0 ? Number(agg.avg) : 5.0;

  if (direction === "CUSTOMER_TO_WORKER") {
    await tx
      .updateTable("workers")
      .set({
        rating: averageRating.toFixed(2),
        reviews_count: reviewsCount,
      })
      .where("user_id", "=", revieweeId)
      .execute();
  } else {
    await tx
      .updateTable("users")
      .set({
        customer_rating: averageRating.toFixed(2),
        customer_reviews_count: reviewsCount,
        updated_at: sql`now()`,
      })
      .where("id", "=", revieweeId)
      .execute();
  }

  return { averageRating, reviewsCount };
}

/**
 * Call immediately when a job becomes FULLY PAID (online T-Bank webhook OR cash confirmed).
 * Prompts both Customer and Worker optionally via Redis-backed FCM + Socket.
 */
export async function sendPaidJobReviewPrompts(params: {
  jobId: string;
  customerId: string | null;
  workerId: string | null;
  workerName?: string | null;
  customerName?: string | null;
}): Promise<void> {
  const settings = await getReviewSettings();
  if (!settings.is_enabled) return;
  if (!params.customerId || !params.workerId) return;

  const dispatches: Array<Promise<boolean>> = [];

  if (settings.allow_customer_to_worker) {
    dispatches.push(
      notifyUser({
        userId: params.customerId,
        appContext: "CUSTOMER",
        title: "Оплата прошла! Оцените мастера ⭐",
        body: params.workerName
          ? `Как прошла уборка с ${params.workerName}? Отзыв необязателен, но помогает держать высокий уровень Klinciti.`
          : "Заказ оплачен! Вы можете оставить отзыв о работе мастера.",
        type: "INFO",
        urgency: "NORMAL",
        dedupeKey: `review_prompt:customer:${params.jobId}`,
        dedupeTtlSec: settings.review_window_days * 86_400,
        data: {
          subType: "REVIEW_PROMPT",
          jobId: params.jobId,
          url: `/jobs/detail/${params.jobId}`,
        },
      }),
    );
  }

  if (settings.allow_worker_to_customer) {
    dispatches.push(
      notifyUser({
        userId: params.workerId,
        appContext: "WORKER",
        title: "Оплата получена! Оцените заказчика ⭐",
        body: params.customerName
          ? `Оставьте приватную оценку заказчику ${params.customerName} (видно только мастерам и поддержке).`
          : "Заказ полностью оплачен! При желании оставьте приватную оценку о заказчике.",
        type: "INFO",
        urgency: "NORMAL",
        dedupeKey: `review_prompt:worker:${params.jobId}`,
        dedupeTtlSec: settings.review_window_days * 86_400,
        data: {
          subType: "REVIEW_PROMPT",
          jobId: params.jobId,
          url: `/jobs/detail/${params.jobId}`,
        },
      }),
    );
  }

  await Promise.allSettled(dispatches);
}

/**
 * Releases expired double-blind reviews whose 14-day window has elapsed,
 * recalculates ratings, and notifies workers of newly published customer reviews.
 * Call hourly inside `commissionReminderSweeper.runOnce()`.
 */
export async function releaseExpiredBlindReviews(): Promise<number> {
  const expired = await db
    .selectFrom("job_reviews")
    .select(["id", "job_id", "reviewee_id", "direction", "rating", "comment"])
    .where("status", "=", "PUBLISHED")
    .where("is_revealed", "=", false)
    .where("deleted_at", "is", null)
    .where("reveal_at", "<=", sql<Date>`now()`)
    .limit(200)
    .execute();

  if (expired.length === 0) return 0;

  await db.transaction().execute(async (tx) => {
    await tx
      .updateTable("job_reviews")
      .set({ is_revealed: true, updated_at: sql`now()` })
      .where(
        "id",
        "in",
        expired.map((r) => r.id),
      )
      .execute();

    const uniqueTargets = new Map<string, ReviewDirection>();
    for (const r of expired) {
      uniqueTargets.set(`${r.reviewee_id}:${r.direction}`, r.direction);
    }

    for (const [key, dir] of uniqueTargets) {
      const revieweeId = key.split(":")[0];
      await recalculateAggregateRating(tx, revieweeId, dir);
    }
  });

  // Notify workers whose customer reviews just became visible
  await Promise.allSettled(
    expired
      .filter((r) => r.direction === "CUSTOMER_TO_WORKER")
      .map((r) =>
        notifyUser({
          userId: r.reviewee_id,
          appContext: "WORKER",
          title: `Опубликован новый отзыв: ${r.rating} ★`,
          body: r.comment
            ? `«${r.comment.slice(0, 90)}${r.comment.length > 90 ? "…" : ""}»`
            : `Заказчик оценил вашу работу на ${r.rating} из 5.`,
          type: "INFO",
          urgency: "NORMAL",
          dedupeKey: `review_revealed:${r.id}`,
          data: {
            subType: "NEW_REVIEW_RECEIVED",
            reviewId: r.id,
            jobId: r.job_id,
            rating: r.rating,
            url: `/jobs/detail/${r.job_id}`,
          },
        }),
      ),
  );

  return expired.length;
}

export async function notifyReviewPublishedToWorker(params: {
  reviewId: string;
  jobId: string;
  workerId: string;
  rating: number;
  comment: string | null;
  newAverageRating: number;
}): Promise<void> {
  const snippet = params.comment
    ? ` «${params.comment.slice(0, 90)}${params.comment.length > 90 ? "…" : ""}»`
    : "";

  await notifyUser({
    userId: params.workerId,
    appContext: "WORKER",
    title: `Новая оценка: ${params.rating} ★`,
    body: `Заказчик оценил вашу работу на ${params.rating} из 5.${snippet}`,
    type: "INFO",
    urgency: params.rating <= 2 ? "URGENT" : "NORMAL",
    dedupeKey: `review_received:${params.reviewId}`,
    data: {
      subType: "NEW_REVIEW_RECEIVED",
      reviewId: params.reviewId,
      jobId: params.jobId,
      rating: params.rating,
      newAverageRating: params.newAverageRating,
      url: `/jobs/detail/${params.jobId}`,
    },
  });
}

export async function notifyAdminsReviewAlert(params: {
  reviewId: string;
  jobId: string;
  direction: ReviewDirection;
  rating: number;
  tags: string[];
  comment: string | null;
  workerId?: string | null;
  customerId?: string | null;
  reasonType: "SAFETY" | "LOW_RATING" | "PRE_MODERATION" | "APPEAL";
  appealReason?: string;
}): Promise<void> {
  const dirLabel =
    params.direction === "CUSTOMER_TO_WORKER"
      ? "Заказчик → Мастер"
      : "Мастер → Заказчик";
  const shortJob = params.jobId.slice(0, 8).toUpperCase();

  const titles = {
    SAFETY: `🚨 Тревожный отзыв (${params.rating} ★)`,
    LOW_RATING: `⚠️ Низкая оценка (${params.rating} ★)`,
    PRE_MODERATION: `📝 Отзыв на премодерации (${params.rating} ★)`,
    APPEAL: `⚖️ Обжалование отзыва (${params.rating} ★)`,
  };

  const body =
    params.reasonType === "APPEAL"
      ? `${dirLabel} • Заказ #${shortJob} • Причина: ${params.appealReason ?? "OTHER"}`
      : `${dirLabel} • Заказ #${shortJob}${params.comment ? `: ${params.comment.slice(0, 110)}` : ""}`;

  await notifyAdmins({
    title: titles[params.reasonType],
    body,
    type: params.reasonType === "PRE_MODERATION" ? "INFO" : "ALERT",
    urgency: params.reasonType === "PRE_MODERATION" ? "NORMAL" : "URGENT",
    dedupeKeyPrefix: `admin_review_${params.reasonType.toLowerCase()}:${params.reviewId}`,
    data: {
      subType:
        params.reasonType === "APPEAL"
          ? "ADMIN_REVIEW_APPEAL"
          : "ADMIN_REVIEW_ALERT",
      reviewId: params.reviewId,
      jobId: params.jobId,
      direction: params.direction,
      rating: params.rating,
      workerId: params.workerId ?? undefined,
      customerId: params.customerId ?? undefined,
      url: "/admin/reviews",
    },
  });
}
