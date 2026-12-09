import crypto from "crypto";
import axios, { AxiosInstance } from "axios";

// ========================================================
// ENVIRONMENT CONFIGURATION
// ========================================================
const EACQ_API_URL = (
  process.env.TINKOFF_EACQ_URL || "https://securepay.tinkoff.ru/v2"
).replace(/\/$/, "");
const E2C_API_URL = (
  process.env.TINKOFF_E2C_URL || "https://securepay.tinkoff.ru/e2c/v2"
).replace(/\/$/, "");
const BUSINESS_API_URL = (
  process.env.TINKOFF_BUSINESS_URL ||
  "https://business.tinkoff.ru/openapi/api/v1"
).replace(/\/$/, "");

export const TINKOFF_CONFIG = {
  // Standard Acquiring terminal (Customer Safe Deal payments + Worker wallet top-ups)
  terminalKey: (process.env.TINKOFF_TERMINAL_KEY || "").trim(),
  password: (process.env.TINKOFF_PASSWORD || "").trim(),

  // E2C Payout terminal (Worker Safe Deal outgoing payouts) — strict secret, no fallback
  e2cTerminalKey: (process.env.TINKOFF_E2C_TERMINAL_KEY || "").trim(),
  e2cPassword: (process.env.TINKOFF_E2C_PASSWORD || "").trim(),
  e2cPrivateKeyPem: (process.env.TINKOFF_E2C_PRIVATE_KEY || "").replace(
    /\\n/g,
    "\n",
  ),
  e2cCertSerialNumber: (process.env.TINKOFF_E2C_CERT_SERIAL || "").trim(),

  // T-Bank Business OpenAPI (for B2B IP/OOO Invoices)
  businessToken: (process.env.TINKOFF_BUSINESS_TOKEN || "").trim(),
  platformAccountNumber: (process.env.TINKOFF_BUSINESS_ACCOUNT || "").trim(),

  // Platform tax & commission settings
  commissionRateBps: Number(process.env.PLATFORM_COMMISSION_BPS || 1000), // 10%
  platformTaxSystem: process.env.PLATFORM_TAX_SYSTEM || "usn_income",
  platformVat: process.env.PLATFORM_VAT || "none",
  webhookBaseUrl: (
    process.env.API_PUBLIC_URL || "https://api.klinciti.ru"
  ).replace(/\/$/, ""),
  successUrl: (process.env.TINKOFF_SUCCESS_URL || "").trim(),
  failUrl: (process.env.TINKOFF_FAIL_URL || "").trim(),
};

export interface VerifiedCardTerminal {
  provider: "TINKOFF_EACQ" | "TINKOFF_E2C";
  /**
   * - E2C is strictly WORKER payout cards (`worker_<uuid>`).
   * - EACQ is shared by CUSTOMER (`customer_<uuid>`) and WORKER wallet top-up cards (`worker_pay_<uuid>`).
   */
  allowedRoles: Array<"CUSTOMER" | "WORKER">;
  cardPurpose: "PAYMENT" | "PAYOUT";
}

const httpClient: AxiosInstance = axios.create({
  timeout: 15000,
  headers: { "Content-Type": "application/json" },
});

// ========================================================
// 1. ACQUIRING v2 TOKEN GENERATION & TIMING-SAFE VERIFICATION
// ========================================================

export function generateAcquiringToken(
  payload: Record<string, unknown>,
  password: string = TINKOFF_CONFIG.password,
): string {
  const fields: Record<string, string> = { Password: password };

  for (const [key, value] of Object.entries(payload)) {
    if (key === "Token" || value === undefined || value === null) continue;
    if (typeof value === "object") continue;
    fields[key] = String(value);
  }

  const concatenated = Object.keys(fields)
    .sort()
    .map((k) => fields[k])
    .join("");

  return crypto.createHash("sha256").update(concatenated, "utf8").digest("hex");
}

function verifyTokenTimingSafe(
  payload: Record<string, unknown>,
  password: string,
  expectedTerminalKey?: string,
): boolean {
  const incomingToken = String(payload.Token ?? "").trim();
  if (!incomingToken || !password) return false;

  if (expectedTerminalKey) {
    const incomingTerminal = String(payload.TerminalKey ?? "").trim();
    if (incomingTerminal !== expectedTerminalKey) {
      return false;
    }
  }

  const expectedToken = generateAcquiringToken(payload, password);
  const a = Buffer.from(incomingToken, "utf8");
  const b = Buffer.from(expectedToken, "utf8");

  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export function verifyAcquiringWebhookToken(
  payload: Record<string, unknown>,
  password: string = TINKOFF_CONFIG.password,
): boolean {
  const expectedTerminal =
    password === TINKOFF_CONFIG.password && TINKOFF_CONFIG.terminalKey
      ? TINKOFF_CONFIG.terminalKey
      : undefined;
  return verifyTokenTimingSafe(payload, password, expectedTerminal);
}

export function verifyE2CWebhookToken(
  payload: Record<string, unknown>,
): boolean {
  if (!TINKOFF_CONFIG.e2cPassword) return false;
  const expectedTerminal = TINKOFF_CONFIG.e2cTerminalKey || undefined;
  return verifyTokenTimingSafe(
    payload,
    TINKOFF_CONFIG.e2cPassword,
    expectedTerminal,
  );
}

export function verifyCardWebhookSignature(
  payload: Record<string, unknown>,
): VerifiedCardTerminal | null {
  const terminalKey = String(payload.TerminalKey ?? "").trim();
  if (!terminalKey) return null;

  if (
    TINKOFF_CONFIG.terminalKey &&
    terminalKey === TINKOFF_CONFIG.terminalKey
  ) {
    const valid = verifyTokenTimingSafe(
      payload,
      TINKOFF_CONFIG.password,
      TINKOFF_CONFIG.terminalKey,
    );
    return valid
      ? {
          provider: "TINKOFF_EACQ",
          allowedRoles: ["CUSTOMER", "WORKER"],
          cardPurpose: "PAYMENT",
        }
      : null;
  }

  if (
    TINKOFF_CONFIG.e2cTerminalKey &&
    terminalKey === TINKOFF_CONFIG.e2cTerminalKey
  ) {
    const valid = verifyTokenTimingSafe(
      payload,
      TINKOFF_CONFIG.e2cPassword,
      TINKOFF_CONFIG.e2cTerminalKey,
    );
    return valid
      ? {
          provider: "TINKOFF_E2C",
          allowedRoles: ["WORKER"],
          cardPurpose: "PAYOUT",
        }
      : null;
  }

  return null;
}

// ========================================================
// 2. E2C v2 RSA SIGNATURE (REQUIRED FOR NOMINAL ACCOUNT PAYOUTS)
// ========================================================

function signE2CPayload(
  payload: Record<string, unknown>,
): Record<string, unknown> {
  if (!TINKOFF_CONFIG.e2cPrivateKeyPem || !TINKOFF_CONFIG.e2cCertSerialNumber) {
    throw new Error(
      "Missing TINKOFF_E2C_PRIVATE_KEY or TINKOFF_E2C_CERT_SERIAL in environment",
    );
  }

  const scalarFields: Record<string, string> = {};

  for (const [key, value] of Object.entries(payload)) {
    if (
      key === "DigestValue" ||
      key === "SignatureValue" ||
      key === "X509SerialNumber" ||
      value === undefined ||
      value === null ||
      typeof value === "object"
    ) {
      continue;
    }
    scalarFields[key] = String(value);
  }

  const concatenated = Object.keys(scalarFields)
    .sort()
    .map((k) => scalarFields[k])
    .join("");

  const digestValue = crypto
    .createHash("sha256")
    .update(concatenated, "utf8")
    .digest("base64");

  const signer = crypto.createSign("RSA-SHA256");
  signer.update(concatenated, "utf8");
  signer.end();

  const signatureValue = signer.sign(TINKOFF_CONFIG.e2cPrivateKeyPem, "base64");

  return {
    ...payload,
    DigestValue: digestValue,
    SignatureValue: signatureValue,
    X509SerialNumber: TINKOFF_CONFIG.e2cCertSerialNumber,
  };
}

// ========================================================
// 3. API CALLERS
// ========================================================

export async function callAcquiringApi<T = Record<string, unknown>>(
  endpoint: string,
  payload: Record<string, unknown>,
): Promise<T> {
  if (!TINKOFF_CONFIG.terminalKey || !TINKOFF_CONFIG.password) {
    throw new Error(
      "Missing TINKOFF_TERMINAL_KEY or TINKOFF_PASSWORD in environment",
    );
  }

  const cleanEndpoint = endpoint.replace(/^\//, "");
  const body = {
    TerminalKey: TINKOFF_CONFIG.terminalKey,
    ...payload,
  };
  const token = generateAcquiringToken(body, TINKOFF_CONFIG.password);

  const { data } = await httpClient.post<T>(
    `${EACQ_API_URL}/${cleanEndpoint}`,
    {
      ...body,
      Token: token,
    },
  );

  const raw = data as Record<string, unknown> | null;
  if (raw?.Success === false) {
    const errMsg =
      String(raw.Details || raw.Message || "") ||
      `T-Bank Acquiring error ${String(raw.ErrorCode ?? "UNKNOWN")}`;
    throw new Error(errMsg);
  }

  return data;
}

export async function callE2CApi<T = Record<string, unknown>>(
  endpoint: string,
  payload: Record<string, unknown>,
): Promise<T> {
  if (!TINKOFF_CONFIG.e2cTerminalKey) {
    throw new Error("Missing TINKOFF_E2C_TERMINAL_KEY in environment");
  }

  const cleanEndpoint = endpoint.replace(/^\//, "");
  const baseBody = {
    TerminalKey: TINKOFF_CONFIG.e2cTerminalKey,
    ...payload,
  };

  const signedBody = signE2CPayload(baseBody);
  const { data } = await httpClient.post<T>(
    `${E2C_API_URL}/${cleanEndpoint}`,
    signedBody,
  );

  const raw = data as Record<string, unknown> | null;
  if (raw?.Success === false) {
    const errMsg =
      String(raw.Details || raw.Message || "") ||
      `T-Bank E2C error ${String(raw.ErrorCode ?? "UNKNOWN")}`;
    throw new Error(errMsg);
  }

  return data;
}

export async function callBusinessApi<T = Record<string, unknown>>(
  method: "GET" | "POST",
  endpoint: string,
  payload?: Record<string, unknown>,
): Promise<T> {
  if (!TINKOFF_CONFIG.businessToken) {
    throw new Error("Missing TINKOFF_BUSINESS_TOKEN in environment");
  }

  const { data } = await httpClient.request<T>({
    method,
    url: `${BUSINESS_API_URL}${endpoint}`,
    data: payload,
    headers: {
      Authorization: `Bearer ${TINKOFF_CONFIG.businessToken}`,
    },
  });

  return data;
}
