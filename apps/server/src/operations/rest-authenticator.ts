// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import type { RestAuthenticator } from '@review/core-server';
import { errorResponse } from '../middleware/error.js';
import { resolveAuthorization } from '../middleware/auth.js';
import { apiTokenOutsideItsSurface, apiTokenSurfaceRefusal } from '../middleware/scope.js';

/**
 * Authenticates a generated route's request exactly as V2's `apiTokenSurface` + `authenticate` do:
 * an API token only opens `/api/v1`, then the same checks and the same refusals (a request without a
 * credential included: `TOKEN_REQUIRED`).
 */
export const restAuthenticator: RestAuthenticator = async (request, reply) => {
  const authorization = request.headers.authorization;
  if (apiTokenOutsideItsSurface(authorization, request.url)) {
    const { status, body } = errorResponse(apiTokenSurfaceRefusal());
    await reply.code(status).send(body);
    return undefined;
  }
  const resolution = await resolveAuthorization(authorization, request.method);
  if (!resolution.ok) {
    await reply.code(resolution.status).send(resolution.body);
    return undefined;
  }
  const { user, apiToken } = resolution;
  return {
    userId: user.id,
    role: user.role,
    ...(apiToken === undefined
      ? {}
      : {
          apiToken: {
            scopes: apiToken.scopes,
            ...(apiToken.projectId === undefined ? {} : { projectId: apiToken.projectId }),
          },
        }),
  };
};
