import crypto from "node:crypto";
import { sendOTPtoEmail } from "../mailer/email-sender.js";
import { sendOTPtoMobile } from "../sms/sms-gate.js";

// ==========================================
// 1. HELPERS & NORMALIZERS
// ==========================================

export const generateOTP = (): string =>
  crypto.randomInt(100000, 1000000).toString();

const STRICT_EMAIL_REGEX =
  /^[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)+$/;

export const validateIdentifier = (val: string): boolean => {
  const trimmed = val.trim();
  if (!trimmed) return false;

  if (trimmed.includes("@")) {
    if (trimmed.length > 254 || trimmed.includes("..")) return false;
    const tld = trimmed.split(".").pop() ?? "";
    return STRICT_EMAIL_REGEX.test(trimmed) && /^[a-zA-Z]{2,}$/.test(tld);
  }

  if (!/^[\d+\-()\s]+$/.test(trimmed)) return false;
  const digits = trimmed.replace(/\D/g, "");
  return /^(7|8)\d{10}$/.test(digits);
};

export const normalizeIdentifier = (identifier: string): string => {
  const trimmed = identifier.trim();
  if (trimmed.includes("@")) return trimmed.toLowerCase();

  const digits = trimmed.replace(/\D/g, "");
  if (digits.length === 10) return `7${digits}`;
  if (digits.length === 11 && digits.startsWith("8")) {
    return `7${digits.slice(1)}`;
  }
  return digits;
};

// Unified OTP dispatcher (Email via mailer, Mobile via sms-gate.app)
export const dispatchOTP = async (
  isEmail: boolean,
  target: string,
  otp: string,
): Promise<void> => {
  if (isEmail) {
    if (
      process.env.EMAIL_MOCK_MODE === "true" &&
      process.env.NODE_ENV !== "production"
    ) {
      console.log(`[EMAIL MOCK] OTP ${otp} -> ${target}`);
      return;
    }
    await sendOTPtoEmail(target, otp);
  } else {
    await sendOTPtoMobile(target, otp);
  }
};

export class HttpError extends Error {
  public readonly statusCode: number;
  public readonly code?: string;
  public readonly details?: unknown;

  constructor(
    statusCode: number,
    message: string,
    options?: {
      code?: string;
      details?: unknown;
      cause?: unknown;
    },
  ) {
    super(
      message,
      options?.cause !== undefined ? { cause: options.cause } : undefined,
    );
    this.name = "HttpError";
    this.statusCode = statusCode;
    this.code = options?.code;
    this.details = options?.details;

    // Ensures `error instanceof HttpError` works reliably across TS/JS targets
    Object.setPrototypeOf(this, new.target.prototype);
  }
}
