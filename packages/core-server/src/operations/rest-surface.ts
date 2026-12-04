// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import type { OperationId, RestMethod } from '@review/contracts';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Caller } from './define-operation.js';
import { OperationError } from './errors.js';
import type { OperationRegistry } from './registry.js';
import { type OperationHost, runOperation } from './run-operation.js';

/**
 * Resolves the caller of a request. Returns `null` when the request carries no credential; answers
 * the refusal itself (and returns `undefined`) when it carries a bad one, so the host keeps its own
 * messages for expired sessions, revoked tokens or disabled accounts.
 */
export type RestAuthenticator = (
  request: FastifyRequest,
  reply: FastifyReply,
) => Promise<Caller | null | undefined>;

export interface RestSurfaceOptions<Tx> {
  host: OperationHost<Tx>;
  authenticate: RestAuthenticator;
}

/** A route the REST surface generated, read by the registry's two-way test and the API reference. */
export interface RestRoute {
  operationId: OperationId;
  method: RestMethod;
  path: string;
}

/**
 * Generates one Fastify route per registered operation, in the scope given (the HTTP shell's native
 * scope, which already carries V2's security headers, CORS, request id, ETag and JSON-only bodies).
 *
 * The input is the request's query (reads) or body (writes) with the path parameters laid over it:
 * the path names the target, a body cannot redirect the action to another one. Every refusal is
 * V2's `{ error, code }`; anything else the handler throws goes to the shell's error handler.
 */
export function registerRestSurface<Tx>(
  scope: FastifyInstance,
  registry: OperationRegistry<Tx>,
  options: RestSurfaceOptions<Tx>,
): RestRoute[] {
  const routes: RestRoute[] = [];
  for (const operation of registry.list()) {
    const { method, path, successStatus = 200 } = operation.rest;
    scope.route({
      method,
      url: path,
      handler: async (request, reply) => {
        const caller = await options.authenticate(request, reply);
        if (caller === undefined) return reply;
        const source: unknown = method === 'GET' || method === 'DELETE' ? request.query : request.body;
        const input = { ...asRecord(source), ...asRecord(request.params) };
        try {
          const output: unknown = await runOperation(options.host, operation, input, caller);
          if (successStatus === 204) return await reply.code(204).send();
          return await reply.code(successStatus).send(output);
        } catch (error) {
          if (error instanceof OperationError && error.status < 500) {
            return reply
              .code(error.status)
              .send({ error: error.message, code: error.code, ...(error.details ?? {}) });
          }
          throw error;
        }
      },
    });
    routes.push({ operationId: operation.id, method, path });
  }
  return routes;
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
