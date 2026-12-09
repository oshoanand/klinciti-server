import type {
  FastifyError,
  FastifyInstance,
  FastifyReply,
  FastifyRequest,
} from "fastify";
import { ZodError } from "zod";
import { HttpError } from "../utils/http-error.js";

interface PgDatabaseError {
  code?: string;
  constraint?: string;
  detail?: string;
}

interface AxiosLikeError extends Error {
  isAxiosError?: boolean;
  code?: string;
  config?: {
    method?: string;
    url?: string;
  };
  response?: {
    status?: number;
  };
}

type RequestWithAuth = FastifyRequest & {
  userId?: string | number;
  activeRole?: string;
  userRole?: string;
};

function isPgError(error: unknown): error is PgDatabaseError {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof (error as { code?: unknown }).code === "string"
  );
}

function isAxiosLikeError(error: unknown): error is AxiosLikeError {
  return (
    error instanceof Error &&
    "isAxiosError" in error &&
    (error as AxiosLikeError).isAxiosError === true
  );
}

function getSafePath(url: string): string {
  const queryIndex = url.indexOf("?");
  return queryIndex === -1 ? url : url.slice(0, queryIndex);
}

function buildLogContext(req: FastifyRequest) {
  const authReq = req as RequestWithAuth;
  return {
    requestId: req.id,
    method: req.method,
    path: getSafePath(req.url),
    route: req.routeOptions?.url ?? null,
    userId: authReq.userId != null ? String(authReq.userId) : null,
    role: authReq.activeRole ?? authReq.userRole ?? null,
  };
}

/**
 * Prevents leaking upstream Authorization headers or raw payment payloads
 * when an AxiosError bubbles up to the global handler.
 */
function sanitizeErrorForLog(error: unknown): unknown {
  if (isAxiosLikeError(error)) {
    return {
      name: error.name,
      message: error.message,
      code: error.code ?? null,
      upstreamMethod: error.config?.method?.toUpperCase() ?? null,
      upstreamUrl: error.config?.url ? getSafePath(error.config.url) : null,
      upstreamStatus: error.response?.status ?? null,
      stack: error.stack,
    };
  }
  return error;
}

export function registerGlobalErrorHandler(fastify: FastifyInstance): void {
  // Attach correlation header to every response (success, 404, and errors)
  fastify.addHook("onSend", async (req, reply, payload) => {
    if (!reply.hasHeader("x-request-id")) {
      reply.header("x-request-id", req.id);
    }
    return payload;
  });

  fastify.setNotFoundHandler((req: FastifyRequest, reply: FastifyReply) => {
    if (reply.sent) {
      return;
    }

    const safePath = getSafePath(req.url);
    req.log.warn(buildLogContext(req), "Route not found");

    return reply.status(404).send({
      error: "Запрошенный ресурс не найден",
      code: "NOT_FOUND",
      method: req.method,
      path: safePath,
      requestId: req.id,
    });
  });

  fastify.setErrorHandler(
    (error: unknown, req: FastifyRequest, reply: FastifyReply) => {
      if (reply.sent) {
        return;
      }

      const context = buildLogContext(req);

      // 1. Custom domain HttpError
      if (error instanceof HttpError) {
        if (error.statusCode >= 500) {
          req.log.error(
            {
              ...context,
              statusCode: error.statusCode,
              err: sanitizeErrorForLog(error),
            },
            "HttpError 5xx",
          );
        } else {
          req.log.warn(
            {
              ...context,
              statusCode: error.statusCode,
              code: error.code ?? null,
            },
            error.message,
          );
        }

        return reply.status(error.statusCode).send({
          error: error.message,
          ...(error.code ? { code: error.code } : {}),
          ...(error.details !== undefined ? { details: error.details } : {}),
          requestId: req.id,
        });
      }

      // 2. Zod validation errors
      if (error instanceof ZodError) {
        const firstIssue = error.issues[0];
        req.log.warn(
          {
            ...context,
            statusCode: 400,
            issueCount: error.issues.length,
            firstField: firstIssue?.path.join(".") || null,
          },
          "Request validation failed",
        );

        return reply.status(400).send({
          error: firstIssue?.message || "Ошибка валидации данных",
          code: "VALIDATION_ERROR",
          details: error.issues.map((issue) => ({
            path: issue.path.join("."),
            message: issue.message,
            code: issue.code,
          })),
          requestId: req.id,
        });
      }

      // 3. PostgreSQL errors (pg / Kysely)
      if (isPgError(error)) {
        switch (error.code) {
          case "23505": // unique_violation
            req.log.warn(
              {
                ...context,
                pgCode: error.code,
                constraint: error.constraint ?? null,
              },
              "Database unique constraint violation",
            );
            return reply.status(409).send({
              error: "Запись с такими данными уже существует",
              code: "CONFLICT",
              requestId: req.id,
            });

          case "23503": // foreign_key_violation
            req.log.warn(
              {
                ...context,
                pgCode: error.code,
                constraint: error.constraint ?? null,
              },
              "Database foreign key violation",
            );
            return reply.status(400).send({
              error: "Указана несуществующая связанная запись",
              code: "INVALID_REFERENCE",
              requestId: req.id,
            });

          case "22P02": // invalid_text_representation (e.g. bad UUID)
            req.log.warn(
              { ...context, pgCode: error.code },
              "Invalid input syntax",
            );
            return reply.status(400).send({
              error: "Некорректный формат идентификатора или параметра",
              code: "INVALID_INPUT",
              requestId: req.id,
            });

          case "23502": // not_null_violation
          case "23514": // check_violation
            req.log.warn(
              {
                ...context,
                pgCode: error.code,
                constraint: error.constraint ?? null,
              },
              "Database constraint violation",
            );
            return reply.status(400).send({
              error: "Переданы некорректные данные",
              code: "CONSTRAINT_VIOLATION",
              requestId: req.id,
            });

          case "40001": // serialization_failure
          case "40P01": // deadlock_detected
            req.log.warn(
              { ...context, pgCode: error.code },
              "Database transaction conflict",
            );
            return reply.status(409).send({
              error: "Конфликт параллельной операции. Повторите запрос.",
              code: "RETRYABLE_CONFLICT",
              requestId: req.id,
            });
        }
      }

      // 4. Fastify built-in HTTP errors (malformed JSON, 413 payload too large, 429 rate limit)
      const fastifyErr = error as FastifyError;
      if (
        typeof fastifyErr?.statusCode === "number" &&
        fastifyErr.statusCode >= 400 &&
        fastifyErr.statusCode < 500
      ) {
        req.log.warn(
          {
            ...context,
            statusCode: fastifyErr.statusCode,
            code: fastifyErr.code ?? null,
          },
          fastifyErr.message || "Client error",
        );

        return reply.status(fastifyErr.statusCode).send({
          error: fastifyErr.message || "Некорректный запрос",
          ...(fastifyErr.code ? { code: fastifyErr.code } : {}),
          requestId: req.id,
        });
      }

      // 5. Unexpected 500 errors (structured log with sanitized error, generic message to client)
      req.log.error(
        {
          ...context,
          statusCode: 500,
          err: sanitizeErrorForLog(error),
        },
        "Unhandled route error",
      );

      return reply.status(500).send({
        error: "Внутренняя ошибка сервера",
        code: "INTERNAL_SERVER_ERROR",
        requestId: req.id,
      });
    },
  );
}
