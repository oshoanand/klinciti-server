// import { Redis, RedisOptions } from "ioredis";
// import dotenv from "dotenv";

// dotenv.config();

// const DEFAULT_TTL = 3600 * 24 * 2; // 2 days

// const redisOptions: RedisOptions = {
//   host: process.env.REDIS_HOST || "127.0.0.1",
//   port: Number(process.env.REDIS_PORT) || 6379,
//   password: process.env.REDIS_PASSWORD || undefined,
//   maxRetriesPerRequest: 3,
//   retryStrategy(times) {
//     if (times > 5) {
//       console.warn("⚠️ Redis is unreachable. Switching to fallback mode.");
//       return null; // Stop retrying
//     }
//     return Math.min(times * 100, 3000);
//   },
// };

// // 1. Redis Clients
// // Renamed to pubsub and subscriber to match server.ts and jobs.ts imports
// export const redis = new Redis(redisOptions);
// export const pubsub = new Redis(redisOptions);
// export const subscriber = pubsub.duplicate();

// // 2. Constants
// export const CHANNELS = {
//   EVENTS: "app_events_stream",
//   SYSTEM_EVENTS: "system_events", // Used by background consumer
//   NEW_JOBS: "new_jobs", // Used for broadcasting to workers
//   FORCE_DISCONNECT: "force_disconnect",
// };
// export const KEYS = { ONLINE_USERS: "online_users" };

// // 3. Error Handling
// redis.on("error", (err) => console.error("Redis Main Error:", err.message));
// pubsub.on("error", (err) => console.error("Redis Pub Error:", err.message));
// subscriber.on("error", (err) => console.error("Redis Sub Error:", err.message));

// // 4. Bootstrapper
// // ENSURE <void> is included here
// export const connectRedis = async (): Promise<void> => {
//   try {
//     if (redis.status === "ready" || redis.status === "connecting") {
//       const status = await redis.ping();
//       console.log(
//         `✅ Main Redis Connection: ${status === "PONG" ? "Healthy" : "Unstable"}`,
//       );
//     }

//     // ENSURE <void> is included here
//     const waitForClient = (client: Redis): Promise<void> => {
//       if (client.status === "ready") return Promise.resolve();

//       // ENSURE <void> is included here
//       return new Promise<void>((resolve) => {
//         const timer = setTimeout(resolve, 3000);
//         client.once("ready", () => {
//           clearTimeout(timer);
//           resolve();
//         });
//       });
//     };

//     await Promise.all([waitForClient(pubsub), waitForClient(subscriber)]);
//     console.log("✅ Redis Bootstrapper completed.");
//   } catch (err: any) {
//     console.error("❌ Redis Connection Failed:", err.message);
//   }
// };

// // 5. Caching Utilities
// // ENSURE <T> is included on the next 5 lines
// export const fetchCached = async <T>(
//   resource: string,
//   id: string | number | null,
//   dbQuery: () => Promise<T>,
//   ttl = DEFAULT_TTL,
// ): Promise<T> => {
//   const key = id ? `${resource}:${id}` : resource;

//   try {
//     if (redis.status === "ready") {
//       const cachedData = await redis.get(key);
//       if (cachedData) return JSON.parse(cachedData);
//     }
//   } catch (error: any) {
//     console.warn(
//       `⚠️ Redis Read Error on ${key}. Bypassing cache:`,
//       error.message,
//     );
//   }

//   const data = await dbQuery();

//   try {
//     if (data && redis.status === "ready") {
//       await redis.set(key, JSON.stringify(data), "EX", ttl);
//     }
//   } catch (error: any) {
//     console.warn(`⚠️ Redis Write Error on ${key}:`, error.message);
//   }

//   return data;
// };

// /**
//  * Helper to explicitly invalidate specific cache keys
//  */
// export const invalidateKeys = async (keys: string | string[]) => {
//   if (!keys || keys.length === 0 || redis.status !== "ready") return;

//   const keysToDelete = Array.isArray(keys) ? keys : [keys];

//   try {
//     await redis.del(...keysToDelete);
//     console.log(`🗑️ Invalidated Cache Keys: ${keysToDelete.join(", ")}`);
//   } catch (err) {
//     console.error("Failed to invalidate keys:", err);
//   }
// };

// /**
//  * Invalidate by Pattern (Useful for Search queries, Pagination, e.g., 'search:performers:*')
//  * Aliased as invalidateCachePattern for cross-compatibility with other files.
//  */
// export const invalidatePattern = async (pattern: string) => {
//   // 🚨 CRITICAL: Prevent hanging if Redis is offline
//   if (redis.status !== "ready") return;

//   try {
//     let cursor = "0";
//     do {
//       const [newCursor, keys] = await redis.scan(
//         cursor,
//         "MATCH",
//         pattern,
//         "COUNT",
//         100,
//       );

//       cursor = newCursor;

//       if (keys.length > 0) {
//         await redis.del(...keys);
//         console.log(
//           `🗑️ Invalidated Pattern (${pattern}): ${keys.length} keys removed.`,
//         );
//       }
//     } while (cursor !== "0");
//   } catch (err) {
//     console.error(`❌ Failed to invalidate pattern "${pattern}":`, err);
//   }
// };

// export const invalidateCachePattern = invalidatePattern;

import { Redis, RedisOptions } from "ioredis";
import dotenv from "dotenv";

dotenv.config();

const DEFAULT_TTL = 3600 * 24 * 2; // 2 days

const redisOptions: RedisOptions = {
  host: process.env.REDIS_HOST || "127.0.0.1",
  port: Number(process.env.REDIS_PORT) || 6379,
  password: process.env.REDIS_PASSWORD || undefined,
  maxRetriesPerRequest: 3,
  retryStrategy(times) {
    if (times > 5) {
      console.warn("⚠️ Redis is unreachable. Switching to fallback mode.");
      return null; // Stop retrying
    }
    return Math.min(times * 100, 3000);
  },
};

// 1. Redis Clients
// Renamed to pubsub and subscriber to match server.ts and jobs.ts imports
export const redis = new Redis(redisOptions);
export const pubsub = new Redis(redisOptions);
export const subscriber = pubsub.duplicate();

// 2. Constants
export const CHANNELS = {
  EVENTS: "app_events_stream",
  SYSTEM_EVENTS: "system_events", // Used by background consumer
  NEW_JOBS: "new_jobs", // Used for broadcasting to workers
  FORCE_DISCONNECT: "force_disconnect",
};
export const KEYS = { ONLINE_USERS: "online_users" };

// 3. Error Handling
redis.on("error", (err) => console.error("Redis Main Error:", err.message));
pubsub.on("error", (err) => console.error("Redis Pub Error:", err.message));
subscriber.on("error", (err) => console.error("Redis Sub Error:", err.message));

// 4. Bootstrapper
// ENSURE <void> is included here
export const connectRedis = async (): Promise<void> => {
  try {
    if (redis.status === "ready" || redis.status === "connecting") {
      const status = await redis.ping();
      console.log(
        `✅ Main Redis Connection: ${status === "PONG" ? "Healthy" : "Unstable"}`,
      );
    }

    // ENSURE <void> is included here
    const waitForClient = (client: Redis): Promise<void> => {
      if (client.status === "ready") return Promise.resolve();

      // ENSURE <void> is included here
      return new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 3000);
        client.once("ready", () => {
          clearTimeout(timer);
          resolve();
        });
      });
    };

    await Promise.all([waitForClient(pubsub), waitForClient(subscriber)]);
    console.log("✅ Redis Bootstrapper completed.");
  } catch (err: any) {
    console.error("❌ Redis Connection Failed:", err.message);
  }
};

// 5. Caching Utilities
// ENSURE <T> is included on the next 5 lines
export const fetchCached = async <T>(
  resource: string,
  id: string | number | null,
  dbQuery: () => Promise<T>,
  ttl = DEFAULT_TTL,
): Promise<T> => {
  const key = id ? `${resource}:${id}` : resource;

  try {
    if (redis.status === "ready") {
      const cachedData = await redis.get(key);
      if (cachedData) return JSON.parse(cachedData);
    }
  } catch (error: any) {
    console.warn(
      `⚠️ Redis Read Error on ${key}. Bypassing cache:`,
      error.message,
    );
  }

  const data = await dbQuery();

  try {
    if (data && redis.status === "ready") {
      await redis.set(key, JSON.stringify(data), "EX", ttl);
    }
  } catch (error: any) {
    console.warn(`⚠️ Redis Write Error on ${key}:`, error.message);
  }

  return data;
};

/**
 * Helper to explicitly invalidate specific cache keys
 */
export const invalidateKeys = async (keys: string | string[]) => {
  if (!keys || keys.length === 0 || redis.status !== "ready") return;

  const keysToDelete = Array.isArray(keys) ? keys : [keys];

  try {
    await redis.del(...keysToDelete);
    console.log(`🗑️ Invalidated Cache Keys: ${keysToDelete.join(", ")}`);
  } catch (err) {
    console.error("Failed to invalidate keys:", err);
  }
};

/**
 * Invalidate by Pattern (Useful for Search queries, Pagination, e.g., 'search:performers:*')
 * Aliased as invalidateCachePattern for cross-compatibility with other files.
 */
export const invalidatePattern = async (pattern: string) => {
  // 🚨 CRITICAL: Prevent hanging if Redis is offline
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
        console.log(
          `🗑️ Invalidated Pattern (${pattern}): ${keys.length} keys removed.`,
        );
      }
    } while (cursor !== "0");
  } catch (err) {
    console.error(`❌ Failed to invalidate pattern "${pattern}":`, err);
  }
};

export const invalidateCachePattern = invalidatePattern;
