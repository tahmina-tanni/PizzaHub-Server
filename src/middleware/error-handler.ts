import type { NextFunction, Request, Response } from "express";
import { ZodError } from "zod";
import { AppError } from "../lib/errors.js";

interface MongoLikeError {
  name?: string;
  code?: number;
  keyValue?: Record<string, unknown>;
}

export function notFoundHandler(req: Request, _res: Response, next: NextFunction): void {
  next(new AppError(404, "NOT_FOUND", `Route ${req.method} ${req.originalUrl} was not found.`));
}

export function errorHandler(
  error: unknown,
  _req: Request,
  res: Response,
  _next: NextFunction,
): void {
  if (error instanceof ZodError) {
    res.status(400).json({
      error: {
        code: "VALIDATION_ERROR",
        message: "The request payload is invalid.",
        details: error.issues.map((issue) => ({
          path: issue.path.join("."),
          message: issue.message,
        })),
      },
    });
    return;
  }

  if (error instanceof AppError) {
    res.status(error.status).json({
      error: {
        code: error.code,
        message: error.message,
        ...(error.details === undefined ? {} : { details: error.details }),
      },
    });
    return;
  }

  const bodyError = error as { type?: string };

  if (bodyError?.type === "entity.too.large") {
    res.status(413).json({
      error: {
        code: "IMAGE_TOO_LARGE",
        message: "The uploaded image is too large. Choose a file under 5 MB.",
      },
    });
    return;
  }

  const mongoError = error as MongoLikeError;

  if (mongoError?.name === "ValidationError") {
    res.status(400).json({
      error: { code: "VALIDATION_ERROR", message: "The request payload is invalid." },
    });
    return;
  }

  if (mongoError?.name === "CastError") {
    res.status(400).json({
      error: { code: "INVALID_ID", message: "The provided identifier is invalid." },
    });
    return;
  }

  if (mongoError?.code === 11000) {
    res.status(409).json({
      error: {
        code: "DUPLICATE_RECORD",
        message: "A record with the same unique fields already exists.",
        details: mongoError.keyValue,
      },
    });
    return;
  }

  console.error("[pizzahub] Unhandled error", error);
  res.status(500).json({
    error: { code: "INTERNAL_ERROR", message: "An unexpected error occurred." },
  });
}
