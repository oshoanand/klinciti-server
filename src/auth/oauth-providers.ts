import { normalizeIdentifier } from "../utils/helper.js";

export type OAuthProviderInput = "YANDEX" | "VK" | "MAIL_RU";
export type AccountProviderKey = "yandex" | "vk" | "mailru";

export interface OAuthTokens {
  type: "oauth";
  accessToken: string;
  refreshToken: string | null;
  expiresAt: number | null; // Unix epoch seconds (NextAuth AccountTable standard)
  tokenType: string | null;
  scope: string | null;
  idToken: string | null;
  sessionState: string | null;
}

export interface NormalizedOAuthResult {
  providerKey: AccountProviderKey; // Stored in accounts.provider & users.auth_provider
  providerAccountId: string; // Stored in accounts.provider_account_id
  tokens: OAuthTokens;
  email: string | null;
  emailVerified: boolean;
  mobile: string | null;
  mobileVerified: boolean;
  firstName: string | null;
  lastName: string | null;
  fullName: string | null;
  avatarUrl: string | null;
  gender: "MALE" | "FEMALE" | null;
  dateOfBirth: Date | null;
}

export interface OAuthExchangeInput {
  provider: OAuthProviderInput;
  code: string;
  redirectUri: string;
  codeVerifier?: string;
  deviceId?: string;
  state?: string;
}

function toExpiresAtSeconds(expiresIn?: number | null): number | null {
  if (
    typeof expiresIn !== "number" ||
    !Number.isFinite(expiresIn) ||
    expiresIn <= 0
  ) {
    return null;
  }
  return Math.floor(Date.now() / 1000) + Math.floor(expiresIn);
}

function assertAllowedRedirectUri(redirectUri: string): void {
  const allowed = (process.env.OAUTH_ALLOWED_REDIRECT_URIS || "")
    .split(",")
    .map((u) => u.trim())
    .filter(Boolean);

  if (allowed.length > 0 && !allowed.includes(redirectUri)) {
    throw new Error("Недопустимый redirect_uri");
  }
}

function normalizeRussianPhone(raw?: string | null): string | null {
  if (!raw) return null;
  const digits = raw.replace(/\D/g, "");
  if (!/^(7|8)\d{10}$/.test(digits)) return null;
  return normalizeIdentifier(digits);
}

function parseYandexBirthday(raw?: string | null): Date | null {
  if (!raw || raw.startsWith("0000")) return null;
  const parsed = new Date(raw);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function parseVkBirthday(raw?: string | null): Date | null {
  if (!raw) return null;
  const parts = raw.split(".");
  if (parts.length !== 3) return null;
  const [dd, mm, yyyy] = parts.map(Number);
  if (!dd || !mm || !yyyy) return null;
  const parsed = new Date(Date.UTC(yyyy, mm - 1, dd));
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

async function exchangeYandexCode(
  input: OAuthExchangeInput,
): Promise<NormalizedOAuthResult> {
  const clientId = process.env.YANDEX_CLIENT_ID?.trim();
  const clientSecret = process.env.YANDEX_CLIENT_SECRET?.trim();
  if (!clientId || !clientSecret) {
    throw new Error("YANDEX_CLIENT_ID / YANDEX_CLIENT_SECRET не настроены");
  }

  const tokenParams = new URLSearchParams({
    grant_type: "authorization_code",
    code: input.code,
    client_id: clientId,
    client_secret: clientSecret,
    ...(input.codeVerifier ? { code_verifier: input.codeVerifier } : {}),
  });

  const tokenRes = await fetch("https://oauth.yandex.ru/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: tokenParams,
    signal: AbortSignal.timeout(10_000),
  });

  if (!tokenRes.ok) {
    const errText = await tokenRes.text().catch(() => "");
    throw new Error(
      `Yandex token exchange failed (${tokenRes.status}): ${errText}`,
    );
  }

  const tokenData = (await tokenRes.json()) as {
    access_token?: string;
    refresh_token?: string;
    expires_in?: number;
    token_type?: string;
    scope?: string;
  };

  if (!tokenData.access_token) {
    throw new Error("Yandex не вернул access_token");
  }

  const infoRes = await fetch("https://login.yandex.ru/info?format=json", {
    headers: { Authorization: `OAuth ${tokenData.access_token}` },
    signal: AbortSignal.timeout(10_000),
  });

  if (!infoRes.ok) {
    const errText = await infoRes.text().catch(() => "");
    throw new Error(`Yandex user_info failed (${infoRes.status}): ${errText}`);
  }

  const profile = (await infoRes.json()) as {
    id: string;
    first_name?: string;
    last_name?: string;
    real_name?: string;
    default_email?: string;
    emails?: string[];
    default_phone?: { number?: string };
    default_avatar_id?: string;
    is_avatar_empty?: boolean;
    sex?: "male" | "female" | null;
    birthday?: string;
  };

  const email =
    (profile.default_email || profile.emails?.[0] || "").trim().toLowerCase() ||
    null;
  const mobile = normalizeRussianPhone(profile.default_phone?.number);
  const avatarUrl =
    profile.default_avatar_id && !profile.is_avatar_empty
      ? `https://avatars.yandex.net/get-yapic/${profile.default_avatar_id}/islands-200`
      : null;

  const firstName = profile.first_name?.trim() || null;
  const lastName = profile.last_name?.trim() || null;
  const fullName =
    profile.real_name?.trim() ||
    [firstName, lastName].filter(Boolean).join(" ") ||
    null;

  return {
    providerKey: "yandex",
    providerAccountId: String(profile.id),
    tokens: {
      type: "oauth",
      accessToken: tokenData.access_token,
      refreshToken: tokenData.refresh_token ?? null,
      expiresAt: toExpiresAtSeconds(tokenData.expires_in),
      tokenType: tokenData.token_type ?? "bearer",
      scope: tokenData.scope ?? null,
      idToken: null,
      sessionState: null,
    },
    email,
    emailVerified: Boolean(email),
    mobile,
    mobileVerified: Boolean(mobile),
    firstName,
    lastName,
    fullName,
    avatarUrl,
    gender:
      profile.sex === "male"
        ? "MALE"
        : profile.sex === "female"
          ? "FEMALE"
          : null,
    dateOfBirth: parseYandexBirthday(profile.birthday),
  };
}

async function exchangeVkIdCode(
  input: OAuthExchangeInput,
): Promise<NormalizedOAuthResult> {
  const clientId = process.env.VK_ID_CLIENT_ID?.trim();
  if (!clientId) {
    throw new Error("VK_ID_CLIENT_ID не настроен");
  }
  if (!input.codeVerifier || !input.deviceId) {
    throw new Error("Для VK ID / Mail.ru обязательны codeVerifier и deviceId");
  }

  const tokenParams = new URLSearchParams({
    grant_type: "authorization_code",
    code: input.code,
    code_verifier: input.codeVerifier,
    client_id: clientId,
    device_id: input.deviceId,
    redirect_uri: input.redirectUri,
    ...(input.state ? { state: input.state } : {}),
  });

  const tokenRes = await fetch("https://id.vk.ru/oauth2/auth", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: tokenParams,
    signal: AbortSignal.timeout(10_000),
  });

  if (!tokenRes.ok) {
    const errText = await tokenRes.text().catch(() => "");
    throw new Error(
      `VK ID token exchange failed (${tokenRes.status}): ${errText}`,
    );
  }

  const tokenData = (await tokenRes.json()) as {
    access_token?: string;
    refresh_token?: string;
    id_token?: string;
    token_type?: string;
    expires_in?: number;
    scope?: string;
    state?: string;
    user_id?: string | number;
    error?: string;
    error_description?: string;
  };

  if (!tokenData.access_token || tokenData.error) {
    throw new Error(
      `VK ID auth error: ${tokenData.error_description || tokenData.error || "missing access_token"}`,
    );
  }

  const infoRes = await fetch("https://id.vk.ru/oauth2/user_info", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: clientId,
      access_token: tokenData.access_token,
    }),
    signal: AbortSignal.timeout(10_000),
  });

  if (!infoRes.ok) {
    const errText = await infoRes.text().catch(() => "");
    throw new Error(`VK ID user_info failed (${infoRes.status}): ${errText}`);
  }

  const infoBody = (await infoRes.json()) as {
    user?: {
      user_id: string;
      first_name?: string;
      last_name?: string;
      phone?: string;
      email?: string;
      avatar?: string;
      sex?: number;
      birthday?: string;
    };
  };

  const u = infoBody.user;
  if (!u?.user_id) {
    throw new Error("VK ID не вернул данные пользователя");
  }

  const email = u.email?.trim().toLowerCase() || null;
  const mobile = normalizeRussianPhone(u.phone);
  const firstName = u.first_name?.trim() || null;
  const lastName = u.last_name?.trim() || null;
  const fullName = [firstName, lastName].filter(Boolean).join(" ") || null;

  return {
    // VK ID unifies VK & Mail.ru; map to match your NextAuth provider IDs
    providerKey: input.provider === "MAIL_RU" ? "mailru" : "vk",
    providerAccountId: String(u.user_id),
    tokens: {
      type: "oauth",
      accessToken: tokenData.access_token,
      refreshToken: tokenData.refresh_token ?? null,
      expiresAt: toExpiresAtSeconds(tokenData.expires_in),
      tokenType: tokenData.token_type ?? "Bearer",
      scope: tokenData.scope ?? null,
      idToken: tokenData.id_token ?? null,
      sessionState: tokenData.state ?? null,
    },
    email,
    emailVerified: Boolean(email),
    mobile,
    mobileVerified: Boolean(mobile),
    firstName,
    lastName,
    fullName,
    avatarUrl: u.avatar?.trim() || null,
    gender: u.sex === 2 ? "MALE" : u.sex === 1 ? "FEMALE" : null,
    dateOfBirth: parseVkBirthday(u.birthday),
  };
}

export async function exchangeOAuthCode(
  input: OAuthExchangeInput,
): Promise<NormalizedOAuthResult> {
  assertAllowedRedirectUri(input.redirectUri);

  if (input.provider === "YANDEX") {
    return exchangeYandexCode(input);
  }
  return exchangeVkIdCode(input);
}
