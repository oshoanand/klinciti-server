import { sendOTPtoEmail } from "../mailer/email-sender.js";

// ==========================================
// 1. HELPERS & NORMALIZERS
// ==========================================

export const generateOTP = (): string =>
  Math.floor(100000 + Math.random() * 900000).toString();

export const validateIdentifier = (val: string): boolean => {
  const isEmail = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(val);
  if (isEmail) return true;
  const cleanedPhone = val.replace(/[\s\-\(\)\+]/g, "");
  // Allows 11 digit numbers starting with 7 or 8
  return /^(7|8)\d{10}$/.test(cleanedPhone);
};

export const normalizeIdentifier = (identifier: string): string => {
  if (identifier.includes("@")) return identifier.trim().toLowerCase();
  let cleaned = identifier.replace(/[\s\-\(\)\+]/g, "");
  if (cleaned.startsWith("8")) cleaned = "7" + cleaned.slice(1);
  return cleaned;
};

// Helper to abstract OTP dispatching
export const dispatchOTP = async (
  isEmail: boolean,
  target: string,
  otp: string,
) => {
  if (isEmail) {
    await sendOTPtoEmail(target, otp);
  } else {
    // Requirements: "for mobile otp use redis cache for time being"
    // Redis is already caching it. We just simulate SMS delivery here.
    console.log(`[SMS MOCK] Sent OTP ${otp} to mobile ${target}`);
  }
};
