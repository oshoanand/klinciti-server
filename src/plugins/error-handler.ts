import type {
  FastifyError,
  FastifyInstance,
  FastifyReply,
  FastifyRequest,
} from "fastify";
import { ZodError } from "zod";
import { HttpError } from "../utils/helper.js";

interface PgDatabaseError {
  code?: string;
  constraint?: string;
  detail?: string;
}

function isPgError(error: unknown): error is PgDatabaseError {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof (error as { code?: unknown }).code === "string"
  );
}

export function registerGlobalErrorHandler(fastify: FastifyInstance): void {
  fastify.setNotFoundHandler((req: FastifyRequest, reply: FastifyReply) => {
    if (reply.sent) {
      return;
    }

    req.log.warn({ method: req.method, url: req.url }, "Route not found");

    return reply.status(404).send({
      error: "Запрошенный ресурс не найден",
      code: "NOT_FOUND",
      method: req.method,
      path: req.url,
    });
  });

  fastify.setErrorHandler(
    (error: unknown, req: FastifyRequest, reply: FastifyReply) => {
      if (reply.sent) {
        return;
      }

      // 1. Custom domain HttpError
      if (error instanceof HttpError) {
        if (error.statusCode >= 500) {
          req.log.error(error, "HttpError 5xx");
        }
        return reply.status(error.statusCode).send({
          error: error.message,
          ...(error.code ? { code: error.code } : {}),
          ...(error.details !== undefined ? { details: error.details } : {}),
        });
      }

      // 2. Zod validation errors
      if (error instanceof ZodError) {
        const firstIssue = error.issues[0];
        return reply.status(400).send({
          error: firstIssue?.message || "Ошибка валидации данных",
          code: "VALIDATION_ERROR",
          details: error.issues,
        });
      }

      // 3. PostgreSQL errors (pg / Kysely)
      if (isPgError(error)) {
        switch (error.code) {
          case "23505": // unique_violation
            return reply.status(409).send({
              error: "Запись с такими данными уже существует",
              code: "CONFLICT",
            });

          case "23503": // foreign_key_violation
            return reply.status(400).send({
              error: "Указана несуществующая связанная запись",
              code: "INVALID_REFERENCE",
            });

          case "22P02": // invalid_text_representation (e.g. bad UUID)
            return reply.status(400).send({
              error: "Некорректный формат идентификатора или параметра",
              code: "INVALID_INPUT",
            });

          case "23502": // not_null_violation
          case "23514": // check_violation
            return reply.status(400).send({
              error: "Переданы некорректные данные",
              code: "CONSTRAINT_VIOLATION",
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
        return reply.status(fastifyErr.statusCode).send({
          error: fastifyErr.message || "Некорректный запрос",
          ...(fastifyErr.code ? { code: fastifyErr.code } : {}),
        });
      }

      // 5. Unexpected 500 errors (log full stack, hide internals from client)
      req.log.error(error, "Unhandled Route Error");
      return reply.status(500).send({
        error: "Внутренняя ошибка сервера",
        code: "INTERNAL_SERVER_ERROR",
      });
    },
  );
}
