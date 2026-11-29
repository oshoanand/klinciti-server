import { Redis, RedisOptions } from "ioredis";
import dotenv from "dotenv";

dotenv.config();

const DEFAULT_TTL = 3600 * 24 * 2; // 2 days

const baseRetryStrategy = (times: number): number => {
  // Exponential backoff capped at 10s; never permanently give up in production
  const delay = Math.min(times * 200, 10_000);
  if (times === 1 || times % 10 === 0) {
    console.warn(`⚠️ Redis reconnect attempt #${times} (next in ${delay}ms)`);
  }
  return delay;
};

const redisOptions: RedisOptions = {
  host: process.env.REDIS_HOST || "127.0.0.1",
  port: Number(process.env.REDIS_PORT) || 6379,
  password: process.env.REDIS_PASSWORD || undefined,
  maxRetriesPerRequest: 3,
  enableReadyCheck: true,
  retryStrategy: baseRetryStrategy,
};

// Pub/Sub & Socket.io adapter clients should not fail queued commands on transient drops
const pubSubOptions: RedisOptions = {
  ...redisOptions,
  maxRetriesPerRequest: null,
};

// 1. Redis Clients
export const redis = new Redis(redisOptions);
export const pubsub = new Redis(pubSubOptions);
export const subscriber = new Redis(pubSubOptions);

// 2. Constants
export const CHANNELS = {
  EVENTS: "app_events_stream",
  SYSTEM_EVENTS: "system_events", // Used by background consumer
  NEW_JOBS: "new_jobs", // Used for broadcasting to workers
  FORCE_DISCONNECT: "force_disconnect",
} as const;

export const KEYS = { ONLINE_USERS: "online_users" } as const;

// 3. Error Handling
redis.on("error", (err) => console.error("Redis Main Error:", err.message));
pubsub.on("error", (err) => console.error("Redis Pub Error:", err.message));
subscriber.on("error", (err) => console.error("Redis Sub Error:", err.message));

// 4. Bootstrapper & Shutdown
const waitForClient = (client: Redis, timeoutMs = 3000): Promise<void> => {
  if (client.status === "ready") return Promise.resolve();

  return new Promise<void>((resolve) => {
    const onReady = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      client.off("ready", onReady);
      resolve();
    }, timeoutMs);

    client.once("ready", onReady);
  });
};

export const connectRedis = async (): Promise<void> => {
  try {
    await waitForClient(redis);
    if (redis.status === "ready") {
      const status = await redis.ping();
      console.log(
        `✅ Main Redis Connection: ${status === "PONG" ? "Healthy" : "Unstable"}`,
      );
    }

    await Promise.all([waitForClient(pubsub), waitForClient(subscriber)]);
    console.log("✅ Redis Bootstrapper completed.");
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error("❌ Redis Connection Failed:", msg);
  }
};

export const disconnectRedis = async (): Promise<void> => {
  await Promise.allSettled([
    redis.quit().catch(() => redis.disconnect()),
    pubsub.quit().catch(() => pubsub.disconnect()),
    subscriber.quit().catch(() => subscriber.disconnect()),
  ]);
};

// 5. Caching Utilities
export const fetchCached = async <T>(
  resource: string,
  id: string | number | null,
  dbQuery: () => Promise<T>,
  ttl = DEFAULT_TTL,
): Promise<T> => {
  const key = id !== null && id !== "" ? `${resource}:${id}` : resource;

  try {
    if (redis.status === "ready") {
      const cachedData = await redis.get(key);
      if (cachedData !== null) return JSON.parse(cachedData) as T;
    }
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error);
    console.warn(`⚠️ Redis Read Error on ${key}. Bypassing cache:`, msg);
  }

  const data = await dbQuery();

  try {
    if (data !== undefined && data !== null && redis.status === "ready") {
      await redis.set(key, JSON.stringify(data), "EX", ttl);
    }
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error);
    console.warn(`⚠️ Redis Write Error on ${key}:`, msg);
  }

  return data;
};

export const invalidateKeys = async (
  keys: string | string[],
): Promise<void> => {
  if (!keys || keys.length === 0 || redis.status !== "ready") return;

  const keysToDelete = Array.isArray(keys) ? keys : [keys];
  if (keysToDelete.length === 0) return;

  try {
    await redis.del(...keysToDelete);
  } catch (err: unknown) {
    console.error("Failed to invalidate keys:", err);
  }
};

export const invalidatePattern = async (pattern: string): Promise<void> => {
  if (redis.status !== "ready") return;

  try {
    let cursor = "0";
    do {
      const [newCursor, keys] = await redis.scan(
        cursor,
        "MATCH",
        pattern,
        "COUNT",
        100,
      );
      cursor = newCursor;

      if (keys.length > 0) {
        await redis.del(...keys);
      }
    } while (cursor !== "0");
  } catch (err: unknown) {
    console.error(`❌ Failed to invalidate pattern "${pattern}":`, err);
  }
};

export const invalidateCachePattern = invalidatePattern;
