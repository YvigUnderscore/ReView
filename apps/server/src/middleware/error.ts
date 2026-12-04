// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import type { Request, Response, NextFunction } from 'express';
import { Prisma } from '../generated/prisma/client.js';
import { ZodError } from 'zod';
import { AppError } from '../lib/errors.js';
import { logger } from '../lib/logger.js';

/**
 * Global error handler. Standardizes JSON responses and never leaks a stack trace to the client.
 * Must be mounted last.
 *
 * The body always carries two fields: `error`, an **English** text intended for logs and
 * integrators, and `code`, a stable identifier that the client translates into the reader's
 * language (`error.<CODE>` in the front-end catalog). The two responses built here (a rejected Zod
 * schema, an unhandled error) therefore carry a code like the `AppError`s do, otherwise the two
 * most common faults would be the only ones left untranslated.
 */

/**
 * Prisma failures that describe a client mistake rather than a server fault, mapped once here so that
 * no route has to catch them: a uniqueness violation (P2002) is a conflict, a record missing at
 * `update`/`delete` time (P2025) is a not-found. Anything else stays an unhandled 500.
 *
 * The response carries the constrained fields (P2002 `meta.target`) only — never the model or the query,
 * which would expose the schema.
 */
export function prismaErrorResponse(
  err: unknown,
): { status: number; body: { error: string; code: string; fields?: string[] } } | null {
  if (!(err instanceof Prisma.PrismaClientKnownRequestError)) return null;
  if (err.code === 'P2002') {
    const target = err.meta?.target;
    const fields = Array.isArray(target)
      ? target.filter((f): f is string => typeof f === 'string')
      : typeof target === 'string'
        ? [target]
        : undefined;
    return {
      status: 409,
      body: { error: 'Resource already exists', code: 'CONFLICT', ...(fields?.length ? { fields } : {}) },
    };
  }
  if (err.code === 'P2025') {
    return { status: 404, body: { error: 'Resource not found', code: 'NOT_FOUND' } };
  }
  return null;
}

/** A request body over its route's limit, refused by Express (body-parser) or Fastify. */
function isPayloadTooLarge(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false;
  const { type, code } = err as { type?: unknown; code?: unknown };
  return type === 'entity.too.large' || code === 'FST_ERR_CTP_BODY_TOO_LARGE';
}

/** What the API answers for an error, and how loudly it is logged. Shared by Express and Fastify. */
export interface ErrorResponse {
  status: number;
  body: { error: string; code?: string | undefined; [extra: string]: unknown };
  /** `warn`: a client mistake worth a trace; `error`: a server fault; absent: nothing to log. */
  log?: 'warn' | 'error';
}

export function errorResponse(err: unknown): ErrorResponse {
  if (err instanceof ZodError) {
    return {
      status: 400,
      body: { error: 'Validation failed', code: 'VALIDATION_FAILED', details: err.flatten().fieldErrors },
    };
  }

  if (err instanceof AppError) {
    return { status: err.statusCode, body: { error: err.message, code: err.code, ...(err.details ?? {}) } };
  }

  const prismaMapped = prismaErrorResponse(err);
  if (prismaMapped) return { ...prismaMapped, log: 'warn' };

  // V2 answered 500 to an oversized body: the limit is the client's to respect, not a server fault.
  if (isPayloadTooLarge(err)) {
    return { status: 413, body: { error: 'Request body too large', code: 'PAYLOAD_TOO_LARGE' } };
  }

  return { status: 500, body: { error: 'Internal server error', code: 'INTERNAL_ERROR' }, log: 'error' };
}

const LOG_MESSAGE = { warn: 'Prisma error mapped to a client error', error: 'Unhandled error' } as const;

export const errorHandler = (err: unknown, req: Request, res: Response, _next: NextFunction): void => {
  const { status, body, log } = errorResponse(err);
  // Child logger correlated with the request id (pino-http) if available, otherwise the global logger.
  if (log) (req.log ?? logger)[log]({ err }, LOG_MESSAGE[log]);
  res.status(status).json(body);
};
