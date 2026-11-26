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
import {
  TINKOFF_CONFIG,
  callAcquiringApi,
  callBusinessApi,
  callE2CApi,
} from "./tinkoff.js";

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
  return Math.round(Number(rub) * 100);
}

export function calculateSafeDealSplit(
  budgetRub: number,
  commissionBps: number = TINKOFF_CONFIG.commissionRateBps,
) {
  const totalKopecks = rubToKopecks(budgetRub);
  const commissionKopecks = Math.round((totalKopecks * commissionBps) / 10000);
  const workerPayoutKopecks = totalKopecks - commissionKopecks;

  if (totalKopecks <= 0 || workerPayoutKopecks <= 0) {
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

function formatRussianPhone(phone?: string | null): string {
  const digits = (phone ?? "").replace(/\D/g, "");
  if (digits.length === 11 && digits.startsWith("8")) {
    return `+7${digits.slice(1)}`;
  }
  if (digits.length === 11 && digits.startsWith("7")) {
    return `+${digits}`;
  }
  return `+7${digits.slice(-10)}`;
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
    // Matches partial unique index `uq_payment_tx_idempotency_key`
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
// 3. 54-FZ AGENT RECEIPT BUILDER (TAX ON COMMISSION ONLY)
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
        Phones: [formatRussianPhone(params.workerPhone)],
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
    ...(params.customerPhone
      ? { Phone: formatRussianPhone(params.customerPhone) }
      : {}),
    Taxation: TINKOFF_CONFIG.platformTaxSystem,
    Items: items,
  };
}

// ========================================================
// 4. CARD LINKING (`saved_payment_methods`)
// ========================================================

/**
 * Parses T-Bank's CustomerKey, verifies it matches the terminal's role context,
 * and idempotently saves the newly linked card into `saved_payment_methods`.
 */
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

  // Prevent cross-terminal spoofing (e.g., Acquiring terminal writing a WORKER card)
  if (parsedRole !== params.expectedRole) {
    return null;
  }

  // Confirm user exists before writing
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
    // Check if the user already has a different active default card for this role
    const existingDefault = await trx
      .selectFrom("saved_payment_methods")
      .select(["id", "token"])
      .where("user_id", "=", userId)
      .where("role_context", "=", parsedRole)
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
  const payload: Record<string, unknown> = {
    CustomerKey: customerKey,
    ...(email ? { Email: email } : {}),
    ...(phone ? { Phone: formatRussianPhone(phone) } : {}),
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
    // User has not registered a T-Bank customer key yet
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
  await db.transaction().execute(async (trx) => {
    const now = new Date();

    await trx
      .updateTable("saved_payment_methods")
      .set({ is_default: false, updated_at: now })
      .where("user_id", "=", userId)
      .where("role_context", "=", roleContext)
      .where("is_default", "=", true)
      .execute();

    const updated = await trx
      .updateTable("saved_payment_methods")
      .set({ is_default: true, updated_at: now })
      .where("id", "=", localCardId)
      .where("user_id", "=", userId)
      .where("role_context", "=", roleContext)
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

  if (roleContext === "CUSTOMER") {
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

    const workerCard = await trx
      .selectFrom("saved_payment_methods")
      .selectAll()
      .where("user_id", "=", payment.worker_id)
      .where("role_context", "=", "WORKER")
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
    // Step 1: Initialize E2C payout referencing the Nominal Account DealId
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

    // Step 2: Execute the transfer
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

  // Split invoice into two explicit items to preserve Klinciti's agency tax accounting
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
  amountRub?: number; // Omit for full refund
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

  // Sum previously succeeded/in-flight refunds to prevent over-refunding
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

      await trx
        .updateTable("jobs")
        .set({
          payment_status: newPaymentStatus,
          updated_at: now,
        })
        .where("id", "=", payment.job_id)
        .execute();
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
