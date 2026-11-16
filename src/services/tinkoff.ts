import crypto from "crypto";
import fs from "fs";
import https from "https";
import axios from "axios";
import dotenv from "dotenv";

dotenv.config();

const apiBaseUrl = process.env.API_BASE_URL || "http://localhost:3000";
const webAppUrl = process.env.WEB_APP_URL || "http://localhost:3000";
const tinkoffApiUrl =
  process.env.TINKOFF_API_URL || "https://securepay.tinkoff.ru/v2";
const tinkoffPassword = process.env.TINKOFF_PASSWORD || "DEMO_PASSWORD";
const tinkoffTerminalKey = process.env.TINKOFF_TERMINAL_KEY || "DEMO_TERMINAL";

// TLS Configuration for Russian Gov (MinTsifry) Certificates
// Required for T-Bank API on standard Linux environments
const certPath =
  process.env.TINKOFF_CERT_PATH || "certs/tinkoff_trust_bundle.pem";

const tinkoffAgent = fs.existsSync(certPath)
  ? new https.Agent({
      ca: fs.readFileSync(certPath, "utf-8"),
      rejectUnauthorized: true,
    })
  : undefined;

// ============================================================================
// 1. CRYPTOGRAPHIC TOKEN GENERATOR & PHONE NORMALIZER
// ============================================================================

/**
 * Generates the official T-Bank SHA-256 signature (`Token`).
 * Excludes `Token` and ALL nested objects/arrays (`Receipt`, `DATA`, `Shops`, `Features`, etc.)
 */
export const generateTinkoffToken = (data: Record<string, any>): string => {
  const params: Record<string, any> = { ...data, Password: tinkoffPassword };

  const keys = Object.keys(params).filter(
    (key) =>
      key !== "Token" &&
      params[key] !== undefined &&
      params[key] !== null &&
      typeof params[key] !== "object",
  );

  keys.sort();

  const concatenatedValues = keys
    .map((key) =>
      typeof params[key] === "boolean"
        ? params[key]
          ? "true"
          : "false"
        : String(params[key]),
    )
    .join("");

  return crypto
    .createHash("sha256")
    .update(concatenatedValues, "utf8")
    .digest("hex");
};

/**
 * Normalizes phone numbers to T-Bank's required `+{digits}` format (e.g. `+79991234567`).
 */
export const normalizeTinkoffPhone = (rawPhone?: string | null): string => {
  if (!rawPhone) return "+79000000000";
  let digits = rawPhone.replace(/\D/g, "");
  if (digits.length === 11 && digits.startsWith("8")) {
    digits = "7" + digits.slice(1);
  } else if (digits.length === 10) {
    digits = "7" + digits;
  }
  return `+${digits.slice(0, 15)}`;
};

/**
 * Low-level signed HTTP caller for T-Bank Acquiring API.
 */
async function callTinkoff(endpoint: string, payload: Record<string, any>) {
  const signedPayload: Record<string, any> = {
    ...payload,
    TerminalKey: payload.TerminalKey || tinkoffTerminalKey,
  };

  signedPayload.Token = generateTinkoffToken(signedPayload);

  try {
    const response = await axios.post(
      `${tinkoffApiUrl}${endpoint}`,
      signedPayload,
      {
        headers: { "Content-Type": "application/json" },
        httpsAgent: tinkoffAgent,
        timeout: 15_000,
      },
    );

    if (!response.data?.Success) {
      throw new Error(
        `[${response.data?.ErrorCode || "ERR"}] ${
          response.data?.Details ||
          response.data?.Message ||
          "Tinkoff API Error"
        }`,
      );
    }
    return response.data;
  } catch (error: any) {
    const apiMessage =
      error.response?.data?.Details ||
      error.response?.data?.Message ||
      error.message;
    throw new Error(`Tinkoff Error (${endpoint}): ${apiMessage}`);
  }
}

// ============================================================================
// 2. INTERFACES FOR 54-FZ & ESCROW
// ============================================================================

export type Fz54VatRate =
  | "none"
  | "vat0"
  | "vat10"
  | "vat20"
  | "vat110"
  | "vat120";

export interface Fz54CartItem {
  name: string;
  price: number; // In rubles
  quantity: number;
  vat: Fz54VatRate;
  paymentObject?: "commodity" | "service";
}

export interface WorkerLegalDetails {
  inn: string;
  name: string;
  phone: string;
  bankShopId?: string; // Optional: If using Nominal Accounts (T-Bank Split)
}

// ============================================================================
// 3. TINKOFF SERVICE (Garbage Disposer)
// ============================================================================

export class TinkoffPaymentService {
  /**
   * SCENARIO 1: Initialize Payment for a Job.
   * Can be used for standard acquiring OR SafeDeal (Nominal Account) if `Features: { SafeDeal: true }` is enabled.
   */
  static async initPayment(
    paymentOrderId: string,
    amountInRubles: number,
    jobId: string,
    customerContact: string,
    items: Fz54CartItem[],
    worker?: WorkerLegalDetails,
    options?: {
      successUrl?: string;
      failUrl?: string;
      notificationUrl?: string;
      taxation?:
        | "osn"
        | "usn_income"
        | "usn_income_outcome"
        | "patent"
        | "envd"
        | "esn";
    },
  ) {
    const amountInKopecks = Math.round(amountInRubles * 100);

    const isEmail = customerContact.includes("@");
    const receiptContact = isEmail
      ? { Email: customerContact.trim() }
      : { Phone: normalizeTinkoffPhone(customerContact) };

    const hasValidWorkerLegal = Boolean(
      worker?.inn && worker.inn.trim().length >= 10,
    );
    let calculatedItemsKopecks = 0;

    const receiptItems: Array<Record<string, any>> = items.map((item) => {
      const itemPriceKopecks = Math.round(item.price * 100);
      const lineAmountKopecks = itemPriceKopecks * item.quantity;
      calculatedItemsKopecks += lineAmountKopecks;

      const receiptLine: Record<string, any> = {
        Name: item.name.substring(0, 128),
        Price: itemPriceKopecks,
        Quantity: item.quantity,
        Amount: lineAmountKopecks,
        PaymentMethod: "full_prepayment",
        PaymentObject: item.paymentObject || "service", // Default to service for garbage disposal
        Tax: item.vat || "none",
      };

      // 54-FZ Compliance: Shift tax liability to the Worker if using split/agency model
      if (hasValidWorkerLegal && worker) {
        receiptLine.AgentData = { AgentSign: "agent" };
        receiptLine.SupplierInfo = {
          Phones: [normalizeTinkoffPhone(worker.phone)],
          Name: (worker.name || "Исполнитель").substring(0, 128),
          Inn: worker.inn.trim(),
        };
      }

      return receiptLine;
    });

    // Reconcile any 1-kopeck rounding difference
    const kopeckDiff = amountInKopecks - calculatedItemsKopecks;
    if (kopeckDiff !== 0 && receiptItems.length > 0) {
      const lastItem = receiptItems[receiptItems.length - 1];
      if (lastItem.Quantity === 1) {
        lastItem.Price += kopeckDiff;
        lastItem.Amount += kopeckDiff;
      }
    }

    const payload: Record<string, any> = {
      TerminalKey: tinkoffTerminalKey,
      Amount: amountInKopecks,
      OrderId: paymentOrderId,
      Description: `Оплата заявки на вывоз мусора #${jobId.substring(0, 8)}`,
      NotificationURL:
        options?.notificationUrl ||
        `${apiBaseUrl}/api/payments/webhooks/tinkoff`,
      SuccessURL:
        options?.successUrl || `${webAppUrl}/jobs/${jobId}/payment/success`,
      FailURL: options?.failUrl || `${webAppUrl}/jobs/${jobId}/payment/fail`,
      DATA: {
        ...receiptContact,
        orderId: paymentOrderId,
        jobId,
        workerShopCode: worker?.bankShopId || "",
      },
      Receipt: {
        ...receiptContact,
        Taxation: options?.taxation || "usn_income", // Commonly simplified tax system
        Items: receiptItems,
      },
      // Uncomment to hold funds in a T-Bank Nominal Account (Split Model)
      // Features: { SafeDeal: true },
    };

    const result = await callTinkoff("/Init", payload);
    return {
      paymentUrl: String(result.PaymentURL),
      paymentId: String(result.PaymentId),
      dealId: result.SpAccumulationId ? String(result.SpAccumulationId) : null,
    };
  }

  /**
   * SCENARIO 2: Check Payment Status in T-Bank (`/GetState`).
   */
  static async getPaymentState(originalPaymentId: string) {
    return await callTinkoff("/GetState", {
      TerminalKey: tinkoffTerminalKey,
      PaymentId: originalPaymentId,
    });
  }

  /**
   * SCENARIO 3: Refund Buyer (`/Cancel`).
   * Can be used to return funds if the job was cancelled or disputed.
   */
  static async refundPayment(
    originalPaymentId: string,
    refundAmountRubles?: number,
  ) {
    const payload: Record<string, any> = {
      TerminalKey: tinkoffTerminalKey,
      PaymentId: originalPaymentId,
    };

    if (refundAmountRubles !== undefined && refundAmountRubles > 0) {
      payload.Amount = Math.round(refundAmountRubles * 100);
    }

    return await callTinkoff("/Cancel", payload);
  }
}

/**
 * Backward-compatible helper for basic Job Payment initialization.
 */
export const initJobPayment = async (
  paymentId: string,
  amountInRubles: number,
  jobId: string,
  customerContact: string,
) => {
  return TinkoffPaymentService.initPayment(
    paymentId,
    amountInRubles,
    jobId,
    customerContact,
    [
      {
        name: `Вывоз мусора (Заявка #${jobId.substring(0, 8)})`,
        price: amountInRubles,
        quantity: 1,
        vat: "none",
        paymentObject: "service",
      },
    ],
  );
};
