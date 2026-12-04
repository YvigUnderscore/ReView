// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Request body ceilings, shared by the Express app and the routes Fastify serves itself, so a route
 * keeps its limit when it leaves Express. Files never travel in a body (presigned uploads), hence
 * the small general ceiling.
 */
const MEBIBYTE_BYTES = 1024 * 1024;

/** JSON and form bodies everywhere. */
export const BODY_LIMIT_BYTES = 2 * MEBIBYTE_BYTES;

/** Splat mask and subset edits: a binary index list for millions of points, sent as a string. */
export const SPLAT_BODY_LIMIT_BYTES = 8 * MEBIBYTE_BYTES;
