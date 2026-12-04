// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import type { NextFunction, Request, Response } from 'express';

/** The identity a request authenticates as, written to `req.user` (Express) or a registry caller. */
export type AuthIdentity = NonNullable<Request['user']>;

/**
 * What authenticating a request's `Authorization` header gave: an identity, or the refusal to answer.
 * Framework-free, so Express routes and the Fastify routes of the operation registry refuse the same
 * requests with the same `{ error, code }`.
 */
export type AuthResolution =
  | {
      ok: true;
      user: AuthIdentity;
      sessionId?: string;
      apiToken?: NonNullable<Request['apiToken']>;
    }
  | { ok: false; status: 401 | 403; body: { error: string; code: string } };

export const refuse = (status: 401 | 403, error: string, code: string): AuthResolution => ({
  ok: false,
  status,
  body: { error, code },
});

/** Express side: answers the refusal, or fills the request and moves on. */
export function applyAuthResolution(
  resolution: AuthResolution,
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  if (!resolution.ok) {
    res.status(resolution.status).json(resolution.body);
    return;
  }
  req.user = resolution.user;
  if (resolution.sessionId !== undefined) req.sessionId = resolution.sessionId;
  if (resolution.apiToken !== undefined) req.apiToken = resolution.apiToken;
  next();
}
