import { randomUUID } from "crypto";
import { sql } from "kysely";
import { db } from "../db/index.js";
import type {
  RosterChecklistItem,
  RosterNotificationRecipientRole,
} from "../db/types.js";
import { notifyAdmins, notifyUser } from "./notification.js";
import { kopecksToRubString } from "./payment-orchestrator.js";

// ============================================================================
// INTERNAL HELPERS
// ============================================================================

/**
 * Safely converts a PostgreSQL DATE (`Date` or `YYYY-MM-DD` string)
 * into a canonical `YYYY-MM-DD` string without timezone drift.
 */
function toIsoDateString(val: Date | string): string {
  if (val instanceof Date) {
    const y = val.getFullYear();
    const m = String(val.getMonth() + 1).padStart(2, "0");
    const d = String(val.getDate()).padStart(2, "0");
    return `${y}-${m}-${d}`;
  }
  const trimmed = val.trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(trimmed)) {
    return trimmed.slice(0, 10);
  }
  const parsed = new Date(trimmed);
  if (Number.isNaN(parsed.getTime())) {
    return trimmed;
  }
  return parsed.toISOString().slice(0, 10);
}

/**
 * Formats a roster calendar date in Russian (e.g. "пн, 14.12") using noon UTC
 * so local server timezones never shift the day backward or forward.
 */
function formatDateRu(dateVal: Date | string): string {
  const iso = toIsoDateString(dateVal);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) {
    return iso;
  }
  const safeDate = new Date(`${iso}T12:00:00Z`);
  return safeDate.toLocaleDateString("ru-RU", {
    weekday: "short",
    day: "2-digit",
    month: "2-digit",
    timeZone: "UTC",
  });
}

function summarizeChecklist(raw: unknown): string {
  let parsed: unknown = raw;
  if (typeof raw === "string" && raw.trim()) {
    try {
      parsed = JSON.parse(raw);
    } catch {
      return "Комплексная уборка";
    }
  }

  if (!Array.isArray(parsed)) {
    return "Комплексная уборка";
  }

  const labels = (parsed as Partial<RosterChecklistItem>[])
    .map((item) => (typeof item?.label === "string" ? item.label.trim() : ""))
    .filter((label) => label.length > 0);

  return labels.length > 0 ? labels.join(", ") : "Комплексная уборка";
}

function truncateText(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  return `${text.slice(0, Math.max(0, maxLen - 1)).trimEnd()}…`;
}

/**
 * Atomically claims a notification slot in `roster_notification_logs`.
 * Returns `true` only on the first insert for `dedupeKey`, preventing duplicate
 * push/admin alerts across retries or concurrent replicas.
 */
async function claimNotificationSlot(params: {
  cleaningOrderId: string;
  visitId?: string | null;
  recipientRole: RosterNotificationRecipientRole;
  recipientUserId?: string | null;
  eventType: string;
  dedupeKey: string;
}): Promise<boolean> {
  try {
    const inserted = await db
      .insertInto("roster_notification_logs")
      .values({
        cleaning_order_id: params.cleaningOrderId,
        visit_id: params.visitId ?? null,
        recipient_role: params.recipientRole,
        recipient_user_id: params.recipientUserId ?? null,
        event_type: params.eventType,
        dedupe_key: params.dedupeKey,
      })
      .onConflict((oc) => oc.column("dedupe_key").doNothing())
      .returning("id")
      .executeTakeFirst();

    return Boolean(inserted);
  } catch (err: unknown) {
    console.error(
      `Failed to claim roster notification slot (${params.dedupeKey}):`,
      err,
    );
    return false;
  }
}

// ============================================================================
// 1. ROSTER CREATED (IMMEDIATELY AFTER UPFRONT CARD PAYMENT CONFIRMATION)
// ============================================================================
export async function sendRosterCreatedNotifications(params: {
  order: {
    id: string;
    customer_id: string;
    package_name: string;
    city: string;
    pickup_address: string;
    paid_amount_kopeks: string | number;
    total_visits: number;
  };
  visits: Array<{
    id: string;
    visit_number: number;
    scheduled_date: Date | string;
    time_slot: string;
    service_checklist: unknown;
    worker_id: string | null;
  }>;
}): Promise<void> {
  const orderedVisits = [...params.visits].sort(
    (a, b) => a.visit_number - b.visit_number,
  );

  // Keep push body readable for monthly packages (preview first 6 visits + remaining count)
  const previewLimit = 6;
  const previewLines = orderedVisits
    .slice(0, previewLimit)
    .map(
      (v) =>
        `#${v.visit_number}: ${formatDateRu(v.scheduled_date)} (${v.time_slot}) — ${summarizeChecklist(v.service_checklist)}`,
    );

  if (orderedVisits.length > previewLimit) {
    previewLines.push(
      `…и ещё ${orderedVisits.length - previewLimit} визит(ов) в графике`,
    );
  }

  const rosterSummary = previewLines.join("\n");
  const paidRub = kopecksToRubString(Number(params.order.paid_amount_kopeks));
  const unassignedCount = orderedVisits.filter((v) => !v.worker_id).length;

  const customerKey = `roster_created:customer:${params.order.id}`;
  const adminKey = `roster_created:admin:${params.order.id}`;

  const [customerClaim, adminClaim] = await Promise.all([
    claimNotificationSlot({
      cleaningOrderId: params.order.id,
      recipientRole: "CUSTOMER",
      recipientUserId: params.order.customer_id,
      eventType: "ROSTER_CREATED",
      dedupeKey: customerKey,
    }),
    claimNotificationSlot({
      cleaningOrderId: params.order.id,
      recipientRole: "ADMIN",
      eventType: "ROSTER_CREATED",
      dedupeKey: adminKey,
    }),
  ]);

  await Promise.allSettled([
    customerClaim
      ? notifyUser({
          userId: params.order.customer_id,
          appContext: "CUSTOMER",
          title: `График уборок готов (${params.order.total_visits} визитов)`,
          body: truncateText(
            `Оплата ${paidRub} ₽ получена! Пакет «${params.order.package_name}»:\n${rosterSummary}`,
            900,
          ),
          type: "JOB",
          dedupeKey: customerKey,
          data: {
            cleaningOrderId: params.order.id,
            type: "CLEANING_ROSTER",
            url: `/cleaning-rosters/${params.order.id}`,
          },
        })
      : Promise.resolve(),

    adminClaim
      ? notifyAdmins({
          title: `Новый график уборок (${params.order.city}) — ${paidRub} ₽`,
          body: truncateText(
            `Пакет «${params.order.package_name}» (${params.order.pickup_address}). Без мастера: ${unassignedCount}/${params.order.total_visits}.\n${rosterSummary}`,
            900,
          ),
          type: unassignedCount > 0 ? "ALERT" : "INFO",
          data: {
            cleaningOrderId: params.order.id,
            type: "ADMIN_CLEANING_ROSTER",
            unassignedCount,
            url: `/admin/cleaning-rosters/${params.order.id}`,
          },
        })
      : Promise.resolve(),
  ]);
}

// ============================================================================
// 2. WORKER ASSIGNED OR SUBSTITUTED BY ADMIN
// ============================================================================
export async function sendWorkerAssignedNotifications(params: {
  orderId: string;
  visitId?: string | null;
  customerId: string;
  workerId: string;
  workerName: string;
  visitNumber: number;
  scheduledDate: Date | string;
  timeSlot: string;
  address: string;
  checklist: unknown;
}): Promise<void> {
  const dateStr = formatDateRu(params.scheduledDate);
  const scopeStr = summarizeChecklist(params.checklist);
  const eventTag = randomUUID().slice(0, 8);

  await Promise.allSettled([
    claimNotificationSlot({
      cleaningOrderId: params.orderId,
      visitId: params.visitId ?? null,
      recipientRole: "CUSTOMER",
      recipientUserId: params.customerId,
      eventType: "WORKER_ASSIGNED",
      dedupeKey: `worker_assigned:cust:${params.orderId}:v${params.visitNumber}:${params.workerId}:${eventTag}`,
    }),
    claimNotificationSlot({
      cleaningOrderId: params.orderId,
      visitId: params.visitId ?? null,
      recipientRole: "WORKER",
      recipientUserId: params.workerId,
      eventType: "WORKER_ASSIGNED",
      dedupeKey: `worker_assigned:worker:${params.orderId}:v${params.visitNumber}:${params.workerId}:${eventTag}`,
    }),
    notifyUser({
      userId: params.customerId,
      appContext: "CUSTOMER",
      title: `Назначен мастер на уборку #${params.visitNumber}`,
      body: `${params.workerName} приедет ${dateStr} (${params.timeSlot}). Включено: ${scopeStr}.`,
      type: "JOB",
      data: {
        cleaningOrderId: params.orderId,
        type: "CLEANING_ROSTER",
        url: `/cleaning-rosters/${params.orderId}`,
      },
    }),
    notifyUser({
      userId: params.workerId,
      appContext: "WORKER",
      title: `Новая уборка по графику #${params.visitNumber}`,
      body: `${dateStr} (${params.timeSlot}), ${params.address}. Задачи: ${scopeStr}.`,
      type: "JOB",
      data: {
        cleaningOrderId: params.orderId,
        type: "WORKER_CLEANING_ROSTER",
        url: `/worker/roster`,
      },
    }),
  ]);
}

// ============================================================================
// 3. VISIT RESCHEDULED BY CUSTOMER
// ============================================================================
export async function sendVisitRescheduledNotifications(params: {
  orderId: string;
  visitId?: string | null;
  customerId: string;
  workerId: string | null;
  visitNumber: number;
  oldDate: Date | string;
  newDate: Date | string;
  newTimeSlot: string;
}): Promise<void> {
  const msg = `Уборка #${params.visitNumber} перенесена с ${formatDateRu(params.oldDate)} на ${formatDateRu(params.newDate)} (${params.newTimeSlot}).`;
  const eventTag = randomUUID().slice(0, 8);

  const tasks: Promise<unknown>[] = [
    claimNotificationSlot({
      cleaningOrderId: params.orderId,
      visitId: params.visitId ?? null,
      recipientRole: "CUSTOMER",
      recipientUserId: params.customerId,
      eventType: "VISIT_RESCHEDULED",
      dedupeKey: `reschedule:cust:${params.orderId}:v${params.visitNumber}:${eventTag}`,
    }),
    claimNotificationSlot({
      cleaningOrderId: params.orderId,
      visitId: params.visitId ?? null,
      recipientRole: "ADMIN",
      eventType: "VISIT_RESCHEDULED",
      dedupeKey: `reschedule:admin:${params.orderId}:v${params.visitNumber}:${eventTag}`,
    }),
    notifyUser({
      userId: params.customerId,
      appContext: "CUSTOMER",
      title: "График уборок обновлён",
      body: msg,
      type: "INFO",
      data: {
        cleaningOrderId: params.orderId,
        type: "CLEANING_ROSTER",
        url: `/cleaning-rosters/${params.orderId}`,
      },
    }),
    notifyAdmins({
      title: "Клиент перенёс визит по графику",
      body: `${msg} (Пакет #${params.orderId.slice(0, 8)})`,
      type: "INFO",
      data: {
        cleaningOrderId: params.orderId,
        type: "ADMIN_CLEANING_ROSTER",
        url: `/admin/cleaning-rosters/${params.orderId}`,
      },
    }),
  ];

  if (params.workerId) {
    tasks.push(
      claimNotificationSlot({
        cleaningOrderId: params.orderId,
        visitId: params.visitId ?? null,
        recipientRole: "WORKER",
        recipientUserId: params.workerId,
        eventType: "VISIT_RESCHEDULED",
        dedupeKey: `reschedule:worker:${params.orderId}:v${params.visitNumber}:${params.workerId}:${eventTag}`,
      }),
      notifyUser({
        userId: params.workerId,
        appContext: "WORKER",
        title: "Перенос времени уборки",
        body: msg,
        type: "WARNING",
        data: {
          cleaningOrderId: params.orderId,
          type: "WORKER_CLEANING_ROSTER",
          url: `/worker/roster`,
        },
      }),
    );
  }

  await Promise.allSettled(tasks);
}

// ============================================================================
// 4. MID-PACKAGE CANCELLATION & PRO-RATA REFUND
// ============================================================================
export async function sendPackageCancelledNotifications(params: {
  order: { id: string; customer_id: string; package_name: string };
  cancelledVisits: Array<{ visit_number: number; worker_id: string | null }>;
  refundKopeks: number;
  reason?: string;
}): Promise<void> {
  const refundRub = kopecksToRubString(params.refundKopeks);
  const affectedWorkers = Array.from(
    new Set(
      params.cancelledVisits
        .map((v) => v.worker_id)
        .filter((id): id is string => Boolean(id)),
    ),
  );

  const [customerClaim, adminClaim] = await Promise.all([
    claimNotificationSlot({
      cleaningOrderId: params.order.id,
      recipientRole: "CUSTOMER",
      recipientUserId: params.order.customer_id,
      eventType: "PACKAGE_CANCELLED",
      dedupeKey: `pkg_cancel:cust:${params.order.id}`,
    }),
    claimNotificationSlot({
      cleaningOrderId: params.order.id,
      recipientRole: "ADMIN",
      eventType: "PACKAGE_CANCELLED",
      dedupeKey: `pkg_cancel:admin:${params.order.id}`,
    }),
  ]);

  const tasks: Promise<unknown>[] = [];

  if (customerClaim) {
    tasks.push(
      notifyUser({
        userId: params.order.customer_id,
        appContext: "CUSTOMER",
        title: "Пакет уборок отменён",
        body:
          params.refundKopeks > 0
            ? `Отменено неиспользованных визитов: ${params.cancelledVisits.length}. Возврат ${refundRub} ₽ отправлен на вашу карту.`
            : `Пакет «${params.order.package_name}» отменён.`,
        type: "INFO",
        dedupeKey: `pkg_cancel:cust:${params.order.id}`,
        data: {
          cleaningOrderId: params.order.id,
          type: "CLEANING_ROSTER",
          url: `/cleaning-rosters/${params.order.id}`,
        },
      }),
    );
  }

  if (adminClaim) {
    tasks.push(
      notifyAdmins({
        title: "Отмена пакета уборок",
        body: `Пакет #${params.order.id.slice(0, 8)} отменён (${params.cancelledVisits.length} визитов, возврат ${refundRub} ₽).${params.reason ? ` Причина: ${params.reason}` : ""}`,
        type: "WARNING",
        data: {
          cleaningOrderId: params.order.id,
          type: "ADMIN_CLEANING_ROSTER",
          url: `/admin/cleaning-rosters/${params.order.id}`,
        },
      }),
    );
  }

  for (const workerId of affectedWorkers) {
    const workerKey = `pkg_cancel:worker:${params.order.id}:${workerId}`;
    const workerClaim = await claimNotificationSlot({
      cleaningOrderId: params.order.id,
      recipientRole: "WORKER",
      recipientUserId: workerId,
      eventType: "PACKAGE_CANCELLED",
      dedupeKey: workerKey,
    });

    if (workerClaim) {
      tasks.push(
        notifyUser({
          userId: workerId,
          appContext: "WORKER",
          title: "Предстоящие уборки отменены",
          body: `Отменены оставшиеся визиты по пакету «${params.order.package_name}».`,
          type: "WARNING",
          dedupeKey: workerKey,
          data: {
            cleaningOrderId: params.order.id,
            type: "WORKER_CLEANING_ROSTER",
          },
        }),
      );
    }
  }

  await Promise.allSettled(tasks);
}

// ============================================================================
// 5. SCHEDULED CRON WORKER (RUN EVERY 15 MINUTES)
//    - Admin SLA alert when a visit is unassigned within `sla_unassigned_alert_hours`
//    - 24h reminder to Customer & assigned Worker
//    - 2h final arrival reminder to Customer & assigned Worker
// ============================================================================
export async function runCleaningRosterReminderAndSlaCron(): Promise<{
  checked: number;
  notified: number;
}> {
  const upcomingVisits = await db
    .selectFrom("cleaning_roster_visits as v")
    .innerJoin("customer_cleaning_orders as o", "v.cleaning_order_id", "o.id")
    .innerJoin("cleaning_packages as p", "o.package_id", "p.id")
    .leftJoin("users as w", "v.worker_id", "w.id")
    .select([
      "v.id as visit_id",
      "v.cleaning_order_id",
      "v.visit_number",
      "v.scheduled_date",
      "v.time_slot",
      "v.scheduled_start_at",
      "v.service_checklist",
      "v.worker_id",
      "o.customer_id",
      "o.city",
      "o.pickup_address",
      "o.package_name",
      "p.sla_unassigned_alert_hours",
      "w.name as worker_name",
    ])
    .where("o.status", "=", "ACTIVE")
    .where("v.status", "in", ["SCHEDULED", "ASSIGNED"])
    .where(sql<boolean>`v.scheduled_start_at > NOW()`)
    .where(
      sql<boolean>`v.scheduled_start_at <= NOW() + (GREATEST(24, p.sla_unassigned_alert_hours) || ' hours')::interval`,
    )
    .orderBy("v.scheduled_start_at", "asc")
    .execute();

  const nowMs = Date.now();
  let notified = 0;

  for (const row of upcomingVisits) {
    const startMs = new Date(row.scheduled_start_at).getTime();
    const hoursUntil = (startMs - nowMs) / 3_600_000;
    const dateIso = toIsoDateString(row.scheduled_date);
    const dateStr = formatDateRu(dateIso);
    const scopeStr = summarizeChecklist(row.service_checklist);
    const slaHours = Math.max(2, Number(row.sla_unassigned_alert_hours || 24));

    const batchTasks: Promise<unknown>[] = [];

    // A. Admin SLA Escalation when NO worker is assigned within configured SLA window
    if (!row.worker_id && hoursUntil <= slaHours + 0.25) {
      const adminSlaKey = `sla_${slaHours}h:admin:${row.visit_id}:${dateIso}`;
      const claimed = await claimNotificationSlot({
        cleaningOrderId: row.cleaning_order_id,
        visitId: row.visit_id,
        recipientRole: "ADMIN",
        eventType: "SLA_UNASSIGNED",
        dedupeKey: adminSlaKey,
      });

      if (claimed) {
        notified++;
        batchTasks.push(
          notifyAdmins({
            title: `SLA: Уборка #${row.visit_number} без мастера (<${slaHours}ч)!`,
            body: `${row.city}, ${row.pickup_address} — ${dateStr} (${row.time_slot}). Пакет «${row.package_name}». Срочно назначьте исполнителя!`,
            type: "ALERT",
            data: {
              cleaningOrderId: row.cleaning_order_id,
              visitId: row.visit_id,
              type: "ADMIN_CLEANING_ROSTER",
              url: `/admin/cleaning-rosters/${row.cleaning_order_id}`,
            },
          }),
        );
      }
    }

    // B. 24-Hour Reminders (Customer + Assigned Worker)
    if (hoursUntil <= 24.25) {
      const cust24Key = `rem24:cust:${row.visit_id}:${dateIso}`;
      const cust24Claimed = await claimNotificationSlot({
        cleaningOrderId: row.cleaning_order_id,
        visitId: row.visit_id,
        recipientRole: "CUSTOMER",
        recipientUserId: row.customer_id,
        eventType: "REMINDER_24H",
        dedupeKey: cust24Key,
      });

      if (cust24Claimed) {
        notified++;
        batchTasks.push(
          notifyUser({
            userId: row.customer_id,
            appContext: "CUSTOMER",
            title: `Напоминание: уборка #${row.visit_number} скоро`,
            body: `${dateStr} (${row.time_slot}) • ${scopeStr}.${row.worker_name ? ` Мастер: ${row.worker_name}.` : ""}`,
            type: "INFO",
            dedupeKey: cust24Key,
            data: {
              cleaningOrderId: row.cleaning_order_id,
              visitId: row.visit_id,
              type: "CLEANING_ROSTER",
              url: `/cleaning-rosters/${row.cleaning_order_id}`,
            },
          }),
        );
      }

      if (row.worker_id) {
        const worker24Key = `rem24:worker:${row.visit_id}:${row.worker_id}:${dateIso}`;
        const worker24Claimed = await claimNotificationSlot({
          cleaningOrderId: row.cleaning_order_id,
          visitId: row.visit_id,
          recipientRole: "WORKER",
          recipientUserId: row.worker_id,
          eventType: "REMINDER_24H",
          dedupeKey: worker24Key,
        });

        if (worker24Claimed) {
          notified++;
          batchTasks.push(
            notifyUser({
              userId: row.worker_id,
              appContext: "WORKER",
              title: `Напоминание: уборка #${row.visit_number} завтра`,
              body: `${dateStr} (${row.time_slot}), ${row.pickup_address}. Чек-лист: ${scopeStr}.`,
              type: "INFO",
              dedupeKey: worker24Key,
              data: {
                cleaningOrderId: row.cleaning_order_id,
                visitId: row.visit_id,
                type: "WORKER_CLEANING_ROSTER",
                url: `/worker/roster`,
              },
            }),
          );
        }
      }
    }

    // C. 2-Hour Final Arrival Reminders (Customer + Assigned Worker)
    if (hoursUntil <= 2.25) {
      const cust2Key = `rem2:cust:${row.visit_id}:${dateIso}`;
      const cust2Claimed = await claimNotificationSlot({
        cleaningOrderId: row.cleaning_order_id,
        visitId: row.visit_id,
        recipientRole: "CUSTOMER",
        recipientUserId: row.customer_id,
        eventType: "REMINDER_2H",
        dedupeKey: cust2Key,
      });

      if (cust2Claimed) {
        notified++;
        batchTasks.push(
          notifyUser({
            userId: row.customer_id,
            appContext: "CUSTOMER",
            title: `Уборка #${row.visit_number} через 2 часа`,
            body: `Слот ${row.time_slot}. ${row.worker_name ? `К вам едет мастер ${row.worker_name}.` : "Мы подтверждаем выезд мастера."}`,
            type: "INFO",
            dedupeKey: cust2Key,
            data: {
              cleaningOrderId: row.cleaning_order_id,
              visitId: row.visit_id,
              type: "CLEANING_ROSTER",
              url: `/cleaning-rosters/${row.cleaning_order_id}`,
            },
          }),
        );
      }

      if (row.worker_id) {
        const worker2Key = `rem2:worker:${row.visit_id}:${row.worker_id}:${dateIso}`;
        const worker2Claimed = await claimNotificationSlot({
          cleaningOrderId: row.cleaning_order_id,
          visitId: row.visit_id,
          recipientRole: "WORKER",
          recipientUserId: row.worker_id,
          eventType: "REMINDER_2H",
          dedupeKey: worker2Key,
        });

        if (worker2Claimed) {
          notified++;
          batchTasks.push(
            notifyUser({
              userId: row.worker_id,
              appContext: "WORKER",
              title: `Уборка #${row.visit_number} через 2 часа`,
              body: `Адрес: ${row.pickup_address} (${row.time_slot}). Чек-лист: ${scopeStr}.`,
              type: "INFO",
              dedupeKey: worker2Key,
              data: {
                cleaningOrderId: row.cleaning_order_id,
                visitId: row.visit_id,
                type: "WORKER_CLEANING_ROSTER",
                url: `/worker/roster`,
              },
            }),
          );
        }
      }
    }

    if (batchTasks.length > 0) {
      await Promise.allSettled(batchTasks);
    }
  }

  return { checked: upcomingVisits.length, notified };
}
