import type { Transaction } from "kysely";
import { randomUUID } from "crypto";
import { db } from "../db/index.js";
import type {
  CardRoleContext,
  GarbageDisposerDatabase,
  JsonObject,
  LegalEntityType,
  Payment,
  PaymentProvider,
  PaymentStatus,
  PaymentTransactionType,
  SavedPaymentMethod,
} from "../db/types.js";
import { notifyWorkerSettlementReceived } from "./notification.js";
import {
  TINKOFF_CONFIG,
  callAcquiringApi,
  callBusinessApi,
  callE2CApi,
} from "./tinkoff.js";
import { cashSettingsService } from "./cash-settings.service.js";
import { workerWalletService } from "./worker-wallet.service.js";

// ========================================================
// TYPES & T-BANK RESPONSE INTERFACES
// ========================================================
export type CardPurpose = "PAYMENT" | "PAYOUT";
export type CardPurposeFilter = CardPurpose | "ALL";

interface TinkoffAddCardResponse {
  Success: boolean;
  PaymentURL: string;
  RequestKey: string;
}

interface TinkoffCardItem {
  CardId: string | number;
  Pan: string;
  ExpDate?: string;
  Status: string;
  RebillId?: string | number;
}

interface TinkoffE2CInitResponse {
  Success: boolean;
  PaymentId: string | number;
  Status: string;
}

interface TinkoffAcquiringInitResponse {
  Success: boolean;
  ErrorCode?: string;
  Message?: string;
  Details?: string;
  Status?: string;
  PaymentId: string | number;
  PaymentURL?: string;
  OrderId?: string;
  Amount?: number;
}

interface TinkoffAcquiringChargeResponse {
  Success: boolean;
  ErrorCode?: string;
  Message?: string;
  Details?: string;
  Status?: string;
  PaymentId?: string | number;
  OrderId?: string;
  Amount?: number;
}

interface TinkoffCancelResponse {
  Success: boolean;
  PaymentId: string | number;
  Status: string;
  OriginalAmount?: number;
  NewAmount?: number;
}

interface TinkoffB2BInvoiceResponse {
  invoiceId: string;
  pdfUrl: string;
}

const UUID_REGEX =
  /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

// Matches:
// - customer_<uuid>         (Customer EACQ)
// - worker_<uuid>           (Worker E2C payout)
// - worker_pay_<uuid>       (Worker EACQ wallet/debt payment)
// - worker_debt_<uuid>      (Legacy worker EACQ debt payment)
const CUSTOMER_KEY_REGEX =
  /^(customer|worker_pay|worker_debt|worker)_([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})$/i;

const CUSTOMER_EXISTS_REGEX =
  /already exists|уже существует|покупатель с таким.*существует|\berror\s*7\b/i;

const CARD_NOT_FOUND_REGEX =
  /not found|не найден|отсутствует|invalid card|error\s*104/i;

export interface SaveCardWebhookResult {
  card: SavedPaymentMethod;
  userId: string;
  roleContext: CardRoleContext;
  wasAutoDefaulted: boolean;
}

// ========================================================
// 1. MONETARY, PURPOSE & FORMATTING HELPERS
// ========================================================

export function kopecksToRubString(kopecks: number): string {
  return (kopecks / 100).toFixed(2);
}

export function rubToKopecks(rub: string | number): number {
  const num = Number(rub);
  if (!Number.isFinite(num)) {
    throw new Error(`Invalid ruble amount: ${String(rub)}`);
  }
  return Math.round(num * 100);
}

export function calculateSafeDealSplit(
  budgetRub: number,
  commissionBps: number = TINKOFF_CONFIG.commissionRateBps,
) {
  const totalKopecks = rubToKopecks(budgetRub);
  const commissionKopecks = Math.round((totalKopecks * commissionBps) / 10000);
  const workerPayoutKopecks = totalKopecks - commissionKopecks;

  if (totalKopecks <= 0 || commissionKopecks < 0 || workerPayoutKopecks <= 0) {
    throw new Error("Invalid job budget for Safe Deal split");
  }

  return {
    totalKopecks,
    commissionKopecks,
    workerPayoutKopecks,
    totalRub: kopecksToRubString(totalKopecks),
    commissionRub: kopecksToRubString(commissionKopecks),
    workerPayoutRub: kopecksToRubString(workerPayoutKopecks),
    commissionBps,
  };
}

function formatRussianPhone(phone?: string | null): string | null {
  const digits = (phone ?? "").replace(/\D/g, "");
  if (digits.length === 11 && digits.startsWith("8")) {
    return `+7${digits.slice(1)}`;
  }
  if (digits.length === 11 && digits.startsWith("7")) {
    return `+${digits}`;
  }
  if (digits.length === 10) {
    return `+7${digits}`;
  }
  return null;
}

function detectCardType(pan: string): string | null {
  const clean = pan.replace(/\D/g, "");
  if (clean.startsWith("220")) return "MIR";
  if (clean.startsWith("4")) return "VISA";
  if (clean.startsWith("5") || clean.startsWith("2")) return "MASTERCARD";
  return null;
}

function resolveEffectivePurpose(
  roleContext: CardRoleContext,
  purpose?: CardPurpose,
): CardPurpose {
  if (roleContext === "CUSTOMER") return "PAYMENT";
  return purpose ?? "PAYMENT";
}

function getCardProvider(
  roleContext: CardRoleContext,
  purpose?: CardPurpose,
): PaymentProvider {
  const effectivePurpose = resolveEffectivePurpose(roleContext, purpose);
  if (roleContext === "WORKER" && effectivePurpose === "PAYOUT") {
    return "TINKOFF_E2C";
  }
  return "TINKOFF_EACQ";
}

function buildTinkoffCustomerKey(
  userId: string,
  roleContext: CardRoleContext,
  purpose?: CardPurpose,
): string {
  const effectivePurpose = resolveEffectivePurpose(roleContext, purpose);
  if (roleContext === "CUSTOMER") {
    return `customer_${userId}`;
  }
  return effectivePurpose === "PAYOUT"
    ? `worker_${userId}`
    : `worker_pay_${userId}`;
}

function extractWalletBalanceKopeks(snapshot: unknown): number {
  if (!snapshot || typeof snapshot !== "object") return 0;
  const obj = snapshot as Record<string, unknown>;
  const raw = obj.balance_kopeks ?? obj.balanceKopeks ?? 0;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : 0;
}

// ========================================================
// 2. IMMUTABLE FINANCIAL LEDGER HELPER (`payment_transactions`)
// ========================================================

export async function recordLedgerEntry(params: {
  paymentId: string;
  type: PaymentTransactionType;
  amountRub: string;
  status: string;
  providerTxId?: string | null;
  idempotencyKey?: string | null;
  errorCode?: string | null;
  errorMessage?: string | null;
  metadata?: JsonObject | null;
}): Promise<void> {
  const query = db.insertInto("payment_transactions").values({
    payment_id: params.paymentId,
    type: params.type,
    amount: params.amountRub,
    status: params.status,
    provider_tx_id: params.providerTxId ?? null,
    idempotency_key: params.idempotencyKey ?? null,
    error_code: params.errorCode ?? null,
    error_message: params.errorMessage ?? null,
    metadata: params.metadata ?? null,
  });

  if (params.idempotencyKey) {
    await query
      .onConflict((oc) =>
        oc
          .column("idempotency_key")
          .where("idempotency_key", "is not", null)
          .doNothing(),
      )
      .execute();
  } else {
    await query.execute();
  }
}

// ========================================================
// 3. 54-FZ RECEIPT BUILDERS
// ========================================================

interface AgentReceiptParams {
  customerEmail?: string | null;
  customerPhone?: string | null;
  jobDescription: string;
  workerName: string;
  workerPhone: string;
  workerInn: string;
  workerPayoutKopecks: number;
  commissionKopecks: number;
}

export function buildAgentFiscalReceipt(params: AgentReceiptParams) {
  const formattedCustomerPhone = formatRussianPhone(params.customerPhone);
  const formattedWorkerPhone = formatRussianPhone(params.workerPhone);

  const items: Array<Record<string, unknown>> = [
    {
      Name: `Услуга исполнителя: ${params.jobDescription.slice(0, 80)}`,
      Price: params.workerPayoutKopecks,
      Quantity: 1,
      Amount: params.workerPayoutKopecks,
      PaymentMethod: "full_payment",
      PaymentObject: "service",
      Tax: "none",
      AgentData: {
        AgentSign: "another",
      },
      SupplierInfo: {
        ...(formattedWorkerPhone ? { Phones: [formattedWorkerPhone] } : {}),
        Name: params.workerName.slice(0, 200),
        Inn: params.workerInn,
      },
    },
  ];

  if (params.commissionKopecks > 0) {
    items.push({
      Name: "Комиссия сервиса Klinciti за организацию заказа",
      Price: params.commissionKopecks,
      Quantity: 1,
      Amount: params.commissionKopecks,
      PaymentMethod: "full_payment",
      PaymentObject: "service",
      Tax: TINKOFF_CONFIG.platformVat,
    });
  }

  return {
    ...(params.customerEmail ? { Email: params.customerEmail } : {}),
    ...(formattedCustomerPhone ? { Phone: formattedCustomerPhone } : {}),
    Taxation: TINKOFF_CONFIG.platformTaxSystem,
    Items: items,
  };
}

export function buildCommissionDebtReceipt(params: {
  workerEmail?: string | null;
  workerPhone?: string | null;
  amountKopeks: number;
  orderId: string;
}) {
  const formattedPhone = formatRussianPhone(params.workerPhone);
  if (!params.workerEmail && !formattedPhone) {
    return undefined;
  }

  return {
    ...(params.workerEmail ? { Email: params.workerEmail } : {}),
    ...(formattedPhone ? { Phone: formattedPhone } : {}),
    Taxation: TINKOFF_CONFIG.platformTaxSystem,
    Items: [
      {
        Name: `Комиссия сервиса Klinciti (${params.orderId})`.slice(0, 128),
        Price: params.amountKopeks,
        Quantity: 1,
        Amount: params.amountKopeks,
        PaymentMethod: "full_payment",
        PaymentObject: "service",
        Tax: TINKOFF_CONFIG.platformVat,
      },
    ],
  };
}

export function buildWalletTopUpReceipt(params: {
  workerEmail?: string | null;
  workerPhone?: string | null;
  amountKopeks: number;
  orderId: string;
}) {
  const formattedPhone = formatRussianPhone(params.workerPhone);
  if (!params.workerEmail && !formattedPhone) {
    return undefined;
  }

  return {
    ...(params.workerEmail ? { Email: params.workerEmail } : {}),
    ...(formattedPhone ? { Phone: formattedPhone } : {}),
    Taxation: TINKOFF_CONFIG.platformTaxSystem,
    Items: [
      {
        Name: `Пополнение баланса исполнителя Klinciti (${params.orderId})`.slice(
          0,
          128,
        ),
        Price: params.amountKopeks,
        Quantity: 1,
        Amount: params.amountKopeks,
        PaymentMethod: "advance",
        PaymentObject: "payment",
        Tax: TINKOFF_CONFIG.platformVat,
      },
    ],
  };
}

// ========================================================
// 4. CARD LINKING (`saved_payment_methods`)
// ========================================================

export async function saveLinkedCardFromWebhook(params: {
  customerKey: string;
  expectedRole: CardRoleContext;
  provider: PaymentProvider;
  cardId: string;
  panMask: string;
  expDate?: string | null;
  rebillId?: string | null;
}): Promise<SaveCardWebhookResult | null> {
  const match = CUSTOMER_KEY_REGEX.exec(params.customerKey.trim());
  if (!match) {
    return null;
  }

  const prefix = match[1].toLowerCase();
  const userId = match[2];
  const parsedRole: CardRoleContext =
    prefix === "customer" ? "CUSTOMER" : "WORKER";

  // Prevent cross-terminal spoofing:
  // - E2C terminal may ONLY write `worker_<uuid>` payout cards
  // - EACQ terminal may write `customer_<uuid>`, `worker_pay_<uuid>`, or `worker_debt_<uuid>`
  if (parsedRole !== params.expectedRole) {
    return null;
  }
  if (params.provider === "TINKOFF_E2C" && prefix !== "worker") {
    return null;
  }
  if (params.provider === "TINKOFF_EACQ" && prefix === "worker") {
    return null;
  }

  const userExists = await db
    .selectFrom("users")
    .select("id")
    .where("id", "=", userId)
    .where("deleted_at", "is", null)
    .executeTakeFirst();

  if (!userExists) {
    return null;
  }

  const cardType = detectCardType(params.panMask);
  const now = new Date();
  const cleanRebillId = params.rebillId?.trim() || null;

  return await db.transaction().execute(async (trx) => {
    const existingDefault = await trx
      .selectFrom("saved_payment_methods")
      .select(["id", "token"])
      .where("user_id", "=", userId)
      .where("role_context", "=", parsedRole)
      .where("provider", "=", params.provider)
      .where("is_active", "=", true)
      .where("is_default", "=", true)
      .executeTakeFirst();

    const shouldBeDefault =
      !existingDefault || existingDefault.token === params.cardId;

    const saved = await trx
      .insertInto("saved_payment_methods")
      .values({
        user_id: userId,
        role_context: parsedRole,
        provider: params.provider,
        provider_customer_key: params.customerKey.trim(),
        token: params.cardId,
        rebill_id: cleanRebillId,
        card_mask: params.panMask,
        card_type: cardType,
        exp_date: params.expDate ?? null,
        is_default: shouldBeDefault,
        is_active: true,
        updated_at: now,
      })
      .onConflict((oc) =>
        oc
          .columns(["user_id", "role_context", "provider", "token"])
          .doUpdateSet({
            provider_customer_key: params.customerKey.trim(),
            card_mask: params.panMask,
            card_type: cardType,
            exp_date: params.expDate ?? null,
            ...(cleanRebillId ? { rebill_id: cleanRebillId } : {}),
            is_active: true,
            ...(shouldBeDefault ? { is_default: true } : {}),
            updated_at: now,
          }),
      )
      .returningAll()
      .executeTakeFirstOrThrow();

    return {
      card: saved,
      userId,
      roleContext: parsedRole,
      wasAutoDefaulted: !existingDefault && shouldBeDefault,
    };
  });
}

export async function ensureTinkoffCustomer(
  userId: string,
  roleContext: CardRoleContext,
  email?: string | null,
  phone?: string | null,
  purpose?: CardPurpose,
): Promise<string> {
  const provider = getCardProvider(roleContext, purpose);
  const customerKey = buildTinkoffCustomerKey(userId, roleContext, purpose);
  const formattedPhone = formatRussianPhone(phone);

  const payload: Record<string, unknown> = {
    CustomerKey: customerKey,
    ...(email ? { Email: email } : {}),
    ...(formattedPhone ? { Phone: formattedPhone } : {}),
  };

  const apiCall = provider === "TINKOFF_EACQ" ? callAcquiringApi : callE2CApi;

  try {
    await apiCall("AddCustomer", payload);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!CUSTOMER_EXISTS_REGEX.test(msg)) {
      await apiCall("GetCustomer", { CustomerKey: customerKey });
    }
  }

  return customerKey;
}

export async function initiateCardLinking(params: {
  userId: string;
  roleContext: CardRoleContext;
  purpose?: CardPurpose;
  email?: string | null;
  phone?: string | null;
}) {
  const effectivePurpose = resolveEffectivePurpose(
    params.roleContext,
    params.purpose,
  );
  const provider = getCardProvider(params.roleContext, effectivePurpose);

  const customerKey = await ensureTinkoffCustomer(
    params.userId,
    params.roleContext,
    params.email,
    params.phone,
    effectivePurpose,
  );

  // 3DSHOLD verifies card ownership with 3-D Secure + 1 RUB temporary hold
  const requestPayload = {
    CustomerKey: customerKey,
    CheckType: "3DSHOLD",
    NotificationURL: `${TINKOFF_CONFIG.webhookBaseUrl}/api/payments/tinkoff/card-webhook`,
  };

  const result =
    provider === "TINKOFF_EACQ"
      ? await callAcquiringApi<TinkoffAddCardResponse>(
          "AddCard",
          requestPayload,
        )
      : await callE2CApi<TinkoffAddCardResponse>("AddCard", requestPayload);

  return {
    paymentUrl: result.PaymentURL,
    requestKey: result.RequestKey,
    customerKey,
    provider,
    purpose: effectivePurpose,
  };
}

async function syncRemoteCardsForKey(params: {
  userId: string;
  roleContext: CardRoleContext;
  provider: PaymentProvider;
  customerKey: string;
}): Promise<void> {
  let remoteCards: TinkoffCardItem[] = [];
  try {
    const res =
      params.provider === "TINKOFF_EACQ"
        ? await callAcquiringApi<TinkoffCardItem[]>("GetCardList", {
            CustomerKey: params.customerKey,
          })
        : await callE2CApi<TinkoffCardItem[]>("GetCardList", {
            CustomerKey: params.customerKey,
          });
    remoteCards = Array.isArray(res) ? res : [];
  } catch {
    return;
  }

  const activeRemote = remoteCards.filter((c) => c.Status === "A");
  if (activeRemote.length === 0) return;

  const now = new Date();
  await db.transaction().execute(async (trx) => {
    const existingDefault = await trx
      .selectFrom("saved_payment_methods")
      .select(["id"])
      .where("user_id", "=", params.userId)
      .where("role_context", "=", params.roleContext)
      .where("provider", "=", params.provider)
      .where("is_active", "=", true)
      .where("is_default", "=", true)
      .executeTakeFirst();

    let hasDefault = Boolean(existingDefault);

    for (const card of activeRemote) {
      const cardToken = String(card.CardId);
      const rebillId =
        card.RebillId !== undefined && card.RebillId !== null
          ? String(card.RebillId).trim() || null
          : null;
      const shouldBeDefault = !hasDefault;

      await trx
        .insertInto("saved_payment_methods")
        .values({
          user_id: params.userId,
          role_context: params.roleContext,
          provider: params.provider,
          provider_customer_key: params.customerKey,
          token: cardToken,
          rebill_id: rebillId,
          card_mask: card.Pan,
          card_type: detectCardType(card.Pan),
          exp_date: card.ExpDate ?? null,
          is_default: shouldBeDefault,
          is_active: true,
          updated_at: now,
        })
        .onConflict((oc) =>
          oc
            .columns(["user_id", "role_context", "provider", "token"])
            .doUpdateSet({
              provider_customer_key: params.customerKey,
              card_mask: card.Pan,
              card_type: detectCardType(card.Pan),
              exp_date: card.ExpDate ?? null,
              ...(rebillId ? { rebill_id: rebillId } : {}),
              is_active: true,
              ...(shouldBeDefault ? { is_default: true } : {}),
              updated_at: now,
            }),
        )
        .execute();

      if (shouldBeDefault) hasDefault = true;
    }
  });
}

export async function syncAndListUserCards(
  userId: string,
  roleContext: CardRoleContext,
  purpose?: CardPurposeFilter,
): Promise<SavedPaymentMethod[]> {
  const effectiveFilter: CardPurposeFilter =
    roleContext === "CUSTOMER" ? "PAYMENT" : (purpose ?? "PAYMENT");

  const syncTargets: Array<{
    provider: PaymentProvider;
    customerKey: string;
  }> = [];

  if (roleContext === "CUSTOMER") {
    syncTargets.push({
      provider: "TINKOFF_EACQ",
      customerKey: `customer_${userId}`,
    });
  } else {
    if (effectiveFilter === "PAYMENT" || effectiveFilter === "ALL") {
      syncTargets.push(
        { provider: "TINKOFF_EACQ", customerKey: `worker_pay_${userId}` },
        { provider: "TINKOFF_EACQ", customerKey: `worker_debt_${userId}` },
      );
    }
    if (effectiveFilter === "PAYOUT" || effectiveFilter === "ALL") {
      syncTargets.push({
        provider: "TINKOFF_E2C",
        customerKey: `worker_${userId}`,
      });
    }
  }

  await Promise.all(
    syncTargets.map((target) =>
      syncRemoteCardsForKey({
        userId,
        roleContext,
        provider: target.provider,
        customerKey: target.customerKey,
      }),
    ),
  );

  let query = db
    .selectFrom("saved_payment_methods")
    .selectAll()
    .where("user_id", "=", userId)
    .where("role_context", "=", roleContext)
    .where("is_active", "=", true);

  if (effectiveFilter === "PAYMENT") {
    query = query.where("provider", "=", "TINKOFF_EACQ");
  } else if (effectiveFilter === "PAYOUT") {
    query = query.where("provider", "=", "TINKOFF_E2C");
  }

  return await query
    .orderBy("is_default", "desc")
    .orderBy("created_at", "desc")
    .execute();
}

export async function setDefaultUserCard(
  userId: string,
  roleContext: CardRoleContext,
  localCardId: string,
): Promise<void> {
  await db.transaction().execute(async (trx) => {
    const targetCard = await trx
      .selectFrom("saved_payment_methods")
      .select(["id", "provider"])
      .where("id", "=", localCardId)
      .where("user_id", "=", userId)
      .where("role_context", "=", roleContext)
      .where("is_active", "=", true)
      .executeTakeFirst();

    if (!targetCard) {
      throw new Error("Карта не найдена или неактивна");
    }

    const now = new Date();

    // Clear default only within the same provider scope (EACQ vs E2C stay independent)
    await trx
      .updateTable("saved_payment_methods")
      .set({ is_default: false, updated_at: now })
      .where("user_id", "=", userId)
      .where("role_context", "=", roleContext)
      .where("provider", "=", targetCard.provider)
      .where("is_default", "=", true)
      .execute();

    await trx
      .updateTable("saved_payment_methods")
      .set({ is_default: true, updated_at: now })
      .where("id", "=", targetCard.id)
      .execute();
  });
}

export async function unlinkUserCard(
  userId: string,
  roleContext: CardRoleContext,
  localCardId: string,
): Promise<void> {
  const card = await db
    .selectFrom("saved_payment_methods")
    .selectAll()
    .where("id", "=", localCardId)
    .where("user_id", "=", userId)
    .where("role_context", "=", roleContext)
    .where("is_active", "=", true)
    .executeTakeFirst();

  if (!card) {
    throw new Error("Карта не найдена");
  }

  const payload = {
    CustomerKey: card.provider_customer_key,
    CardId: card.token,
  };

  try {
    if (card.provider === "TINKOFF_EACQ") {
      await callAcquiringApi("RemoveCard", payload);
    } else {
      await callE2CApi("RemoveCard", payload);
    }
  } catch (err: unknown) {
    // Allow local deactivation if T-Bank already removed the card or row holds a legacy RebillId-only token
    const msg = err instanceof Error ? err.message : String(err);
    if (!CARD_NOT_FOUND_REGEX.test(msg)) {
      throw err;
    }
  }

  await db.transaction().execute(async (trx) => {
    const now = new Date();

    await trx
      .updateTable("saved_payment_methods")
      .set({ is_active: false, is_default: false, updated_at: now })
      .where("id", "=", localCardId)
      .execute();

    // Promote the newest remaining active card of the same provider if the default was removed
    if (card.is_default) {
      const fallbackCard = await trx
        .selectFrom("saved_payment_methods")
        .select(["id"])
        .where("user_id", "=", userId)
        .where("role_context", "=", roleContext)
        .where("provider", "=", card.provider)
        .where("is_active", "=", true)
        .orderBy("created_at", "desc")
        .executeTakeFirst();

      if (fallbackCard) {
        await trx
          .updateTable("saved_payment_methods")
          .set({ is_default: true, updated_at: now })
          .where("id", "=", fallbackCard.id)
          .execute();
      }
    }
  });
}

// ========================================================
// 5. NOMINAL ACCOUNT E2C PAYOUT TO WORKER'S LINKED CARD
// ========================================================

export async function executeNominalAccountPayout(paymentId: string): Promise<{
  skipped: boolean;
  payoutTxId?: string;
}> {
  const locked = await db.transaction().execute(async (trx) => {
    const payment = await trx
      .selectFrom("payments")
      .selectAll()
      .where("id", "=", paymentId)
      .forUpdate()
      .executeTakeFirst();

    if (!payment) {
      throw new Error("Payment record not found");
    }

    if (
      payment.payout_status === "PROCESSING" ||
      payment.payout_status === "PAID_OUT"
    ) {
      return null;
    }

    if (!payment.worker_id) {
      throw new Error(`Payment ${paymentId} has no assigned worker`);
    }

    if (!payment.deal_id) {
      throw new Error(`Payment ${paymentId} is missing T-Bank DealId`);
    }

    // Strictly select E2C payout card (never EACQ debt/top-up card)
    const workerCard = await trx
      .selectFrom("saved_payment_methods")
      .selectAll()
      .where("user_id", "=", payment.worker_id)
      .where("role_context", "=", "WORKER")
      .where("provider", "=", "TINKOFF_E2C")
      .where("is_active", "=", true)
      .orderBy("is_default", "desc")
      .orderBy("created_at", "desc")
      .executeTakeFirst();

    if (!workerCard) {
      throw new Error(
        `Worker ${payment.worker_id} has no active payout card linked in E2C`,
      );
    }

    await trx
      .updateTable("payments")
      .set({
        payout_status: "PROCESSING",
        payout_card_id: workerCard.token,
        error_code: null,
        error_message: null,
        updated_at: new Date(),
      })
      .where("id", "=", paymentId)
      .execute();

    return { payment, payoutCardToken: workerCard.token };
  });

  if (!locked) return { skipped: true };

  const { payment, payoutCardToken } = locked;
  const payoutAmountKopecks = rubToKopecks(payment.net_amount);

  try {
    const initRes = await callE2CApi<TinkoffE2CInitResponse>("Init", {
      OrderId: `payout_${payment.id}_${Date.now()}`,
      CardId: payoutCardToken,
      Amount: payoutAmountKopecks,
      DealId: payment.deal_id,
      FinalPayout: true,
      NotificationURL: `${TINKOFF_CONFIG.webhookBaseUrl}/api/payments/tinkoff/e2c-webhook`,
    });

    const payoutTxId = String(initRes.PaymentId);

    await db
      .updateTable("payments")
      .set({
        payout_tx_id: payoutTxId,
        updated_at: new Date(),
      })
      .where("id", "=", payment.id)
      .execute();

    await recordLedgerEntry({
      paymentId: payment.id,
      type: "PAYOUT",
      amountRub: payment.net_amount,
      status: "PROCESSING",
      providerTxId: payoutTxId,
      idempotencyKey: `payout_init_${payoutTxId}`,
      metadata: {
        dealId: payment.deal_id,
        cardId: payoutCardToken,
        finalPayout: true,
      },
    });

    await callE2CApi("Payment", { PaymentId: payoutTxId });

    return { skipped: false, payoutTxId };
  } catch (err: unknown) {
    const errMsg = err instanceof Error ? err.message : String(err);

    await db
      .updateTable("payments")
      .set({
        payout_status: "FAILED",
        error_message: errMsg,
        updated_at: new Date(),
      })
      .where("id", "=", payment.id)
      .execute();

    await recordLedgerEntry({
      paymentId: payment.id,
      type: "PAYOUT",
      amountRub: payment.net_amount,
      status: "FAILED",
      errorMessage: errMsg,
    });

    throw err;
  }
}

// ========================================================
// 6. B2B INVOICE CREATION FOR IP / OOO CUSTOMERS
// ========================================================

export async function createB2BInvoiceForJob(params: {
  jobId: string;
  customerId: string;
  payerLegalType: LegalEntityType;
  payerName: string;
  payerInn: string;
  payerKpp?: string;
  payerEmail?: string;
}) {
  if (params.payerLegalType === "OOO" && params.payerInn.length !== 10) {
    throw new Error("OOO INN must be exactly 10 digits");
  }
  if (
    params.payerLegalType === "OOO" &&
    (!params.payerKpp || params.payerKpp.length !== 9)
  ) {
    throw new Error("OOO KPP is required and must be 9 digits");
  }
  if (params.payerLegalType === "IP" && params.payerInn.length !== 12) {
    throw new Error("IP INN must be exactly 12 digits");
  }

  const job = await db
    .selectFrom("jobs")
    .select([
      "id",
      "customer_id",
      "worker_id",
      "budget",
      "status",
      "payment_status",
      "description",
    ])
    .where("id", "=", params.jobId)
    .where("customer_id", "=", params.customerId)
    .executeTakeFirst();

  if (!job) throw new Error("Job not found");
  if (job.payment_status === "PAID" || job.payment_status === "CAPTURED") {
    throw new Error("Job is already paid");
  }
  if (!job.budget || Number(job.budget) <= 0) {
    throw new Error("Job budget must be agreed before issuing an invoice");
  }

  const split = calculateSafeDealSplit(Number(job.budget));
  const invoiceNumber = `KL-${Date.now().toString().slice(-8)}`;
  const dueDate = new Date(Date.now() + 5 * 24 * 60 * 60 * 1000)
    .toISOString()
    .split("T")[0];

  const tbankInvoice = await callBusinessApi<TinkoffB2BInvoiceResponse>(
    "POST",
    "/invoice/send",
    {
      invoiceNumber,
      dueDate,
      accountNumber: TINKOFF_CONFIG.platformAccountNumber,
      payer: {
        name: params.payerName,
        inn: params.payerInn,
        ...(params.payerKpp ? { kpp: params.payerKpp } : {}),
      },
      ...(params.payerEmail
        ? { contacts: [{ email: params.payerEmail }] }
        : {}),
      items: [
        {
          name: `Возмещение стоимости услуг исполнителя по агентскому договору (Заказ #${job.id.slice(0, 8)})`,
          price: Number(split.workerPayoutRub),
          unit: "усл",
          vat: "None",
          amount: 1,
        },
        {
          name: `Агентское вознаграждение сервиса Klinciti (Заказ #${job.id.slice(0, 8)})`,
          price: Number(split.commissionRub),
          unit: "усл",
          vat: TINKOFF_CONFIG.platformVat === "none" ? "None" : "20",
          amount: 1,
        },
      ],
    },
  );

  const payment = await db
    .insertInto("payments")
    .values({
      job_id: job.id,
      customer_id: params.customerId,
      worker_id: job.worker_id,
      amount: split.totalRub,
      currency: "RUB",
      platform_fee: split.commissionRub,
      net_amount: split.workerPayoutRub,
      commission_rate_bps: split.commissionBps,
      status: "PENDING",
      payment_method: "B2B_INVOICE",
      provider: "TINKOFF_BUSINESS",
      provider_tx_id: tbankInvoice.invoiceId,
      payment_url: tbankInvoice.pdfUrl,
      payout_status: "NOT_INITIATED",
      invoice_number: invoiceNumber,
      invoice_id: tbankInvoice.invoiceId,
      invoice_pdf_url: tbankInvoice.pdfUrl,
      payer_legal_type: params.payerLegalType,
      payer_name: params.payerName,
      payer_inn: params.payerInn,
      payer_kpp: params.payerKpp ?? null,
      idempotency_key: `b2b_${job.id}_${randomUUID()}`,
      metadata: {
        dueDate,
        payerEmail: params.payerEmail ?? null,
      },
    })
    .returningAll()
    .executeTakeFirstOrThrow();

  await recordLedgerEntry({
    paymentId: payment.id,
    type: "B2B_INVOICE_ISSUED",
    amountRub: split.totalRub,
    status: "PENDING",
    providerTxId: tbankInvoice.invoiceId,
    idempotencyKey: `b2b_issued_${payment.id}`,
    metadata: {
      invoiceNumber,
      payerInn: params.payerInn,
      payerLegalType: params.payerLegalType,
    },
  });

  await db
    .updateTable("jobs")
    .set({
      payment_method: "B2B_INVOICE",
      updated_at: new Date(),
    })
    .where("id", "=", job.id)
    .execute();

  return {
    paymentId: payment.id,
    invoiceNumber,
    invoiceId: tbankInvoice.invoiceId,
    pdfUrl: tbankInvoice.pdfUrl,
    dueDate,
    totalRub: Number(split.totalRub),
    commissionRub: Number(split.commissionRub),
  };
}

// ========================================================
// 7. REFUNDS (`refunds` TABLE + T-BANK ACQUIRING CANCEL)
// ========================================================

export async function initiateRefund(params: {
  paymentId: string;
  amountRub?: number;
  reason: string;
  adminUserId: string;
}): Promise<{
  refundId: string;
  refundedRub: string;
  newPaymentStatus: PaymentStatus;
}> {
  const payment: Payment | undefined = await db
    .selectFrom("payments")
    .selectAll()
    .where("id", "=", params.paymentId)
    .executeTakeFirst();

  if (!payment) {
    throw new Error("Payment not found");
  }

  if (payment.provider !== "TINKOFF_EACQ" || !payment.provider_tx_id) {
    throw new Error(
      "Automated refunds are only supported for T-Bank card payments",
    );
  }

  if (
    payment.status !== "PAID" &&
    payment.status !== "CAPTURED" &&
    payment.status !== "AUTHORIZED" &&
    payment.status !== "PARTIALLY_REFUNDED"
  ) {
    throw new Error(`Payment in status ${payment.status} cannot be refunded`);
  }

  if (payment.payout_status === "PAID_OUT") {
    throw new Error(
      "Cannot auto-refund after funds were already paid out to the worker",
    );
  }

  const existingRefunds = await db
    .selectFrom("refunds")
    .select("amount")
    .where("payment_id", "=", payment.id)
    .where("status", "in", ["PENDING", "PROCESSING", "SUCCEEDED"])
    .execute();

  const alreadyRefundedKopecks = existingRefunds.reduce(
    (sum, r) => sum + rubToKopecks(r.amount),
    0,
  );
  const totalPaidKopecks = rubToKopecks(payment.amount);
  const remainingKopecks = totalPaidKopecks - alreadyRefundedKopecks;

  if (remainingKopecks <= 0) {
    throw new Error("Payment has already been fully refunded");
  }

  const requestedKopecks =
    params.amountRub !== undefined
      ? rubToKopecks(params.amountRub)
      : remainingKopecks;

  if (requestedKopecks <= 0 || requestedKopecks > remainingKopecks) {
    throw new Error(
      `Refund amount must be between 0.01 and ${kopecksToRubString(remainingKopecks)} RUB`,
    );
  }

  const refundAmountRub = kopecksToRubString(requestedKopecks);

  const refundRow = await db
    .insertInto("refunds")
    .values({
      payment_id: payment.id,
      amount: refundAmountRub,
      reason: params.reason,
      status: "PROCESSING",
      created_by: params.adminUserId,
      metadata: {
        originalPaymentId: payment.provider_tx_id,
      },
    })
    .returningAll()
    .executeTakeFirstOrThrow();

  try {
    const cancelRes = await callAcquiringApi<TinkoffCancelResponse>("Cancel", {
      PaymentId: payment.provider_tx_id,
      Amount: requestedKopecks,
    });

    const isFullRefund = requestedKopecks === remainingKopecks;
    const newPaymentStatus: PaymentStatus = isFullRefund
      ? "REFUNDED"
      : "PARTIALLY_REFUNDED";

    await db.transaction().execute(async (trx) => {
      const now = new Date();

      await trx
        .updateTable("refunds")
        .set({
          status: "SUCCEEDED",
          provider_refund_id: String(cancelRes.PaymentId),
          updated_at: now,
        })
        .where("id", "=", refundRow.id)
        .execute();

      await trx
        .updateTable("payments")
        .set({
          status: newPaymentStatus,
          updated_at: now,
        })
        .where("id", "=", payment.id)
        .execute();

      if (payment.job_id) {
        await trx
          .updateTable("jobs")
          .set({
            payment_status: newPaymentStatus,
            updated_at: now,
          })
          .where("id", "=", payment.job_id)
          .execute();
      }
    });

    await recordLedgerEntry({
      paymentId: payment.id,
      type: "REFUND",
      amountRub: refundAmountRub,
      status: "SUCCEEDED",
      providerTxId: String(cancelRes.PaymentId),
      idempotencyKey: `refund_${refundRow.id}`,
      metadata: {
        refundId: refundRow.id,
        reason: params.reason,
        adminUserId: params.adminUserId,
      },
    });

    return {
      refundId: refundRow.id,
      refundedRub: refundAmountRub,
      newPaymentStatus,
    };
  } catch (err: unknown) {
    const errMsg = err instanceof Error ? err.message : String(err);

    await db
      .updateTable("refunds")
      .set({
        status: "FAILED",
        metadata: {
          error: errMsg,
        },
        updated_at: new Date(),
      })
      .where("id", "=", refundRow.id)
      .execute();

    await recordLedgerEntry({
      paymentId: payment.id,
      type: "REFUND",
      amountRub: refundAmountRub,
      status: "FAILED",
      errorMessage: errMsg,
    });

    throw err;
  }
}

// ========================================================
// 8. WORKER COMMISSION DEBT PAYMENT & WALLET TOP-UP (ACQUIRING v2)
// ========================================================

/**
 * Lists worker's saved Acquiring v2 cards usable for commission debt payment
 * and wallet top-up. Distinct from E2C payout cards.
 */
export async function listWorkerDebtPaymentCards(
  workerId: string,
): Promise<SavedPaymentMethod[]> {
  return await syncAndListUserCards(workerId, "WORKER", "PAYMENT");
}

async function resolveWorkerEacqCard(
  workerId: string,
  requestedCardId: string,
): Promise<SavedPaymentMethod | undefined> {
  const isUuid = UUID_REGEX.test(requestedCardId);
  return await db
    .selectFrom("saved_payment_methods")
    .selectAll()
    .where("user_id", "=", workerId)
    .where("role_context", "=", "WORKER")
    .where("provider", "=", "TINKOFF_EACQ")
    .where("is_active", "=", true)
    .where((eb) =>
      isUuid
        ? eb.or([
            eb("id", "=", requestedCardId),
            eb("token", "=", requestedCardId),
          ])
        : eb.or([
            eb("token", "=", requestedCardId),
            eb("rebill_id", "=", requestedCardId),
          ]),
    )
    .executeTakeFirst();
}

/**
 * Saves or updates a worker EACQ card after a confirmed recurrent payment.
 */
async function upsertWorkerEacqRebillCardInTx(
  trx: Transaction<GarbageDisposerDatabase>,
  params: {
    workerId: string;
    customerKey: string;
    rebillId: string;
    cardId?: string | null;
    pan: string;
    expDate?: string | null;
  },
): Promise<void> {
  const now = new Date();
  const cardType = detectCardType(params.pan);
  const tokenValue = params.cardId?.trim() || params.rebillId;

  const existingDefault = await trx
    .selectFrom("saved_payment_methods")
    .select(["id"])
    .where("user_id", "=", params.workerId)
    .where("role_context", "=", "WORKER")
    .where("provider", "=", "TINKOFF_EACQ")
    .where("is_active", "=", true)
    .where("is_default", "=", true)
    .executeTakeFirst();

  await trx
    .insertInto("saved_payment_methods")
    .values({
      user_id: params.workerId,
      role_context: "WORKER",
      provider: "TINKOFF_EACQ",
      provider_customer_key: params.customerKey,
      token: tokenValue,
      rebill_id: params.rebillId,
      card_mask: params.pan,
      card_type: cardType,
      exp_date: params.expDate ?? null,
      is_default: !existingDefault,
      is_active: true,
      updated_at: now,
    })
    .onConflict((oc) =>
      oc.columns(["user_id", "role_context", "provider", "token"]).doUpdateSet({
        provider_customer_key: params.customerKey,
        rebill_id: params.rebillId,
        card_mask: params.pan,
        card_type: cardType,
        exp_date: params.expDate ?? null,
        is_active: true,
        updated_at: now,
      }),
    )
    .execute();
}

/**
 * Atomic idempotent settlement for worker commission debt payments.
 */
export async function settleConfirmedWorkerDebtPayment(params: {
  orderId: string;
  tbankPaymentId: string;
  paidAmountKopeks: number;
  rebillId?: string;
  cardId?: string;
  pan?: string;
  expDate?: string;
}) {
  const cashConfig = await cashSettingsService.getConfig();

  const outcome = await db.transaction().execute(async (trx) => {
    const payment = await trx
      .selectFrom("worker_debt_payments")
      .selectAll()
      .where("order_id", "=", params.orderId)
      .forUpdate()
      .executeTakeFirst();

    if (!payment) {
      return { found: false as const, alreadyConfirmed: false as const };
    }

    if (payment.status === "CONFIRMED") {
      return {
        found: true as const,
        alreadyConfirmed: true as const,
        workerId: payment.worker_id,
        amountKopeks: payment.amount_kopeks,
        orderId: payment.order_id,
        walletSnapshot: null,
      };
    }

    if (params.paidAmountKopeks !== payment.amount_kopeks) {
      throw new Error(
        `Amount mismatch for ${params.orderId}: expected ${payment.amount_kopeks}, got ${params.paidAmountKopeks}`,
      );
    }

    const now = new Date();

    await trx
      .updateTable("worker_debt_payments")
      .set({
        status: "CONFIRMED",
        tbank_payment_id: params.tbankPaymentId,
        paid_at: now,
        updated_at: now,
      })
      .where("id", "=", payment.id)
      .execute();

    const walletSnapshot = await workerWalletService.applyLedgerEntryInTx(
      trx,
      {
        workerId: payment.worker_id,
        entryType: "DEBT_SETTLEMENT",
        amountKopeks: payment.amount_kopeks,
        idempotencyKey: `tbank_debt:${payment.order_id}`,
        createdBy: payment.worker_id,
        note: `Оплата комиссии картой (${payment.order_id})`,
        metadata: {
          tbankPaymentId: params.tbankPaymentId,
          orderId: payment.order_id,
          pan: params.pan ?? null,
        },
      },
      cashConfig,
    );

    if (payment.save_card && params.rebillId && params.pan) {
      await upsertWorkerEacqRebillCardInTx(trx, {
        workerId: payment.worker_id,
        customerKey: `worker_pay_${payment.worker_id}`,
        rebillId: params.rebillId,
        cardId: params.cardId ?? null,
        pan: params.pan,
        expDate: params.expDate ?? null,
      });
    }

    return {
      found: true as const,
      alreadyConfirmed: false as const,
      workerId: payment.worker_id,
      amountKopeks: payment.amount_kopeks,
      orderId: payment.order_id,
      walletSnapshot,
    };
  });

  if (outcome.found && !outcome.alreadyConfirmed && outcome.walletSnapshot) {
    await workerWalletService.publishPostCommitEvents(outcome.walletSnapshot);

    await notifyWorkerSettlementReceived({
      workerId: outcome.workerId,
      amountKopeks: outcome.amountKopeks,
      newBalanceKopeks: extractWalletBalanceKopeks(outcome.walletSnapshot),
      reference: outcome.orderId,
    });
  }

  return outcome;
}

/**
 * Initiates a worker commission debt payment via T-Bank Acquiring v2.
 */
export async function initiateWorkerDebtPayment(params: {
  workerId: string;
  amountKopeks: number;
  cardId?: string;
  saveCard: boolean;
}) {
  const [worker, wallet] = await Promise.all([
    db
      .selectFrom("users")
      .select(["id", "email", "mobile"])
      .where("id", "=", params.workerId)
      .where("deleted_at", "is", null)
      .executeTakeFirst(),
    db
      .selectFrom("worker_wallets")
      .select(["worker_id", "balance_kopeks"])
      .where("worker_id", "=", params.workerId)
      .executeTakeFirst(),
  ]);

  if (!worker) {
    throw new Error("Исполнитель не найден");
  }

  const balanceKopeks = wallet ? Number(wallet.balance_kopeks) : 0;
  const currentDebtKopeks =
    Number.isFinite(balanceKopeks) && balanceKopeks < 0 ? -balanceKopeks : 0;

  if (currentDebtKopeks <= 0) {
    throw new Error("У вас нет задолженности по комиссии");
  }

  if (params.amountKopeks < 100) {
    throw new Error("Минимальная сумма оплаты — 1 ₽");
  }

  if (params.amountKopeks > currentDebtKopeks) {
    throw new Error(
      `Сумма оплаты превышает текущую задолженность (${kopecksToRubString(currentDebtKopeks)} ₽)`,
    );
  }

  let savedCard: SavedPaymentMethod | undefined;
  const requestedCardId = params.cardId?.trim();
  if (requestedCardId) {
    savedCard = await resolveWorkerEacqCard(params.workerId, requestedCardId);
    if (!savedCard) {
      throw new Error("Выбранная карта для оплаты не найдена");
    }
  }

  // Prefer explicit rebill_id; fallback to legacy `worker_debt_` rows where token stored RebillId
  const rebillId =
    savedCard?.rebill_id ??
    (savedCard?.provider_customer_key.startsWith("worker_debt_")
      ? savedCard.token
      : null);

  const paymentRowId = randomUUID();
  const orderId = `wdebt_${paymentRowId.replace(/-/g, "").slice(0, 24)}`;
  const customerKey =
    savedCard?.provider_customer_key ||
    (await ensureTinkoffCustomer(
      params.workerId,
      "WORKER",
      worker.email,
      worker.mobile,
      "PAYMENT",
    ));

  const receipt = buildCommissionDebtReceipt({
    workerEmail: worker.email,
    workerPhone: worker.mobile,
    amountKopeks: params.amountKopeks,
    orderId,
  });

  await db
    .insertInto("worker_debt_payments")
    .values({
      id: paymentRowId,
      worker_id: params.workerId,
      order_id: orderId,
      amount_kopeks: params.amountKopeks,
      card_id: savedCard?.id ?? requestedCardId ?? null,
      save_card:
        (!requestedCardId && params.saveCard) ||
        (Boolean(savedCard) && !rebillId),
      status: "NEW",
    })
    .execute();

  let initRes: TinkoffAcquiringInitResponse;
  try {
    initRes = await callAcquiringApi<TinkoffAcquiringInitResponse>("Init", {
      Amount: params.amountKopeks,
      OrderId: orderId,
      Description: `Погашение комиссии Klinciti (${orderId})`,
      CustomerKey: customerKey,
      PayType: "O",
      ...((!requestedCardId && params.saveCard) ||
      (Boolean(savedCard) && !rebillId)
        ? { Recurrent: "Y" }
        : {}),
      NotificationURL: `${TINKOFF_CONFIG.webhookBaseUrl}/api/payments/tinkoff/worker-debt-webhook`,
      ...(TINKOFF_CONFIG.successUrl
        ? { SuccessURL: TINKOFF_CONFIG.successUrl }
        : {}),
      ...(TINKOFF_CONFIG.failUrl ? { FailURL: TINKOFF_CONFIG.failUrl } : {}),
      ...(receipt ? { Receipt: receipt } : {}),
      DATA: {
        workerId: params.workerId,
        purpose: "WORKER_DEBT_SETTLEMENT",
        ...(savedCard ? { savedCardId: savedCard.id } : {}),
      },
    });
  } catch (err: unknown) {
    const errMsg = err instanceof Error ? err.message : String(err);
    await db
      .updateTable("worker_debt_payments")
      .set({
        status: "FAILED",
        error_message: errMsg,
        updated_at: new Date(),
      })
      .where("id", "=", paymentRowId)
      .execute();
    throw err;
  }

  const tbankPaymentId = String(initRes.PaymentId);

  await db
    .updateTable("worker_debt_payments")
    .set({
      tbank_payment_id: tbankPaymentId,
      payment_url: initRes.PaymentURL ?? null,
      updated_at: new Date(),
    })
    .where("id", "=", paymentRowId)
    .execute();

  // Linked recurrent card path: attempt frictionless Charge; fall back to 3DS PaymentURL if needed
  if (rebillId) {
    try {
      const chargeRes = await callAcquiringApi<TinkoffAcquiringChargeResponse>(
        "Charge",
        {
          PaymentId: tbankPaymentId,
          RebillId: rebillId,
        },
      );

      if (chargeRes.Status === "CONFIRMED") {
        const settled = await settleConfirmedWorkerDebtPayment({
          orderId,
          tbankPaymentId,
          paidAmountKopeks: params.amountKopeks,
        });

        return {
          message: "Задолженность по комиссии успешно оплачена",
          status: "CONFIRMED",
          paymentId: tbankPaymentId,
          paymentUrl: null,
          wallet: settled.found ? settled.walletSnapshot : null,
        };
      }
    } catch (err: unknown) {
      if (initRes.PaymentURL) {
        return {
          message: "Подтвердите оплату на странице банка",
          status: "NEW",
          paymentId: tbankPaymentId,
          paymentUrl: initRes.PaymentURL,
          wallet: null,
        };
      }
      const errMsg = err instanceof Error ? err.message : String(err);
      await db
        .updateTable("worker_debt_payments")
        .set({
          status: "FAILED",
          error_message: errMsg,
          updated_at: new Date(),
        })
        .where("id", "=", paymentRowId)
        .execute();
      throw err;
    }
  }

  return {
    message: "Перейдите на страницу банка для завершения оплаты",
    status: initRes.Status || "NEW",
    paymentId: tbankPaymentId,
    paymentUrl: initRes.PaymentURL ?? null,
    wallet: null,
  };
}

/**
 * Atomic idempotent settlement for worker wallet top-ups (`worker_wallet_topups`).
 * Reuses `workerWalletService.applyLedgerEntryInTx` so debt blocks lift automatically
 * and Socket/Redis post-commit events fire consistently.
 */
export async function settleConfirmedWorkerWalletTopUp(params: {
  orderId?: string;
  tbankPaymentId: string;
  paidAmountKopeks: number;
  rebillId?: string;
  cardId?: string;
  pan?: string;
  expDate?: string;
}) {
  const cashConfig = await cashSettingsService.getConfig();

  const outcome = await db.transaction().execute(async (trx) => {
    const query = trx
      .selectFrom("worker_wallet_topups")
      .selectAll()
      .forUpdate();

    const topup = params.orderId
      ? await query.where("order_id", "=", params.orderId).executeTakeFirst()
      : await query
          .where("provider_tx_id", "=", params.tbankPaymentId)
          .executeTakeFirst();

    if (!topup) {
      return { found: false as const, alreadyConfirmed: false as const };
    }

    if (topup.status === "CONFIRMED") {
      return {
        found: true as const,
        alreadyConfirmed: true as const,
        workerId: topup.worker_id,
        amountKopeks: Number(topup.amount_kopeks),
        orderId: topup.order_id,
        walletSnapshot: null,
      };
    }

    const expectedKopeks = Number(topup.amount_kopeks);
    if (params.paidAmountKopeks !== expectedKopeks) {
      throw new Error(
        `Top-up amount mismatch for ${topup.order_id}: expected ${expectedKopeks}, got ${params.paidAmountKopeks}`,
      );
    }

    const now = new Date();

    await trx
      .updateTable("worker_wallet_topups")
      .set({
        status: "CONFIRMED",
        provider_tx_id: params.tbankPaymentId,
        paid_at: now,
        updated_at: now,
      })
      .where("id", "=", topup.id)
      .execute();

    // Uses existing `DEBT_SETTLEMENT` ledger credit entry type (offsets debt & credits positive balance)
    const walletSnapshot = await workerWalletService.applyLedgerEntryInTx(
      trx,
      {
        workerId: topup.worker_id,
        entryType: "DEBT_SETTLEMENT",
        amountKopeks: expectedKopeks,
        idempotencyKey: `tbank_topup:${topup.order_id}`,
        createdBy: topup.worker_id,
        note: `Пополнение кошелька картой (${topup.order_id})`,
        metadata: {
          kind: "WALLET_TOPUP",
          tbankPaymentId: params.tbankPaymentId,
          orderId: topup.order_id,
          pan: params.pan ?? null,
        },
      },
      cashConfig,
    );

    if (topup.save_card && params.rebillId && params.pan) {
      await upsertWorkerEacqRebillCardInTx(trx, {
        workerId: topup.worker_id,
        customerKey: `worker_pay_${topup.worker_id}`,
        rebillId: params.rebillId,
        cardId: params.cardId ?? null,
        pan: params.pan,
        expDate: params.expDate ?? null,
      });
    }

    return {
      found: true as const,
      alreadyConfirmed: false as const,
      workerId: topup.worker_id,
      amountKopeks: expectedKopeks,
      orderId: topup.order_id,
      walletSnapshot,
    };
  });

  if (outcome.found && !outcome.alreadyConfirmed && outcome.walletSnapshot) {
    await workerWalletService.publishPostCommitEvents(outcome.walletSnapshot);

    await notifyWorkerSettlementReceived({
      workerId: outcome.workerId,
      amountKopeks: outcome.amountKopeks,
      newBalanceKopeks: extractWalletBalanceKopeks(outcome.walletSnapshot),
      reference: outcome.orderId,
    });
  }

  return outcome;
}

/**
 * Initiates a worker wallet top-up via T-Bank Acquiring v2 (100 RUB – 150,000 RUB).
 * Supports idempotency keys, one-tap saved-card Charge, and 3DS hosted fallback.
 */
export async function initiateWorkerWalletTopUp(params: {
  workerId: string;
  amountKopeks: number;
  cardId?: string;
  saveCard: boolean;
  idempotencyKey: string;
}) {
  if (params.amountKopeks < 10000 || params.amountKopeks > 15000000) {
    throw new Error("Сумма пополнения должна быть от 100 ₽ до 150 000 ₽");
  }

  // Idempotent replay check
  const existing = await db
    .selectFrom("worker_wallet_topups")
    .selectAll()
    .where("idempotency_key", "=", params.idempotencyKey)
    .where("worker_id", "=", params.workerId)
    .executeTakeFirst();

  if (existing) {
    return {
      status: existing.status,
      requiresBrowserRedirect:
        existing.status === "PENDING" && Boolean(existing.payment_url),
      paymentUrl: existing.payment_url ?? null,
      paymentId: existing.provider_tx_id,
      message:
        existing.status === "CONFIRMED"
          ? "Кошелёк уже пополнен"
          : "Перейдите на защищённую страницу банка для оплаты",
    };
  }

  const worker = await db
    .selectFrom("users")
    .select(["id", "email", "mobile"])
    .where("id", "=", params.workerId)
    .where("deleted_at", "is", null)
    .executeTakeFirst();

  if (!worker) {
    throw new Error("Исполнитель не найден");
  }

  let savedCard: SavedPaymentMethod | undefined;
  const requestedCardId = params.cardId?.trim();
  if (requestedCardId) {
    savedCard = await resolveWorkerEacqCard(params.workerId, requestedCardId);
    if (!savedCard) {
      throw new Error("Выбранная карта не найдена или не подходит для оплаты");
    }
  }

  const rebillId =
    savedCard?.rebill_id ??
    (savedCard?.provider_customer_key.startsWith("worker_debt_")
      ? savedCard.token
      : null);

  const customerKey =
    savedCard?.provider_customer_key ||
    (await ensureTinkoffCustomer(
      params.workerId,
      "WORKER",
      worker.email,
      worker.mobile,
      "PAYMENT",
    ));

  const rowId = randomUUID();
  const orderId = `wtopup_${rowId.replace(/-/g, "").slice(0, 24)}`;
  const shouldSaveCard =
    (!requestedCardId && params.saveCard) || (Boolean(savedCard) && !rebillId);

  const receipt = buildWalletTopUpReceipt({
    workerEmail: worker.email,
    workerPhone: worker.mobile,
    amountKopeks: params.amountKopeks,
    orderId,
  });

  const initRes = await callAcquiringApi<TinkoffAcquiringInitResponse>("Init", {
    Amount: params.amountKopeks,
    OrderId: orderId,
    Description: `Пополнение кошелька Klinciti (${kopecksToRubString(params.amountKopeks)} ₽)`,
    CustomerKey: customerKey,
    PayType: "O",
    ...(shouldSaveCard ? { Recurrent: "Y" } : {}),
    NotificationURL: `${TINKOFF_CONFIG.webhookBaseUrl}/api/payments/tinkoff/webhook`,
    ...(TINKOFF_CONFIG.successUrl
      ? { SuccessURL: TINKOFF_CONFIG.successUrl }
      : {}),
    ...(TINKOFF_CONFIG.failUrl ? { FailURL: TINKOFF_CONFIG.failUrl } : {}),
    ...(receipt ? { Receipt: receipt } : {}),
    DATA: {
      purpose: "WORKER_WALLET_TOPUP",
      workerId: params.workerId,
      idempotencyKey: params.idempotencyKey,
      ...(savedCard ? { savedCardId: savedCard.id } : {}),
    },
  });

  const providerTxId = String(initRes.PaymentId);

  await db
    .insertInto("worker_wallet_topups")
    .values({
      id: rowId,
      worker_id: params.workerId,
      amount_kopeks: params.amountKopeks,
      provider: "TINKOFF_EACQ",
      provider_tx_id: providerTxId,
      order_id: orderId,
      saved_card_id: savedCard?.id ?? null,
      payment_url: initRes.PaymentURL ?? null,
      save_card: shouldSaveCard,
      status: "PENDING",
      idempotency_key: params.idempotencyKey,
    })
    .execute();

  // Attempt one-tap Charge if a valid RebillId exists; fall back to 3DS PaymentURL if required
  if (rebillId) {
    try {
      const chargeRes = await callAcquiringApi<TinkoffAcquiringChargeResponse>(
        "Charge",
        {
          PaymentId: providerTxId,
          RebillId: rebillId,
        },
      );

      if (chargeRes.Status === "CONFIRMED") {
        await settleConfirmedWorkerWalletTopUp({
          orderId,
          tbankPaymentId: providerTxId,
          paidAmountKopeks: params.amountKopeks,
        });

        return {
          status: "CONFIRMED",
          requiresBrowserRedirect: false,
          paymentUrl: null,
          paymentId: providerTxId,
          message: `Кошелёк пополнен на ${kopecksToRubString(params.amountKopeks)} ₽`,
        };
      }
    } catch {
      // Bank requires 3DS or customer authentication -> redirect to hosted PaymentURL
    }
  }

  return {
    status: "PENDING",
    requiresBrowserRedirect: Boolean(initRes.PaymentURL),
    paymentUrl: initRes.PaymentURL ?? null,
    paymentId: providerTxId,
    message: "Перейдите на защищённую страницу банка для оплаты",
  };
}
