import { randomUUID } from "crypto";
import { sql } from "kysely";
import { db } from "../db/index.js";
import type { CleaningScopeItem, RosterChecklistItem } from "../db/types.js";
import { logAuditEvent } from "./audit.js";
import { cashSettingsService } from "./cash-settings.service.js";
import { notifyAdmins, notifyUser } from "./notification.js";
import {
  PaymentServiceError,
  buildCompactOrderId,
  ensureTinkoffCustomer,
  kopecksToRubString,
} from "./payment-orchestrator.js";
import {
  sendPackageCancelledNotifications,
  sendRosterCreatedNotifications,
  sendVisitRescheduledNotifications,
  sendWorkerAssignedNotifications,
} from "./roster-notification.service.js";
import { TINKOFF_CONFIG, callAcquiringApi, callE2CApi } from "./tinkoff.js";
import { workerWalletService } from "./worker-wallet.service.js";

export type PackageServiceScopeItem = CleaningScopeItem;

export interface VisitFinancialAllocation {
  visitNumber: number;
  grossKopeks: number;
  commissionKopeks: number;
  workerNetKopeks: number;
}

interface TinkoffAcquiringInitResponse {
  Success: boolean;
  PaymentId: string | number;
  PaymentURL?: string;
  SpAccumulationId?: string | number;
}

interface TinkoffAcquiringChargeResponse {
  Success: boolean;
  Status?: string;
}

interface TinkoffE2CInitResponse {
  Success: boolean;
  PaymentId: string | number;
}

const DEFAULT_TAXATION = process.env.TINKOFF_TAXATION?.trim() || "usn_income";
const DEFAULT_VAT = process.env.TINKOFF_VAT?.trim() || "none";

// ============================================================================
// INTERNAL HELPERS
// ============================================================================

function getErrorMessage(err: unknown, fallback: string): string {
  if (err instanceof Error && err.message) return err.message;
  return fallback;
}

/**
 * Safely converts a PostgreSQL DATE column (`Date` or `YYYY-MM-DD` string)
 * into a canonical `YYYY-MM-DD` string without timezone shift bugs.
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
    throw new PaymentServiceError(400, `Некорректная дата: ${val}`);
  }
  return parsed.toISOString().slice(0, 10);
}

function parseJsonArray<T>(raw: unknown): T[] {
  if (Array.isArray(raw)) {
    return raw as T[];
  }
  if (typeof raw === "string" && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) return parsed as T[];
    } catch {
      // Fall through to empty array on malformed JSON
    }
  }
  return [];
}

function normalizeWeekdays(raw: number[]): number[] {
  const unique = Array.from(
    new Set(raw.filter((d) => Number.isInteger(d) && d >= 1 && d <= 7)),
  );
  unique.sort((a, b) => a - b);
  return unique;
}

function buildVisitChecklist(
  scope: CleaningScopeItem[],
  visitNumber: number,
): RosterChecklistItem[] {
  return scope
    .filter(
      (item) =>
        !item.visitNumbers ||
        item.visitNumbers.length === 0 ||
        item.visitNumbers.includes(visitNumber),
    )
    .map((item) => ({
      code: item.code,
      label: item.label,
      completed: false,
    }));
}

function parseMskSlotStart(dateIso: string, timeSlot: string): Date {
  const match = /^(\d{1,2}):(\d{2})/.exec(timeSlot.trim());
  const hh = match ? Number(match[1]) : 10;
  const mm = match ? Number(match[2]) : 0;

  if (hh < 0 || hh > 23 || mm < 0 || mm > 59) {
    throw new PaymentServiceError(400, "Некорректный временной слот");
  }

  const dt = new Date(
    `${dateIso}T${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}:00+03:00`,
  );
  if (Number.isNaN(dt.getTime())) {
    throw new PaymentServiceError(400, "Некорректная дата или время визита");
  }
  return dt;
}

/**
 * Splits a discounted package total across N visits with zero kopek rounding drift.
 * Invariants:
 *   sum(commissionKopeks) === totalCommissionKopeks
 *   sum(workerNetKopeks)  === totalPaidKopeks - totalCommissionKopeks
 *   sum(grossKopeks)      === totalPaidKopeks
 */
export function allocatePackageFinancials(
  totalPaidKopeks: number,
  totalVisits: number,
  commissionBps: number,
): {
  totalCommissionKopeks: number;
  totalWorkerPoolKopeks: number;
  visits: VisitFinancialAllocation[];
} {
  if (
    !Number.isSafeInteger(totalPaidKopeks) ||
    totalPaidKopeks <= 0 ||
    !Number.isInteger(totalVisits) ||
    totalVisits < 1
  ) {
    throw new PaymentServiceError(400, "Invalid package financial parameters");
  }

  const safeBps = Math.min(5000, Math.max(0, Math.round(commissionBps)));
  const totalCommissionKopeks = Math.round(
    (totalPaidKopeks * safeBps) / 10_000,
  );
  const totalWorkerPoolKopeks = totalPaidKopeks - totalCommissionKopeks;

  if (totalWorkerPoolKopeks < totalVisits) {
    throw new PaymentServiceError(
      400,
      "Сумма выплаты мастерам слишком мала для указанного количества визитов",
    );
  }

  const baseCommission = Math.floor(totalCommissionKopeks / totalVisits);
  const baseWorkerNet = Math.floor(totalWorkerPoolKopeks / totalVisits);

  const visits: VisitFinancialAllocation[] = [];
  let accComm = 0;
  let accNet = 0;

  for (let i = 1; i <= totalVisits; i++) {
    const isLast = i === totalVisits;
    const commissionKopeks = isLast
      ? totalCommissionKopeks - accComm
      : baseCommission;
    const workerNetKopeks = isLast
      ? totalWorkerPoolKopeks - accNet
      : baseWorkerNet;

    accComm += commissionKopeks;
    accNet += workerNetKopeks;

    visits.push({
      visitNumber: i,
      grossKopeks: commissionKopeks + workerNetKopeks,
      commissionKopeks,
      workerNetKopeks,
    });
  }

  return { totalCommissionKopeks, totalWorkerPoolKopeks, visits };
}

/**
 * Generates exact scheduled dates for all N visits starting from `startDateIso`
 * matching the customer's chosen ISO weekdays (1=Mon .. 7=Sun).
 */
export function generateRosterDates(params: {
  startDateIso: string;
  totalVisits: number;
  selectedWeekdays: number[];
  timeSlot: string;
}): Array<{ visitNumber: number; dateIso: string; startAt: Date }> {
  const validWeekdays = new Set(normalizeWeekdays(params.selectedWeekdays));
  if (validWeekdays.size === 0) {
    throw new PaymentServiceError(400, "Выберите хотя бы один день недели");
  }

  const startDate = new Date(`${params.startDateIso}T00:00:00Z`);
  if (Number.isNaN(startDate.getTime())) {
    throw new PaymentServiceError(400, "Некорректная дата начала графика");
  }

  const results: Array<{
    visitNumber: number;
    dateIso: string;
    startAt: Date;
  }> = [];
  const cursor = new Date(
    Date.UTC(
      startDate.getUTCFullYear(),
      startDate.getUTCMonth(),
      startDate.getUTCDate(),
    ),
  );

  for (
    let step = 0;
    step < 180 && results.length < params.totalVisits;
    step++
  ) {
    const jsDay = cursor.getUTCDay(); // 0=Sun..6=Sat
    const isoDay = jsDay === 0 ? 7 : jsDay;

    if (validWeekdays.has(isoDay)) {
      const dateIso = cursor.toISOString().slice(0, 10);
      results.push({
        visitNumber: results.length + 1,
        dateIso,
        startAt: parseMskSlotStart(dateIso, params.timeSlot),
      });
    }
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }

  if (results.length < params.totalVisits) {
    throw new PaymentServiceError(400, "Не удалось сформировать график уборок");
  }

  return results;
}

// ============================================================================
// 1. INITIATE FULL UPFRONT CARD-ONLY PACKAGE CHECKOUT (T-BANK SAFE DEAL)
// ============================================================================
export async function initiateCleaningPackageCheckout(params: {
  customerId: string;
  packageId: string;
  city: string;
  pickupAddress: string;
  customerNotes?: string;
  startDate: string; // YYYY-MM-DD
  selectedWeekdays: number[];
  preferredTimeSlot: string;
  savedCardId?: string;
  preferredWorkerId?: string;
  idempotencyKey: string;
}) {
  const cleanIdempotencyKey = params.idempotencyKey.trim();

  // Idempotent replay protection
  const existing = await db
    .selectFrom("customer_cleaning_orders")
    .selectAll()
    .where("idempotency_key", "=", cleanIdempotencyKey)
    .where("customer_id", "=", params.customerId)
    .executeTakeFirst();

  if (existing) {
    return {
      cleaningOrderId: existing.id,
      status: existing.status,
      requiresBrowserRedirect:
        existing.status === "PENDING_PAYMENT" && Boolean(existing.payment_url),
      paymentUrl: existing.payment_url,
      paymentId: existing.tbank_payment_id,
      dealId: existing.tbank_deal_id,
    };
  }

  const [pkg, customer] = await Promise.all([
    db
      .selectFrom("cleaning_packages")
      .selectAll()
      .where("id", "=", params.packageId)
      .where("is_active", "=", true)
      .executeTakeFirst(),
    db
      .selectFrom("users")
      .select(["id", "email", "mobile"])
      .where("id", "=", params.customerId)
      .where("deleted_at", "is", null)
      .executeTakeFirst(),
  ]);

  if (!pkg) {
    throw new PaymentServiceError(404, "Выбранный пакет уборки недоступен");
  }
  if (!customer) {
    throw new PaymentServiceError(404, "Пользователь не найден");
  }
  if (
    pkg.city &&
    pkg.city.trim().toLowerCase() !== params.city.trim().toLowerCase()
  ) {
    throw new PaymentServiceError(
      400,
      `Пакет доступен только для города ${pkg.city}`,
    );
  }
  if (!pkg.allowed_time_slots.includes(params.preferredTimeSlot)) {
    throw new PaymentServiceError(400, "Выбран недопустимый временной слот");
  }

  const normalizedWeekdays = normalizeWeekdays(params.selectedWeekdays);
  if (normalizedWeekdays.length === 0) {
    throw new PaymentServiceError(400, "Выберите хотя бы один день недели");
  }

  // Validate schedule feasibility before taking payment
  const plannedDates = generateRosterDates({
    startDateIso: params.startDate,
    totalVisits: pkg.total_visits,
    selectedWeekdays: normalizedWeekdays,
    timeSlot: params.preferredTimeSlot,
  });

  if (plannedDates[0].startAt.getTime() <= Date.now()) {
    throw new PaymentServiceError(
      400,
      "Дата и время первой уборки должны быть в будущем",
    );
  }

  const lastPlannedDate = new Date(
    `${plannedDates[plannedDates.length - 1].dateIso}T00:00:00Z`,
  );
  const periodEndDate = new Date(`${plannedDates[0].dateIso}T00:00:00Z`);
  periodEndDate.setUTCDate(periodEndDate.getUTCDate() + pkg.period_days + 7);
  const validUntilDate =
    lastPlannedDate > periodEndDate ? lastPlannedDate : periodEndDate;

  // Validate optional preferred worker
  let verifiedPreferredWorkerId: string | null = null;
  if (params.preferredWorkerId) {
    const worker = await db
      .selectFrom("users")
      .select(["id", "auth_status", "deleted_at"])
      .where("id", "=", params.preferredWorkerId)
      .executeTakeFirst();

    if (
      worker &&
      worker.deleted_at === null &&
      worker.auth_status === "ACTIVE"
    ) {
      verifiedPreferredWorkerId = worker.id;
    }
  }

  // Validate optional linked card
  let validatedCard: { id: string; rebill_id: string | null } | undefined;
  if (params.savedCardId) {
    validatedCard = await db
      .selectFrom("saved_payment_methods")
      .select(["id", "rebill_id"])
      .where("id", "=", params.savedCardId)
      .where("user_id", "=", params.customerId)
      .where("role_context", "=", "CUSTOMER")
      .where("provider", "=", "TINKOFF_EACQ")
      .where("is_active", "=", true)
      .executeTakeFirst();

    if (!validatedCard) {
      throw new PaymentServiceError(
        404,
        "Выбранная банковская карта не найдена или неактивна",
      );
    }
  }

  const paidAmountKopeks = Number(pkg.discounted_price_kopeks);
  const financials = allocatePackageFinancials(
    paidAmountKopeks,
    pkg.total_visits,
    pkg.commission_bps,
  );

  const rowId = randomUUID();
  const orderId = buildCompactOrderId("cpkg", rowId);
  const customerKey = await ensureTinkoffCustomer(
    params.customerId,
    "CUSTOMER",
    customer.email,
    customer.mobile,
  );

  // 54-FZ Advance Receipt for prepaid multi-visit package
  const receipt = {
    ...(customer.email ? { Email: customer.email } : {}),
    ...(customer.mobile ? { Phone: customer.mobile } : {}),
    Taxation: DEFAULT_TAXATION,
    Items: [
      {
        Name: `${pkg.name} (${pkg.total_visits} уборок)`.slice(0, 128),
        Price: paidAmountKopeks,
        Quantity: 1,
        Amount: paidAmountKopeks,
        PaymentMethod: "advance",
        PaymentObject: "service",
        Tax: DEFAULT_VAT,
      },
    ],
  };

  // Single Safe Deal on T-Bank Nominal Account (supports partial E2C payouts per visit)
  const initRes = await callAcquiringApi<TinkoffAcquiringInitResponse>("Init", {
    Amount: paidAmountKopeks,
    OrderId: orderId,
    Description: `Пакет уборки Klinciti: ${pkg.name} (${pkg.total_visits} визитов)`,
    CustomerKey: customerKey,
    PayType: "O",
    CreateDealWithType: "NN",
    NotificationURL: `${TINKOFF_CONFIG.webhookBaseUrl}/api/payments/tinkoff/webhook`,
    ...(TINKOFF_CONFIG.successUrl
      ? { SuccessURL: TINKOFF_CONFIG.successUrl }
      : {}),
    ...(TINKOFF_CONFIG.failUrl ? { FailURL: TINKOFF_CONFIG.failUrl } : {}),
    Receipt: receipt,
    DATA: {
      purpose: "CLEANING_PACKAGE",
      cleaningOrderId: rowId,
      customerId: params.customerId,
    },
  });

  const tbankPaymentId = String(initRes.PaymentId);
  const tbankDealId = initRes.SpAccumulationId
    ? String(initRes.SpAccumulationId)
    : null;

  await db
    .insertInto("customer_cleaning_orders")
    .values({
      id: rowId,
      package_id: pkg.id,
      customer_id: params.customerId,
      preferred_worker_id: verifiedPreferredWorkerId,
      payment_method: "CARD",
      status: "PENDING_PAYMENT",
      order_id: orderId,
      tbank_payment_id: tbankPaymentId,
      tbank_deal_id: tbankDealId,
      payment_url: initRes.PaymentURL ?? null,
      saved_card_id: validatedCard?.id ?? null,
      idempotency_key: cleanIdempotencyKey,
      package_name: pkg.name,
      period_type: pkg.period_type,
      total_visits: pkg.total_visits,
      base_price_kopeks: Number(pkg.base_price_kopeks),
      paid_amount_kopeks: paidAmountKopeks,
      total_commission_kopeks: financials.totalCommissionKopeks,
      total_worker_pool_kopeks: financials.totalWorkerPoolKopeks,
      commission_bps: pkg.commission_bps,
      city: params.city.trim(),
      pickup_address: params.pickupAddress.trim(),
      customer_notes: params.customerNotes?.trim() || null,
      selected_weekdays: normalizedWeekdays,
      preferred_time_slot: params.preferredTimeSlot,
      start_date: plannedDates[0].dateIso,
      valid_until: validUntilDate.toISOString().slice(0, 10),
      reschedule_cutoff_hours: pkg.reschedule_cutoff_hours,
      max_reschedules: pkg.max_reschedules,
      auto_accept_hours: pkg.auto_accept_hours,
      updated_at: new Date(),
    })
    .execute();

  // Attempt 1-tap linked-card Charge if customer selected a card with RebillId
  if (validatedCard?.rebill_id) {
    try {
      const chargeRes = await callAcquiringApi<TinkoffAcquiringChargeResponse>(
        "Charge",
        {
          PaymentId: tbankPaymentId,
          RebillId: validatedCard.rebill_id,
        },
      );

      if (chargeRes.Status === "CONFIRMED") {
        await confirmPackagePaymentAndBuildRoster({
          orderId,
          tbankPaymentId,
          tbankDealId,
          paidAmountKopeks,
        });

        return {
          cleaningOrderId: rowId,
          status: "ACTIVE" as const,
          requiresBrowserRedirect: false,
          paymentUrl: null,
          paymentId: tbankPaymentId,
          dealId: tbankDealId,
        };
      }
    } catch {
      // Bank requires 3-DS challenge -> fall back to hosted PaymentURL
    }
  }

  return {
    cleaningOrderId: rowId,
    status: "PENDING_PAYMENT" as const,
    requiresBrowserRedirect: Boolean(initRes.PaymentURL),
    paymentUrl: initRes.PaymentURL ?? null,
    paymentId: tbankPaymentId,
    dealId: tbankDealId,
  };
}

// ============================================================================
// 2. CONFIRM CARD PAYMENT -> GENERATE CLEANING ROSTER -> NOTIFY CUSTOMER & ADMIN
// ============================================================================
export async function confirmPackagePaymentAndBuildRoster(params: {
  orderId: string;
  tbankPaymentId: string;
  tbankDealId?: string | null;
  paidAmountKopeks: number;
}) {
  const outcome = await db.transaction().execute(async (trx) => {
    const order = await trx
      .selectFrom("customer_cleaning_orders")
      .selectAll()
      .where("order_id", "=", params.orderId)
      .forUpdate()
      .executeTakeFirst();

    if (!order) return { found: false as const };
    if (order.status !== "PENDING_PAYMENT") {
      return { found: true as const, alreadyConfirmed: true as const };
    }

    if (Number(order.paid_amount_kopeks) !== params.paidAmountKopeks) {
      throw new PaymentServiceError(
        400,
        `Amount mismatch on cleaning package ${order.order_id}`,
        "AMOUNT_MISMATCH",
      );
    }

    const pkg = await trx
      .selectFrom("cleaning_packages")
      .select(["service_scope"])
      .where("id", "=", order.package_id)
      .executeTakeFirstOrThrow();

    const scope = parseJsonArray<CleaningScopeItem>(pkg.service_scope);

    const financials = allocatePackageFinancials(
      Number(order.paid_amount_kopeks),
      order.total_visits,
      order.commission_bps,
    );

    const schedule = generateRosterDates({
      startDateIso: toIsoDateString(order.start_date),
      totalVisits: order.total_visits,
      selectedWeekdays: order.selected_weekdays,
      timeSlot: order.preferred_time_slot,
    });

    const now = new Date();
    const resolvedDealId = params.tbankDealId ?? order.tbank_deal_id;

    await trx
      .updateTable("customer_cleaning_orders")
      .set({
        status: "ACTIVE",
        tbank_payment_id: params.tbankPaymentId,
        tbank_deal_id: resolvedDealId,
        paid_at: now,
        roster_generated_at: now,
        updated_at: now,
      })
      .where("id", "=", order.id)
      .execute();

    const insertedVisits = [];
    for (let i = 0; i < schedule.length; i++) {
      const slot = schedule[i];
      const alloc = financials.visits[i];
      const checklist = buildVisitChecklist(scope, slot.visitNumber);

      const visit = await trx
        .insertInto("cleaning_roster_visits")
        .values({
          cleaning_order_id: order.id,
          visit_number: slot.visitNumber,
          scheduled_date: slot.dateIso,
          time_slot: order.preferred_time_slot,
          scheduled_start_at: slot.startAt,
          service_checklist: JSON.stringify(checklist),
          worker_id: order.preferred_worker_id ?? null,
          status: order.preferred_worker_id ? "ASSIGNED" : "SCHEDULED",
          gross_kopeks: alloc.grossKopeks,
          commission_kopeks: alloc.commissionKopeks,
          worker_net_kopeks: alloc.workerNetKopeks,
          payout_status: "PENDING",
          updated_at: now,
        })
        .onConflict((oc) =>
          oc.columns(["cleaning_order_id", "visit_number"]).doNothing(),
        )
        .returningAll()
        .executeTakeFirst();

      if (visit) insertedVisits.push(visit);
    }

    return {
      found: true as const,
      alreadyConfirmed: false as const,
      order,
      visits: insertedVisits,
    };
  });

  if (!outcome.found || outcome.alreadyConfirmed) {
    return outcome;
  }

  await Promise.allSettled([
    logAuditEvent("CLEANING_PACKAGE_PAID_AND_ROSTER_CREATED", {
      cleaningOrderId: outcome.order.id,
      customerId: outcome.order.customer_id,
      packageName: outcome.order.package_name,
      totalVisits: outcome.order.total_visits,
      paidAmountKopeks: Number(outcome.order.paid_amount_kopeks),
      commissionKopeks: Number(outcome.order.total_commission_kopeks),
      timestamp: new Date().toISOString(),
    }),
    sendRosterCreatedNotifications({
      order: outcome.order,
      visits: outcome.visits,
    }),
  ]);

  return outcome;
}

// ============================================================================
// 3. PER-VISIT ESCROW PAYOUT (PARTIAL E2C -> FINAL PAYOUT RELEASES COMMISSION)
// ============================================================================
export async function releaseRosterVisitEscrowPayout(visitId: string) {
  const cashConfig = await cashSettingsService.getConfig();

  const locked = await db.transaction().execute(async (trx) => {
    const visit = await trx
      .selectFrom("cleaning_roster_visits")
      .selectAll()
      .where("id", "=", visitId)
      .forUpdate()
      .executeTakeFirst();

    if (!visit) throw new PaymentServiceError(404, "Визит не найден");
    if (
      visit.payout_status === "PROCESSING" ||
      visit.payout_status === "PAID_OUT"
    ) {
      return { kind: "ALREADY_PROCESSED" as const };
    }
    if (!visit.worker_id) {
      throw new PaymentServiceError(400, "На визит не назначен исполнитель");
    }

    const order = await trx
      .selectFrom("customer_cleaning_orders")
      .selectAll()
      .where("id", "=", visit.cleaning_order_id)
      .forUpdate()
      .executeTakeFirstOrThrow();

    if (!order.tbank_deal_id) {
      throw new PaymentServiceError(400, "Отсутствует T-Bank DealId пакета");
    }

    // Check if any other non-cancelled/non-refunded visits still need future payouts
    const remainingUnpaid = await trx
      .selectFrom("cleaning_roster_visits")
      .select((eb) => eb.fn.count("id").as("cnt"))
      .where("cleaning_order_id", "=", order.id)
      .where("id", "!=", visit.id)
      .where("status", "not in", ["CANCELLED", "REFUNDED"])
      .where("payout_status", "!=", "PAID_OUT")
      .executeTakeFirst();

    // True ONLY on the final payout of the DealId -> T-Bank transfers Klinciti's commission
    const isFinalDealPayout = Number(remainingUnpaid?.cnt ?? 0) === 0;
    const workerNetKopeks = Number(visit.worker_net_kopeks);

    // Locate worker's active E2C payout card
    const workerCard = await trx
      .selectFrom("saved_payment_methods")
      .selectAll()
      .where("user_id", "=", visit.worker_id)
      .where("role_context", "=", "WORKER")
      .where("provider", "=", "TINKOFF_E2C")
      .where("is_active", "=", true)
      .orderBy("is_default", "desc")
      .orderBy("created_at", "desc")
      .executeTakeFirst();

    if (!workerCard) {
      await trx
        .updateTable("cleaning_roster_visits")
        .set({
          status: "COMPLETED",
          payout_status: "AWAITING_CARD",
          customer_accepted_at: visit.customer_accepted_at ?? new Date(),
          updated_at: new Date(),
        })
        .where("id", "=", visit.id)
        .execute();
      return { kind: "AWAITING_CARD" as const, visit, workerNetKopeks };
    }

    const nextAttempt = visit.payout_attempt_count + 1;

    // Atomically deduct any pending cash-commission debt before initiating E2C transfer
    const offsetRes = await workerWalletService.applyPayoutDebtOffsetInTx(
      trx,
      {
        workerId: visit.worker_id,
        jobId: visit.job_id ?? visit.id,
        paymentId: visit.id,
        maxOffsetKopeks: workerNetKopeks,
        idempotencyKey: `roster_payout_offset:${visit.id}:a${nextAttempt}`,
      },
      cashConfig,
    );

    const actualPayoutKopeks = workerNetKopeks - offsetRes.debtOffsetKopeks;
    const now = new Date();

    await trx
      .updateTable("cleaning_roster_visits")
      .set({
        status: "COMPLETED",
        payout_status: "PROCESSING",
        is_final_deal_payout: isFinalDealPayout,
        debt_offset_kopeks: offsetRes.debtOffsetKopeks,
        actual_payout_kopeks: actualPayoutKopeks,
        payout_attempt_count: nextAttempt,
        error_code: null,
        error_message: null,
        customer_accepted_at: visit.customer_accepted_at ?? now,
        updated_at: now,
      })
      .where("id", "=", visit.id)
      .execute();

    return {
      kind: "READY" as const,
      visit,
      order,
      workerId: visit.worker_id,
      workerCard,
      attempt: nextAttempt,
      isFinalDealPayout,
      debtOffsetKopeks: offsetRes.debtOffsetKopeks,
      actualPayoutKopeks,
      walletSnapshot: offsetRes.snapshot,
    };
  });

  if (locked.kind === "AWAITING_CARD") {
    if (locked.visit.worker_id) {
      await notifyUser({
        userId: locked.visit.worker_id,
        appContext: "WORKER",
        title: `Уборка #${locked.visit.visit_number} принята — привяжите карту`,
        body: `Начислено ${kopecksToRubString(locked.workerNetKopeks)} ₽. Привяжите банковскую карту в кошельке для получения выплаты.`,
        type: "INFO",
        data: {
          cleaningOrderId: locked.visit.cleaning_order_id,
          visitId: locked.visit.id,
          type: "WALLET",
        },
      }).catch(() => {});
    }
    return locked;
  }

  if (locked.kind !== "READY") {
    return locked;
  }

  // Case A: 100% of visit payout absorbed by worker's existing cash-commission debt
  if (locked.actualPayoutKopeks === 0) {
    if (locked.isFinalDealPayout && locked.order.tbank_deal_id) {
      await callAcquiringApi("closeSpDeal", {
        SpAccumulationId: locked.order.tbank_deal_id,
      });
    }

    const now = new Date();
    await db.transaction().execute(async (trx) => {
      await trx
        .updateTable("cleaning_roster_visits")
        .set({ payout_status: "PAID_OUT", updated_at: now })
        .where("id", "=", locked.visit.id)
        .execute();

      if (locked.isFinalDealPayout) {
        await trx
          .updateTable("customer_cleaning_orders")
          .set({ status: "COMPLETED", deal_closed_at: now, updated_at: now })
          .where("id", "=", locked.order.id)
          .where("status", "=", "ACTIVE")
          .execute();
      }
    });

    await Promise.allSettled([
      workerWalletService.publishPostCommitEvents(locked.walletSnapshot),
      notifyUser({
        userId: locked.workerId,
        appContext: "WORKER",
        title: `Выплата за уборку #${locked.visit.visit_number} зачтена в счёт долга`,
        body: `Сумма ${kopecksToRubString(locked.debtOffsetKopeks)} ₽ полностью направлена на погашение комиссии по прошлым наличным заказам.`,
        type: "INFO",
        data: { cleaningOrderId: locked.order.id, visitId: locked.visit.id },
      }),
    ]);

    return {
      kind: "PAID_OUT" as const,
      debtOffsetKopeks: locked.debtOffsetKopeks,
      actualPayoutKopeks: 0,
    };
  }

  // Case B: Initiate Partial (`FinalPayout: false`) or Final (`FinalPayout: true`) E2C Payout
  try {
    const initRes = await callE2CApi<TinkoffE2CInitResponse>("Init", {
      OrderId: buildCompactOrderId("rpay", locked.visit.id),
      CustomerKey: locked.workerCard.provider_customer_key,
      CardId: locked.workerCard.token,
      Amount: locked.actualPayoutKopeks,
      DealId: locked.order.tbank_deal_id,
      FinalPayout: locked.isFinalDealPayout,
      NotificationURL: `${TINKOFF_CONFIG.webhookBaseUrl}/api/payments/tinkoff/e2c-webhook`,
    });

    const payoutTxId = String(initRes.PaymentId);

    await db
      .updateTable("cleaning_roster_visits")
      .set({ payout_tx_id: payoutTxId, updated_at: new Date() })
      .where("id", "=", locked.visit.id)
      .execute();

    await callE2CApi("Payment", { PaymentId: payoutTxId });

    if (locked.debtOffsetKopeks > 0) {
      await workerWalletService.publishPostCommitEvents(locked.walletSnapshot);
    }

    return {
      kind: "PROCESSING" as const,
      payoutTxId,
      isFinalDealPayout: locked.isFinalDealPayout,
      debtOffsetKopeks: locked.debtOffsetKopeks,
      actualPayoutKopeks: locked.actualPayoutKopeks,
    };
  } catch (e2cErr: unknown) {
    // Synchronous E2C failure -> roll back debt offset & mark FAILED so funds/debt stay consistent
    const errMsg = getErrorMessage(e2cErr, "E2C payout initiation failed");

    const rollbackSnapshot = await db.transaction().execute(async (trx) => {
      let reversed = null;
      if (locked.debtOffsetKopeks > 0) {
        reversed = await workerWalletService.reversePayoutDebtOffsetInTx(
          trx,
          {
            workerId: locked.workerId,
            jobId: locked.visit.job_id ?? locked.visit.id,
            paymentId: locked.visit.id,
            offsetKopeks: locked.debtOffsetKopeks,
            idempotencyKey: `roster_payout_offset_rev:${locked.visit.id}:a${locked.attempt}`,
            reason: errMsg,
          },
          cashConfig,
        );
      }

      await trx
        .updateTable("cleaning_roster_visits")
        .set({
          payout_status: "FAILED",
          debt_offset_kopeks: 0,
          actual_payout_kopeks: null,
          error_message: errMsg.slice(0, 500),
          updated_at: new Date(),
        })
        .where("id", "=", locked.visit.id)
        .execute();

      return reversed;
    });

    if (rollbackSnapshot) {
      await workerWalletService.publishPostCommitEvents(rollbackSnapshot);
    }

    throw e2cErr;
  }
}

// ============================================================================
// 4. CUSTOMER / ADMIN MID-PACKAGE CANCELLATION WITH PRO-RATA CARD REFUND
// ============================================================================
export async function cancelCleaningPackageWithProRataRefund(params: {
  cleaningOrderId: string;
  actorUserId: string;
  isAdmin: boolean;
  reason?: string;
}) {
  const prepared = await db.transaction().execute(async (trx) => {
    const order = await trx
      .selectFrom("customer_cleaning_orders")
      .selectAll()
      .where("id", "=", params.cleaningOrderId)
      .forUpdate()
      .executeTakeFirst();

    if (!order) throw new PaymentServiceError(404, "Пакет уборок не найден");
    if (!params.isAdmin && order.customer_id !== params.actorUserId) {
      throw new PaymentServiceError(403, "Нет доступа");
    }
    if (order.status !== "ACTIVE") {
      throw new PaymentServiceError(
        400,
        "Отменить можно только активный пакет",
      );
    }

    const visits = await trx
      .selectFrom("cleaning_roster_visits")
      .selectAll()
      .where("cleaning_order_id", "=", order.id)
      .orderBy("visit_number", "asc")
      .forUpdate()
      .execute();

    const inFlight = visits.find(
      (v) => v.status === "IN_PROGRESS" || v.status === "AWAITING_APPROVAL",
    );
    if (inFlight) {
      throw new PaymentServiceError(
        409,
        `Визит #${inFlight.visit_number} сейчас выполняется или ожидает подтверждения.`,
      );
    }

    const unusedVisits = visits.filter(
      (v) => v.status === "SCHEDULED" || v.status === "ASSIGNED",
    );
    if (unusedVisits.length === 0) {
      throw new PaymentServiceError(
        400,
        "Нет предстоящих визитов, доступных для отмены",
      );
    }

    const completedCount = visits.filter(
      (v) => v.status === "COMPLETED",
    ).length;
    const hasOpenDispute = visits.some((v) => v.status === "DISPUTED");
    const hasUnpaidCompleted = visits.some(
      (v) => v.status === "COMPLETED" && v.payout_status !== "PAID_OUT",
    );

    const refundKopeks = unusedVisits.reduce(
      (sum, v) => sum + Number(v.gross_kopeks),
      0,
    );

    return {
      order,
      unusedVisits,
      completedCount,
      hasOpenDispute,
      hasUnpaidCompleted,
      refundKopeks,
    };
  });

  // Refund ONLY unused visits via T-Bank Acquiring partial Cancel
  if (prepared.refundKopeks > 0 && prepared.order.tbank_payment_id) {
    await callAcquiringApi("Cancel", {
      PaymentId: prepared.order.tbank_payment_id,
      Amount: prepared.refundKopeks,
    });
  }

  // Close Safe Deal ONLY if no disputed or unpaid completed visits still rely on the Nominal Account
  const shouldCloseDeal =
    prepared.completedCount > 0 &&
    !prepared.hasOpenDispute &&
    !prepared.hasUnpaidCompleted &&
    Boolean(prepared.order.tbank_deal_id);

  if (shouldCloseDeal && prepared.order.tbank_deal_id) {
    await callAcquiringApi("closeSpDeal", {
      SpAccumulationId: prepared.order.tbank_deal_id,
    }).catch(() => {});
  }

  const now = new Date();
  const nextStatus =
    prepared.completedCount > 0 || prepared.hasOpenDispute
      ? ("PARTIALLY_REFUNDED" as const)
      : ("CANCELLED" as const);

  await db.transaction().execute(async (trx) => {
    await trx
      .updateTable("customer_cleaning_orders")
      .set({
        status: nextStatus,
        refunded_amount_kopeks:
          Number(prepared.order.refunded_amount_kopeks) + prepared.refundKopeks,
        cancelled_at: now,
        ...(shouldCloseDeal ? { deal_closed_at: now } : {}),
        cancel_reason: params.reason?.trim() || null,
        updated_at: now,
      })
      .where("id", "=", prepared.order.id)
      .execute();

    await trx
      .updateTable("cleaning_roster_visits")
      .set({
        status: prepared.refundKopeks > 0 ? "REFUNDED" : "CANCELLED",
        payout_status: "CANCELLED",
        updated_at: now,
      })
      .where(
        "id",
        "in",
        prepared.unusedVisits.map((v) => v.id),
      )
      .execute();
  });

  await Promise.allSettled([
    logAuditEvent("CLEANING_PACKAGE_CANCELLED", {
      cleaningOrderId: prepared.order.id,
      actorUserId: params.actorUserId,
      isAdmin: params.isAdmin,
      cancelledVisitsCount: prepared.unusedVisits.length,
      refundKopeks: prepared.refundKopeks,
      dealClosed: shouldCloseDeal,
      reason: params.reason?.trim() || null,
      timestamp: now.toISOString(),
    }),
    sendPackageCancelledNotifications({
      order: prepared.order,
      cancelledVisits: prepared.unusedVisits,
      refundKopeks: prepared.refundKopeks,
      reason: params.reason,
    }),
  ]);

  return {
    status: nextStatus,
    refundedKopeks: prepared.refundKopeks,
    refundedRub: kopecksToRubString(prepared.refundKopeks),
    cancelledVisitsCount: prepared.unusedVisits.length,
  };
}

// ============================================================================
// 5. ADMIN: ASSIGN OR SUBSTITUTE WORKER ON A ROSTER VISIT
// ============================================================================
export async function assignWorkerToRosterVisit(params: {
  visitId: string;
  workerId: string;
  adminId: string;
  applyToRemainingVisits?: boolean;
}) {
  const outcome = await db.transaction().execute(async (trx) => {
    const worker = await trx
      .selectFrom("users")
      .select(["id", "name", "auth_status", "deleted_at"])
      .where("id", "=", params.workerId)
      .executeTakeFirst();

    if (
      !worker ||
      worker.deleted_at !== null ||
      worker.auth_status !== "ACTIVE"
    ) {
      throw new PaymentServiceError(400, "Исполнитель не найден или неактивен");
    }

    const visit = await trx
      .selectFrom("cleaning_roster_visits")
      .selectAll()
      .where("id", "=", params.visitId)
      .forUpdate()
      .executeTakeFirst();

    if (!visit) {
      throw new PaymentServiceError(404, "Визит не найден");
    }

    if (
      visit.status !== "SCHEDULED" &&
      visit.status !== "ASSIGNED" &&
      visit.status !== "DISPUTED"
    ) {
      throw new PaymentServiceError(
        409,
        `Нельзя переназначить мастера для визита в статусе ${visit.status}`,
      );
    }

    const order = await trx
      .selectFrom("customer_cleaning_orders")
      .selectAll()
      .where("id", "=", visit.cleaning_order_id)
      .forUpdate()
      .executeTakeFirstOrThrow();

    if (order.status !== "ACTIVE") {
      throw new PaymentServiceError(400, "Пакет уборок не активен");
    }

    const now = new Date();
    const previousWorkerId = visit.worker_id;

    let updateQuery = trx
      .updateTable("cleaning_roster_visits")
      .set({
        worker_id: worker.id,
        status: "ASSIGNED",
        updated_at: now,
      })
      .where("cleaning_order_id", "=", order.id)
      .where("status", "in", ["SCHEDULED", "ASSIGNED", "DISPUTED"]);

    if (params.applyToRemainingVisits) {
      updateQuery = updateQuery.where("visit_number", ">=", visit.visit_number);
    } else {
      updateQuery = updateQuery.where("id", "=", visit.id);
    }

    const updatedVisits = await updateQuery.returningAll().execute();

    if (params.applyToRemainingVisits) {
      await trx
        .updateTable("customer_cleaning_orders")
        .set({ preferred_worker_id: worker.id, updated_at: now })
        .where("id", "=", order.id)
        .execute();
    }

    return {
      order,
      primaryVisit: visit,
      updatedVisits,
      previousWorkerId,
      workerName: worker.name ?? "Мастер Klinciti",
    };
  });

  await Promise.allSettled([
    logAuditEvent("ADMIN_ROSTER_WORKER_ASSIGNED", {
      cleaningOrderId: outcome.order.id,
      visitIds: outcome.updatedVisits.map((v) => v.id),
      workerId: params.workerId,
      previousWorkerId: outcome.previousWorkerId,
      applyToRemainingVisits: Boolean(params.applyToRemainingVisits),
      adminId: params.adminId,
      timestamp: new Date().toISOString(),
    }),
    sendWorkerAssignedNotifications({
      orderId: outcome.order.id,
      customerId: outcome.order.customer_id,
      workerId: params.workerId,
      workerName: outcome.workerName,
      visitNumber: outcome.primaryVisit.visit_number,
      scheduledDate: outcome.primaryVisit.scheduled_date,
      timeSlot: outcome.primaryVisit.time_slot,
      address: `${outcome.order.city}, ${outcome.order.pickup_address}`,
      checklist: outcome.primaryVisit.service_checklist,
    }),
    outcome.previousWorkerId && outcome.previousWorkerId !== params.workerId
      ? notifyUser({
          userId: outcome.previousWorkerId,
          appContext: "WORKER",
          title: `Замена по уборке #${outcome.primaryVisit.visit_number}`,
          body: `Администратор передал уборку #${outcome.primaryVisit.visit_number} другому исполнителю.`,
          type: "INFO",
          data: { cleaningOrderId: outcome.order.id },
        })
      : Promise.resolve(),
  ]);

  return {
    assignedCount: outcome.updatedVisits.length,
    workerId: params.workerId,
    workerName: outcome.workerName,
  };
}

// ============================================================================
// 6. CUSTOMER: RESCHEDULE A ROSTER VISIT (RESPECTS CUTOFF & MAX RESCHEDULES)
// ============================================================================
export async function rescheduleRosterVisit(params: {
  visitId: string;
  customerId: string;
  newDateIso: string; // YYYY-MM-DD
  newTimeSlot: string;
}) {
  const outcome = await db.transaction().execute(async (trx) => {
    const visit = await trx
      .selectFrom("cleaning_roster_visits")
      .selectAll()
      .where("id", "=", params.visitId)
      .forUpdate()
      .executeTakeFirst();

    if (!visit) throw new PaymentServiceError(404, "Визит не найден");

    const order = await trx
      .selectFrom("customer_cleaning_orders")
      .selectAll()
      .where("id", "=", visit.cleaning_order_id)
      .forUpdate()
      .executeTakeFirstOrThrow();

    if (order.customer_id !== params.customerId) {
      throw new PaymentServiceError(403, "Нет доступа");
    }
    if (order.status !== "ACTIVE") {
      throw new PaymentServiceError(400, "Пакет уборок не активен");
    }
    if (visit.status !== "SCHEDULED" && visit.status !== "ASSIGNED") {
      throw new PaymentServiceError(
        409,
        "Перенести можно только запланированный визит до начала работы",
      );
    }

    const pkg = await trx
      .selectFrom("cleaning_packages")
      .select(["allowed_time_slots"])
      .where("id", "=", order.package_id)
      .executeTakeFirstOrThrow();

    if (!pkg.allowed_time_slots.includes(params.newTimeSlot)) {
      throw new PaymentServiceError(400, "Недопустимый временной слот");
    }

    if (visit.reschedule_count >= order.max_reschedules) {
      throw new PaymentServiceError(
        400,
        `Достигнут лимит переносов для одного визита (${order.max_reschedules})`,
      );
    }

    const now = new Date();
    const hoursUntilCurrent =
      (new Date(visit.scheduled_start_at).getTime() - now.getTime()) /
      3_600_000;
    if (hoursUntilCurrent < order.reschedule_cutoff_hours) {
      throw new PaymentServiceError(
        400,
        `Перенос возможен не позднее чем за ${order.reschedule_cutoff_hours} ч до начала уборки`,
      );
    }

    const newStartAt = parseMskSlotStart(params.newDateIso, params.newTimeSlot);
    if (newStartAt <= now) {
      throw new PaymentServiceError(400, "Выберите будущую дату и время");
    }

    const validUntilIso = toIsoDateString(order.valid_until);
    if (params.newDateIso > validUntilIso) {
      throw new PaymentServiceError(
        400,
        `Новая дата не должна выходить за срок действия пакета (до ${validUntilIso})`,
      );
    }

    const oldDate = visit.scheduled_date;

    const updated = await trx
      .updateTable("cleaning_roster_visits")
      .set({
        scheduled_date: params.newDateIso,
        time_slot: params.newTimeSlot,
        scheduled_start_at: newStartAt,
        reschedule_count: visit.reschedule_count + 1,
        updated_at: now,
      })
      .where("id", "=", visit.id)
      .returningAll()
      .executeTakeFirstOrThrow();

    return { order, updated, oldDate };
  });

  await sendVisitRescheduledNotifications({
    orderId: outcome.order.id,
    customerId: outcome.order.customer_id,
    workerId: outcome.updated.worker_id,
    visitNumber: outcome.updated.visit_number,
    oldDate: outcome.oldDate,
    newDate: outcome.updated.scheduled_date,
    newTimeSlot: outcome.updated.time_slot,
  });

  return outcome.updated;
}

// ============================================================================
// 7. WORKER: START VISIT & SUBMIT CHECKLIST + COMPLETION PHOTOS
// ============================================================================
export async function startRosterVisit(params: {
  visitId: string;
  workerId: string;
}) {
  const updated = await db.transaction().execute(async (trx) => {
    const visit = await trx
      .selectFrom("cleaning_roster_visits")
      .selectAll()
      .where("id", "=", params.visitId)
      .forUpdate()
      .executeTakeFirst();

    if (!visit) throw new PaymentServiceError(404, "Визит не найден");
    if (visit.worker_id !== params.workerId) {
      throw new PaymentServiceError(403, "Вы не назначены на этот визит");
    }
    if (visit.status !== "ASSIGNED") {
      throw new PaymentServiceError(
        409,
        `Нельзя начать уборку в статусе ${visit.status}`,
      );
    }

    const order = await trx
      .selectFrom("customer_cleaning_orders")
      .select(["id", "customer_id", "status"])
      .where("id", "=", visit.cleaning_order_id)
      .executeTakeFirstOrThrow();

    if (order.status !== "ACTIVE") {
      throw new PaymentServiceError(400, "Пакет уборок не активен");
    }

    const row = await trx
      .updateTable("cleaning_roster_visits")
      .set({ status: "IN_PROGRESS", updated_at: new Date() })
      .where("id", "=", visit.id)
      .returningAll()
      .executeTakeFirstOrThrow();

    return { row, customerId: order.customer_id };
  });

  await notifyUser({
    userId: updated.customerId,
    appContext: "CUSTOMER",
    title: `Мастер начал уборку #${updated.row.visit_number}`,
    body: "Исполнитель приступил к выполнению задач по чек-листу.",
    type: "JOB",
    data: {
      cleaningOrderId: updated.row.cleaning_order_id,
      visitId: updated.row.id,
      url: `/cleaning-rosters/${updated.row.cleaning_order_id}`,
    },
  }).catch(() => {});

  return updated.row;
}

export async function completeRosterVisitByWorker(params: {
  visitId: string;
  workerId: string;
  completedTaskCodes: string[];
  completionPhotos: string[];
  completionComment?: string;
}) {
  if (params.completionPhotos.length === 0) {
    throw new PaymentServiceError(
      400,
      "Прикрепите хотя бы одно фото выполненной уборки",
    );
  }

  const outcome = await db.transaction().execute(async (trx) => {
    const visit = await trx
      .selectFrom("cleaning_roster_visits")
      .selectAll()
      .where("id", "=", params.visitId)
      .forUpdate()
      .executeTakeFirst();

    if (!visit) throw new PaymentServiceError(404, "Визит не найден");
    if (visit.worker_id !== params.workerId) {
      throw new PaymentServiceError(403, "Нет доступа к этому визиту");
    }
    if (visit.status !== "ASSIGNED" && visit.status !== "IN_PROGRESS") {
      throw new PaymentServiceError(
        409,
        `Визит в статусе ${visit.status} нельзя отметить выполненным`,
      );
    }

    const order = await trx
      .selectFrom("customer_cleaning_orders")
      .select(["id", "customer_id", "auto_accept_hours"])
      .where("id", "=", visit.cleaning_order_id)
      .executeTakeFirstOrThrow();

    const completedSet = new Set(params.completedTaskCodes);
    const existingChecklist = parseJsonArray<RosterChecklistItem>(
      visit.service_checklist,
    );

    const updatedChecklist: RosterChecklistItem[] = existingChecklist.map(
      (item) => ({
        code: item.code,
        label: item.label,
        completed: completedSet.has(item.code),
      }),
    );

    const now = new Date();
    const updated = await trx
      .updateTable("cleaning_roster_visits")
      .set({
        status: "AWAITING_APPROVAL",
        service_checklist: JSON.stringify(updatedChecklist),
        completion_photos: params.completionPhotos,
        completion_comment: params.completionComment?.trim() || null,
        completed_at: now,
        updated_at: now,
      })
      .where("id", "=", visit.id)
      .returningAll()
      .executeTakeFirstOrThrow();

    return { updated, order };
  });

  await notifyUser({
    userId: outcome.order.customer_id,
    appContext: "CUSTOMER",
    title: `Уборка #${outcome.updated.visit_number} выполнена`,
    body: `Проверьте фотоотчёт и чек-лист в графике уборок. Без претензий визит подтвердится автоматически через ${outcome.order.auto_accept_hours} ч.`,
    type: "JOB",
    data: {
      cleaningOrderId: outcome.order.id,
      visitId: outcome.updated.id,
      url: `/cleaning-rosters/${outcome.order.id}`,
    },
  }).catch(() => {});

  return outcome.updated;
}

// ============================================================================
// 8. CUSTOMER: DISPUTE A SINGLE VISIT (FREEZES ONLY THIS VISIT'S PAYOUT)
// ============================================================================
export async function disputeRosterVisit(params: {
  visitId: string;
  customerId: string;
  reason: string;
}) {
  const cleanReason = params.reason.trim();

  const outcome = await db.transaction().execute(async (trx) => {
    const visit = await trx
      .selectFrom("cleaning_roster_visits")
      .selectAll()
      .where("id", "=", params.visitId)
      .forUpdate()
      .executeTakeFirst();

    if (!visit) throw new PaymentServiceError(404, "Визит не найден");

    const order = await trx
      .selectFrom("customer_cleaning_orders")
      .select(["id", "customer_id", "package_name"])
      .where("id", "=", visit.cleaning_order_id)
      .executeTakeFirstOrThrow();

    if (order.customer_id !== params.customerId) {
      throw new PaymentServiceError(403, "Нет доступа");
    }
    if (
      visit.payout_status === "PROCESSING" ||
      visit.payout_status === "PAID_OUT"
    ) {
      throw new PaymentServiceError(
        409,
        "Выплата за этот визит уже отправлена. Обратитесь в поддержку для разбирательства.",
      );
    }

    const updated = await trx
      .updateTable("cleaning_roster_visits")
      .set({
        status: "DISPUTED",
        dispute_reason: cleanReason,
        updated_at: new Date(),
      })
      .where("id", "=", visit.id)
      .returningAll()
      .executeTakeFirstOrThrow();

    return { updated, order };
  });

  await Promise.allSettled([
    logAuditEvent("ROSTER_VISIT_DISPUTED", {
      cleaningOrderId: outcome.order.id,
      visitId: outcome.updated.id,
      visitNumber: outcome.updated.visit_number,
      customerId: params.customerId,
      workerId: outcome.updated.worker_id,
      reason: cleanReason,
      timestamp: new Date().toISOString(),
    }),
    notifyAdmins({
      title: `Спор по уборке #${outcome.updated.visit_number}`,
      body: `Пакет «${outcome.order.package_name}». Выплата заморожена. Причина: ${cleanReason}`,
      type: "ALERT",
      data: {
        cleaningOrderId: outcome.order.id,
        visitId: outcome.updated.id,
        url: `/admin/cleaning-rosters/${outcome.order.id}`,
      },
    }),
    outcome.updated.worker_id
      ? notifyUser({
          userId: outcome.updated.worker_id,
          appContext: "WORKER",
          title: `Открыт спор по уборке #${outcome.updated.visit_number}`,
          body: `Клиент сообщил о замечании: ${cleanReason}. Выплата за этот визит приостановлена до решения администратора.`,
          type: "WARNING",
          data: {
            cleaningOrderId: outcome.order.id,
            visitId: outcome.updated.id,
          },
        })
      : Promise.resolve(),
  ]);

  return outcome.updated;
}

// ============================================================================
// 9. T-BANK E2C WEBHOOK HANDLER FOR ROSTER VISITS (COMPLETION + DEBT REVERSAL)
// ============================================================================
export async function handleRosterVisitE2CWebhook(params: {
  payoutTxId: string;
  status: string;
  errorCode?: string | null;
  errorMessage?: string | null;
}): Promise<boolean> {
  const cashConfig = await cashSettingsService.getConfig();

  const existing = await db
    .selectFrom("cleaning_roster_visits")
    .select(["id"])
    .where("payout_tx_id", "=", params.payoutTxId)
    .executeTakeFirst();

  if (!existing) return false;

  if (params.status === "COMPLETED") {
    const done = await db.transaction().execute(async (trx) => {
      const visit = await trx
        .selectFrom("cleaning_roster_visits")
        .selectAll()
        .where("id", "=", existing.id)
        .forUpdate()
        .executeTakeFirst();

      if (!visit || visit.payout_status === "PAID_OUT") return null;

      const now = new Date();
      await trx
        .updateTable("cleaning_roster_visits")
        .set({ payout_status: "PAID_OUT", updated_at: now })
        .where("id", "=", visit.id)
        .execute();

      if (visit.is_final_deal_payout) {
        await trx
          .updateTable("customer_cleaning_orders")
          .set({
            status: "COMPLETED",
            deal_closed_at: now,
            updated_at: now,
          })
          .where("id", "=", visit.cleaning_order_id)
          .where("status", "=", "ACTIVE")
          .execute();
      }

      return visit;
    });

    if (done && done.worker_id) {
      const paidKopeks = Number(
        done.actual_payout_kopeks ?? done.worker_net_kopeks,
      );
      const offsetKopeks = Number(done.debt_offset_kopeks ?? 0);
      const suffix =
        offsetKopeks > 0
          ? ` (удержано в счёт долга: ${kopecksToRubString(offsetKopeks)} ₽)`
          : "";

      await notifyUser({
        userId: done.worker_id,
        appContext: "WORKER",
        title: `Выплата за уборку #${done.visit_number} зачислена`,
        body: `На вашу карту переведено ${kopecksToRubString(paidKopeks)} ₽${suffix}.`,
        type: "INFO",
        data: { cleaningOrderId: done.cleaning_order_id, visitId: done.id },
      }).catch(() => {});
    }
    return true;
  }

  if (params.status === "REJECTED") {
    const rolledBack = await db.transaction().execute(async (trx) => {
      const visit = await trx
        .selectFrom("cleaning_roster_visits")
        .selectAll()
        .where("id", "=", existing.id)
        .forUpdate()
        .executeTakeFirst();

      if (!visit || visit.payout_status === "PAID_OUT") return null;

      const debtOffsetKopeks = Number(visit.debt_offset_kopeks ?? 0);
      let walletSnapshot = null;

      if (debtOffsetKopeks > 0 && visit.worker_id) {
        walletSnapshot = await workerWalletService.reversePayoutDebtOffsetInTx(
          trx,
          {
            workerId: visit.worker_id,
            jobId: visit.job_id ?? visit.id,
            paymentId: visit.id,
            offsetKopeks: debtOffsetKopeks,
            idempotencyKey: `roster_payout_offset_rev:${visit.id}:a${visit.payout_attempt_count}`,
            reason: params.errorMessage ?? "E2C payout rejected",
          },
          cashConfig,
        );
      }

      await trx
        .updateTable("cleaning_roster_visits")
        .set({
          payout_status: "FAILED",
          debt_offset_kopeks: 0,
          actual_payout_kopeks: null,
          error_code: params.errorCode ?? null,
          error_message: params.errorMessage ?? "E2C payout rejected",
          updated_at: new Date(),
        })
        .where("id", "=", visit.id)
        .execute();

      return { visit, walletSnapshot };
    });

    if (rolledBack) {
      if (rolledBack.walletSnapshot) {
        await workerWalletService.publishPostCommitEvents(
          rolledBack.walletSnapshot,
        );
      }
      if (rolledBack.visit.worker_id) {
        await notifyUser({
          userId: rolledBack.visit.worker_id,
          appContext: "WORKER",
          title: `Ошибка выплаты за уборку #${rolledBack.visit.visit_number}`,
          body: "Не удалось перевести выплату на карту. Проверьте привязанную карту в кошельке.",
          type: "ALERT",
          data: { cleaningOrderId: rolledBack.visit.cleaning_order_id },
        }).catch(() => {});
      }
    }
    return true;
  }

  return true;
}

// ============================================================================
// 10. AUTO-APPROVE CRON: RELEASES ESCROW IF CUSTOMER DOES NOT DISPUTE IN 24H
// ============================================================================
export async function runAutoApproveRosterVisitsCron(
  limit = 50,
): Promise<number> {
  const dueVisits = await db
    .selectFrom("cleaning_roster_visits as v")
    .innerJoin("customer_cleaning_orders as o", "v.cleaning_order_id", "o.id")
    .select(["v.id"])
    .where("o.status", "=", "ACTIVE")
    .where("v.status", "=", "AWAITING_APPROVAL")
    .where("v.completed_at", "is not", null)
    .where(
      sql<boolean>`v.completed_at + (o.auto_accept_hours || ' hours')::interval <= NOW()`,
    )
    .limit(limit)
    .execute();

  let approved = 0;
  for (const v of dueVisits) {
    try {
      await releaseRosterVisitEscrowPayout(v.id);
      approved++;
    } catch (err) {
      console.error(
        `Auto-approve payout failed for roster visit ${v.id}:`,
        err,
      );
    }
  }
  return approved;
}
