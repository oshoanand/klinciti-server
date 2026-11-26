import crypto from "node:crypto";
import { sendOTPtoEmail } from "../mailer/email-sender.js";
import { sendOTPtoMobile } from "../sms/sms-gate.js";

// ==========================================
// 1. HELPERS & NORMALIZERS
// ==========================================

export const generateOTP = (): string =>
  crypto.randomInt(100000, 1000000).toString();

export const validateIdentifier = (val: string): boolean => {
  const isEmail = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(val);
  if (isEmail) return true;
  const cleanedPhone = val.replace(/[\s\-\(\)\+]/g, "");
  // Allows 11-digit Russian numbers starting with 7 or 8
  return /^(7|8)\d{10}$/.test(cleanedPhone);
};

export const normalizeIdentifier = (identifier: string): string => {
  if (identifier.includes("@")) return identifier.trim().toLowerCase();
  let cleaned = identifier.replace(/[\s\-\(\)\+]/g, "");
  if (cleaned.startsWith("8")) cleaned = "7" + cleaned.slice(1);
  return cleaned;
};

// Unified OTP dispatcher (Email via mailer, Mobile via sms-gate.app)
export const dispatchOTP = async (
  isEmail: boolean,
  target: string,
  otp: string,
): Promise<void> => {
  if (isEmail) {
    await sendOTPtoEmail(target, otp);
  } else {
    await sendOTPtoMobile(target, otp);
  }
};
