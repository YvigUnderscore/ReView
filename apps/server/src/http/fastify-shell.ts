// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Fastify 5 is the HTTP front door; the whole V2 Express app is mounted inside it through
 * `@fastify/express`. Routes leave Express one group at a time (phase 2a pilot, then the sweep of
 * phases 2b–3), so both live side by side until Express is gone.
 *
 * The transition probe (`probes/fastify/REPORT.md`) found what the shell changes on its own; each
 * point is handled here and pinned by a test in `fastify-shell.test.ts`:
 *  - finding 1, a body sent to an unknown route hung: Fastify never reads bodies (below);
 *  - finding 2, the client IP behind nginx was the proxy's: Express's trust function (below);
 *  - finding 3, ETag/304 and `x-request-id` were lost on Express routes: both live here now;
 *  - finding 4, a moved route loses Express's global middlewares: native routes get the same
 *    security headers, CORS, request id, ETag and error format from this file.
 *
 * Layout (phase 2a step 4): Express lives in its own scope, behind a catch-all route, and native
 * routes in a sibling scope. Fastify's router picks one of them per request (a static or parametric
 * path beats the wildcard), so Express never runs for a native route, and each side reads bodies
 * its own way: Express with its parsers, native routes with Fastify's JSON parser.
 */
import { randomUUID } from 'node:crypto';
import type { IncomingMessage, RequestListener, ServerResponse } from 'node:http';
import { finished } from 'node:stream/promises';
import fastifyExpress from '@fastify/express';
import fastifyHelmet from '@fastify/helmet';
import cors from 'cors';
import etag from 'etag';
import type { Express } from 'express';
import Fastify, {
  type FastifyError,
  type FastifyInstance,
  type FastifyReply,
  type FastifyRequest,
} from 'fastify';
import fresh from 'fresh';
import { logger } from '../lib/logger.js';
import { BODY_LIMIT_BYTES } from './body-limits.js';
import { errorResponse, type ErrorResponse } from '../middleware/error.js';
import { corsOrigin, helmetOptions } from './security-config.js';

/** Express's compiled `trust proxy` setting: `(address, hop) => trusted`. */
type TrustProxyFn = (address: string, hop: number) => boolean;

/**
 * Routes served by Fastify itself, registered inside the scope that carries V2's headers. Bodies are
 * JSON only, up to `BODY_LIMIT_BYTES`; a route that needs more sets its own `bodyLimit`
 * (`SPLAT_BODY_LIMIT_BYTES` for splat edits).
 */
export type NativeRoutes = (scope: FastifyInstance) => Promise<void>;

export interface ShellOptions {
  native?: NativeRoutes;
}

const REQUEST_ID_HEADER = 'x-request-id';

const NOT_FOUND_BODY = { error: 'Not found', code: 'NOT_FOUND' } as const;

export async function buildFastifyShell(
  expressApp: Express,
  options: ShellOptions = {},
): Promise<FastifyInstance> {
  // Finding 2 (client IP behind nginx): `@fastify/express` replaces Express's `req.ip` with Fastify's,
  // so Fastify must trust exactly the proxies Express trusts. The same hop count is not enough
  // (Express `trust proxy = 1` gives the X-Forwarded-For client, Fastify `trustProxy: 1` gave the
  // proxy, and Fastify 5 now refuses a bare number): hand Fastify the function Express compiled from
  // `TRUST_PROXY`. It is hop-based like V2's, which is safe only because nginx is the one service
  // that publishes a port (deployment rules); the server is never reached directly.
  const trustProxy = expressApp.get('trust proxy fn') as TrustProxyFn;
  const shell = Fastify({
    trustProxy,
    // Logging stays in Express (pino-http) while Express serves V2's routes.
    logger: false,
    // Finding 3: the request id is Fastify's from the first hook, so it is chosen here, as V2's
    // logger chose it: the one nginx sent, otherwise a new UUID. `@fastify/express` hands it to
    // Express as `req.id`, which pino-http then logs.
    requestIdHeader: REQUEST_ID_HEADER,
    genReqId: () => randomUUID(),
    // Read by native routes only: the Express scope never lets Fastify read a body.
    bodyLimit: BODY_LIMIT_BYTES,
  });

  // Echoed on the raw response, so streamed and piped answers carry it too.
  shell.addHook('onRequest', (request, reply, done) => {
    reply.raw.setHeader(REQUEST_ID_HEADER, request.id);
    done();
  });

  // Finding 3: Express's ETag and 304, computed as Express computes them (its own `etag` and `fresh`
  // libraries, weak tags), so a client's cached tags stay valid. `@fastify/express` sends Express's
  // `res.send` through `reply.send`, so this one hook covers Express and native routes alike.
  shell.addHook('onSend', (request, reply, payload, done) => {
    done(null, withEtag(request, reply, payload));
  });

  // V2's error format, `{ error, code }`, for what Fastify answers itself: native routes, its own
  // refusals, and paths no one serves (Express alone answered those with an HTML page).
  shell.setErrorHandler(async (error: FastifyError, request, reply) => {
    const { status, body, log } = fastifyErrorResponse(error);
    if (log) logger[log]({ err: error, reqId: request.id }, 'Error answered by the HTTP shell');
    if (status === 413) await drainRefusedBody(request, reply);
    return reply.code(status).send(body);
  });
  shell.setNotFoundHandler((_request, reply) => reply.code(404).send(NOT_FOUND_BODY));

  if (options.native) {
    const routes = options.native;
    // Finding 4: Express's global middlewares never see a route that left Express, so its scope
    // carries the same security headers and CORS, from the same settings.
    await shell.register(async (scope) => {
      // JSON only: anything else gets a 415. Fastify's own JSON parser (prototype-poisoning guard,
      // `bodyLimit`), except that an empty body is `{}` as with Express: the web client sends
      // `Content-Type: application/json` on every call, bodiless actions included.
      const parseJson = scope.getDefaultJsonParser('error', 'error');
      scope.removeAllContentTypeParsers();
      scope.addContentTypeParser('application/json', { parseAs: 'string' }, (request, body, done) => {
        // `parseAs: 'string'` hands a string; the type also allows a Buffer.
        const text = body.toString();
        if (text === '') done(null, {});
        // Synchronous: it calls `done` itself; its type also allows a promise.
        else void parseJson(request, text, done);
      });
      await scope.register(fastifyHelmet, helmetOptions);
      // Express's own CORS middleware, same settings, on the raw request: identical headers. Its
      // preflight answer stays Express's: a native path has no OPTIONS route, so the preflight falls
      // to the Express scope, whose global CORS middleware answers every OPTIONS as V2 did.
      // (`@fastify/cors` would claim OPTIONS on every path for itself, Express's included.)
      const allowCors = cors({ origin: corsOrigin() });
      scope.addHook('onRequest', (request, reply, done) => {
        allowCors(request.raw, reply.raw, done);
      });
      await routes(scope);
    });
  }

  await shell.register(async (scope) => {
    // Finding 1 (hang): Express parses bodies itself, so Fastify must not read them in this scope:
    // when Express finds no route it hands the request back, and a Fastify parser would wait for a
    // body already consumed. Every content type is accepted here without being read.
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser('*', (_request, _payload, done) => {
      done(null, undefined);
    });
    // `@fastify/express` hooks Express into this scope only: native routes never run its middlewares.
    await scope.register(fastifyExpress);
    scope.use(expressApp);
    // Every path no native route claims comes here; Express answers it, or falls through to this
    // handler, which keeps the JSON 404 that an Express-only path used to get from the shell.
    scope.all('/*', (_request, reply) => reply.code(404).send(NOT_FOUND_BODY));
  });
  await shell.ready();
  return shell;
}

/** The shell as a plain Node request listener, for `http.createServer` and supertest. */
export function shellRequestListener(shell: FastifyInstance): RequestListener {
  return (request: IncomingMessage, response: ServerResponse) => {
    shell.routing(request, response);
  };
}

/** Express `res.send`'s tagging: a weak ETag on every body, then 304 for a fresh GET or HEAD. */
function withEtag(request: FastifyRequest, reply: FastifyReply, payload: unknown): unknown {
  if (!(typeof payload === 'string' || Buffer.isBuffer(payload))) return payload;
  let tag = reply.getHeader('etag');
  if (tag === undefined) {
    tag = etag(payload, { weak: true });
    reply.header('etag', tag);
  }
  const conditional = request.method === 'GET' || request.method === 'HEAD';
  const cacheable = (reply.statusCode >= 200 && reply.statusCode < 300) || reply.statusCode === 304;
  if (!conditional || !cacheable) return payload;
  const lastModified = reply.getHeader('last-modified');
  const isFresh = fresh(request.headers, {
    etag: String(tag),
    ...(lastModified === undefined ? {} : { 'last-modified': String(lastModified) }),
  });
  if (!isFresh) return payload;
  // As Express does for a 304: no body, so no headers describing one. Express routes set theirs on
  // the raw response, Fastify routes on the reply: both go.
  reply.code(304);
  for (const name of ['content-type', 'content-length', 'transfer-encoding']) {
    reply.removeHeader(name);
    reply.raw.removeHeader(name);
  }
  return '';
}

/**
 * Fastify refuses an oversized body unread, answers at once and closes the connection: a client still
 * sending sees a reset instead of the 413. Express reads the rest of the body, discarding it, and
 * answers once it has arrived; so does this. nginx's own body ceiling bounds what is read.
 */
async function drainRefusedBody(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  reply.removeHeader('connection');
  const body = request.raw;
  if (body.readableEnded) return;
  body.resume();
  try {
    await finished(body);
  } catch {
    // The client went away: the answer below goes nowhere, harmlessly.
  }
}

/** V2's mapping first; Fastify's own 4xx refusals keep their status and message. */
function fastifyErrorResponse(error: FastifyError): ErrorResponse {
  const mapped = errorResponse(error);
  const status = error.statusCode;
  if (mapped.status !== 500 || status === undefined || status < 400 || status >= 500) return mapped;
  if (status === 415) return { status, body: { error: error.message, code: 'BAD_CONTENT_TYPE' } };
  if (error.validation) return { status, body: { error: error.message, code: 'VALIDATION_FAILED' } };
  return { status, body: { error: error.message } };
}
