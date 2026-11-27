import os from "os";
import Fastify from "fastify";
import cors from "@fastify/cors";
import { sql } from "kysely";
import type { Redis } from "ioredis";

import { config } from "./config/env.js";
import type { Json } from "./db/types.js";
import { db } from "./db/index.js";
import { initializeMinio } from "./libs/minio.js";
import { redis, connectRedis } from "./libs/redis.js";
import { initializeSocket } from "./libs/socket.js";
import {
  notifyAdmins,
  notifyUser,
  type NotificationType,
} from "./services/notification.js";
// import { runScheduledPayoutsBatch } from "./services/payout-scheduler.js";
import { fcmStreamConsumer } from "./workers/fcm-stream-consumer.js";
import { commissionNotificationConsumer } from "./workers/commission-notification-consumer.js";
import { commissionReminderSweeper } from "./workers/commission-reminder-job.js";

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
import financeRoutes from "./routes/finance.js";
import cashWalletRoutes from "./routes/cash-wallet.js";
import adminFCMBroadcastRoutes from "./routes/admin-broadcast.js";

// ============================================================================
// TYPES & CONSTANTS
// ============================================================================
type StreamEntry = [messageId: string, fields: string[]];
type RedisStreamResult = Array<
  [streamKey: string, entries: StreamEntry[]]
> | null;

const STREAM_KEY = "system_events";
const DLQ_STREAM_KEY = "system_events:dlq";
const AUDIT_GROUP_NAME = "klinciti_workers";
const AUDIT_CONSUMER_NAME = `worker-${os.hostname()}-${process.pid}`;
const SHUTDOWN_TIMEOUT_MS = 10_000;

const VALID_NOTIFICATION_TYPES = new Set<NotificationType>([
  "INFO",
  "ALERT",
  "WARNING",
  "PROMO",
  "SYSTEM",
]);

const { host, port } = config;

const fastify = Fastify({
  logger: true,
});

// Runtime handles for graceful shutdown
let isWorkerRunning = false;
let workerStreamClient: Redis | null = null;
let workerLoopPromise: Promise<void> | null = null;
let payoutTimer: NodeJS.Timeout | null = null;

// ============================================================================
// HELPERS
// ============================================================================
function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function toSafeJson(value: unknown): Json {
  const serialized = JSON.stringify(value ?? {}, (_k, v: unknown) =>
    typeof v === "bigint" ? v.toString() : v,
  );
  return (serialized ? JSON.parse(serialized) : {}) as Json;
}

function normalizeNotificationType(raw: unknown): NotificationType {
  const upper = typeof raw === "string" ? raw.toUpperCase() : "SYSTEM";
  if (VALID_NOTIFICATION_TYPES.has(upper as NotificationType)) {
    return upper as NotificationType;
  }
  return "INFO";
}

function parseStreamFields(fields: string[]): Record<string, string> {
  const result: Record<string, string> = {};
  for (let i = 0; i < fields.length - 1; i += 2) {
    result[fields[i]] = fields[i + 1];
  }
  return result;
}

async function moveToDlq(
  client: Redis,
  messageId: string,
  fields: Record<string, string>,
  errorReason: string,
): Promise<void> {
  await client.xadd(
    DLQ_STREAM_KEY,
    "MAXLEN",
    "~",
    "5000",
    "*",
    "original_id",
    messageId,
    "consumer_group",
    AUDIT_GROUP_NAME,
    "event_type",
    fields.event_type ?? "UNKNOWN",
    "payload",
    fields.payload ?? "",
    "error",
    errorReason,
    "failed_at",
    new Date().toISOString(),
  );
  await client.xack(STREAM_KEY, AUDIT_GROUP_NAME, messageId);
}

// ============================================================================
// BACKGROUND AUDIT & NOTIFICATION STREAM WORKER
// ============================================================================
async function startBackgroundWorker(): Promise<void> {
  if (isWorkerRunning) return;

  // Dedicated Redis connection so XREADGROUP BLOCK never blocks API/Socket calls
  workerStreamClient = redis.duplicate({
    maxRetriesPerRequest: null,
    enableReadyCheck: true,
  });

  try {
    await workerStreamClient.xgroup(
      "CREATE",
      STREAM_KEY,
      AUDIT_GROUP_NAME,
      "0",
      "MKSTREAM",
    );
    fastify.log.info(
      `Created Consumer Group '${AUDIT_GROUP_NAME}' on stream '${STREAM_KEY}'`,
    );
  } catch (err: unknown) {
    const msg = getErrorMessage(err);
    if (!msg.includes("BUSYGROUP")) {
      fastify.log.error(`Redis group creation error: ${msg}`);
    }
  }

  isWorkerRunning = true;
  fastify.log.info(
    `Background stream consumer started (${AUDIT_GROUP_NAME} / ${AUDIT_CONSUMER_NAME})`,
  );

  workerLoopPromise = (async () => {
    while (isWorkerRunning && workerStreamClient) {
      try {
        const results = (await workerStreamClient.xreadgroup(
          "GROUP",
          AUDIT_GROUP_NAME,
          AUDIT_CONSUMER_NAME,
          "COUNT",
          10,
          "BLOCK",
          5000,
          "STREAMS",
          STREAM_KEY,
          ">",
        )) as RedisStreamResult;

        if (!results) continue;

        for (const [, messages] of results) {
          for (const [messageId, rawFields] of messages) {
            if (!isWorkerRunning) break;

            const fields = parseStreamFields(rawFields);
            const eventType = fields.event_type ?? "UNKNOWN";

            let payload: Record<string, unknown>;
            try {
              const parsed: unknown = JSON.parse(fields.payload ?? "{}");
              payload =
                typeof parsed === "object" && parsed !== null
                  ? (parsed as Record<string, unknown>)
                  : { raw: parsed };
            } catch (parseErr: unknown) {
              fastify.log.error(
                `Malformed JSON in message ${messageId}, moving to DLQ`,
              );
              await moveToDlq(
                workerStreamClient,
                messageId,
                fields,
                `JSON parse error: ${getErrorMessage(parseErr)}`,
              );
              continue;
            }

            try {
              // 1. Centralized Audit Logging (skip transient push dispatches)
              if (eventType !== "DISPATCH_NOTIFICATION") {
                await db
                  .insertInto("audit_logs")
                  .values({
                    event_type: eventType,
                    payload: toSafeJson(payload),
                  })
                  .execute();
              }

              // 2. Asynchronous Push Notification Dispatch
              if (eventType === "DISPATCH_NOTIFICATION") {
                const title =
                  typeof payload.title === "string"
                    ? payload.title
                    : "Уведомление";
                const body =
                  typeof payload.body === "string" ? payload.body : "";
                const type = normalizeNotificationType(payload.type);
                const data =
                  typeof payload.data === "object" && payload.data !== null
                    ? (payload.data as Record<string, unknown>)
                    : {};

                if (typeof payload.userId === "string" && payload.userId) {
                  await notifyUser({
                    userId: payload.userId,
                    title,
                    body,
                    type,
                    data,
                    saveToDb: false,
                  });
                } else if (payload.topic === "admin_alerts") {
                  await notifyAdmins({
                    title,
                    body,
                    type,
                    data,
                    saveToDb: false,
                  });
                }
              }

              // 3. Acknowledge message after successful processing
              await workerStreamClient.xack(
                STREAM_KEY,
                AUDIT_GROUP_NAME,
                messageId,
              );
            } catch (processingError: unknown) {
              fastify.log.error(
                `Failed to process message ${messageId} (${eventType}): ${getErrorMessage(processingError)}`,
              );
            }
          }
        }
      } catch (err: unknown) {
        if (!isWorkerRunning) break;
        fastify.log.error(
          `❌ Error reading from stream: ${getErrorMessage(err)}`,
        );
        await new Promise((resolve) => setTimeout(resolve, 3000));
      }
    }
  })();
}

async function stopBackgroundWorker(): Promise<void> {
  isWorkerRunning = false;
  if (workerLoopPromise) {
    await workerLoopPromise.catch(() => {});
    workerLoopPromise = null;
  }
  if (workerStreamClient) {
    await workerStreamClient.quit().catch(() => {
      workerStreamClient?.disconnect();
    });
    workerStreamClient = null;
  }
}

function stopPayoutScheduler(): void {
  if (payoutTimer) {
    clearInterval(payoutTimer);
    payoutTimer = null;
  }
}

// ============================================================================
// SERVER BUILDER & BOOTSTRAPPER
// ============================================================================
async function buildServer() {
  // 1. Allow empty bodies when Content-Type is `application/json` (e.g. Dio POST/PATCH)
  fastify.addContentTypeParser(
    "application/json",
    { parseAs: "string" },
    (_req, body, done) => {
      const raw = typeof body === "string" ? body.trim() : "";
      if (!raw) {
        return done(null, {});
      }
      try {
        done(null, JSON.parse(raw));
      } catch (err: unknown) {
        const parseErr = (
          err instanceof Error ? err : new Error("Invalid JSON")
        ) as Error & { statusCode?: number };
        parseErr.statusCode = 400;
        done(parseErr, undefined);
      }
    },
  );

  // 2. Register CORS (use `true` instead of `*` when credentials: true)
  const corsOrigin = process.env.CORS_ORIGINS
    ? process.env.CORS_ORIGINS.split(",").map((s) => s.trim())
    : true;

  await fastify.register(cors, {
    origin: corsOrigin,
    methods: ["GET", "POST", "PUT", "DELETE", "PATCH", "OPTIONS"],
    credentials: true,
  });

  // 3. Initialize Infrastructure Connections
  await connectRedis();
  await initializeMinio();

  // 4. Initialize Socket.io (attaches to Fastify's raw HTTP server)
  initializeSocket(fastify);

  // 5. Register REST Routes
  await fastify.register(authRoutes, { prefix: "/api/auth" });
  await fastify.register(jobRoutes, { prefix: "/api/jobs" });
  await fastify.register(paymentRoutes, { prefix: "/api/payments" });
  await fastify.register(fcmRoutes, { prefix: "/api/fcm" });
  await fastify.register(customerRoutes, { prefix: "/api/customers" });
  await fastify.register(workerRoutes, { prefix: "/api/workers" });
  await fastify.register(categoryRoutes, { prefix: "/api/categories" });
  await fastify.register(notificationRoutes, { prefix: "/api/notifications" });
  await fastify.register(chatRoutes, { prefix: "/api/chats" });
  await fastify.register(userRoutes, { prefix: "/api/users" });
  await fastify.register(adminRoutes, { prefix: "/api/admin" });
  await fastify.register(financeRoutes, { prefix: "/api/finance" });
  await fastify.register(cashWalletRoutes, { prefix: "/api" });
  await fastify.register(adminFCMBroadcastRoutes, { prefix: "/api" });

  // 6. Health Check Route (verifies PostgreSQL & Redis)
  fastify.get("/api/health", async (_request, reply) => {
    try {
      await Promise.all([sql`SELECT 1`.execute(db), redis.ping()]);
      return reply.status(200).send({
        status: "OK",
        services: { postgres: "UP", redis: "UP" },
        timestamp: new Date().toISOString(),
      });
    } catch (err: unknown) {
      fastify.log.error(err, "Health check failed");
      return reply.status(503).send({
        status: "DEGRADED",
        error: getErrorMessage(err),
        timestamp: new Date().toISOString(),
      });
    }
  });

  return fastify;
}

// ============================================================================
// MAIN STARTUP & GRACEFUL SHUTDOWN
// ============================================================================
let isShuttingDown = false;

async function shutdown(signal: string): Promise<void> {
  if (isShuttingDown) return;
  isShuttingDown = true;

  fastify.log.info(`Received ${signal}, shutting down gracefully...`);

  const forceExitTimer = setTimeout(() => {
    fastify.log.error("Forced shutdown after timeout");
    process.exit(1);
  }, SHUTDOWN_TIMEOUT_MS);
  forceExitTimer.unref();

  stopPayoutScheduler();
  commissionReminderSweeper.stop();

  await Promise.allSettled([
    stopBackgroundWorker(),
    fcmStreamConsumer.stop(),
    commissionNotificationConsumer.stop(),
    fastify.close(),
  ]);

  await Promise.allSettled([
    db.destroy(),
    redis.quit().catch(() => redis.disconnect()),
  ]);

  clearTimeout(forceExitTimer);
  process.exit(0);
}

const start = async () => {
  try {
    const app = await buildServer();
    const listenPort = Number(port) || 8800;
    const listenHost = host || "0.0.0.0";

    await app.listen({ port: listenPort, host: listenHost });

    // Start background workers after HTTP server is bound
    await Promise.all([
      startBackgroundWorker(),
      fcmStreamConsumer.start(),
      commissionNotificationConsumer.start(),
    ]);
    commissionReminderSweeper.start();

    app.log.info(
      `Server successfully started on http://${listenHost}:${listenPort}`,
    );
  } catch (err: unknown) {
    fastify.log.error(err, "Failed to start server");
    process.exit(1);
  }
};

process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));

process.on("unhandledRejection", (err: unknown) => {
  fastify.log.error(err, "🔥 Unhandled Rejection");
});

process.on("uncaughtException", (err: Error) => {
  fastify.log.fatal(err, "🔥 Uncaught Exception");
  void shutdown("uncaughtException");
});

void start();
