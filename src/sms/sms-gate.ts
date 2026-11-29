import crypto from "node:crypto";

type SmsGateMode = "cloud" | "local" | "private";
type SmsGateAuthMode = "jwt" | "basic";

interface CachedJwt {
  token: string;
  expiresAtMs: number;
}

export class SmsGatewayError extends Error {
  readonly code: "SMS_GATEWAY_TIMEOUT" | "SMS_GATEWAY_UNAVAILABLE";
  readonly statusCode: number;
  readonly endpoint: string;
  readonly mode: SmsGateMode;

  constructor(
    message: string,
    opts: {
      code: "SMS_GATEWAY_TIMEOUT" | "SMS_GATEWAY_UNAVAILABLE";
      endpoint: string;
      mode: SmsGateMode;
      statusCode?: number;
      cause?: unknown;
    },
  ) {
    super(message, { cause: opts.cause });
    this.name = "SmsGatewayError";
    this.code = opts.code;
    this.statusCode = opts.statusCode ?? 503;
    this.endpoint = opts.endpoint;
    this.mode = opts.mode;
  }
}

let cachedJwt: CachedJwt | null = null;
let pendingJwtPromise: Promise<string> | null = null;

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  const parsed = raw ? Number.parseInt(raw.trim(), 10) : Number.NaN;
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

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
  const parsedSim = rawSim ? Number.parseInt(rawSim, 10) : Number.NaN;
  const simNumber =
    Number.isInteger(parsedSim) && parsedSim > 0 ? parsedSim : undefined;

  const appHash = process.env.SMS_APP_HASH?.trim() || undefined;

  // Allow mock mode only outside production
  const mockRequested =
    process.env.SMS_MOCK_MODE === "true" || process.env.SMS_MOCK === "true";
  const mockMode = mockRequested && process.env.NODE_ENV !== "production";

  // Keep per-attempt timeout well below Flutter's 20s receiveTimeout (2 attempts * 7s < 20s)
  const timeoutMs = parsePositiveInt(process.env.SMS_GATE_TIMEOUT_MS, 7_000);
  const maxRetries = mode === "local" ? 0 : 1;
  const otpTtlSec = parsePositiveInt(process.env.SMS_OTP_TTL_SEC, 300);

  return {
    mode,
    baseUrl,
    username,
    password,
    authMode,
    deviceId,
    simNumber,
    appHash,
    mockMode,
    timeoutMs,
    maxRetries,
    otpTtlSec,
  };
}

function buildBasicAuthHeader(username: string, password: string): string {
  const encoded = Buffer.from(`${username}:${password}`, "utf8").toString(
    "base64",
  );
  return `Basic ${encoded}`;
}

/**
 * Formats Russian mobile numbers (`79991234567`, `89991234567`, `9991234567`)
 * into E.164 (`+79991234567`) required by sms-gate.app.
 */
function toE164(phone: string): string {
  const digits = phone.replace(/\D/g, "");
  if (digits.length === 10) return `+7${digits}`;
  if (digits.length === 11 && digits.startsWith("8")) {
    return `+7${digits.slice(1)}`;
  }
  return `+${digits}`;
}

function isAbortTimeout(err: unknown): boolean {
  return (
    err instanceof Error &&
    (err.name === "TimeoutError" || err.name === "AbortError")
  );
}

/**
 * Obtains and caches a scoped `messages:send` JWT token from sms-gate.app.
 * Deduplicates concurrent refreshes and renews 60 seconds before expiry.
 */
async function getAuthHeader(): Promise<string> {
  const cfg = getConfig();

  if (!cfg.username || !cfg.password) {
    throw new SmsGatewayError(
      "SMS_GATE_USERNAME and SMS_GATE_PASSWORD must be configured",
      {
        code: "SMS_GATEWAY_UNAVAILABLE",
        endpoint: `${cfg.baseUrl}/auth/token`,
        mode: cfg.mode,
      },
    );
  }

  if (cfg.authMode === "basic") {
    return buildBasicAuthHeader(cfg.username, cfg.password);
  }

  const now = Date.now();
  if (cachedJwt && cachedJwt.expiresAtMs - now > 60_000) {
    return `Bearer ${cachedJwt.token}`;
  }

  if (pendingJwtPromise) {
    return pendingJwtPromise;
  }

  const tokenEndpoint = `${cfg.baseUrl}/auth/token`;
  const ttlSeconds = 3600;

  pendingJwtPromise = (async () => {
    try {
      const res = await fetch(tokenEndpoint, {
        method: "POST",
        headers: {
          Authorization: buildBasicAuthHeader(cfg.username, cfg.password),
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          ttl: ttlSeconds,
          scopes: ["messages:send"],
        }),
        signal: AbortSignal.timeout(cfg.timeoutMs),
      });

      if (!res.ok) {
        const errText = await res.text().catch(() => "");
        throw new SmsGatewayError(
          `SMSGate auth failed (${res.status}): ${errText}`,
          {
            code: "SMS_GATEWAY_UNAVAILABLE",
            endpoint: tokenEndpoint,
            mode: cfg.mode,
          },
        );
      }

      const data = (await res.json()) as { access_token?: string };
      if (!data.access_token) {
        throw new SmsGatewayError(
          "SMSGate auth response missing access_token",
          {
            code: "SMS_GATEWAY_UNAVAILABLE",
            endpoint: tokenEndpoint,
            mode: cfg.mode,
          },
        );
      }

      cachedJwt = {
        token: data.access_token,
        expiresAtMs: Date.now() + ttlSeconds * 1000,
      };

      return `Bearer ${cachedJwt.token}`;
    } catch (err: unknown) {
      if (err instanceof SmsGatewayError) throw err;
      throw new SmsGatewayError(
        isAbortTimeout(err)
          ? `SMSGate auth timed out after ${cfg.timeoutMs}ms (${cfg.mode}: ${tokenEndpoint})`
          : `SMSGate auth network error (${cfg.mode}: ${tokenEndpoint})`,
        {
          code: isAbortTimeout(err)
            ? "SMS_GATEWAY_TIMEOUT"
            : "SMS_GATEWAY_UNAVAILABLE",
          endpoint: tokenEndpoint,
          mode: cfg.mode,
          cause: err,
        },
      );
    } finally {
      pendingJwtPromise = null;
    }
  })();

  return pendingJwtPromise;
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
    console.log(`\n📲 [SMS MOCK] OTP ${otp} -> ${phoneE164}\n`);
    return { messageId: `mock-${Date.now()}` };
  }

  const baseText = `Klinciti: код подтверждения ${otp}. Никому не сообщайте код.`;
  const text = cfg.appHash ? `<#> ${baseText}\n${cfg.appHash}` : baseText;

  // Same messageId across retries ensures sms-gate.app deduplicates if a timed-out request succeeded
  const messageId = `otp-${crypto.randomUUID()}`;
  const endpoint =
    cfg.mode === "local" ? `${cfg.baseUrl}/message` : `${cfg.baseUrl}/messages`;

  const payload: Record<string, unknown> = {
    id: messageId,
    phoneNumbers: [phoneE164],
    textMessage: { text },
    ttl: cfg.otpTtlSec,
    priority: 100,
    withDeliveryReport: true,
    ...(cfg.simNumber ? { simNumber: cfg.simNumber } : {}),
    ...(cfg.deviceId && cfg.mode !== "local" ? { deviceId: cfg.deviceId } : {}),
  };

  const sendOnce = async (authHeader: string) =>
    fetch(endpoint, {
      method: "POST",
      headers: {
        Authorization: authHeader,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(cfg.timeoutMs),
    });

  let lastError: unknown;

  for (let attempt = 0; attempt <= cfg.maxRetries; attempt++) {
    try {
      let authHeader = await getAuthHeader();
      let res = await sendOnce(authHeader);

      // Refresh cached JWT once on 401
      if (res.status === 401 && cfg.authMode === "jwt") {
        cachedJwt = null;
        authHeader = await getAuthHeader();
        res = await sendOnce(authHeader);
      }

      if (res.ok) {
        const body = (await res.json().catch(() => ({}))) as { id?: string };
        return { messageId: body.id || messageId };
      }

      const errText = await res.text().catch(() => "");
      const isRetryableStatus = res.status >= 500 || res.status === 429;
      lastError = new SmsGatewayError(
        `SMSGate delivery failed (${res.status}, ${cfg.mode}: ${endpoint}): ${errText}`,
        {
          code: "SMS_GATEWAY_UNAVAILABLE",
          endpoint,
          mode: cfg.mode,
        },
      );

      if (!isRetryableStatus || attempt === cfg.maxRetries) {
        throw lastError;
      }
    } catch (err: unknown) {
      if (err instanceof SmsGatewayError && attempt === cfg.maxRetries) {
        throw err;
      }

      const timedOut = isAbortTimeout(err);
      lastError =
        err instanceof SmsGatewayError
          ? err
          : new SmsGatewayError(
              timedOut
                ? `SMSGate delivery timed out after ${cfg.timeoutMs}ms (${cfg.mode}: ${endpoint})`
                : `SMSGate delivery network error (${cfg.mode}: ${endpoint})`,
              {
                code: timedOut
                  ? "SMS_GATEWAY_TIMEOUT"
                  : "SMS_GATEWAY_UNAVAILABLE",
                endpoint,
                mode: cfg.mode,
                cause: err,
              },
            );

      if (attempt === cfg.maxRetries) {
        throw lastError;
      }
    }

    await new Promise((resolve) => setTimeout(resolve, 400));
  }

  throw lastError;
}
