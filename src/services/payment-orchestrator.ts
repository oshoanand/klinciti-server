import { randomUUID } from "crypto";
import { db } from "../db/index.js";
import type {
  CardRoleContext,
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
// T-BANK RESPONSE INTERFACES
// ========================================================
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

const CUSTOMER_KEY_REGEX =
  /^(customer|worker)_([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})$/;

export interface SaveCardWebhookResult {
  card: SavedPaymentMethod;
  userId: string;
  roleContext: CardRoleContext;
  wasAutoDefaulted: boolean;
}

// ========================================================
// 1. MONETARY & FORMATTING HELPERS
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

function getCardProvider(roleContext: CardRoleContext): PaymentProvider {
  return roleContext === "CUSTOMER" ? "TINKOFF_EACQ" : "TINKOFF_E2C";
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

/**
 * Builds a 54-FZ compliant Agent Receipt:
 * - Item 1: Worker's service with AgentData + SupplierInfo (excluded from Klinciti's tax base).
 * - Item 2: Klinciti's platform commission (the ONLY taxable income for Klinciti).
 */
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

/**
 * 54-FZ receipt for a worker paying their platform commission debt directly to Klinciti.
 */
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
}): Promise<SaveCardWebhookResult | null> {
  const match = CUSTOMER_KEY_REGEX.exec(params.customerKey.trim());
  if (!match) {
    return null;
  }

  const parsedRole: CardRoleContext =
    match[1] === "worker" ? "WORKER" : "CUSTOMER";
  const userId = match[2];

  // Prevent cross-terminal spoofing (e.g., Acquiring terminal writing a WORKER E2C card)
  if (parsedRole !== params.expectedRole) {
    return null;
  }

  const userExists = await db
    .selectFrom("users")
    .select("id")
    .where("id", "=", userId)
    .executeTakeFirst();

  if (!userExists) {
    return null;
  }

  const cardType = detectCardType(params.panMask);
  const now = new Date();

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
        provider_customer_key: params.customerKey,
        token: params.cardId,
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
            card_mask: params.panMask,
            card_type: cardType,
            exp_date: params.expDate ?? null,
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
): Promise<string> {
  const customerKey = `${roleContext.toLowerCase()}_${userId}`;
  const formattedPhone = formatRussianPhone(phone);
  const payload: Record<string, unknown> = {
    CustomerKey: customerKey,
    ...(email ? { Email: email } : {}),
    ...(formattedPhone ? { Phone: formattedPhone } : {}),
  };

  try {
    if (roleContext === "CUSTOMER") {
      await callAcquiringApi("AddCustomer", payload);
    } else {
      await callE2CApi("AddCustomer", payload);
    }
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    // Error code 7 indicates the customer already exists in T-Bank
    if (!msg.includes("already exists") && !msg.includes("7")) {
      const checkFn =
        roleContext === "CUSTOMER" ? callAcquiringApi : callE2CApi;
      await checkFn("GetCustomer", { CustomerKey: customerKey });
    }
  }

  return customerKey;
}

export async function initiateCardLinking(params: {
  userId: string;
  roleContext: CardRoleContext;
  email?: string | null;
  phone?: string | null;
}) {
  const customerKey = await ensureTinkoffCustomer(
    params.userId,
    params.roleContext,
    params.email,
    params.phone,
  );

  // 3DSHOLD verifies card ownership with 3-D Secure + 1 RUB temporary hold
  const requestPayload = {
    CustomerKey: customerKey,
    CheckType: "3DSHOLD",
    NotificationURL: `${TINKOFF_CONFIG.webhookBaseUrl}/api/payments/tinkoff/card-webhook`,
  };

  const result =
    params.roleContext === "CUSTOMER"
      ? await callAcquiringApi<TinkoffAddCardResponse>(
          "AddCard",
          requestPayload,
        )
      : await callE2CApi<TinkoffAddCardResponse>("AddCard", requestPayload);

  return {
    paymentUrl: result.PaymentURL,
    requestKey: result.RequestKey,
    customerKey,
  };
}

export async function syncAndListUserCards(
  userId: string,
  roleContext: CardRoleContext,
): Promise<SavedPaymentMethod[]> {
  const customerKey = `${roleContext.toLowerCase()}_${userId}`;
  const provider = getCardProvider(roleContext);

  let remoteCards: TinkoffCardItem[] = [];
  try {
    const res =
      roleContext === "CUSTOMER"
        ? await callAcquiringApi<TinkoffCardItem[]>("GetCardList", {
            CustomerKey: customerKey,
          })
        : await callE2CApi<TinkoffCardItem[]>("GetCardList", {
            CustomerKey: customerKey,
          });
    remoteCards = Array.isArray(res) ? res : [];
  } catch {
    remoteCards = [];
  }

  const activeRemote = remoteCards.filter((c) => c.Status === "A");

  for (const card of activeRemote) {
    const now = new Date();
    await db
      .insertInto("saved_payment_methods")
      .values({
        user_id: userId,
        role_context: roleContext,
        provider,
        provider_customer_key: customerKey,
        token: String(card.CardId),
        card_mask: card.Pan,
        card_type: detectCardType(card.Pan),
        exp_date: card.ExpDate ?? null,
        is_active: true,
        updated_at: now,
      })
      .onConflict((oc) =>
        oc
          .columns(["user_id", "role_context", "provider", "token"])
          .doUpdateSet({
            card_mask: card.Pan,
            card_type: detectCardType(card.Pan),
            exp_date: card.ExpDate ?? null,
            is_active: true,
            updated_at: now,
          }),
      )
      .execute();
  }

  return await db
    .selectFrom("saved_payment_methods")
    .selectAll()
    .where("user_id", "=", userId)
    .where("role_context", "=", roleContext)
    .where("provider", "=", provider)
    .where("is_active", "=", true)
    .orderBy("is_default", "desc")
    .orderBy("created_at", "desc")
    .execute();
}

export async function setDefaultUserCard(
  userId: string,
  roleContext: CardRoleContext,
  localCardId: string,
): Promise<void> {
  const provider = getCardProvider(roleContext);

  await db.transaction().execute(async (trx) => {
    const now = new Date();

    await trx
      .updateTable("saved_payment_methods")
      .set({ is_default: false, updated_at: now })
      .where("user_id", "=", userId)
      .where("role_context", "=", roleContext)
      .where("provider", "=", provider)
      .where("is_default", "=", true)
      .execute();

    const updated = await trx
      .updateTable("saved_payment_methods")
      .set({ is_default: true, updated_at: now })
      .where("id", "=", localCardId)
      .where("user_id", "=", userId)
      .where("role_context", "=", roleContext)
      .where("provider", "=", provider)
      .where("is_active", "=", true)
      .returning(["id"])
      .executeTakeFirst();

    if (!updated) {
      throw new Error("Card not found");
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
    throw new Error("Card not found");
  }

  const payload = {
    CustomerKey: card.provider_customer_key,
    CardId: card.token,
  };

  if (card.provider === "TINKOFF_EACQ") {
    await callAcquiringApi("RemoveCard", payload);
  } else {
    await callE2CApi("RemoveCard", payload);
  }

  await db
    .updateTable("saved_payment_methods")
    .set({ is_active: false, is_default: false, updated_at: new Date() })
    .where("id", "=", localCardId)
    .execute();
}

// ========================================================
// 5. NOMINAL ACCOUNT E2C PAYOUT TO WORKER'S LINKED CARD
// ========================================================

/**
 * Transfers net_amount from T-Bank Nominal Account (deal_id) to the worker's
 * linked E2C card. Setting FinalPayout: true settles Klinciti's platform_fee
 * automatically to Klinciti's corporate account.
 */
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
      return null; // Idempotent exit
    }

    if (!payment.worker_id) {
      throw new Error(`Payment ${paymentId} has no assigned worker`);
    }

    if (!payment.deal_id) {
      throw new Error(`Payment ${paymentId} is missing T-Bank DealId`);
    }

    // Strictly select E2C payout card (never EACQ debt-payment card)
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
// 8. WORKER COMMISSION DEBT PAYMENT (ACQUIRING v2)
// ========================================================

/**
 * Lists worker's saved Acquiring v2 cards (`RebillId` tokens) usable for
 * one-tap commission debt payments. Distinct from E2C payout cards.
 */
export async function listWorkerDebtPaymentCards(
  workerId: string,
): Promise<SavedPaymentMethod[]> {
  return await db
    .selectFrom("saved_payment_methods")
    .selectAll()
    .where("user_id", "=", workerId)
    .where("role_context", "=", "WORKER")
    .where("provider", "=", "TINKOFF_EACQ")
    .where("is_active", "=", true)
    .orderBy("is_default", "desc")
    .orderBy("created_at", "desc")
    .execute();
}

/**
 * Atomic idempotent settlement called by both synchronous Charge
 * and asynchronous T-Bank Acquiring webhooks.
 */
export async function settleConfirmedWorkerDebtPayment(params: {
  orderId: string;
  tbankPaymentId: string;
  paidAmountKopeks: number;
  rebillId?: string;
  pan?: string;
  expDate?: string;
}) {
  const cashConfig = await cashSettingsService.getConfig();

  const outcome = await db.transaction().execute(async (trx) => {
    // ...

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

    // Credit worker wallet ledger idempotently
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

    // Save RebillId card in `saved_payment_methods` (provider: TINKOFF_EACQ)
    const rebillId = params.rebillId;
    const pan = params.pan;
    if (payment.save_card && rebillId && pan) {
      const existingDefault = await trx
        .selectFrom("saved_payment_methods")
        .select(["id"])
        .where("user_id", "=", payment.worker_id)
        .where("role_context", "=", "WORKER")
        .where("provider", "=", "TINKOFF_EACQ")
        .where("is_active", "=", true)
        .where("is_default", "=", true)
        .executeTakeFirst();

      const cardType = detectCardType(pan);

      await trx
        .insertInto("saved_payment_methods")
        .values({
          user_id: payment.worker_id,
          role_context: "WORKER",
          provider: "TINKOFF_EACQ",
          provider_customer_key: `worker_debt_${payment.worker_id}`,
          token: rebillId,
          card_mask: pan,
          card_type: cardType,
          exp_date: params.expDate ?? null,
          is_default: !existingDefault,
          is_active: true,
          updated_at: now,
        })
        .onConflict((oc) =>
          oc
            .columns(["user_id", "role_context", "provider", "token"])
            .doUpdateSet({
              card_mask: pan,
              card_type: cardType,
              exp_date: params.expDate ?? null,
              is_active: true,
              updated_at: now,
            }),
        )
        .execute();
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
 * Initiates a worker commission debt payment via T-Bank Acquiring v2:
 * - Linked card (`cardId` provided): Init + Charge via stored `RebillId`
 * - New card (`cardId` omitted): Init (with `Recurrent: "Y"` if `saveCard`) -> returns `paymentUrl`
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

  // Look up linked EACQ card (`RebillId` stored in `token`), avoiding UUID cast errors on non-UUID tokens
  let rebillId: string | null = null;
  const requestedCardId = params.cardId?.trim();
  if (requestedCardId) {
    const isUuid = UUID_REGEX.test(requestedCardId);
    const savedCard = await db
      .selectFrom("saved_payment_methods")
      .select(["id", "token"])
      .where("user_id", "=", params.workerId)
      .where("role_context", "=", "WORKER")
      .where("provider", "=", "TINKOFF_EACQ")
      .where("is_active", "=", true)
      .where((eb) =>
        isUuid
          ? eb.or([
              eb("id", "=", requestedCardId),
              eb("token", "=", requestedCardId),
            ])
          : eb("token", "=", requestedCardId),
      )
      .executeTakeFirst();

    if (!savedCard) {
      throw new Error("Выбранная карта для оплаты не найдена");
    }
    rebillId = savedCard.token;
  }

  const paymentRowId = randomUUID();
  const orderId = `wdebt_${paymentRowId.replace(/-/g, "").slice(0, 24)}`;
  const customerKey = `worker_debt_${params.workerId}`;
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
      card_id: requestedCardId ?? null,
      save_card: !requestedCardId && params.saveCard,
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
      ...(!requestedCardId && params.saveCard ? { Recurrent: "Y" } : {}),
      NotificationURL: `${TINKOFF_CONFIG.webhookBaseUrl}/api/payments/tinkoff/worker-debt-webhook`,
      ...(TINKOFF_CONFIG.successUrl
        ? { SuccessURL: TINKOFF_CONFIG.successUrl }
        : {}),
      ...(TINKOFF_CONFIG.failUrl ? { FailURL: TINKOFF_CONFIG.failUrl } : {}),
      ...(receipt ? { Receipt: receipt } : {}),
      DATA: {
        workerId: params.workerId,
        purpose: "WORKER_DEBT_SETTLEMENT",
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

  // Linked card path: execute Charge with stored RebillId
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
      // If Charge fails (e.g. bank requires 3-DS) and PaymentURL exists, let worker finish in browser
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
