import { ApiErrorSchema } from "@rag/shared";
import type { ErrorRequestHandler, RequestHandler, Response } from "express";
import multer from "multer";
import { ZodError } from "zod";

/**
 * Validates an error payload against `ApiErrorSchema` and sends the JSON response.
 */
export function sendApiError(
  res: Response,
  status: number,
  error: string,
  details?: unknown
): Response {
  const payload = ApiErrorSchema.parse({
    error,
    ...(details !== undefined ? { details } : {}),
  });
  return res.status(status).json(payload);
}

/**
 * Fallback 404 handler for unmatched API routes.
 */
export const notFoundHandler: RequestHandler = (req, res) => {
  sendApiError(res, 404, `Route not found: ${req.method} ${req.originalUrl}`);
};

/**
 * Centralized Express error handler normalizing Zod, Multer, malformed JSON,
 * and unexpected server errors into `ApiErrorSchema` responses.
 */
export const errorHandler: ErrorRequestHandler = (err, _req, res, next) => {
  if (res.headersSent) {
    next(err);
    return;
  }

  if (err instanceof ZodError) {
    sendApiError(res, 400, "Validation failed", err.flatten());
    return;
  }

  if (err instanceof multer.MulterError) {
    const status = err.code === "LIMIT_FILE_SIZE" ? 413 : 400;
    sendApiError(res, status, err.message, {
      code: err.code,
      ...(err.field ? { field: err.field } : {}),
    });
    return;
  }

  if (
    err instanceof SyntaxError &&
    "status" in err &&
    (err as SyntaxError & { status?: unknown }).status === 400
  ) {
    sendApiError(res, 400, "Malformed JSON request body");
    return;
  }

  const upstreamStatus =
    typeof err === "object" && err !== null
      ? ((err as { status?: unknown; statusCode?: unknown }).status ??
          (err as { statusCode?: unknown }).statusCode)
      : undefined;
  const isRateLimit =
    upstreamStatus === 429 || (err instanceof Error && err.name === "RateLimitError");

  if (isRateLimit) {
    console.warn("Upstream Gemini rate limit:", err instanceof Error ? err.message : err);
    sendApiError(
      res,
      429,
      "Gemini API rate limit exceeded. Please wait or switch API keys and try again."
    );
    return;
  }

  if (upstreamStatus === 503) {
    console.warn("Upstream Gemini overload (503):", err instanceof Error ? err.message : err);
    sendApiError(res, 503, "Gemini API is temporarily overloaded. Please retry shortly.");
    return;
  }

  console.error("Unhandled API error:", err);
  sendApiError(res, 500, "Internal server error");
};
