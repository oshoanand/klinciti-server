import {
  initializeApp,
  getApps,
  cert,
  applicationDefault,
  App,
} from "firebase-admin/app";
import { getMessaging, Message, Messaging } from "firebase-admin/messaging";
import { getAuth, Auth } from "firebase-admin/auth";
import fs from "fs";
import path from "path";
import dotenv from "dotenv";

dotenv.config();

let app: App;

if (getApps().length === 0) {
  try {
    // Looks directly inside server/service-key.json since process.cwd() is server/
    const serviceAccountPath = path.resolve(process.cwd(), "service-key.json");

    if (fs.existsSync(serviceAccountPath)) {
      const serviceAccount = JSON.parse(
        fs.readFileSync(serviceAccountPath, "utf8"),
      );
      app = initializeApp({
        credential: cert(serviceAccount),
      });
      console.log(
        `✅ Firebase initialized using file at: ${serviceAccountPath}`,
      );
    } else if (process.env.FIREBASE_SERVICE_ACCOUNT_JSON) {
      // Useful for Docker / Cloud PaaS where mounting JSON files is inconvenient
      const serviceAccount = JSON.parse(
        process.env.FIREBASE_SERVICE_ACCOUNT_JSON,
      );
      app = initializeApp({
        credential: cert(serviceAccount),
      });
      console.log(
        "✅ Firebase initialized using FIREBASE_SERVICE_ACCOUNT_JSON env",
      );
    } else {
      // Standard Google Application Default Credentials fallback
      app = initializeApp({
        credential: applicationDefault(),
      });
      console.log(
        "✅ Firebase initialized using Application Default Credentials",
      );
    }
  } catch (error: any) {
    console.error("❌ Fatal Firebase Initialization Error:", error.message);
    throw error; // Fail early so the backend doesn't run in an unstable state
  }
} else {
  app = getApps()[0]!;
}

export const messaging: Messaging = getMessaging(app);
export const firebaseAuth: Auth = getAuth(app);

export type TargetType = "token" | "topic";

export interface SendPushOptions {
  type: TargetType;
  title: string;
  body: string;
  target: string | string[];
  data?: Record<string, any>;
  channelId?: string;
}

/**
 * Helper to dispatch a generic push notification via Firebase Cloud Messaging
 * (Used globally across the app if needed)
 */
export const sendPushNotification = async ({
  type,
  title,
  body,
  target,
  data = {},
  channelId = "klinciti_high_priority", // MUST match Flutter's Android channel ID
}: SendPushOptions) => {
  try {
    // FCM Data payload strictly requires all values to be strings
    const stringifiedData: Record<string, string> = Object.entries(data).reduce(
      (acc, [key, value]) => {
        if (value !== undefined && value !== null) {
          acc[key] = typeof value === "string" ? value : JSON.stringify(value);
        }
        return acc;
      },
      {} as Record<string, string>,
    );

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
        fcmOptions: {
          link: stringifiedData.url || "/",
        },
      },
    };

    if (type === "topic") {
      if (typeof target !== "string" || !target.trim()) {
        throw new Error(
          "Target must be a non-empty string for topic notifications.",
        );
      }
      const message: Message = {
        ...baseMessage,
        topic: target,
      };
      return await messaging.send(message);
    }

    if (type === "token") {
      if (Array.isArray(target)) {
        if (target.length === 0) {
          console.warn(
            "⚠️ sendPushNotification: Empty token list provided, skipping.",
          );
          return null;
        }
        return await messaging.sendEachForMulticast({
          ...baseMessage,
          tokens: target,
        });
      }

      if (typeof target === "string" && target.trim().length > 0) {
        const message: Message = {
          ...baseMessage,
          token: target,
        };
        return await messaging.send(message);
      }
    }

    throw new Error(
      "Invalid target format or empty recipient for the specified type.",
    );
  } catch (error: any) {
    console.error("❌ FCM Sending Failed:", error.message);
    throw error;
  }
};
