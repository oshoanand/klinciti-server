import type { FastifyInstance, FastifyRequest } from "fastify";

export type ClientPlatform = "android" | "ios" | "web" | "unknown";

declare module "fastify" {
  interface FastifyRequest {
    clientDevice: ClientDeviceInfo;
  }
}

export interface ClientDeviceInfo {
  platform: ClientPlatform;
  osVersion: string | null;
  model: string | null;
  appVersion: string | null;
  appContext: string | null;
  userAgent: string | null;
}

const ALLOWED_PLATFORMS = new Set<ClientPlatform>([
  "android",
  "ios",
  "web",
  "unknown",
]);

function readSanitizedHeader(
  req: FastifyRequest,
  headerName: string,
  maxLength: number,
): string | null {
  const raw = req.headers[headerName.toLowerCase()];
  const first = Array.isArray(raw) ? raw[0] : raw;
  if (typeof first !== "string") return null;

  const cleaned = first
    // Strip control chars (including CR/LF) to prevent log injection
    .replace(/[\u0000-\u001F\u007F]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLength);

  return cleaned.length > 0 ? cleaned : null;
}

function normalizePlatform(raw: string | null): ClientPlatform {
  if (!raw) return "unknown";
  const lower = raw.toLowerCase() as ClientPlatform;
  return ALLOWED_PLATFORMS.has(lower) ? lower : "unknown";
}

export function registerClientDeviceHook(fastify: FastifyInstance): void {
  fastify.decorateRequest("clientDevice", null as unknown as ClientDeviceInfo);

  fastify.addHook("onRequest", (request, _reply, done) => {
    request.clientDevice = extractClientDevice(request);
    done();
  });
}

export function extractClientDevice(req: FastifyRequest): ClientDeviceInfo {
  return {
    platform: normalizePlatform(readSanitizedHeader(req, "x-app-platform", 20)),
    osVersion: readSanitizedHeader(req, "x-device-os", 60),
    model: readSanitizedHeader(req, "x-device-model", 80),
    appVersion: readSanitizedHeader(req, "x-app-version", 32),
    appContext:
      readSanitizedHeader(req, "x-app-context", 24)?.toUpperCase() ?? null,
    userAgent: readSanitizedHeader(req, "user-agent", 160),
  };
}

/**
 * Returns a compact JSON-safe object for audit_logs / JSONB storage,
 * or null if the client sent no device headers at all.
 */
export function toAuditDevicePayload(
  device: ClientDeviceInfo | null | undefined,
): Record<string, string> | null {
  if (!device) return null;

  const hasCustomHeaders =
    device.platform !== "unknown" ||
    device.osVersion !== null ||
    device.model !== null ||
    device.appVersion !== null;

  if (!hasCustomHeaders && !device.userAgent) return null;

  return {
    platform: device.platform,
    ...(device.model ? { model: device.model } : {}),
    ...(device.osVersion ? { osVersion: device.osVersion } : {}),
    ...(device.appVersion ? { appVersion: device.appVersion } : {}),
    ...(device.appContext ? { appContext: device.appContext } : {}),
    ...(!hasCustomHeaders && device.userAgent
      ? { userAgent: device.userAgent }
      : {}),
  };
}

/**
 * Formats device metadata for Admin audit timelines:
 * e.g. "Samsung SM-S928B · Android 15 (API 35) (v1.2.0+14)"
 */
export function formatClientDeviceLabel(raw: unknown): string | null {
  if (!raw || typeof raw !== "object") return null;

  const d = raw as Record<string, unknown>;
  const model = typeof d.model === "string" ? d.model.trim() : "";
  const osVersion = typeof d.osVersion === "string" ? d.osVersion.trim() : "";
  const platform = typeof d.platform === "string" ? d.platform.trim() : "";
  const appVersion =
    typeof d.appVersion === "string" ? d.appVersion.trim() : "";

  const primaryParts = [model, osVersion].filter(Boolean);
  if (primaryParts.length === 0 && platform && platform !== "unknown") {
    primaryParts.push(platform.toUpperCase());
  }
  if (primaryParts.length === 0) return null;

  const versionSuffix = appVersion ? ` (v${appVersion})` : "";
  return `${primaryParts.join(" · ")}${versionSuffix}`;
}
