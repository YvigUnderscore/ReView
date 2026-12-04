// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Security headers and CORS, declared once for both HTTP stacks: Express (helmet, cors) while it
 * serves V2's routes, and the Fastify scope of native routes (@fastify/helmet, and Express's `cors`
 * middleware on the raw request).
 * A route that leaves Express must answer the same headers, so neither stack keeps its own copy.
 */
import type { HelmetOptions } from 'helmet';
import { env } from '../config/env.js';

// `satisfies`, not a type annotation: helmet and @fastify/helmet ship the same helmet 8 under two type
// declarations (CommonJS and ESM) that TypeScript treats as unrelated; the plain literal fits both.
export const helmetOptions = {
  // Media and thumbnails are loaded cross-origin by the web app and share links.
  crossOriginResourcePolicy: { policy: 'cross-origin' },
} as const satisfies HelmetOptions;

/** `CORS_ORIGIN`: `*` (refused in production by config/env.ts) or a comma-separated list. */
export const corsOrigin = (): true | string[] =>
  env.CORS_ORIGIN === '*' ? true : env.CORS_ORIGIN.split(',');
