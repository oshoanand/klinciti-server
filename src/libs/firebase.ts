import fs from "fs";
import path from "path";
import dotenv from "dotenv";
import {
  initializeApp,
  getApps,
  cert,
  applicationDefault,
  type App,
  type ServiceAccount,
} from "firebase-admin/app";
import {
  getMessaging,
  type BatchResponse,
  type Message,
  type Messaging,
} from "firebase-admin/messaging";
import { getAuth, type Auth } from "firebase-admin/auth";

dotenv.config();

// ============================================================================
// 1. INITIALIZATION & CREDENTIAL VALIDATION
// ============================================================================
interface RawServiceAccount extends ServiceAccount {
  project_id?: string;
  client_email?: string;
  private_key?: string;
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function parseAndNormalizeServiceAccount(rawJson: string): ServiceAccount {
  const parsed = JSON.parse(rawJson) as RawServiceAccount;

  const projectId = parsed.projectId ?? parsed.project_id;
  const clientEmail = parsed.clientEmail ?? parsed.client_email;
  const rawPrivateKey = parsed.privateKey ?? parsed.private_key;

  if (!projectId || !clientEmail || !rawPrivateKey) {
    throw new Error(
      "Firebase service account JSON is missing project_id, client_email, or private_key.",
    );
  }

  return {
    projectId,
    clientEmail,
    // Fixes escaped `\n` when loaded via Docker / .env variables
    privateKey: rawPrivateKey.replace(/\\n/g, "\n"),
  };
}

function createFirebaseApp(): App {
  const existing = getApps()[0];
  if (existing) return existing;

  try {
    const configuredPath = process.env.FIREBASE_SERVICE_ACCOUNT_PATH;
    const serviceAccountPath = configuredPath
      ? path.resolve(process.cwd(), configuredPath)
      : path.resolve(process.cwd(), "service-key.json");

    if (fs.existsSync(serviceAccountPath)) {
      const fileContent = fs.readFileSync(serviceAccountPath, "utf8");
      const serviceAccount = parseAndNormalizeServiceAccount(fileContent);
      const initialized = initializeApp({
        credential: cert(serviceAccount),
        projectId: serviceAccount.projectId,
      });
      console.log(
        `✅ Firebase initialized (${serviceAccount.projectId}) from file: ${serviceAccountPath}`,
      );
      return initialized;
    }

    if (process.env.FIREBASE_SERVICE_ACCOUNT_JSON) {
      const serviceAccount = parseAndNormalizeServiceAccount(
        process.env.FIREBASE_SERVICE_ACCOUNT_JSON,
      );
      const initialized = initializeApp({
        credential: cert(serviceAccount),
        projectId: serviceAccount.projectId,
      });
      console.log(
        `✅ Firebase initialized (${serviceAccount.projectId}) from FIREBASE_SERVICE_ACCOUNT_JSON`,
      );
      return initialized;
    }

    if (!process.env.GOOGLE_APPLICATION_CREDENTIALS) {
      console.warn(
        "⚠️ No service-key.json, FIREBASE_SERVICE_ACCOUNT_JSON, or GOOGLE_APPLICATION_CREDENTIALS found. Falling back to GCP metadata credentials.",
      );
    }

    const initialized = initializeApp({
      credential: applicationDefault(),
    });
    console.log(
      "✅ Firebase initialized using Application Default Credentials",
    );
    return initialized;
  } catch (error: unknown) {
    console.error(
      "❌ Fatal Firebase Initialization Error:",
      getErrorMessage(error),
    );
    throw error;
  }
}

const app: App = createFirebaseApp();

export const messaging: Messaging = getMessaging(app);
export const firebaseAuth: Auth = getAuth(app);

// ============================================================================
// 2. PUSH NOTIFICATION HELPER
// ============================================================================
export type PushTargetType = "token" | "topic";

export interface SendPushOptions {
  type: PushTargetType;
  title: string;
  body: string;
  target: string | string[];
  data?: Record<string, unknown>;
  channelId?: string;
}

const MULTICAST_CHUNK_SIZE = 500;
const RESERVED_FCM_KEYS = new Set(["from", "notification", "message_type"]);

function sanitizeFcmData(
  data: Record<string, unknown>,
): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(data)) {
    if (value === undefined || value === null) continue;
    const lower = key.toLowerCase();
    if (
      RESERVED_FCM_KEYS.has(lower) ||
      lower.startsWith("google.") ||
      lower.startsWith("gcm.")
    ) {
      continue;
    }
    result[key] =
      typeof value === "string"
        ? value
        : typeof value === "bigint"
          ? value.toString()
          : JSON.stringify(value);
  }
  return result;
}

function resolveHttpsWebLink(rawUrl?: string): string | undefined {
  if (rawUrl && rawUrl.startsWith("https://")) {
    return rawUrl;
  }
  const webBase = process.env.WEB_APP_URL?.trim().replace(/\/+$/, "");
  if (webBase && webBase.startsWith("https://")) {
    const suffix = rawUrl && rawUrl.startsWith("/") ? rawUrl : "/";
    return `${webBase}${suffix}`;
  }
  return undefined;
}

/**
 * Dispatches a push notification to a topic, single device token, or token list
 * (automatically chunked into 500-token batches per FCM limits).
 */
export const sendPushNotification = async ({
  type,
  title,
  body,
  target,
  data = {},
  channelId = "klinciti_high_priority",
}: SendPushOptions): Promise<
  string | BatchResponse | BatchResponse[] | null
> => {
  try {
    const stringifiedData = sanitizeFcmData(data);
    const httpsLink = resolveHttpsWebLink(stringifiedData.url);

    const baseMessage = {
      notification: { title, body },
      data: {
        sentAt: new Date().toISOString(),
        ...stringifiedData,
      },
      android: {
        priority: "high" as const,
        notification: {
          channelId,
          color: "#4D96FF",
          sound: "default",
          priority: "high" as const,
        },
      },
      apns: {
        headers: {
          "apns-priority": "10",
        },
        payload: {
          aps: {
            sound: "default",
          },
        },
      },
      webpush: {
        headers: { Urgency: "high" },
        notification: {
          icon: "/icons/icon-192.png",
          requireInteraction: true,
        },
        ...(httpsLink ? { fcmOptions: { link: httpsLink } } : {}),
      },
    };

    if (type === "topic") {
      if (typeof target !== "string" || !target.trim()) {
        throw new Error(
          "Target must be a non-empty string for topic notifications.",
        );
      }
      const cleanTopic = target.trim().replace(/^\/topics\//, "");
      const message: Message = {
        ...baseMessage,
        topic: cleanTopic,
      };
      return await messaging.send(message);
    }

    if (type === "token") {
      if (Array.isArray(target)) {
        const cleanTokens = Array.from(
          new Set(target.map((t) => t.trim()).filter((t) => t.length > 0)),
        );

        if (cleanTokens.length === 0) {
          console.warn(
            "⚠️ sendPushNotification: Empty token list provided, skipping.",
          );
          return null;
        }

        if (cleanTokens.length <= MULTICAST_CHUNK_SIZE) {
          return await messaging.sendEachForMulticast({
            ...baseMessage,
            tokens: cleanTokens,
          });
        }

        const responses: BatchResponse[] = [];
        for (let i = 0; i < cleanTokens.length; i += MULTICAST_CHUNK_SIZE) {
          const chunk = cleanTokens.slice(i, i + MULTICAST_CHUNK_SIZE);
          const batchRes = await messaging.sendEachForMulticast({
            ...baseMessage,
            tokens: chunk,
          });
          responses.push(batchRes);
        }
        return responses;
      }

      if (typeof target === "string" && target.trim().length > 0) {
        const message: Message = {
          ...baseMessage,
          token: target.trim(),
        };
        return await messaging.send(message);
      }
    }

    throw new Error(
      "Invalid target format or empty recipient for the specified type.",
    );
  } catch (error: unknown) {
    console.error("❌ FCM Sending Failed:", getErrorMessage(error));
    throw error;
  }
};
