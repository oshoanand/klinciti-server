import crypto from "node:crypto";

type SmsGateMode = "cloud" | "local" | "private";
type SmsGateAuthMode = "jwt" | "basic";

interface CachedJwt {
  token: string;
  expiresAtMs: number;
}

let cachedJwt: CachedJwt | null = null;

function getConfig() {
  const mode = (
    process.env.SMS_GATE_MODE || "cloud"
  ).toLowerCase() as SmsGateMode;
  const baseUrl = (
    process.env.SMS_GATE_BASE_URL || "https://api.sms-gate.app/3rdparty/v1"
  ).replace(/\/+$/, "");

  const username = process.env.SMS_GATE_USERNAME?.trim() || "";
  const password = process.env.SMS_GATE_PASSWORD?.trim() || "";
  const authMode = (
    mode === "local" ? "basic" : process.env.SMS_GATE_AUTH_MODE || "jwt"
  ).toLowerCase() as SmsGateAuthMode;

  const deviceId = process.env.SMS_GATE_DEVICE_ID?.trim() || undefined;
  const rawSim = process.env.SMS_GATE_SIM_NUMBER?.trim();
  const simNumber = rawSim ? Number.parseInt(rawSim, 10) : undefined;
  const appHash = process.env.SMS_APP_HASH?.trim() || undefined;
  const mockMode = process.env.SMS_MOCK_MODE === "true";

  return {
    mode,
    baseUrl,
    username,
    password,
    authMode,
    deviceId,
    simNumber: Number.isInteger(simNumber) ? simNumber : undefined,
    appHash,
    mockMode,
  };
}

function buildBasicAuthHeader(username: string, password: string): string {
  const encoded = Buffer.from(`${username}:${password}`, "utf8").toString(
    "base64",
  );
  return `Basic ${encoded}`;
}

/**
 * Formats normalized Russian mobile numbers (`79991234567`) into E.164 (`+79991234567`)
 * required by sms-gate.app.
 */
function toE164(phone: string): string {
  const digits = phone.replace(/\D/g, "");
  if (digits.length === 11 && digits.startsWith("8")) {
    return `+7${digits.slice(1)}`;
  }
  return `+${digits}`;
}

/**
 * Obtains and caches a scoped `messages:send` JWT token from sms-gate.app.
 * Refreshes automatically 60 seconds before expiry.
 */
async function getAuthHeader(): Promise<string> {
  const cfg = getConfig();

  if (!cfg.username || !cfg.password) {
    throw new Error(
      "SMS_GATE_USERNAME and SMS_GATE_PASSWORD must be configured",
    );
  }

  if (cfg.authMode === "basic") {
    return buildBasicAuthHeader(cfg.username, cfg.password);
  }

  const now = Date.now();
  if (cachedJwt && cachedJwt.expiresAtMs - now > 60_000) {
    return `Bearer ${cachedJwt.token}`;
  }

  const ttlSeconds = 3600;
  const res = await fetch(`${cfg.baseUrl}/auth/token`, {
    method: "POST",
    headers: {
      Authorization: buildBasicAuthHeader(cfg.username, cfg.password),
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      ttl: ttlSeconds,
      scopes: ["messages:send"],
    }),
    signal: AbortSignal.timeout(8_000),
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(`SMSGate auth failed (${res.status}): ${errText}`);
  }

  const data = (await res.json()) as { access_token?: string };
  if (!data.access_token) {
    throw new Error("SMSGate auth response missing access_token");
  }

  cachedJwt = {
    token: data.access_token,
    expiresAtMs: now + ttlSeconds * 1000,
  };

  return `Bearer ${cachedJwt.token}`;
}

/**
 * Sends a high-priority OTP SMS via SMS Gateway for Android (sms-gate.app).
 */
export async function sendOTPtoMobile(
  mobile: string,
  otp: string,
): Promise<{ messageId: string }> {
  const cfg = getConfig();
  const phoneE164 = toE164(mobile);

  if (cfg.mockMode) {
    console.log(`[SMS MOCK] OTP ${otp} -> ${phoneE164}`);
    return { messageId: `mock-${Date.now()}` };
  }

  // Keep message concise and optionally append Android SMS Retriever hash for smart_auth
  const baseText = `Klinciti: код подтверждения ${otp}. Никому не сообщайте код.`;
  const text = cfg.appHash ? `<#> ${baseText}\n${cfg.appHash}` : baseText;

  const messageId = `otp-${crypto.randomUUID()}`;
  const endpoint =
    cfg.mode === "local" ? `${cfg.baseUrl}/message` : `${cfg.baseUrl}/messages`;

  const payload: Record<string, unknown> = {
    id: messageId,
    phoneNumbers: [phoneE164],
    textMessage: { text },
    ttl: 600, // Match 10-minute Redis OTP lifetime so stale codes aren't sent late
    priority: 100, // Expedited OTP delivery (bypasses working hours)
    withDeliveryReport: true,
    ...(cfg.simNumber ? { simNumber: cfg.simNumber } : {}),
    ...(cfg.deviceId && cfg.mode !== "local" ? { deviceId: cfg.deviceId } : {}),
  };

  const sendRequest = async (authHeader: string) =>
    fetch(endpoint, {
      method: "POST",
      headers: {
        Authorization: authHeader,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(10_000),
    });

  let authHeader = await getAuthHeader();
  let res = await sendRequest(authHeader);

  // If cached JWT was revoked or expired early, clear cache and retry once
  if (res.status === 401 && cfg.authMode === "jwt") {
    cachedJwt = null;
    authHeader = await getAuthHeader();
    res = await sendRequest(authHeader);
  }

  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(`SMSGate delivery failed (${res.status}): ${errText}`);
  }

  const body = (await res.json().catch(() => ({}))) as { id?: string };
  return { messageId: body.id || messageId };
}
