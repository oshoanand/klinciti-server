import cors from "@fastify/cors";
import Fastify from "fastify";
import { sql } from "kysely";

import { config } from "./config/env.js";
import { db } from "./db/index.js";
import { initializeMinio } from "./libs/minio.js";
import { connectRedis, redis } from "./libs/redis.js";
import { getIO, initializeSocket } from "./libs/socket.js";
import { auditStreamConsumer } from "./workers/audit-stream-consumer.js";
import { commissionNotificationConsumer } from "./workers/commission-notification-consumer.js";
import { commissionReminderSweeper } from "./workers/commission-reminder-job.js";
import { fcmStreamConsumer } from "./workers/fcm-stream-consumer.js";
import { registerClientDeviceHook } from "./utils/client-device.js";
import { registerGlobalErrorHandler } from "./plugins/error-handler.js";

// Routes
import adminFCMBroadcastRoutes from "./routes/admin-broadcast.js";
import adminRoutes from "./routes/admin.js";
import authRoutes from "./routes/auth.js";
import cashWalletRoutes from "./routes/cash-wallet.js";
import categoryRoutes from "./routes/categories.js";
import chatRoutes from "./routes/chat.js";
import customerRoutes from "./routes/customer.js";
import fcmRoutes from "./routes/fcm.js";
import financeRoutes from "./routes/finance.js";
import jobRoutes from "./routes/jobs.js";
import notificationRoutes from "./routes/notifications.js";
import paymentRoutes from "./routes/payment.js";
import userRoutes from "./routes/user.js";
import workerRoutes from "./routes/worker.js";
import reviewRoutes from "./routes/reviews.js";
import workerDebtPayment from "./routes/worker-debt-payments.js";
import workerDebtPaymentRoutes from "./routes/worker-debt-payments.js";

const SHUTDOWN_TIMEOUT_MS = 10_000;
const { host, port } = config;

const fastify = Fastify({
  logger: true,
  trustProxy: true, // Preserves real client IP behind Nginx reverse proxy
});

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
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

  // 2. Register CORS (`true` reflects request Origin safely when credentials: true)
  // const corsOrigin = process.env.CORS_ORIGINS
  //   ? process.env.CORS_ORIGINS.split(",").map((s) => s.trim())
  //   : true;

  // await fastify.register(cors, {
  //   origin: corsOrigin,
  //   methods: ["GET", "POST", "PUT", "DELETE", "PATCH", "OPTIONS"],
  //   credentials: true,
  // });

  // 2. Register CORS (`true` reflects request Origin safely when credentials: true)
  const corsOrigin = process.env.CORS_ORIGINS
    ? process.env.CORS_ORIGINS.split(",").map((s) => s.trim())
    : true;

  await fastify.register(cors, {
    origin: corsOrigin,
    methods: ["GET", "POST", "PUT", "DELETE", "PATCH", "OPTIONS"],
    allowedHeaders: [
      "Accept",
      "Origin",
      "Content-Type",
      "Authorization",
      "X-Requested-With",
      "X-App-Context",
      "X-App-Platform",
      "X-Device-OS",
      "X-Device-Model",
      "X-App-Version",
    ],
    credentials: true,
  });

  // 2b. Extract & sanitize mobile OS / model / app version headers on every request
  registerClientDeviceHook(fastify);

  // 3. Initialize Infrastructure Connections
  await connectRedis();
  await initializeMinio();

  // 4. Initialize Socket.io (attaches to Fastify's raw HTTP server)
  initializeSocket(fastify);

  registerGlobalErrorHandler(fastify);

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
  await fastify.register(workerDebtPaymentRoutes, { prefix: "/api" });
  await fastify.register(reviewRoutes, { prefix: "/api/reviews" });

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

async function closeSocketServer(): Promise<void> {
  try {
    const ioServer = getIO();
    await new Promise<void>((resolve) => {
      ioServer.close(() => resolve());
    });
  } catch {
    // Socket.io not initialized yet
  }
}

async function shutdown(signal: string): Promise<void> {
  if (isShuttingDown) return;
  isShuttingDown = true;

  fastify.log.info(`Received ${signal}, shutting down gracefully...`);

  const forceExitTimer = setTimeout(() => {
    fastify.log.error("Forced shutdown after timeout");
    process.exit(1);
  }, SHUTDOWN_TIMEOUT_MS);
  forceExitTimer.unref();

  commissionReminderSweeper.stop();

  // 1. Stop stream consumers and close WebSocket clients before HTTP server close
  await Promise.allSettled([
    auditStreamConsumer.stop(),
    fcmStreamConsumer.stop(),
    commissionNotificationConsumer.stop(),
    closeSocketServer(),
  ]);

  // 2. Drain HTTP server
  await fastify.close().catch(() => {});

  // 3. Close database pool & Redis connection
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

    // Start all self-healing Redis Stream workers after HTTP server is bound
    await Promise.all([
      auditStreamConsumer.start(app.log),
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
