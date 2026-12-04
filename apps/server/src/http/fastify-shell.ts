// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Fastify 5 is the HTTP front door; the whole V2 Express app is mounted inside it through
 * `@fastify/express`. Routes leave Express one group at a time (phase 2a pilot, then the sweep of
 * phases 2b–3), so both live side by side until Express is gone.
 *
 * Two fixes found by the transition probe (`probes/fastify/REPORT.md`, findings 1 and 2) are part of
 * the shell from day one, each pinned by a test in `fastify-shell.test.ts`.
 */
import type { IncomingMessage, RequestListener, ServerResponse } from 'node:http';
import fastifyExpress from '@fastify/express';
import type { Express } from 'express';
import Fastify, { type FastifyInstance } from 'fastify';

/** Express's compiled `trust proxy` setting: `(address, hop) => trusted`. */
type TrustProxyFn = (address: string, hop: number) => boolean;

export async function buildFastifyShell(expressApp: Express): Promise<FastifyInstance> {
  // Finding 2 (client IP behind nginx): `@fastify/express` replaces Express's `req.ip` with Fastify's,
  // so Fastify must trust exactly the proxies Express trusts. The same hop count is not enough
  // (Express `trust proxy = 1` gives the X-Forwarded-For client, Fastify `trustProxy: 1` gave the
  // proxy, and Fastify 5 now refuses a bare number): hand Fastify the function Express compiled from
  // `TRUST_PROXY`. It is hop-based like V2's, which is safe only because nginx is the one service
  // that publishes a port (deployment rules); the server is never reached directly.
  const trustProxy = expressApp.get('trust proxy fn') as TrustProxyFn;
  // Logging stays in Express (pino-http) while Express serves every route.
  const shell = Fastify({ trustProxy, logger: false });

  // Finding 1 (hang): Express parses bodies itself. When it finds no route it hands the request back
  // to Fastify, whose own parser would then wait for a body already consumed, and the request never
  // answers. While Express owns parsing, Fastify accepts every content type without reading it.
  // Settled for native routes in step 4 of the phase 2a plan.
  shell.removeAllContentTypeParsers();
  shell.addContentTypeParser('*', (_request, _payload, done) => {
    done(null, undefined);
  });

  await shell.register(fastifyExpress);
  shell.use(expressApp);
  await shell.ready();
  return shell;
}

/** The shell as a plain Node request listener, for `http.createServer` and supertest. */
export function shellRequestListener(shell: FastifyInstance): RequestListener {
  return (request: IncomingMessage, response: ServerResponse) => {
    shell.routing(request, response);
  };
}
