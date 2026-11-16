import { config } from "./config/env.js";
import Fastify from "fastify";
import cors from "@fastify/cors";

// Services & libs
import { initializeMinio } from "./libs/minio.js";
import { db } from "./db/index.js";
import { redis, connectRedis } from "./libs/redis.js";
import { initializeSocket } from "./libs/socket.js";
import { notifyUser } from "./services/notification.js";

// Routes
import authRoutes from "./routes/auth.js";
import jobRoutes from "./routes/jobs.js";
import paymentRoutes from "./routes/payment.js";
import fcmRoutes from "./routes/fcm.js";
import customerRoutes from "./routes/customer.js";
import workerRoutes from "./routes/worker.js";
import categoryRoutes from "./routes/categories.js";
import notificationRoutes from "./routes/notifications.js";
import chatRoutes from "./routes/chat.js";
import userRoutes from "./routes/user.js";
import adminRoutes from "./routes/admin.js";

// Explicitly tell TypeScript the structure of the Redis stream result
type RedisStreamResult = Array<[string, Array<[string, string[]]>]> | null;

const { host, port } = config;

const fastify = Fastify({
  logger: true,
});

/**
 * Background Stream Consumer using Redis Consumer Groups
 * Guarantees at-least-once delivery even if the Node server restarts.
 */
async function startBackgroundWorker() {
  fastify.log.info(
    "Background stream consumer started (Listening to system_events)",
  );

  const STREAM_KEY = "system_events";
  const GROUP_NAME = "klinciti_workers";
  const CONSUMER_NAME = "worker_1"; // Make this unique per container in multi-instance setups

  // 1. Ensure the Consumer Group exists.
  // Using '0' creates the group starting from the beginning of the stream.
  // MKSTREAM creates the stream itself if it doesn't exist yet.
  try {
    await redis.xgroup("CREATE", STREAM_KEY, GROUP_NAME, "0", "MKSTREAM");
    fastify.log.info(
      `Created Consumer Group '${GROUP_NAME}' on stream '${STREAM_KEY}'`,
    );
  } catch (err: any) {
    // Ignore error if the group already exists (BUSYGROUP)
    if (!err.message.includes("BUSYGROUP")) {
      fastify.log.error(`Redis group creation error: ${err.message}`);
    }
  }

  // 2. Continuous Processing Loop
  while (true) {
    try {
      // XREADGROUP guarantees we only get messages this group hasn't acknowledged yet.
      // ">" means "give me new messages that haven't been delivered to any consumer in this group yet"
      const results = (await redis.xreadgroup(
        "GROUP",
        GROUP_NAME,
        CONSUMER_NAME,
        "COUNT",
        10,
        "BLOCK",
        5000,
        "STREAMS",
        STREAM_KEY,
        ">",
      )) as RedisStreamResult;

      if (results) {
        for (const [stream, messages] of results) {
          for (const message of messages) {
            const [messageId, fields] = message;

            // Parse the key-value pairs from the Redis stream
            let eventType = "UNKNOWN";
            let payload: any = {};

            for (let i = 0; i < fields.length; i += 2) {
              if (fields[i] === "event_type") eventType = fields[i + 1];
              if (fields[i] === "payload") payload = JSON.parse(fields[i + 1]);
            }

            fastify.log.info(`Processing event ${eventType} [${messageId}]`);

            try {
              // 1. Centralized Audit Logging
              // We skip DISPATCH_NOTIFICATION to avoid cluttering audit logs with transient push messages
              if (eventType !== "DISPATCH_NOTIFICATION") {
                await (db as any)
                  .insertInto("audit_logs")
                  .values({
                    event_type: eventType,
                    payload: payload as any,
                  })
                  .execute();
              }

              // 2. Asynchronous Push Notification Dispatch
              if (eventType === "DISPATCH_NOTIFICATION") {
                await notifyUser({
                  userId: payload.userId,
                  title: payload.title,
                  body: payload.body,
                  type: payload.type || "SYSTEM",
                  data: payload.data,
                  saveToDb: false, // Don't create an in-app notification for chat messages; the UI handles it live
                });
              }

              // 3. IMPORTANT: Acknowledge the message!
              // This tells Redis we finished processing it, so it won't send it again if the server crashes.
              await redis.xack(STREAM_KEY, GROUP_NAME, messageId);
            } catch (processingError: any) {
              // If processing fails, DO NOT xack. It will remain in the Pending Entries List (PEL) for retry.
              fastify.log.error(
                `Failed to process message ${messageId}: ${processingError.message}`,
              );
            }
          }
        }
      }
    } catch (err: any) {
      fastify.log.error(`❌ Error reading from stream: ${err.message}`);
      // Sleep briefly on connection error to prevent tight CPU looping in case of Redis crash
      await new Promise((resolve) => setTimeout(resolve, 3000));
    }
  }
}

/**
 * Server Builder & Bootstrapper
 */
async function buildServer() {
  // 1. Register Core Plugins
  await fastify.register(cors, {
    origin: process.env.CORS_ORIGINS
      ? process.env.CORS_ORIGINS.split(",")
      : "*",
    methods: ["GET", "POST", "PUT", "DELETE", "PATCH", "OPTIONS"],
    credentials: true,
  });

  // 2. Initialize Infrastructure Connections
  await connectRedis();
  await initializeMinio();

  // 3. Initialize Socket.io (Attaches directly to Fastify's raw HTTP server)
  initializeSocket(fastify);

  // 4. Register REST Routes
  fastify.register(authRoutes, { prefix: "/api/auth" });
  fastify.register(jobRoutes, { prefix: "/api/jobs" });
  fastify.register(paymentRoutes, { prefix: "/api/payments" });
  fastify.register(fcmRoutes, { prefix: "/api/fcm" });
  fastify.register(customerRoutes, { prefix: "/api/customers" });
  fastify.register(workerRoutes, { prefix: "/api/workers" });
  fastify.register(categoryRoutes, { prefix: "/api/categories" });
  fastify.register(notificationRoutes, { prefix: "/api/notifications" });
  fastify.register(chatRoutes, { prefix: "/api/chats" });
  fastify.register(userRoutes, { prefix: "/api/users" });
  fastify.register(adminRoutes, { prefix: "/api/admin" });

  // 5. Health Check Route
  fastify.get("/api/health", async (request, reply) => {
    return { status: "OK", timestamp: new Date().toISOString() };
  });

  return fastify;
}

/**
 * Main Application Startup
 */
const start = async () => {
  const app = await buildServer();

  try {
    // Start listening for HTTP requests
    await app.listen({ port: Number(port) || 8800, host: host || "0.0.0.0" });

    // Start Redis stream processing loop asynchronously in the background
    startBackgroundWorker();

    app.log.info(`Server successfully started on http://${host}:${port}`);
  } catch (err) {
    app.log.error(err);
    process.exit(1);
  }
};

// Handle unhandled rejections to prevent silent crashes
process.on("unhandledRejection", (err) => {
  console.error("🔥 Unhandled Rejection:", err);
});

start();
