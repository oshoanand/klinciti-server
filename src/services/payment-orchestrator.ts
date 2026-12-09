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
// DOMAIN ERROR & TYPES
// ========================================================

export class PaymentServiceError extends Error {
  public readonly statusCode: number;
  public readonly code?: string;

  constructor(statusCode: number, message: string, code?: string) {
    super(message);
    this.name = "PaymentServiceError";
    this.statusCode = statusCode;
    this.code = code;
  }
}

export type CardPurpose = "PAYMENT" | "PAYOUT";
export type CardPurposeFilter = CardPurpose | "ALL";
export type WalletTopUpMethod = "SBP" | "CARD";

export interface SaveCardWebhookResult {
  card: SavedPaymentMethod;
  userId: string;
  roleContext: CardRoleContext;
  wasAutoDefaulted: boolean;
}

export interface NominalPayoutResult {
  skipped: boolean;
  status: "PROCESSING" | "PAID_OUT" | "AWAITING_CARD" | "ALREADY_PROCESSED";
  payoutTxId?: string;
  debtOffsetKopeks: number;
  actualPayoutKopeks: number;
}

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
  SpAccumulationId?: string | number;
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

interface TinkoffGetQrResponse {
  Success: boolean;
  Data?: string;
  PaymentId?: string | number;
  OrderId?: string;
  ErrorCode?: string;
  Message?: string;
  Details?: string;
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
// - worker_<uuid>           (Worker E2C primary payout card)
// - worker_pay_<uuid>       (Worker EACQ silently paired top-up card)
// - worker_debt_<uuid>      (Legacy worker EACQ cards already stored at T-Bank)
const CUSTOMER_KEY_REGEX =
  /^(customer|worker_pay|worker_debt|worker)_([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})$/i;

const CUSTOMER_EXISTS_REGEX =
  /already exists|уже существует|покупатель с таким.*существует|\berror\s*7\b/i;

const CARD_NOT_FOUND_REGEX =
  /not found|не найден|отсутствует|invalid card|error\s*104/i;

// ========================================================
// 1. MONETARY, FINGERPRINT & FORMATTING HELPERS
// ========================================================

export function kopecksToRubString(kopecks: number): string {
  return (kopecks / 100).toFixed(2);
}

export function rubToKopecks(rub: string | number): number {
  const num = Number(rub);
  if (!Number.isFinite(num)) {
    throw new PaymentServiceError(400, `Invalid ruble amount: ${String(rub)}`);
  }
  return Math.round(num * 100);
}

/**
 * Generates compact OrderId values strictly <= 36 chars (T-Bank terminal limit).
 */
export function buildCompactOrderId(prefix: string, entityId: string): string {
  const compactHex = entityId.replace(/-/g, "").slice(0, 18);
  const ts = Date.now().toString(36);
  return `${prefix}_${compactHex}_${ts}`.slice(0, 36);
}

export function calculateSafeDealSplit(
  budgetRub: number,
  commissionBps: number = TINKOFF_CONFIG.commissionRateBps,
) {
  if (
    !Number.isFinite(commissionBps) ||
    commissionBps < 0 ||
    commissionBps >= 10000
  ) {
    throw new PaymentServiceError(
      500,
      "Invalid platform commission configuration",
    );
  }

  const totalKopecks = rubToKopecks(budgetRub);
  const commissionKopecks = Math.round((totalKopecks * commissionBps) / 10000);
  const workerPayoutKopecks = totalKopecks - commissionKopecks;

  if (totalKopecks <= 0 || commissionKopecks < 0 || workerPayoutKopecks <= 0) {
    throw new PaymentServiceError(
      400,
      "Invalid job budget for Safe Deal split",
    );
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

function normalizeExpDate(expDate?: string | null): string {
  return (expDate ?? "").replace(/\D/g, "");
}

/**
 * Matches an E2C payout card with its silently paired EACQ acquiring card
 * using masked PAN digits (first 6 + last 4 when available) and expiry (MMYY).
 */
function cardsMatchFingerprint(
  a: { card_mask: string; exp_date: string | null },
  b: { card_mask: string; exp_date: string | null },
): boolean {
  const digitsA = a.card_mask.replace(/\D/g, "");
  const digitsB = b.card_mask.replace(/\D/g, "");
  if (digitsA.length < 4 || digitsB.length < 4) return false;

  if (digitsA.slice(-4) !== digitsB.slice(-4)) return false;

  if (digitsA.length >= 10 && digitsB.length >= 10) {
    if (digitsA.slice(0, 6) !== digitsB.slice(0, 6)) return false;
  }

  const expA = normalizeExpDate(a.exp_date);
  const expB = normalizeExpDate(b.exp_date);
  if (expA.length === 4 && expB.length === 4 && expA !== expB) {
    return false;
  }

  return true;
}

async function findPairedWorkerCardsInTx(
  trx: Transaction<GarbageDisposerDatabase>,
  params: {
    userId: string;
    sourceCard: {
      id: string;
      provider: string;
      card_mask: string;
      exp_date: string | null;
    };
  },
): Promise<SavedPaymentMethod[]> {
  const siblingProvider: PaymentProvider =
    params.sourceCard.provider === "TINKOFF_E2C"
      ? "TINKOFF_EACQ"
      : "TINKOFF_E2C";

  const candidates = await trx
    .selectFrom("saved_payment_methods")
    .selectAll()
    .where("user_id", "=", params.userId)
    .where("role_context", "=", "WORKER")
    .where("provider", "=", siblingProvider)
    .where("is_active", "=", true)
    .orderBy("is_default", "desc")
    .orderBy("updated_at", "desc")
    .execute();

  return candidates.filter((c) => cardsMatchFingerprint(params.sourceCard, c));
}

function resolveEffectivePurpose(
  roleContext: CardRoleContext,
  purpose?: CardPurpose,
): CardPurpose {
  if (roleContext === "CUSTOMER") return "PAYMENT";
  return purpose ?? "PAYOUT";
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

function formatTopUpSettlementMessage(params: {
  totalPaidKopeks: number;
  debtDeductedKopeks: number;
  walletCreditedKopeks: number;
  balanceAfterKopeks: number;
}): string {
  const paid = kopecksToRubString(params.totalPaidKopeks);
  const debt = kopecksToRubString(params.debtDeductedKopeks);
  const credited = kopecksToRubString(params.walletCreditedKopeks);
  const balance = kopecksToRubString(params.balanceAfterKopeks);

  if (params.debtDeductedKopeks > 0 && params.walletCreditedKopeks > 0) {
    return `Оплачено ${paid} ₽: удержана комиссия ${debt} ₽, на баланс зачислено ${credited} ₽ (итого: ${balance} ₽)`;
  }
  if (params.debtDeductedKopeks > 0) {
    return `Зачислено ${paid} ₽ в счёт погашения комиссии (баланс: ${balance} ₽)`;
  }
  return `Кошелёк пополнен на ${paid} ₽ (баланс: ${balance} ₽)`;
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

  if (!params.customerEmail && !formattedCustomerPhone) {
    throw new PaymentServiceError(
      400,
      "Для формирования чека 54-ФЗ необходим email или телефон заказчика",
      "MISSING_CUSTOMER_CONTACT",
    );
  }
  if (!formattedWorkerPhone) {
    throw new PaymentServiceError(
      400,
      "У исполнителя не указан корректный номер телефона для агентского чека 54-ФЗ",
      "MISSING_WORKER_PHONE",
    );
  }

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
        Phones: [formattedWorkerPhone],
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
// 4. CARD LINKING & DUAL-TOKEN SYNC (`saved_payment_methods`)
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
  // - E2C terminal may ONLY write `worker_<uuid>` primary payout cards
  // - EACQ terminal may write `customer_<uuid>`, `worker_pay_<uuid>`, or legacy `worker_debt_<uuid>`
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

    // If a worker's new E2C card became default, mirror default onto any paired EACQ sibling
    if (
      parsedRole === "WORKER" &&
      params.provider === "TINKOFF_E2C" &&
      saved.is_default
    ) {
      const pairedSiblings = await findPairedWorkerCardsInTx(trx, {
        userId,
        sourceCard: saved,
      });
      const primarySibling =
        pairedSiblings.find((c) => Boolean(c.rebill_id)) ?? pairedSiblings[0];

      if (primarySibling) {
        await trx
          .updateTable("saved_payment_methods")
          .set({ is_default: false, updated_at: now })
          .where("user_id", "=", userId)
          .where("role_context", "=", "WORKER")
          .where("provider", "=", primarySibling.provider)
          .where("is_default", "=", true)
          .execute();

        await trx
          .updateTable("saved_payment_methods")
          .set({ is_default: true, updated_at: now })
          .where("id", "=", primarySibling.id)
          .execute();
      }
    }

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
    roleContext === "CUSTOMER" ? "PAYMENT" : (purpose ?? "PAYOUT");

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
      .selectAll()
      .where("id", "=", localCardId)
      .where("user_id", "=", userId)
      .where("role_context", "=", roleContext)
      .where("is_active", "=", true)
      .executeTakeFirst();

    if (!targetCard) {
      throw new PaymentServiceError(404, "Карта не найдена или неактивна");
    }

    const now = new Date();

    // 1. Update default on primary provider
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

    // 2. For workers, mirror default status onto any silently paired sibling card
    if (roleContext === "WORKER") {
      const pairedSiblings = await findPairedWorkerCardsInTx(trx, {
        userId,
        sourceCard: targetCard,
      });

      const primarySibling =
        pairedSiblings.find((c) => Boolean(c.rebill_id)) ?? pairedSiblings[0];

      if (primarySibling) {
        await trx
          .updateTable("saved_payment_methods")
          .set({ is_default: false, updated_at: now })
          .where("user_id", "=", userId)
          .where("role_context", "=", "WORKER")
          .where("provider", "=", primarySibling.provider)
          .where("is_default", "=", true)
          .execute();

        await trx
          .updateTable("saved_payment_methods")
          .set({ is_default: true, updated_at: now })
          .where("id", "=", primarySibling.id)
          .execute();
      }
    }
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
    throw new PaymentServiceError(404, "Карта не найдена");
  }

  // Locate any silently paired worker cards on the opposite terminal
  const pairedSiblings =
    roleContext === "WORKER"
      ? await db
          .transaction()
          .execute((trx) =>
            findPairedWorkerCardsInTx(trx, { userId, sourceCard: card }),
          )
      : [];

  // 1. Remove primary card from T-Bank
  const primaryPayload = {
    CustomerKey: card.provider_customer_key,
    CardId: card.token,
  };

  try {
    if (card.provider === "TINKOFF_EACQ") {
      await callAcquiringApi("RemoveCard", primaryPayload);
    } else {
      await callE2CApi("RemoveCard", primaryPayload);
    }
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!CARD_NOT_FOUND_REGEX.test(msg)) {
      throw err;
    }
  }

  // 2. Best-effort remove paired sibling card(s) on the opposite terminal
  for (const sibling of pairedSiblings) {
    const siblingPayload = {
      CustomerKey: sibling.provider_customer_key,
      CardId: sibling.token,
    };
    try {
      if (sibling.provider === "TINKOFF_EACQ") {
        await callAcquiringApi("RemoveCard", siblingPayload);
      } else {
        await callE2CApi("RemoveCard", siblingPayload);
      }
    } catch {
      // Non-fatal: still soft-deactivate locally so no orphaned token remains
    }
  }

  // 3. Soft-deactivate primary + paired siblings & promote fallback default(s)
  await db.transaction().execute(async (trx) => {
    const now = new Date();
    const idsToDeactivate = [card.id, ...pairedSiblings.map((s) => s.id)];

    await trx
      .updateTable("saved_payment_methods")
      .set({ is_active: false, is_default: false, updated_at: now })
      .where("id", "in", idsToDeactivate)
      .execute();

    if (card.is_default) {
      const fallbackCard = await trx
        .selectFrom("saved_payment_methods")
        .selectAll()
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

        if (roleContext === "WORKER") {
          const fallbackSiblings = await findPairedWorkerCardsInTx(trx, {
            userId,
            sourceCard: fallbackCard,
          });
          const bestSibling =
            fallbackSiblings.find((c) => Boolean(c.rebill_id)) ??
            fallbackSiblings[0];

          if (bestSibling) {
            await trx
              .updateTable("saved_payment_methods")
              .set({ is_default: false, updated_at: now })
              .where("user_id", "=", userId)
              .where("role_context", "=", "WORKER")
              .where("provider", "=", bestSibling.provider)
              .where("is_default", "=", true)
              .execute();

            await trx
              .updateTable("saved_payment_methods")
              .set({ is_default: true, updated_at: now })
              .where("id", "=", bestSibling.id)
              .execute();
          }
        }
      }
    }
  });
}

// ========================================================
// 5. NOMINAL ACCOUNT E2C PAYOUTS, DEBT OFFSET & WORKER WALLET
// ========================================================

/**
 * Shared rollback helper called when E2C Init/Payment throws synchronously
 * OR when `/tinkoff/e2c-webhook` receives `Status === "REJECTED"`.
 * Lock order strictly matches `executeNominalAccountPayout` (`payments` -> `worker_wallets`).
 */
export async function handleRejectedNominalPayout(params: {
  paymentId: string;
  payoutTxId?: string | null;
  errorCode?: string | null;
  errorMessage: string;
}): Promise<{
  reversed: boolean;
  workerId: string | null;
  jobId: string | null;
  netAmountRub: string;
  reversedDebtOffsetKopeks: number;
}> {
  const cashConfig = await cashSettingsService.getConfig();

  const outcome = await db.transaction().execute(async (trx) => {
    const payment = await trx
      .selectFrom("payments")
      .selectAll()
      .where("id", "=", params.paymentId)
      .forUpdate()
      .executeTakeFirst();

    if (!payment || payment.payout_status === "PAID_OUT") {
      return {
        reversed: false,
        workerId: null,
        jobId: null,
        netAmountRub: "0.00",
        reversedDebtOffsetKopeks: 0,
        walletSnapshot: null,
      };
    }

    // Ignore delayed webhooks from an older attempt
    if (
      params.payoutTxId &&
      payment.payout_tx_id &&
      payment.payout_tx_id !== params.payoutTxId
    ) {
      return {
        reversed: false,
        workerId: null,
        jobId: null,
        netAmountRub: payment.net_amount,
        reversedDebtOffsetKopeks: 0,
        walletSnapshot: null,
      };
    }

    const debtOffsetKopeks = Number(payment.debt_offset_kopeks ?? 0);
    const attemptNum = Number(payment.payout_attempt_count ?? 1);
    let walletSnapshot = null;

    if (debtOffsetKopeks > 0 && payment.worker_id && payment.job_id) {
      walletSnapshot = await workerWalletService.reversePayoutDebtOffsetInTx(
        trx,
        {
          workerId: payment.worker_id,
          jobId: payment.job_id,
          paymentId: payment.id,
          offsetKopeks: debtOffsetKopeks,
          idempotencyKey: `payout_offset_rev:${payment.id}:a${attemptNum}`,
          reason: params.errorMessage,
        },
        cashConfig,
      );
    }

    await trx
      .updateTable("payments")
      .set({
        payout_status: "FAILED",
        debt_offset_kopeks: 0,
        actual_payout_kopeks: null,
        error_code: params.errorCode ?? null,
        error_message: params.errorMessage,
        updated_at: new Date(),
      })
      .where("id", "=", payment.id)
      .execute();

    return {
      reversed: true,
      workerId: payment.worker_id,
      jobId: payment.job_id,
      netAmountRub: payment.net_amount,
      reversedDebtOffsetKopeks: debtOffsetKopeks,
      walletSnapshot,
    };
  });

  if (outcome.reversed) {
    await recordLedgerEntry({
      paymentId: params.paymentId,
      type: "PAYOUT",
      amountRub: outcome.netAmountRub,
      status: "FAILED",
      providerTxId: params.payoutTxId ?? null,
      idempotencyKey: params.payoutTxId
        ? `payout_fail_${params.payoutTxId}`
        : undefined,
      errorCode: params.errorCode ?? null,
      errorMessage: params.errorMessage,
      metadata:
        outcome.reversedDebtOffsetKopeks > 0
          ? { reversedDebtOffsetKopeks: outcome.reversedDebtOffsetKopeks }
          : null,
    });

    if (outcome.walletSnapshot) {
      await workerWalletService.publishPostCommitEvents(outcome.walletSnapshot);
    }
  }

  return {
    reversed: outcome.reversed,
    workerId: outcome.workerId,
    jobId: outcome.jobId,
    netAmountRub: outcome.netAmountRub,
    reversedDebtOffsetKopeks: outcome.reversedDebtOffsetKopeks,
  };
}

/**
 * Pays out a confirmed Safe Deal payment from T-Bank's Nominal Account:
 * 1. Deducts any pending cash-commission debt atomically under row locks (`PAYOUT_OFFSET`).
 * 2. If 100% is absorbed by debt -> closes Safe Deal (`closeSpDeal`), no E2C transfer needed.
 * 3. If remainder > 0 and worker has an active `TINKOFF_E2C` card -> transfers `net - debt` via E2C `FinalPayout: true`.
 * 4. If remainder > 0 and worker has NO E2C card -> parks as `AWAITING_CARD` on T-Bank Nominal Account (0 tax to Klinciti).
 */
export async function executeNominalAccountPayout(
  paymentId: string,
  options?: { cardId?: string },
): Promise<NominalPayoutResult> {
  const cashConfig = await cashSettingsService.getConfig();

  const locked = await db.transaction().execute(async (trx) => {
    // Lock order: 1) payments -> 2) worker_wallets (deadlock-free)
    const payment = await trx
      .selectFrom("payments")
      .selectAll()
      .where("id", "=", paymentId)
      .forUpdate()
      .executeTakeFirst();

    if (!payment) {
      throw new PaymentServiceError(404, "Payment record not found");
    }

    if (payment.status !== "PAID" && payment.status !== "CAPTURED") {
      throw new PaymentServiceError(
        400,
        `Cannot pay out payment ${paymentId} in status ${payment.status}`,
      );
    }

    if (
      payment.payout_status === "PROCESSING" ||
      payment.payout_status === "PAID_OUT"
    ) {
      return {
        kind: "ALREADY_PROCESSED" as const,
        debtOffsetKopeks: Number(payment.debt_offset_kopeks ?? 0),
        actualPayoutKopeks: Number(
          payment.actual_payout_kopeks ?? rubToKopecks(payment.net_amount),
        ),
      };
    }

    if (!payment.worker_id) {
      throw new PaymentServiceError(
        400,
        `Payment ${paymentId} has no assigned worker`,
      );
    }

    if (!payment.deal_id) {
      throw new PaymentServiceError(
        400,
        `Payment ${paymentId} is missing T-Bank DealId`,
      );
    }

    const netKopeks = rubToKopecks(payment.net_amount);

    // Inspect pending debt under lock
    const walletRow = await trx
      .selectFrom("worker_wallets")
      .select(["balance_kopeks"])
      .where("worker_id", "=", payment.worker_id)
      .forUpdate()
      .executeTakeFirst();

    const currentDebtKopeks =
      walletRow && Number(walletRow.balance_kopeks) < 0
        ? -Number(walletRow.balance_kopeks)
        : 0;
    const projectedOffsetKopeks = Math.min(netKopeks, currentDebtKopeks);
    const projectedPayoutKopeks = netKopeks - projectedOffsetKopeks;

    // Resolve E2C payout card only when a positive card payout is needed
    let workerCard: SavedPaymentMethod | undefined;
    if (projectedPayoutKopeks > 0) {
      let cardQuery = trx
        .selectFrom("saved_payment_methods")
        .selectAll()
        .where("user_id", "=", payment.worker_id)
        .where("role_context", "=", "WORKER")
        .where("provider", "=", "TINKOFF_E2C")
        .where("is_active", "=", true);

      if (options?.cardId) {
        cardQuery = cardQuery.where("id", "=", options.cardId);
      } else {
        cardQuery = cardQuery
          .orderBy("is_default", "desc")
          .orderBy("created_at", "desc");
      }

      workerCard = await cardQuery.executeTakeFirst();

      // No active E2C payout card -> park on T-Bank Nominal Account without touching wallet debt yet
      if (!workerCard) {
        if (options?.cardId) {
          throw new PaymentServiceError(
            404,
            "Выбранная карта для выплат не найдена или неактивна",
          );
        }

        const alreadyWaiting = payment.payout_status === "AWAITING_CARD";
        if (!alreadyWaiting) {
          await trx
            .updateTable("payments")
            .set({
              payout_status: "AWAITING_CARD",
              error_code: null,
              error_message: null,
              updated_at: new Date(),
            })
            .where("id", "=", paymentId)
            .execute();
        }

        return {
          kind: "AWAITING_CARD" as const,
          payment,
          newlyMarked: !alreadyWaiting,
        };
      }
    }

    const nextAttempt = Number(payment.payout_attempt_count ?? 0) + 1;

    // Book PAYOUT_OFFSET atomically so concurrent payouts cannot double-deduct the same debt
    const offsetOutcome =
      projectedOffsetKopeks > 0
        ? await workerWalletService.applyPayoutDebtOffsetInTx(
            trx,
            {
              workerId: payment.worker_id,
              jobId: payment.job_id,
              paymentId: payment.id,
              maxOffsetKopeks: netKopeks,
              idempotencyKey: `payout_offset:${payment.id}:a${nextAttempt}`,
            },
            cashConfig,
          )
        : { debtOffsetKopeks: 0, snapshot: null };

    const debtOffsetKopeks = offsetOutcome.debtOffsetKopeks;
    const actualPayoutKopeks = netKopeks - debtOffsetKopeks;

    await trx
      .updateTable("payments")
      .set({
        payout_status: "PROCESSING",
        payout_card_id: workerCard?.token ?? null,
        debt_offset_kopeks: debtOffsetKopeks,
        actual_payout_kopeks: actualPayoutKopeks,
        payout_attempt_count: nextAttempt,
        error_code: null,
        error_message: null,
        updated_at: new Date(),
      })
      .where("id", "=", paymentId)
      .execute();

    if (actualPayoutKopeks === 0 || !workerCard) {
      return {
        kind: "FULL_DEBT_OFFSET" as const,
        payment,
        dealId: payment.deal_id,
        workerId: payment.worker_id,
        debtOffsetKopeks,
        walletSnapshot: offsetOutcome.snapshot,
      };
    }

    return {
      kind: "E2C_PAYOUT" as const,
      payment,
      dealId: payment.deal_id,
      payoutCardToken: workerCard.token,
      payoutCustomerKey: workerCard.provider_customer_key,
      debtOffsetKopeks,
      actualPayoutKopeks,
      walletSnapshot: offsetOutcome.snapshot,
    };
  });

  if (locked.kind === "ALREADY_PROCESSED") {
    return {
      skipped: true,
      status: "ALREADY_PROCESSED",
      debtOffsetKopeks: locked.debtOffsetKopeks,
      actualPayoutKopeks: locked.actualPayoutKopeks,
    };
  }

  if (locked.kind === "AWAITING_CARD") {
    if (locked.newlyMarked) {
      await recordLedgerEntry({
        paymentId: locked.payment.id,
        type: "PAYOUT",
        amountRub: locked.payment.net_amount,
        status: "AWAITING_CARD",
        idempotencyKey: `payout_wait_card_${locked.payment.id}`,
        metadata: {
          dealId: locked.payment.deal_id,
          reason: "NO_ACTIVE_E2C_CARD",
        },
      });
    }
    return {
      skipped: false,
      status: "AWAITING_CARD",
      debtOffsetKopeks: 0,
      actualPayoutKopeks: 0,
    };
  }

  // Case B: 100% of net payout absorbed by pending debt -> close Safe Deal directly
  if (locked.kind === "FULL_DEBT_OFFSET") {
    try {
      // Closes Safe Deal accumulation so T-Bank transfers commission + offset debt to Klinciti
      await callAcquiringApi("closeSpDeal", {
        SpAccumulationId: locked.dealId,
      });

      await db
        .updateTable("payments")
        .set({
          payout_status: "PAID_OUT",
          updated_at: new Date(),
        })
        .where("id", "=", locked.payment.id)
        .execute();

      await recordLedgerEntry({
        paymentId: locked.payment.id,
        type: "PAYOUT",
        amountRub: "0.00",
        status: "OFFSET_BY_DEBT",
        idempotencyKey: `payout_full_offset_${locked.payment.id}`,
        metadata: {
          dealId: locked.dealId,
          debtOffsetKopeks: locked.debtOffsetKopeks,
          originalNetRub: locked.payment.net_amount,
        },
      });

      if (locked.walletSnapshot) {
        await workerWalletService.publishPostCommitEvents(
          locked.walletSnapshot,
        );
        await notifyWorkerSettlementReceived({
          workerId: locked.workerId,
          amountKopeks: locked.debtOffsetKopeks,
          newBalanceKopeks: locked.walletSnapshot.balanceKopeks,
          reference: `Заказ #${locked.payment.job_id.slice(0, 8)}`,
        }).catch(() => {});
      }

      return {
        skipped: false,
        status: "PAID_OUT",
        debtOffsetKopeks: locked.debtOffsetKopeks,
        actualPayoutKopeks: 0,
      };
    } catch (err: unknown) {
      const errMsg = err instanceof Error ? err.message : String(err);
      await handleRejectedNominalPayout({
        paymentId: locked.payment.id,
        errorMessage: errMsg,
      });
      throw err;
    }
  }

  // Case A: Transfer `actualPayoutKopeks` (`net - debt`) via E2C `FinalPayout: true`
  const {
    payment,
    dealId,
    payoutCardToken,
    payoutCustomerKey,
    debtOffsetKopeks,
    actualPayoutKopeks,
    walletSnapshot,
  } = locked;

  let payoutTxId: string | undefined;
  try {
    const initRes = await callE2CApi<TinkoffE2CInitResponse>("Init", {
      OrderId: buildCompactOrderId("pay", payment.id),
      CustomerKey: payoutCustomerKey,
      CardId: payoutCardToken,
      Amount: actualPayoutKopeks,
      DealId: dealId,
      FinalPayout: true,
      NotificationURL: `${TINKOFF_CONFIG.webhookBaseUrl}/api/payments/tinkoff/e2c-webhook`,
    });

    payoutTxId = String(initRes.PaymentId);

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
      amountRub: kopecksToRubString(actualPayoutKopeks),
      status: "PROCESSING",
      providerTxId: payoutTxId,
      idempotencyKey: `payout_init_${payoutTxId}`,
      metadata: {
        dealId,
        cardId: payoutCardToken,
        finalPayout: true,
        originalNetRub: payment.net_amount,
        debtOffsetKopeks,
        actualPayoutKopeks,
      },
    });

    await callE2CApi("Payment", { PaymentId: payoutTxId });

    if (walletSnapshot && debtOffsetKopeks > 0) {
      await workerWalletService.publishPostCommitEvents(walletSnapshot);
    }

    return {
      skipped: false,
      status: "PROCESSING",
      payoutTxId,
      debtOffsetKopeks,
      actualPayoutKopeks,
    };
  } catch (err: unknown) {
    const errMsg = err instanceof Error ? err.message : String(err);
    await handleRejectedNominalPayout({
      paymentId: payment.id,
      payoutTxId: payoutTxId ?? null,
      errorMessage: errMsg,
    });
    throw err;
  }
}

/**
 * Returns worker's funds held safely on T-Bank Nominal Account (`AWAITING_CARD` / `FAILED`)
 * plus live estimated deduction for any pending cash-commission debt.
 */
export async function getWorkerNominalPayoutBalance(workerId: string) {
  const [heldPayments, processingPayments, payoutCards, walletRow] =
    await Promise.all([
      db
        .selectFrom("payments as p")
        .leftJoin("jobs as j", "p.job_id", "j.id")
        .select([
          "p.id",
          "p.job_id",
          "p.net_amount",
          "p.platform_fee",
          "p.payout_status",
          "p.deal_id",
          "p.error_message",
          "p.created_at",
          "j.description as job_description",
        ])
        .where("p.worker_id", "=", workerId)
        .where("p.status", "=", "PAID")
        .where("p.deal_id", "is not", null)
        .where("p.payout_status", "in", ["AWAITING_CARD", "FAILED"])
        .orderBy("p.created_at", "asc")
        .execute(),
      db
        .selectFrom("payments")
        .select(["id", "net_amount", "actual_payout_kopeks"])
        .where("worker_id", "=", workerId)
        .where("status", "=", "PAID")
        .where("payout_status", "=", "PROCESSING")
        .execute(),
      db
        .selectFrom("saved_payment_methods")
        .select(["id", "card_mask", "card_type", "exp_date", "is_default"])
        .where("user_id", "=", workerId)
        .where("role_context", "=", "WORKER")
        .where("provider", "=", "TINKOFF_E2C")
        .where("is_active", "=", true)
        .orderBy("is_default", "desc")
        .orderBy("created_at", "desc")
        .execute(),
      db
        .selectFrom("worker_wallets")
        .select(["balance_kopeks"])
        .where("worker_id", "=", workerId)
        .executeTakeFirst(),
    ]);

  const availableKopeks = heldPayments.reduce(
    (sum, p) => sum + rubToKopecks(p.net_amount),
    0,
  );
  const processingKopeks = processingPayments.reduce(
    (sum, p) =>
      sum +
      (p.actual_payout_kopeks !== null && p.actual_payout_kopeks !== undefined
        ? Number(p.actual_payout_kopeks)
        : rubToKopecks(p.net_amount)),
    0,
  );

  const pendingDebtKopeks =
    walletRow && Number(walletRow.balance_kopeks) < 0
      ? -Number(walletRow.balance_kopeks)
      : 0;
  const estimatedDebtOffsetKopeks = Math.min(
    availableKopeks,
    pendingDebtKopeks,
  );
  const estimatedNetWithdrawKopeks =
    availableKopeks - estimatedDebtOffsetKopeks;

  return {
    availableKopeks,
    availableRub: kopecksToRubString(availableKopeks),
    processingKopeks,
    processingRub: kopecksToRubString(processingKopeks),
    pendingDebtKopeks,
    estimatedDebtOffsetKopeks,
    estimatedNetWithdrawKopeks,
    estimatedNetWithdrawRub: kopecksToRubString(estimatedNetWithdrawKopeks),
    heldDealsCount: heldPayments.length,
    hasActivePayoutCard: payoutCards.length > 0,
    defaultPayoutCard: payoutCards[0] ?? null,
    payoutCards,
    heldDeals: heldPayments.map((p) => ({
      paymentId: p.id,
      jobId: p.job_id,
      jobDescription: p.job_description,
      amountKopeks: rubToKopecks(p.net_amount),
      amountRub: p.net_amount,
      payoutStatus: p.payout_status,
      errorMessage: p.error_message,
      createdAt: p.created_at,
    })),
  };
}

/**
 * Self-service worker withdrawal of held Nominal-Account job earnings (`AWAITING_CARD` / `FAILED`)
 * to the worker's selected or default active `TINKOFF_E2C` card.
 * Any pending cash-commission debt is automatically deducted inside `executeNominalAccountPayout`.
 */
export async function withdrawWorkerNominalPayouts(params: {
  workerId: string;
  cardId?: string;
  paymentIds?: string[];
}) {
  let dealsQuery = db
    .selectFrom("payments")
    .select(["id", "job_id", "net_amount"])
    .where("worker_id", "=", params.workerId)
    .where("status", "=", "PAID")
    .where("deal_id", "is not", null)
    .where("payout_status", "in", ["AWAITING_CARD", "FAILED"])
    .orderBy("created_at", "asc");

  if (params.paymentIds && params.paymentIds.length > 0) {
    dealsQuery = dealsQuery.where("id", "in", params.paymentIds);
  }

  const [eligibleDeals, walletRow] = await Promise.all([
    dealsQuery.execute(),
    db
      .selectFrom("worker_wallets")
      .select(["balance_kopeks"])
      .where("worker_id", "=", params.workerId)
      .executeTakeFirst(),
  ]);

  if (eligibleDeals.length === 0) {
    throw new PaymentServiceError(400, "Нет доступных средств для вывода");
  }

  const totalHeldKopeks = eligibleDeals.reduce(
    (sum, d) => sum + rubToKopecks(d.net_amount),
    0,
  );
  const currentDebtKopeks =
    walletRow && Number(walletRow.balance_kopeks) < 0
      ? -Number(walletRow.balance_kopeks)
      : 0;
  const requiresCardTransfer = totalHeldKopeks > currentDebtKopeks;

  let cardQuery = db
    .selectFrom("saved_payment_methods")
    .select(["id", "card_mask"])
    .where("user_id", "=", params.workerId)
    .where("role_context", "=", "WORKER")
    .where("provider", "=", "TINKOFF_E2C")
    .where("is_active", "=", true);

  if (params.cardId) {
    cardQuery = cardQuery.where("id", "=", params.cardId);
  } else {
    cardQuery = cardQuery
      .orderBy("is_default", "desc")
      .orderBy("created_at", "desc");
  }

  const targetCard = await cardQuery.executeTakeFirst();

  if (requiresCardTransfer && !targetCard) {
    throw new PaymentServiceError(
      400,
      "Привяжите карту для получения выплат, чтобы вывести средства из кошелька",
      "PAYOUT_CARD_REQUIRED",
    );
  }
  if (params.cardId && !targetCard) {
    throw new PaymentServiceError(
      404,
      "Выбранная карта для выплат не найдена или неактивна",
    );
  }

  let initiatedCount = 0;
  let offsetOnlyCount = 0;
  let failedCount = 0;
  let totalInitiatedKopeks = 0;
  let totalDebtOffsetKopeks = 0;

  const results: Array<{
    paymentId: string;
    jobId: string;
    grossKopeks: number;
    debtOffsetKopeks: number;
    actualPayoutKopeks: number;
    status: "PROCESSING" | "PAID_OUT" | "SKIPPED" | "FAILED";
    payoutTxId?: string;
    error?: string;
  }> = [];

  for (const deal of eligibleDeals) {
    const grossKopeks = rubToKopecks(deal.net_amount);
    try {
      const outcome = await executeNominalAccountPayout(deal.id, {
        cardId: targetCard?.id,
      });

      if (outcome.status === "PROCESSING") {
        initiatedCount++;
        totalInitiatedKopeks += outcome.actualPayoutKopeks;
        totalDebtOffsetKopeks += outcome.debtOffsetKopeks;
        results.push({
          paymentId: deal.id,
          jobId: deal.job_id,
          grossKopeks,
          debtOffsetKopeks: outcome.debtOffsetKopeks,
          actualPayoutKopeks: outcome.actualPayoutKopeks,
          status: "PROCESSING",
          payoutTxId: outcome.payoutTxId,
        });
      } else if (outcome.status === "PAID_OUT") {
        offsetOnlyCount++;
        totalDebtOffsetKopeks += outcome.debtOffsetKopeks;
        results.push({
          paymentId: deal.id,
          jobId: deal.job_id,
          grossKopeks,
          debtOffsetKopeks: outcome.debtOffsetKopeks,
          actualPayoutKopeks: 0,
          status: "PAID_OUT",
        });
      } else {
        results.push({
          paymentId: deal.id,
          jobId: deal.job_id,
          grossKopeks,
          debtOffsetKopeks: 0,
          actualPayoutKopeks: 0,
          status: "SKIPPED",
        });
      }
    } catch (err: unknown) {
      failedCount++;
      results.push({
        paymentId: deal.id,
        jobId: deal.job_id,
        grossKopeks,
        debtOffsetKopeks: 0,
        actualPayoutKopeks: 0,
        status: "FAILED",
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return {
    cardId: targetCard?.id ?? null,
    cardMask: targetCard?.card_mask ?? null,
    initiatedCount,
    offsetOnlyCount,
    failedCount,
    totalInitiatedKopeks,
    totalInitiatedRub: kopecksToRubString(totalInitiatedKopeks),
    totalDebtOffsetKopeks,
    totalDebtOffsetRub: kopecksToRubString(totalDebtOffsetKopeks),
    results,
  };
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
    throw new PaymentServiceError(400, "OOO INN must be exactly 10 digits");
  }
  if (
    params.payerLegalType === "OOO" &&
    (!params.payerKpp || params.payerKpp.length !== 9)
  ) {
    throw new PaymentServiceError(
      400,
      "OOO KPP is required and must be 9 digits",
    );
  }
  if (params.payerLegalType === "IP" && params.payerInn.length !== 12) {
    throw new PaymentServiceError(400, "IP INN must be exactly 12 digits");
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

  if (!job) throw new PaymentServiceError(404, "Job not found");
  if (job.payment_status === "PAID" || job.payment_status === "CAPTURED") {
    throw new PaymentServiceError(400, "Job is already paid");
  }
  if (!job.budget || Number(job.budget) <= 0) {
    throw new PaymentServiceError(
      400,
      "Job budget must be agreed before issuing an invoice",
    );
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
  const prepared = await db.transaction().execute(async (trx) => {
    const payment: Payment | undefined = await trx
      .selectFrom("payments")
      .selectAll()
      .where("id", "=", params.paymentId)
      .forUpdate()
      .executeTakeFirst();

    if (!payment) {
      throw new PaymentServiceError(404, "Payment not found");
    }

    if (payment.provider !== "TINKOFF_EACQ" || !payment.provider_tx_id) {
      throw new PaymentServiceError(
        400,
        "Automated refunds are only supported for T-Bank card payments",
      );
    }

    if (
      payment.status !== "PAID" &&
      payment.status !== "CAPTURED" &&
      payment.status !== "AUTHORIZED" &&
      payment.status !== "PARTIALLY_REFUNDED"
    ) {
      throw new PaymentServiceError(
        400,
        `Payment in status ${payment.status} cannot be refunded`,
      );
    }

    if (
      payment.payout_status === "PROCESSING" ||
      payment.payout_status === "PAID_OUT"
    ) {
      throw new PaymentServiceError(
        409,
        "Cannot auto-refund while payout is processing or already paid out to the worker",
      );
    }

    const existingRefunds = await trx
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
      throw new PaymentServiceError(
        400,
        "Payment has already been fully refunded",
      );
    }

    const requestedKopecks =
      params.amountRub !== undefined
        ? rubToKopecks(params.amountRub)
        : remainingKopecks;

    if (requestedKopecks <= 0 || requestedKopecks > remainingKopecks) {
      throw new PaymentServiceError(
        400,
        `Refund amount must be between 0.01 and ${kopecksToRubString(remainingKopecks)} RUB`,
      );
    }

    const refundAmountRub = kopecksToRubString(requestedKopecks);

    const refundRow = await trx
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

    return {
      payment,
      refundRow,
      requestedKopecks,
      remainingKopecks,
      refundAmountRub,
    };
  });

  const {
    payment,
    refundRow,
    requestedKopecks,
    remainingKopecks,
    refundAmountRub,
  } = prepared;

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
          ...(isFullRefund ? { payout_status: "NOT_INITIATED" } : {}),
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
// 8. WORKER WALLET TOP-UP: SBP + SILENT EACQ DUAL-TOKEN PAIRING
// ========================================================

/**
 * Resolves a worker's selected card (typically an E2C card from LinkedCardsScreen
 * or a legacy EACQ card) to its paired `TINKOFF_EACQ` charging token if one exists.
 */
async function resolveWorkerTopUpCard(
  workerId: string,
  requestedCardId: string,
): Promise<{
  selectedCard: SavedPaymentMethod;
  pairedEacqCard: SavedPaymentMethod | undefined;
}> {
  const isUuid = UUID_REGEX.test(requestedCardId);
  const selectedCard = await db
    .selectFrom("saved_payment_methods")
    .selectAll()
    .where("user_id", "=", workerId)
    .where("role_context", "=", "WORKER")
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

  if (!selectedCard) {
    throw new PaymentServiceError(
      404,
      "Выбранная карта не найдена или неактивна",
    );
  }

  if (selectedCard.provider === "TINKOFF_EACQ") {
    return { selectedCard, pairedEacqCard: selectedCard };
  }

  // Selected card is TINKOFF_E2C -> locate silently paired EACQ card by PAN/expiry
  const eacqCandidates = await db
    .selectFrom("saved_payment_methods")
    .selectAll()
    .where("user_id", "=", workerId)
    .where("role_context", "=", "WORKER")
    .where("provider", "=", "TINKOFF_EACQ")
    .where("is_active", "=", true)
    .orderBy("updated_at", "desc")
    .execute();

  const matches = eacqCandidates.filter((c) =>
    cardsMatchFingerprint(selectedCard, c),
  );
  const pairedEacqCard =
    matches.find((c) => Boolean(c.rebill_id)) ?? matches[0];

  return { selectedCard, pairedEacqCard };
}

/**
 * Silently stores/updates the EACQ RebillId after a worker card top-up,
 * aligning `is_default` with any matching primary E2C payout card.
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

  const [existingEacqDefault, activeE2CCards] = await Promise.all([
    trx
      .selectFrom("saved_payment_methods")
      .select(["id"])
      .where("user_id", "=", params.workerId)
      .where("role_context", "=", "WORKER")
      .where("provider", "=", "TINKOFF_EACQ")
      .where("is_active", "=", true)
      .where("is_default", "=", true)
      .executeTakeFirst(),
    trx
      .selectFrom("saved_payment_methods")
      .select(["id", "card_mask", "exp_date", "is_default"])
      .where("user_id", "=", params.workerId)
      .where("role_context", "=", "WORKER")
      .where("provider", "=", "TINKOFF_E2C")
      .where("is_active", "=", true)
      .execute(),
  ]);

  const matchingDefaultE2C = activeE2CCards.find(
    (c) =>
      c.is_default &&
      cardsMatchFingerprint(
        { card_mask: params.pan, exp_date: params.expDate ?? null },
        c,
      ),
  );

  const shouldBeDefault = Boolean(matchingDefaultE2C) || !existingEacqDefault;

  if (matchingDefaultE2C && existingEacqDefault) {
    await trx
      .updateTable("saved_payment_methods")
      .set({ is_default: false, updated_at: now })
      .where("user_id", "=", params.workerId)
      .where("role_context", "=", "WORKER")
      .where("provider", "=", "TINKOFF_EACQ")
      .where("is_default", "=", true)
      .execute();
  }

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
      is_default: shouldBeDefault,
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
        ...(shouldBeDefault ? { is_default: true } : {}),
        updated_at: now,
      }),
    )
    .execute();
}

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
        debtDeductedKopeks: Number(topup.debt_deducted_kopeks ?? 0),
        walletCreditedKopeks: Number(topup.net_credited_kopeks ?? 0),
        orderId: topup.order_id,
        walletSnapshot: null,
      };
    }

    const expectedKopeks = Number(topup.amount_kopeks);
    if (params.paidAmountKopeks !== expectedKopeks) {
      throw new PaymentServiceError(
        400,
        `Top-up amount mismatch for ${topup.order_id}: expected ${expectedKopeks}, got ${params.paidAmountKopeks}`,
        "AMOUNT_MISMATCH",
      );
    }

    // Atomically deduct unpaid cash commission debt first, then credit remainder
    const walletResult = await workerWalletService.applyTopUpWithDebtOffsetInTx(
      trx,
      {
        workerId: topup.worker_id,
        amountKopeks: expectedKopeks,
        idempotencyKey: `tbank_topup:${topup.order_id}`,
        createdBy: topup.worker_id,
        reference: topup.order_id,
        metadata: {
          tbankPaymentId: params.tbankPaymentId,
          orderId: topup.order_id,
          pan: params.pan ?? null,
        },
      },
      cashConfig,
    );

    const now = new Date();

    await trx
      .updateTable("worker_wallet_topups")
      .set({
        status: "CONFIRMED",
        provider_tx_id: params.tbankPaymentId,
        debt_deducted_kopeks: walletResult.debtDeductedKopeks,
        net_credited_kopeks: walletResult.walletCreditedKopeks,
        paid_at: now,
        updated_at: now,
      })
      .where("id", "=", topup.id)
      .execute();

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
      debtDeductedKopeks: walletResult.debtDeductedKopeks,
      walletCreditedKopeks: walletResult.walletCreditedKopeks,
      orderId: topup.order_id,
      walletSnapshot: walletResult,
    };
  });

  if (outcome.found && !outcome.alreadyConfirmed && outcome.walletSnapshot) {
    await workerWalletService.publishPostCommitEvents(outcome.walletSnapshot);

    await notifyWorkerSettlementReceived({
      workerId: outcome.workerId,
      amountKopeks: outcome.amountKopeks,
      newBalanceKopeks: outcome.walletSnapshot.balanceKopeks,
      reference: outcome.orderId,
    }).catch(() => {});
  }

  return outcome;
}

/**
 * Initiates a worker wallet top-up via T-Bank Acquiring v2 (100 ₽ – 150 000 ₽):
 * - `paymentMethod: "SBP"` -> calls `Init` + `GetQr (PAYLOAD)` for instant SBP app launch.
 * - `paymentMethod: "CARD"` -> resolves paired EACQ RebillId for 1-tap `Charge`, or opens
 *   hosted 3-DS checkout with `Recurrent: "Y"` to silently pair the card on first use.
 */
export async function initiateWorkerWalletTopUp(params: {
  workerId: string;
  amountKopeks: number;
  paymentMethod?: WalletTopUpMethod;
  cardId?: string;
  saveCard: boolean;
  idempotencyKey: string;
}) {
  if (params.amountKopeks < 10000 || params.amountKopeks > 15000000) {
    throw new PaymentServiceError(
      400,
      "Сумма пополнения должна быть от 100 ₽ до 150 000 ₽",
    );
  }

  const paymentMethod: WalletTopUpMethod = params.paymentMethod ?? "CARD";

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
      paymentMethod,
      requiresBrowserRedirect:
        existing.status === "PENDING" && Boolean(existing.payment_url),
      paymentUrl: existing.payment_url ?? null,
      paymentId: existing.provider_tx_id,
      debtDeductedKopeks: Number(existing.debt_deducted_kopeks ?? 0),
      walletCreditedKopeks: Number(existing.net_credited_kopeks ?? 0),
      message:
        existing.status === "CONFIRMED"
          ? "Кошелёк уже пополнен"
          : paymentMethod === "SBP"
            ? "Подтвердите оплату в приложении вашего банка через СБП"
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
    throw new PaymentServiceError(404, "Исполнитель не найден");
  }

  let selectedCard: SavedPaymentMethod | undefined;
  let pairedEacqCard: SavedPaymentMethod | undefined;

  if (paymentMethod === "CARD" && params.cardId?.trim()) {
    const resolved = await resolveWorkerTopUpCard(
      params.workerId,
      params.cardId.trim(),
    );
    selectedCard = resolved.selectedCard;
    pairedEacqCard = resolved.pairedEacqCard;
  }

  const rebillId =
    paymentMethod === "CARD"
      ? (pairedEacqCard?.rebill_id ??
        (pairedEacqCard?.provider_customer_key.startsWith("worker_debt_")
          ? pairedEacqCard.token
          : null))
      : null;

  const customerKey =
    pairedEacqCard?.provider_customer_key ||
    (await ensureTinkoffCustomer(
      params.workerId,
      "WORKER",
      worker.email,
      worker.mobile,
      "PAYMENT",
    ));

  const rowId = randomUUID();
  const orderId = `wtopup_${rowId.replace(/-/g, "").slice(0, 24)}`;

  // For CARD: enable silent EACQ pairing when worker picked an unpaired E2C card or opted to save new card
  const shouldSaveCard =
    paymentMethod === "CARD" &&
    ((Boolean(selectedCard) && !rebillId) ||
      (!selectedCard && params.saveCard));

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
      paymentMethod,
      workerId: params.workerId,
      idempotencyKey: params.idempotencyKey,
      ...(selectedCard ? { savedCardId: selectedCard.id } : {}),
    },
  });

  const providerTxId = String(initRes.PaymentId);
  let checkoutUrl = initRes.PaymentURL ?? null;

  // SBP path: request direct NSPK payload link via GetQr (falls back to hosted PaymentURL if unavailable)
  if (paymentMethod === "SBP") {
    try {
      const qrRes = await callAcquiringApi<TinkoffGetQrResponse>("GetQr", {
        PaymentId: providerTxId,
        DataType: "PAYLOAD",
      });
      if (qrRes.Data && qrRes.Data.trim().startsWith("https://")) {
        checkoutUrl = qrRes.Data.trim();
      }
    } catch {
      // Fallback to hosted PaymentURL (which includes SBP & T-Pay options)
    }
  }

  await db
    .insertInto("worker_wallet_topups")
    .values({
      id: rowId,
      worker_id: params.workerId,
      amount_kopeks: params.amountKopeks,
      provider: "TINKOFF_EACQ",
      provider_tx_id: providerTxId,
      order_id: orderId,
      saved_card_id: selectedCard?.id ?? null,
      payment_url: checkoutUrl,
      save_card: shouldSaveCard,
      status: "PENDING",
      idempotency_key: params.idempotencyKey,
    })
    .execute();

  // Attempt one-tap Charge when a paired EACQ RebillId exists
  if (paymentMethod === "CARD" && rebillId) {
    try {
      const chargeRes = await callAcquiringApi<TinkoffAcquiringChargeResponse>(
        "Charge",
        {
          PaymentId: providerTxId,
          RebillId: rebillId,
        },
      );

      if (chargeRes.Status === "CONFIRMED") {
        const settled = await settleConfirmedWorkerWalletTopUp({
          orderId,
          tbankPaymentId: providerTxId,
          paidAmountKopeks: params.amountKopeks,
        });

        const debtDeductedKopeks = settled.found
          ? settled.debtDeductedKopeks
          : 0;
        const walletCreditedKopeks = settled.found
          ? settled.walletCreditedKopeks
          : params.amountKopeks;
        const balanceAfterKopeks =
          settled.found && settled.walletSnapshot
            ? settled.walletSnapshot.balanceKopeks
            : 0;

        return {
          status: "CONFIRMED",
          paymentMethod: "CARD",
          requiresBrowserRedirect: false,
          paymentUrl: null,
          paymentId: providerTxId,
          debtDeductedKopeks,
          walletCreditedKopeks,
          balanceAfterKopeks,
          message: formatTopUpSettlementMessage({
            totalPaidKopeks: params.amountKopeks,
            debtDeductedKopeks,
            walletCreditedKopeks,
            balanceAfterKopeks,
          }),
        };
      }
    } catch {
      // Bank requires 3-DS authentication -> redirect to hosted PaymentURL
    }
  }

  return {
    status: "PENDING",
    paymentMethod,
    requiresBrowserRedirect: Boolean(checkoutUrl),
    paymentUrl: checkoutUrl,
    paymentId: providerTxId,
    message:
      paymentMethod === "SBP"
        ? "Подтвердите оплату в приложении вашего банка через СБП"
        : "Перейдите на защищённую страницу банка для оплаты",
  };
}
