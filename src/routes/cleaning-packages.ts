import type { FastifyInstance, FastifyReply } from "fastify";
import { z } from "zod";
import { db } from "../db/index.js";
import { sql } from "kysely";
import { verifyAuth, requireRole } from "../middlewares/auth.js";
import { requireCompletedOAuth } from "../middlewares/require-completed-oauth.js";
import { logAuditEvent } from "../services/audit.js";
import { PaymentServiceError } from "../services/payment-orchestrator.js";
import {
  assignWorkerToRosterVisit,
  cancelCleaningPackageWithProRataRefund,
  completeRosterVisitByWorker,
  disputeRosterVisit,
  initiateCleaningPackageCheckout,
  releaseRosterVisitEscrowPayout,
  rescheduleRosterVisit,
  startRosterVisit,
} from "../services/cleaning-package.service.js";

const PackageIdParam = z.object({ packageId: z.string().uuid() });
const OrderIdParam = z.object({ orderId: z.string().uuid() });
const VisitIdParam = z.object({ visitId: z.string().uuid() });

const ScopeItemSchema = z.object({
  code: z
    .string()
    .trim()
    .min(2)
    .max(50)
    .regex(
      /^[a-z0-9_]+$/i,
      "Код задачи должен содержать только латиницу, цифры и _",
    ),
  label: z.string().trim().min(2).max(120),
  visitNumbers: z.array(z.number().int().min(1).max(31)).optional(),
});

const AdminUpsertPackageSchema = z
  .object({
    categoryId: z.string().uuid(),
    city: z.string().trim().min(2).max(100).nullable().optional(),
    name: z.string().trim().min(3).max(140),
    description: z.string().trim().max(1000).nullable().optional(),
    badgeText: z.string().trim().max(40).nullable().optional(),
    periodType: z.enum(["WEEKLY", "MONTHLY"]),
    periodDays: z.number().int().min(7).max(45),
    totalVisits: z.number().int().min(2).max(31),
    basePriceKopeks: z.number().int().positive(),
    discountedPriceKopeks: z.number().int().positive(),
    commissionBps: z.number().int().min(0).max(5000).default(1500),
    serviceScope: z
      .array(ScopeItemSchema)
      .min(1, "Добавьте хотя бы одну услугу в чек-лист"),
    defaultWeekdays: z.array(z.number().int().min(1).max(7)).min(1).max(7),
    allowedTimeSlots: z.array(z.string().trim().min(5).max(20)).min(1),
    rescheduleCutoffHours: z.number().int().min(1).max(72).default(12),
    maxReschedules: z.number().int().min(0).max(10).default(2),
    autoAcceptHours: z.number().int().min(2).max(72).default(24),
    slaUnassignedAlertHours: z.number().int().min(2).max(72).default(24),
    isFeatured: z.boolean().default(false),
    isActive: z.boolean().default(true),
    sortOrder: z.number().int().min(0).max(1000).default(0),
  })
  .refine((d) => d.discountedPriceKopeks <= d.basePriceKopeks, {
    path: ["discountedPriceKopeks"],
    message: "Цена со скидкой не может превышать базовую стоимость",
  });

const PublicPackagesQuery = z.object({
  city: z.string().trim().optional(),
  periodType: z.enum(["WEEKLY", "MONTHLY"]).optional(),
  categoryId: z.string().uuid().optional(),
});

// STRICTLY CARD-ONLY: Cash is rejected at schema validation layer
const CheckoutPackageSchema = z.object({
  packageId: z.string().uuid(),
  paymentMethod: z
    .literal(
      "CARD",
      "Еженедельные и ежемесячные пакеты оплачиваются только банковской картой.",
    )
    .default("CARD"),
  city: z.string().trim().min(2).max(100),
  pickupAddress: z.string().trim().min(5).max(300),
  customerNotes: z.string().trim().max(1000).optional(),
  startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Формат даты: YYYY-MM-DD"),
  selectedWeekdays: z.array(z.number().int().min(1).max(7)).min(1).max(7),
  preferredTimeSlot: z.string().trim().min(5).max(20),
  savedCardId: z.string().uuid().optional(),
  preferredWorkerId: z.string().uuid().optional(),
  idempotencyKey: z.string().trim().min(8).max(128).optional(),
});

const RescheduleVisitSchema = z.object({
  newDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Формат даты: YYYY-MM-DD"),
  newTimeSlot: z.string().trim().min(5).max(20),
});

const DisputeVisitSchema = z.object({
  reason: z
    .string()
    .trim()
    .min(10, "Опишите проблему подробнее (минимум 10 символов)")
    .max(1000),
});

const CancelOrderSchema = z.object({
  reason: z.string().trim().max(500).optional(),
});

const AssignWorkerSchema = z.object({
  workerId: z.string().uuid(),
  applyToRemainingVisits: z.boolean().optional().default(false),
});

const WorkerCompleteVisitSchema = z.object({
  completedTaskCodes: z.array(z.string().trim().min(1)).default([]),
  completionPhotos: z
    .array(z.string().url())
    .min(1, "Прикрепите фотоотчёт")
    .max(8),
  completionComment: z.string().trim().max(1000).optional(),
});

// Add alongside your Zod schemas:
const AdminUpdatePackageSchema = AdminUpsertPackageSchema.safeExtend({
  expectedVersion: z.number().int().min(1),
});

const AdminTogglePackageSchema = z.object({
  isActive: z.boolean(),
  expectedVersion: z.number().int().min(1).optional(),
});

function normalizeAuditValue(val: unknown): unknown {
  if (val instanceof Date) return val.toISOString();
  if (typeof val === "bigint") return Number(val);
  if (typeof val === "string" && /^\d+$/.test(val)) return Number(val);
  return val;
}

const AUDITED_PACKAGE_FIELDS = [
  "category_id",
  "city",
  "name",
  "description",
  "badge_text",
  "period_type",
  "period_days",
  "total_visits",
  "base_price_kopeks",
  "discounted_price_kopeks",
  "commission_bps",
  "service_scope",
  "default_weekdays",
  "allowed_time_slots",
  "reschedule_cutoff_hours",
  "max_reschedules",
  "auto_accept_hours",
  "sla_unassigned_alert_hours",
  "is_featured",
  "is_active",
  "sort_order",
] as const;

function computePackageAuditDiff(
  beforeRow: Record<string, unknown>,
  afterRow: Record<string, unknown>,
) {
  const before: Record<string, unknown> = {};
  const after: Record<string, unknown> = {};
  const changedFields: string[] = [];

  for (const field of AUDITED_PACKAGE_FIELDS) {
    const prev = normalizeAuditValue(beforeRow[field]);
    const next = normalizeAuditValue(afterRow[field]);
    if (JSON.stringify(prev) !== JSON.stringify(next)) {
      changedFields.push(field);
      before[field] = prev;
      after[field] = next;
    }
  }

  return { changedFields, before, after };
}

function sendErr(reply: FastifyReply, err: unknown, fallback: string) {
  if (err instanceof z.ZodError) {
    return reply.status(400).send({
      error: err.issues[0]?.message ?? "Ошибка валидации данных",
      code: "VALIDATION_ERROR",
    });
  }
  if (err instanceof PaymentServiceError) {
    return reply.status(err.statusCode).send({
      error: err.message,
      ...(err.code ? { code: err.code } : {}),
    });
  }
  return reply.status(500).send({ error: fallback });
}

export default async function cleaningPackageRoutes(fastify: FastifyInstance) {
  // ==========================================================================
  // PUBLIC: BROWSE ACTIVE WEEKLY & MONTHLY PACKAGES
  // ==========================================================================
  fastify.get("/", async (req, reply) => {
    try {
      const q = PublicPackagesQuery.parse(req.query ?? {});

      let query = db
        .selectFrom("cleaning_packages as cp")
        .innerJoin("categories as c", "cp.category_id", "c.id")
        .select([
          "cp.id",
          "cp.category_id",
          "c.name as category_name",
          "cp.city",
          "cp.name",
          "cp.description",
          "cp.badge_text",
          "cp.period_type",
          "cp.period_days",
          "cp.total_visits",
          "cp.base_price_kopeks",
          "cp.discounted_price_kopeks",
          "cp.service_scope",
          "cp.default_weekdays",
          "cp.allowed_time_slots",
          "cp.reschedule_cutoff_hours",
          "cp.max_reschedules",
          "cp.auto_accept_hours",
          "cp.is_featured",
          "cp.sort_order",
        ])
        .where("cp.is_active", "=", true);

      if (q.periodType)
        query = query.where("cp.period_type", "=", q.periodType);
      if (q.categoryId)
        query = query.where("cp.category_id", "=", q.categoryId);
      if (q.city) {
        query = query.where((eb) =>
          eb.or([
            eb("cp.city", "is", null),
            eb(eb.fn("lower", ["cp.city"]), "=", q.city!.toLowerCase()),
          ]),
        );
      }

      const rows = await query
        .orderBy("cp.sort_order", "asc")
        .orderBy("cp.is_featured", "desc")
        .orderBy("cp.created_at", "desc")
        .execute();

      const data = rows.map((r) => {
        const base = Number(r.base_price_kopeks);
        const disc = Number(r.discounted_price_kopeks);
        const savingsKopeks = Math.max(0, base - disc);
        return {
          ...r,
          base_price_kopeks: base,
          discounted_price_kopeks: disc,
          savings_kopeks: savingsKopeks,
          savings_percent:
            base > 0 ? Math.round((savingsKopeks / base) * 100) : 0,
          per_visit_kopeks: Math.round(disc / r.total_visits),
          payment_method: "CARD",
        };
      });

      return reply.status(200).send({ data });
    } catch (err) {
      req.log.error(err, "List Cleaning Packages Error");
      return sendErr(reply, err, "Не удалось загрузить пакеты уборки");
    }
  });

  // ==========================================================================
  // CUSTOMER ROUTES: CARD-ONLY CHECKOUT, ROSTERS, RESCHEDULE, APPROVE, CANCEL
  // ==========================================================================
  fastify.register(async (customerRoutes) => {
    customerRoutes.addHook("preHandler", verifyAuth);
    customerRoutes.addHook("preHandler", requireRole(["CUSTOMER"]));

    // POST /api/cleaning-packages/checkout (STRICTLY CARD-ONLY)
    customerRoutes.post(
      "/checkout",
      { preHandler: [requireCompletedOAuth] },
      async (req, reply) => {
        try {
          const customerId = String(req.userId!);
          const body = CheckoutPackageSchema.parse(req.body);
          const headerKey = req.headers["idempotency-key"];
          const idempotencyKey =
            (typeof headerKey === "string" && headerKey.trim().length >= 8
              ? headerKey.trim()
              : body.idempotencyKey) ??
            `cpkg_${customerId}_${body.packageId}_${Date.now()}`;

          const result = await initiateCleaningPackageCheckout({
            customerId,
            packageId: body.packageId,
            city: body.city,
            pickupAddress: body.pickupAddress,
            customerNotes: body.customerNotes,
            startDate: body.startDate,
            selectedWeekdays: body.selectedWeekdays,
            preferredTimeSlot: body.preferredTimeSlot,
            savedCardId: body.savedCardId,
            preferredWorkerId: body.preferredWorkerId,
            idempotencyKey,
          });

          return reply.status(200).send({ data: result });
        } catch (err) {
          req.log.error(err, "Cleaning Package Checkout Error");
          return sendErr(reply, err, "Не удалось оформить оплату пакета");
        }
      },
    );

    // GET /api/cleaning-packages/my-rosters
    customerRoutes.get("/my-rosters", async (req, reply) => {
      try {
        const customerId = String(req.userId!);
        const orders = await db
          .selectFrom("customer_cleaning_orders")
          .selectAll()
          .where("customer_id", "=", customerId)
          .orderBy("created_at", "desc")
          .limit(30)
          .execute();

        if (orders.length === 0) return reply.status(200).send({ data: [] });

        const visits = await db
          .selectFrom("cleaning_roster_visits as v")
          .leftJoin("users as w", "v.worker_id", "w.id")
          .select([
            "v.id",
            "v.cleaning_order_id",
            "v.visit_number",
            "v.scheduled_date",
            "v.time_slot",
            "v.scheduled_start_at",
            "v.service_checklist",
            "v.worker_id",
            "w.name as worker_name",
            "w.image as worker_image",
            "v.status",
            "v.gross_kopeks",
            "v.payout_status",
            "v.completion_photos",
            "v.completion_comment",
            "v.completed_at",
            "v.customer_accepted_at",
            "v.dispute_reason",
            "v.reschedule_count",
          ])
          .where(
            "v.cleaning_order_id",
            "in",
            orders.map((o) => o.id),
          )
          .orderBy("v.visit_number", "asc")
          .execute();

        const visitsByOrder = new Map<string, typeof visits>();
        for (const v of visits) {
          const list = visitsByOrder.get(v.cleaning_order_id) ?? [];
          list.push(v);
          visitsByOrder.set(v.cleaning_order_id, list);
        }

        return reply.status(200).send({
          data: orders.map((o) => ({
            ...o,
            visits: visitsByOrder.get(o.id) ?? [],
          })),
        });
      } catch (err) {
        req.log.error(err, "Fetch Customer Cleaning Rosters Error");
        return sendErr(reply, err, "Не удалось загрузить график уборок");
      }
    });

    // PATCH /api/cleaning-packages/visits/:visitId/reschedule
    customerRoutes.patch("/visits/:visitId/reschedule", async (req, reply) => {
      try {
        const customerId = String(req.userId!);
        const { visitId } = VisitIdParam.parse(req.params);
        const body = RescheduleVisitSchema.parse(req.body);

        const updated = await rescheduleRosterVisit({
          visitId,
          customerId,
          newDateIso: body.newDate,
          newTimeSlot: body.newTimeSlot,
        });

        return reply.status(200).send({
          message: "Дата уборки успешно перенесена",
          data: updated,
        });
      } catch (err) {
        req.log.error(err, "Reschedule Roster Visit Error");
        return sendErr(reply, err, "Не удалось перенести уборку");
      }
    });

    // POST /api/cleaning-packages/visits/:visitId/approve -> releases worker E2C payout
    customerRoutes.post("/visits/:visitId/approve", async (req, reply) => {
      try {
        const customerId = String(req.userId!);
        const { visitId } = VisitIdParam.parse(req.params);

        const row = await db
          .selectFrom("cleaning_roster_visits as v")
          .innerJoin(
            "customer_cleaning_orders as o",
            "v.cleaning_order_id",
            "o.id",
          )
          .select(["v.id", "v.status", "o.customer_id"])
          .where("v.id", "=", visitId)
          .executeTakeFirst();

        if (!row) return reply.status(404).send({ error: "Визит не найден" });
        if (row.customer_id !== customerId) {
          return reply.status(403).send({ error: "Нет доступа" });
        }
        if (row.status !== "AWAITING_APPROVAL") {
          return reply.status(400).send({
            error: "Подтвердить можно только визит с готовым фотоотчётом",
          });
        }

        const payout = await releaseRosterVisitEscrowPayout(visitId);
        return reply.status(200).send({
          message: "Уборка подтверждена, выплата мастеру отправлена",
          data: payout,
        });
      } catch (err) {
        req.log.error(err, "Approve Roster Visit Error");
        return sendErr(reply, err, "Не удалось подтвердить уборку");
      }
    });

    // POST /api/cleaning-packages/visits/:visitId/dispute
    customerRoutes.post("/visits/:visitId/dispute", async (req, reply) => {
      try {
        const customerId = String(req.userId!);
        const { visitId } = VisitIdParam.parse(req.params);
        const { reason } = DisputeVisitSchema.parse(req.body);

        const updated = await disputeRosterVisit({
          visitId,
          customerId,
          reason,
        });
        return reply.status(200).send({
          message: "Спор по визиту открыт. Выплата по этому визиту заморожена.",
          data: updated,
        });
      } catch (err) {
        req.log.error(err, "Dispute Roster Visit Error");
        return sendErr(reply, err, "Не удалось открыть спор");
      }
    });

    // POST /api/cleaning-packages/orders/:orderId/cancel -> pro-rata card refund
    customerRoutes.post("/orders/:orderId/cancel", async (req, reply) => {
      try {
        const customerId = String(req.userId!);
        const { orderId } = OrderIdParam.parse(req.params);
        const { reason } = CancelOrderSchema.parse(req.body ?? {});

        const result = await cancelCleaningPackageWithProRataRefund({
          cleaningOrderId: orderId,
          actorUserId: customerId,
          isAdmin: false,
          reason,
        });

        return reply.status(200).send({
          message: `Оставшиеся визиты отменены. Возврат на карту: ${result.refundedRub} ₽`,
          data: result,
        });
      } catch (err) {
        req.log.error(err, "Cancel Cleaning Package Error");
        return sendErr(reply, err, "Не удалось отменить пакет");
      }
    });
  });

  // ==========================================================================
  // WORKER ROUTES: ASSIGNED ROSTER & CHECKLIST COMPLETION
  // ==========================================================================
  fastify.register(async (workerRoutes) => {
    workerRoutes.addHook("preHandler", verifyAuth);
    workerRoutes.addHook("preHandler", requireRole(["WORKER"]));

    // GET /api/cleaning-packages/worker/roster
    workerRoutes.get("/worker/roster", async (req, reply) => {
      try {
        const workerId = String(req.userId!);
        const rows = await db
          .selectFrom("cleaning_roster_visits as v")
          .innerJoin(
            "customer_cleaning_orders as o",
            "v.cleaning_order_id",
            "o.id",
          )
          .innerJoin("users as c", "o.customer_id", "c.id")
          .select([
            "v.id",
            "v.cleaning_order_id",
            "v.visit_number",
            "v.scheduled_date",
            "v.time_slot",
            "v.scheduled_start_at",
            "v.service_checklist",
            "v.status",
            "v.worker_net_kopeks",
            "v.payout_status",
            "v.debt_offset_kopeks",
            "v.actual_payout_kopeks",
            "v.completion_photos",
            "v.completion_comment",
            "v.dispute_reason",
            "o.package_name",
            "o.total_visits",
            "o.city",
            "o.pickup_address",
            "o.customer_notes",
            "c.name as customer_name",
            "c.mobile as customer_mobile",
          ])
          .where("v.worker_id", "=", workerId)
          .orderBy("v.scheduled_start_at", "asc")
          .limit(50)
          .execute();

        return reply.status(200).send({ data: rows });
      } catch (err) {
        req.log.error(err, "Fetch Worker Roster Error");
        return sendErr(reply, err, "Не удалось загрузить график уборок");
      }
    });

    // POST /api/cleaning-packages/worker/visits/:visitId/start
    workerRoutes.post("/worker/visits/:visitId/start", async (req, reply) => {
      try {
        const workerId = String(req.userId!);
        const { visitId } = VisitIdParam.parse(req.params);
        const updated = await startRosterVisit({ visitId, workerId });
        return reply
          .status(200)
          .send({ message: "Уборка начата", data: updated });
      } catch (err) {
        req.log.error(err, "Start Roster Visit Error");
        return sendErr(reply, err, "Не удалось начать уборку");
      }
    });

    // POST /api/cleaning-packages/worker/visits/:visitId/complete
    workerRoutes.post(
      "/worker/visits/:visitId/complete",
      async (req, reply) => {
        try {
          const workerId = String(req.userId!);
          const { visitId } = VisitIdParam.parse(req.params);
          const body = WorkerCompleteVisitSchema.parse(req.body);

          const updated = await completeRosterVisitByWorker({
            visitId,
            workerId,
            completedTaskCodes: body.completedTaskCodes,
            completionPhotos: body.completionPhotos,
            completionComment: body.completionComment,
          });

          return reply.status(200).send({
            message:
              "Отчёт отправлен клиенту. Выплата поступит после подтверждения.",
            data: updated,
          });
        } catch (err) {
          req.log.error(err, "Complete Roster Visit Error");
          return sendErr(reply, err, "Не удалось завершить уборку");
        }
      },
    );
  });

  // ==========================================================================
  // ADMIN ROUTES: FULL PACKAGE PRICING CONTROL & LIVE ROSTER DISPATCH
  // ==========================================================================
  fastify.register(async (adminRoutes) => {
    adminRoutes.addHook("preHandler", verifyAuth);
    adminRoutes.addHook(
      "preHandler",
      requireRole(["ADMINISTRATOR", "SUPPORT"]),
    );

    // GET /api/cleaning-packages/admin/packages
    // Includes `version` and live order counts so Admin sees impact before editing
    adminRoutes.get("/admin/packages", async (req, reply) => {
      try {
        const rows = await db
          .selectFrom("cleaning_packages as cp")
          .innerJoin("categories as c", "cp.category_id", "c.id")
          .leftJoin("customer_cleaning_orders as o", "o.package_id", "cp.id")
          .select([
            "cp.id",
            "cp.category_id",
            "c.name as category_name",
            "cp.city",
            "cp.name",
            "cp.description",
            "cp.badge_text",
            "cp.period_type",
            "cp.period_days",
            "cp.total_visits",
            "cp.base_price_kopeks",
            "cp.discounted_price_kopeks",
            "cp.commission_bps",
            "cp.service_scope",
            "cp.default_weekdays",
            "cp.allowed_time_slots",
            "cp.reschedule_cutoff_hours",
            "cp.max_reschedules",
            "cp.auto_accept_hours",
            "cp.sla_unassigned_alert_hours",
            "cp.is_featured",
            "cp.is_active",
            "cp.sort_order",
            "cp.version",
            "cp.updated_at",
            sql<number>`COUNT(o.id) FILTER (WHERE o.status = 'ACTIVE')::int`.as(
              "active_orders_count",
            ),
            sql<number>`COUNT(o.id)::int`.as("total_orders_count"),
          ])
          .groupBy(["cp.id", "c.name"])
          .orderBy("cp.sort_order", "asc")
          .orderBy("cp.created_at", "desc")
          .execute();

        return reply.status(200).send({ data: rows });
      } catch (err) {
        req.log.error(err, "Admin List Cleaning Packages Error");
        return sendErr(reply, err, "Не удалось загрузить пакеты");
      }
    });

    // POST /api/cleaning-packages/admin/packages (Idempotent via Idempotency-Key header)
    adminRoutes.post(
      "/admin/packages",
      { preHandler: [requireRole(["ADMINISTRATOR"])] },
      async (req, reply) => {
        try {
          const adminId = String(req.userId!);
          const body = AdminUpsertPackageSchema.parse(req.body);
          const rawHeaderKey = req.headers["idempotency-key"];
          const idempotencyKey =
            typeof rawHeaderKey === "string" && rawHeaderKey.trim().length >= 8
              ? rawHeaderKey.trim().slice(0, 128)
              : null;

          if (idempotencyKey) {
            const existing = await db
              .selectFrom("cleaning_packages")
              .selectAll()
              .where("idempotency_key", "=", idempotencyKey)
              .executeTakeFirst();

            if (existing) {
              return reply
                .status(200)
                .send({ data: existing, idempotentReplay: true });
            }
          }

          const now = new Date();
          const created = await db
            .insertInto("cleaning_packages")
            .values({
              category_id: body.categoryId,
              city: body.city ?? null,
              name: body.name,
              description: body.description ?? null,
              badge_text: body.badgeText ?? null,
              period_type: body.periodType,
              period_days: body.periodDays,
              total_visits: body.totalVisits,
              base_price_kopeks: body.basePriceKopeks,
              discounted_price_kopeks: body.discountedPriceKopeks,
              commission_bps: body.commissionBps,
              service_scope: JSON.stringify(body.serviceScope),
              default_weekdays: body.defaultWeekdays,
              allowed_time_slots: body.allowedTimeSlots,
              reschedule_cutoff_hours: body.rescheduleCutoffHours,
              max_reschedules: body.maxReschedules,
              auto_accept_hours: body.autoAcceptHours,
              sla_unassigned_alert_hours: body.slaUnassignedAlertHours,
              is_featured: body.isFeatured,
              is_active: body.isActive,
              sort_order: body.sortOrder,
              version: 1,
              idempotency_key: idempotencyKey,
              created_by: adminId,
              updated_by: adminId,
              updated_at: now,
            })
            .returningAll()
            .executeTakeFirstOrThrow();

          await logAuditEvent("ADMIN_CLEANING_PACKAGE_CREATED", {
            packageId: created.id,
            adminId,
            version: created.version,
            before: null,
            after: created,
            timestamp: now.toISOString(),
          }).catch(() => {});

          return reply.status(201).send({ data: created });
        } catch (err) {
          req.log.error(err, "Admin Create Cleaning Package Error");
          return sendErr(reply, err, "Не удалось создать пакет уборки");
        }
      },
    );

    // PATCH /api/cleaning-packages/admin/packages/:packageId
    // Enforces optimistic locking (`expectedVersion`) & logs exact before/after diffs
    adminRoutes.patch(
      "/admin/packages/:packageId",
      { preHandler: [requireRole(["ADMINISTRATOR"])] },
      async (req, reply) => {
        try {
          const adminId = String(req.userId!);
          const { packageId } = PackageIdParam.parse(req.params);
          const body = AdminUpdatePackageSchema.parse(req.body);
          const now = new Date();

          const outcome = await db.transaction().execute(async (trx) => {
            const current = await trx
              .selectFrom("cleaning_packages")
              .selectAll()
              .where("id", "=", packageId)
              .forUpdate()
              .executeTakeFirst();

            if (!current) {
              return { kind: "NOT_FOUND" as const };
            }

            if (current.version !== body.expectedVersion) {
              return { kind: "VERSION_CONFLICT" as const, current };
            }

            const updated = await trx
              .updateTable("cleaning_packages")
              .set({
                category_id: body.categoryId,
                city: body.city ?? null,
                name: body.name,
                description: body.description ?? null,
                badge_text: body.badgeText ?? null,
                period_type: body.periodType,
                period_days: body.periodDays,
                total_visits: body.totalVisits,
                base_price_kopeks: body.basePriceKopeks,
                discounted_price_kopeks: body.discountedPriceKopeks,
                commission_bps: body.commissionBps,
                service_scope: JSON.stringify(body.serviceScope),
                default_weekdays: body.defaultWeekdays,
                allowed_time_slots: body.allowedTimeSlots,
                reschedule_cutoff_hours: body.rescheduleCutoffHours,
                max_reschedules: body.maxReschedules,
                auto_accept_hours: body.autoAcceptHours,
                sla_unassigned_alert_hours: body.slaUnassignedAlertHours,
                is_featured: body.isFeatured,
                is_active: body.isActive,
                sort_order: body.sortOrder,
                version: current.version + 1,
                updated_by: adminId,
                updated_at: now,
              })
              .where("id", "=", packageId)
              .returningAll()
              .executeTakeFirstOrThrow();

            return { kind: "UPDATED" as const, current, updated };
          });

          if (outcome.kind === "NOT_FOUND") {
            return reply.status(404).send({ error: "Пакет не найден" });
          }

          if (outcome.kind === "VERSION_CONFLICT") {
            return reply.status(409).send({
              error:
                "Пакет был изменён другим администратором. Обновите данные перед сохранением.",
              code: "VERSION_CONFLICT",
              currentVersion: outcome.current.version,
              data: outcome.current,
            });
          }

          const diff = computePackageAuditDiff(
            outcome.current as unknown as Record<string, unknown>,
            outcome.updated as unknown as Record<string, unknown>,
          );

          await logAuditEvent("ADMIN_CLEANING_PACKAGE_UPDATED", {
            packageId: outcome.updated.id,
            adminId,
            previousVersion: outcome.current.version,
            nextVersion: outcome.updated.version,
            changedFields: diff.changedFields,
            before: diff.before,
            after: diff.after,
            timestamp: now.toISOString(),
          }).catch(() => {});

          return reply.status(200).send({ data: outcome.updated });
        } catch (err) {
          req.log.error(err, "Admin Update Cleaning Package Error");
          return sendErr(reply, err, "Не удалось обновить пакет");
        }
      },
    );

    // PATCH /api/cleaning-packages/admin/packages/:packageId/toggle
    // Optimistic version check + before/after audit diff
    adminRoutes.patch(
      "/admin/packages/:packageId/toggle",
      { preHandler: [requireRole(["ADMINISTRATOR"])] },
      async (req, reply) => {
        try {
          const adminId = String(req.userId!);
          const { packageId } = PackageIdParam.parse(req.params);
          const body = AdminTogglePackageSchema.parse(req.body);
          const now = new Date();

          const outcome = await db.transaction().execute(async (trx) => {
            const current = await trx
              .selectFrom("cleaning_packages")
              .selectAll()
              .where("id", "=", packageId)
              .forUpdate()
              .executeTakeFirst();

            if (!current) return { kind: "NOT_FOUND" as const };

            if (
              body.expectedVersion !== undefined &&
              current.version !== body.expectedVersion
            ) {
              return { kind: "VERSION_CONFLICT" as const, current };
            }

            const updated = await trx
              .updateTable("cleaning_packages")
              .set({
                is_active: body.isActive,
                version: current.version + 1,
                updated_by: adminId,
                updated_at: now,
              })
              .where("id", "=", packageId)
              .returningAll()
              .executeTakeFirstOrThrow();

            return { kind: "UPDATED" as const, current, updated };
          });

          if (outcome.kind === "NOT_FOUND") {
            return reply.status(404).send({ error: "Пакет не найден" });
          }

          if (outcome.kind === "VERSION_CONFLICT") {
            return reply.status(409).send({
              error:
                "Статус пакета был изменён другим администратором. Список обновлён.",
              code: "VERSION_CONFLICT",
              currentVersion: outcome.current.version,
              data: outcome.current,
            });
          }

          await logAuditEvent("ADMIN_CLEANING_PACKAGE_TOGGLED", {
            packageId: outcome.updated.id,
            adminId,
            previousVersion: outcome.current.version,
            nextVersion: outcome.updated.version,
            before: { is_active: outcome.current.is_active },
            after: { is_active: outcome.updated.is_active },
            timestamp: now.toISOString(),
          }).catch(() => {});

          return reply.status(200).send({ data: outcome.updated });
        } catch (err) {
          req.log.error(err, "Admin Toggle Cleaning Package Error");
          return sendErr(reply, err, "Не удалось изменить статус пакета");
        }
      },
    );

    // POST /api/cleaning-packages/admin/packages
    adminRoutes.post(
      "/admin/packages",
      { preHandler: [requireRole(["ADMINISTRATOR"])] },
      async (req, reply) => {
        try {
          const adminId = String(req.userId!);
          const body = AdminUpsertPackageSchema.parse(req.body);
          const now = new Date();

          const created = await db
            .insertInto("cleaning_packages")
            .values({
              category_id: body.categoryId,
              city: body.city ?? null,
              name: body.name,
              description: body.description ?? null,
              badge_text: body.badgeText ?? null,
              period_type: body.periodType,
              period_days: body.periodDays,
              total_visits: body.totalVisits,
              base_price_kopeks: body.basePriceKopeks,
              discounted_price_kopeks: body.discountedPriceKopeks,
              commission_bps: body.commissionBps,
              service_scope: JSON.stringify(body.serviceScope),
              default_weekdays: body.defaultWeekdays,
              allowed_time_slots: body.allowedTimeSlots,
              reschedule_cutoff_hours: body.rescheduleCutoffHours,
              max_reschedules: body.maxReschedules,
              auto_accept_hours: body.autoAcceptHours,
              sla_unassigned_alert_hours: body.slaUnassignedAlertHours,
              is_featured: body.isFeatured,
              is_active: body.isActive,
              sort_order: body.sortOrder,
              created_by: adminId,
              updated_by: adminId,
              updated_at: now,
            })
            .returningAll()
            .executeTakeFirstOrThrow();

          await logAuditEvent("ADMIN_CLEANING_PACKAGE_CREATED", {
            packageId: created.id,
            adminId,
            name: created.name,
            periodType: created.period_type,
            totalVisits: created.total_visits,
            discountedPriceKopeks: Number(created.discounted_price_kopeks),
            commissionBps: created.commission_bps,
            timestamp: now.toISOString(),
          }).catch(() => {});

          return reply.status(201).send({ data: created });
        } catch (err) {
          req.log.error(err, "Admin Create Cleaning Package Error");
          return sendErr(reply, err, "Не удалось создать пакет уборки");
        }
      },
    );

    // PATCH /api/cleaning-packages/admin/packages/:packageId
    adminRoutes.patch(
      "/admin/packages/:packageId",
      { preHandler: [requireRole(["ADMINISTRATOR"])] },
      async (req, reply) => {
        try {
          const adminId = String(req.userId!);
          const { packageId } = PackageIdParam.parse(req.params);
          const body = AdminUpsertPackageSchema.parse(req.body);
          const now = new Date();

          const updated = await db
            .updateTable("cleaning_packages")
            .set({
              category_id: body.categoryId,
              city: body.city ?? null,
              name: body.name,
              description: body.description ?? null,
              badge_text: body.badgeText ?? null,
              period_type: body.periodType,
              period_days: body.periodDays,
              total_visits: body.totalVisits,
              base_price_kopeks: body.basePriceKopeks,
              discounted_price_kopeks: body.discountedPriceKopeks,
              commission_bps: body.commissionBps,
              service_scope: JSON.stringify(body.serviceScope),
              default_weekdays: body.defaultWeekdays,
              allowed_time_slots: body.allowedTimeSlots,
              reschedule_cutoff_hours: body.rescheduleCutoffHours,
              max_reschedules: body.maxReschedules,
              auto_accept_hours: body.autoAcceptHours,
              sla_unassigned_alert_hours: body.slaUnassignedAlertHours,
              is_featured: body.isFeatured,
              is_active: body.isActive,
              sort_order: body.sortOrder,
              updated_by: adminId,
              updated_at: now,
            })
            .where("id", "=", packageId)
            .returningAll()
            .executeTakeFirst();

          if (!updated) {
            return reply.status(404).send({ error: "Пакет не найден" });
          }

          return reply.status(200).send({ data: updated });
        } catch (err) {
          req.log.error(err, "Admin Update Cleaning Package Error");
          return sendErr(reply, err, "Не удалось обновить пакет");
        }
      },
    );

    // PATCH /api/cleaning-packages/admin/packages/:packageId/toggle
    adminRoutes.patch(
      "/admin/packages/:packageId/toggle",
      { preHandler: [requireRole(["ADMINISTRATOR"])] },
      async (req, reply) => {
        try {
          const adminId = String(req.userId!);
          const { packageId } = PackageIdParam.parse(req.params);
          const { isActive } = z
            .object({ isActive: z.boolean() })
            .parse(req.body);

          const updated = await db
            .updateTable("cleaning_packages")
            .set({
              is_active: isActive,
              updated_by: adminId,
              updated_at: new Date(),
            })
            .where("id", "=", packageId)
            .returningAll()
            .executeTakeFirst();

          if (!updated)
            return reply.status(404).send({ error: "Пакет не найден" });
          return reply.status(200).send({ data: updated });
        } catch (err) {
          return sendErr(reply, err, "Не удалось изменить статус пакета");
        }
      },
    );

    // GET /api/cleaning-packages/admin/rosters?onlyUnassigned=true
    adminRoutes.get("/admin/rosters", async (req, reply) => {
      try {
        const onlyUnassigned =
          (req.query as Record<string, string>)?.onlyUnassigned === "true";

        let visitsQuery = db
          .selectFrom("cleaning_roster_visits as v")
          .innerJoin(
            "customer_cleaning_orders as o",
            "v.cleaning_order_id",
            "o.id",
          )
          .innerJoin("users as c", "o.customer_id", "c.id")
          .leftJoin("users as w", "v.worker_id", "w.id")
          .select([
            "v.id",
            "v.cleaning_order_id",
            "v.visit_number",
            "v.scheduled_date",
            "v.time_slot",
            "v.scheduled_start_at",
            "v.service_checklist",
            "v.worker_id",
            "w.name as worker_name",
            "v.status",
            "v.payout_status",
            "v.gross_kopeks",
            "v.commission_kopeks",
            "v.worker_net_kopeks",
            "v.dispute_reason",
            "o.package_name",
            "o.period_type",
            "o.total_visits",
            "o.city",
            "o.pickup_address",
            "o.status as order_status",
            "c.name as customer_name",
            "c.mobile as customer_mobile",
          ])
          .where("o.status", "in", ["ACTIVE", "PARTIALLY_REFUNDED"]);

        if (onlyUnassigned) {
          visitsQuery = visitsQuery
            .where("v.worker_id", "is", null)
            .where("v.status", "=", "SCHEDULED");
        }

        const rows = await visitsQuery
          .orderBy("v.scheduled_start_at", "asc")
          .limit(200)
          .execute();

        return reply.status(200).send({ data: rows });
      } catch (err) {
        req.log.error(err, "Admin Fetch Rosters Error");
        return sendErr(reply, err, "Не удалось загрузить график уборок");
      }
    });

    // PATCH /api/cleaning-packages/admin/visits/:visitId/assign
    adminRoutes.patch("/admin/visits/:visitId/assign", async (req, reply) => {
      try {
        const adminId = String(req.userId!);
        const { visitId } = VisitIdParam.parse(req.params);
        const body = AssignWorkerSchema.parse(req.body);

        const result = await assignWorkerToRosterVisit({
          visitId,
          workerId: body.workerId,
          adminId,
          applyToRemainingVisits: body.applyToRemainingVisits,
        });

        return reply.status(200).send({
          message: `Мастер ${result.workerName} назначен (${result.assignedCount} визит.)`,
          data: result,
        });
      } catch (err) {
        req.log.error(err, "Admin Assign Worker Error");
        return sendErr(reply, err, "Не удалось назначить исполнителя");
      }
    });

    // POST /api/cleaning-packages/admin/visits/:visitId/release-payout
    adminRoutes.post(
      "/admin/visits/:visitId/release-payout",
      { preHandler: [requireRole(["ADMINISTRATOR"])] },
      async (req, reply) => {
        try {
          const { visitId } = VisitIdParam.parse(req.params);
          const result = await releaseRosterVisitEscrowPayout(visitId);
          return reply.status(200).send({
            message: "Выплата по визиту инициирована",
            data: result,
          });
        } catch (err) {
          return sendErr(reply, err, "Не удалось выполнить выплату");
        }
      },
    );

    // POST /api/cleaning-packages/admin/orders/:orderId/cancel
    adminRoutes.post(
      "/admin/orders/:orderId/cancel",
      { preHandler: [requireRole(["ADMINISTRATOR"])] },
      async (req, reply) => {
        try {
          const adminId = String(req.userId!);
          const { orderId } = OrderIdParam.parse(req.params);
          const { reason } = CancelOrderSchema.parse(req.body ?? {});

          const result = await cancelCleaningPackageWithProRataRefund({
            cleaningOrderId: orderId,
            actorUserId: adminId,
            isAdmin: true,
            reason,
          });

          return reply.status(200).send({
            message: `Пакет отменён администратором. Возврат: ${result.refundedRub} ₽`,
            data: result,
          });
        } catch (err) {
          return sendErr(reply, err, "Не удалось отменить пакет");
        }
      },
    );
  });
}
