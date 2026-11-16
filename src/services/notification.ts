import { db } from "../db/index.js";
import { messaging } from "../libs/firebase.js";
import { getIO, sendSystemNotification } from "../libs/socket.js";

// ==========================================
// TYPE DEFINITIONS
// ==========================================
export interface NotifyUserProps {
  userId: string;
  title: string;
  body: string;
  type: string; // e.g., 'INFO', 'SYSTEM', 'ALERT'
  data?: Record<string, any>;
  saveToDb?: boolean;
}

export interface NotifyAdminsProps {
  title: string;
  body: string;
  type?: string;
  data?: Record<string, any>;
  saveToDb?: boolean;
}

/**
 * Helper to normalize a phone number into a Firebase Topic.
 * Converts "+79898989898" or "8 (989) 898-98-98" -> "user_9898989898"
 */
export const getUserTopic = (phone: string | null): string | null => {
  if (!phone) return null;

  // Strip all non-numeric characters
  const digits = phone.replace(/\D/g, "");

  // Standard mobile format (11 digits starting with 7 or 8)
  if (
    digits.length === 11 &&
    (digits.startsWith("7") || digits.startsWith("8"))
  ) {
    return `user_${digits.slice(1)}`;
  }

  return digits.length > 0 ? `user_${digits}` : null;
};

/**
 * Helper to ensure Firebase Data payload contains ONLY strings.
 */
const stringifyDataPayload = (
  data: Record<string, any>,
): Record<string, string> => {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(data)) {
    if (value !== undefined && value !== null) {
      result[key] = typeof value === "string" ? value : JSON.stringify(value);
    }
  }
  return result;
};

/**
 * Master Dispatcher for all User Notifications
 * Dispatches to Database, Socket.io (real-time), and Firebase Cloud Messaging (Push)
 */
export const notifyUser = async ({
  userId,
  title,
  body,
  type,
  data = {},
  saveToDb = true,
}: NotifyUserProps): Promise<boolean> => {
  const target: string = userId;
  let currentTargetType = "token";

  try {
    // 1. Save to Database (In-App Notification Bell)
    if (saveToDb) {
      await (db as any)
        .insertInto("notifications")
        .values({
          user_id: userId,
          title,
          message: body,
          type,
          data: data ? data : null,
          link: data?.url || null,
        })
        .execute();
    }

    // 2. Emit Real-Time Socket Event (Instant delivery for active users)
    try {
      const io = getIO();
      if (io) {
        sendSystemNotification(io, userId, type, body, { title, ...data });
      }
    } catch (socketError: any) {
      console.warn("⚠️ Socket.io notification skipped:", socketError.message);
    }

    // 3. Fetch user details for Push Notifications
    const user = await (db as any)
      .selectFrom("users")
      .where("id", "=", userId)
      .select(["mobile", "fcm_token"])
      .executeTakeFirst();

    if (!user) return false;

    // 4. Format FCM payload
    let fcmResponseId: string | null = null;
    const fcmData = stringifyDataPayload({ url: data?.url || "/", ...data });

    // Base FCM config ensuring Android Channel triggers Heads-up Display

    const baseFcmConfig = {
      notification: { title, body },
      data: fcmData,
      android: {
        priority: "high" as const,
        notification: {
          channelId: "klinciti_high_priority",
          sound: "default",
          defaultSound: true,
          defaultVibrateTimings: true,
        },
      },
      apns: {
        payload: { aps: { sound: "default" } },
      },
    };

    // 5. Delivery Strategy: Prioritize Token, Fallback to Topic
    if (user.fcm_token) {
      // 🚀 SCENARIO A: Token-Based Delivery (Most reliable)
      currentTargetType = "token";
      try {
        fcmResponseId = await messaging.send({
          ...baseFcmConfig,
          token: user.fcm_token,
        });
        console.log(`✅ Push delivered directly to user token: ${userId}`);
      } catch (err: any) {
        console.error(`❌ Token push failed for user ${userId}:`, err.message);
        // Cleanup Dead Token if FCM indicates it's no longer valid
        if (
          err.code === "messaging/invalid-registration-token" ||
          err.code === "messaging/registration-token-not-registered"
        ) {
          await (db as any)
            .updateTable("users")
            .set({ fcm_token: null })
            .where("id", "=", userId)
            .execute();
          console.log(`🗑️ Cleaned up expired FCM token for user ${userId}.`);
        }
      }
    }

    // 🔄 SCENARIO B: Fallback to Topic-Based Delivery if Token failed or doesn't exist
    if (!fcmResponseId) {
      const topicName = getUserTopic(user.mobile);
      if (topicName) {
        currentTargetType = "topic";
        try {
          fcmResponseId = await messaging.send({
            ...baseFcmConfig,
            topic: topicName,
          });
          console.log(`✅ Push delivered to topic: ${topicName}`);
        } catch (err: any) {
          console.error(`❌ Topic push failed for ${topicName}:`, err.message);
        }
      }
    }

    // 6. Log successful delivery to Notification Logs
    if (fcmResponseId) {
      await (db as any)
        .insertInto("notification_logs")
        .values({
          title,
          body,
          target_type: currentTargetType,
          target,
          status: "SUCCESS",
          message_id: fcmResponseId,
        })
        .execute();
    }

    return true;
  } catch (error: any) {
    console.error("❌ Notification Dispatcher Error:", error.message);

    // Log Failure to Database for Admin debugging
    try {
      await (db as any)
        .insertInto("notification_logs")
        .values({
          title,
          body,
          target_type: currentTargetType,
          target,
          status: "FAILED",
          error_details: error.message,
        })
        .execute();
    } catch (logError) {
      console.error("Failed to write notification error log to DB");
    }

    return false;
  }
};

/**
 * Fan-Out Dispatcher: Sends a notification to all System Administrators.
 * Used for high-priority operational alerts (e.g., Worker registrations, Disputes).
 */
export const notifyAdmins = async ({
  title,
  body,
  type = "SYSTEM",
  data = {},
  saveToDb = true,
}: NotifyAdminsProps): Promise<boolean> => {
  try {
    // 1. Fetch all active administrators
    const admins = await (db as any)
      .selectFrom("users")
      .where("role", "=", "ADMINISTRATOR")
      .where("auth_status", "=", "ACTIVE")
      .select(["id"])
      .execute();

    if (admins.length === 0) {
      console.warn("⚠️ No administrators found to notify.");
      return false;
    }

    // 2. Dispatch notifications concurrently
    const notifyPromises = admins.map((admin: any) =>
      notifyUser({
        userId: admin.id,
        title,
        body,
        type,
        data,
        saveToDb,
      }),
    );

    await Promise.allSettled(notifyPromises);

    console.log(
      `✅ Admin alert fanned out to ${admins.length} administrators.`,
    );
    return true;
  } catch (error: any) {
    console.error("❌ Notify Admins Error:", error.message);
    return false;
  }
};
