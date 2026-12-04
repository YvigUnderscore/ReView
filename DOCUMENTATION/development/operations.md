# Operations and the HTTP shell

*How a request reaches the server, and how a domain action is declared once as an operation and served from it.*

> Updated: 2026-12-04

ReView 3.0 declares each domain action once, as an **operation**, and generates every way to
call it from that declaration. In phase 2a the only generated surface is the REST route. MCP
tools, automation nodes and the desktop outbox are generated from the same declaration in
later phases. The first action served this way is `version.setStatus`, which sets a version's
review status (`POST /api/versions/:id/decision`). The rest of V2's routes still run on
Express and move over one group at a time.

![A request goes through the Fastify shell, which adds V2's headers and error format, then to the native scope or to Express. A native route is generated from an operation, which runs its scope, input, access, handler, output and event steps in one transaction. Side effects run after the commit, and nothing runs after a rollback.](../assets/development/operation-request-path.svg)

## The HTTP shell

Fastify 5 is the server's front door (`apps/server/src/http/fastify-shell.ts`). It hosts two
sibling scopes, and its router sends each request to exactly one of them:

| Scope | Serves | Reads bodies with |
|-------|--------|-------------------|
| Native | Routes generated from operations | Fastify's JSON parser: an empty body is `{}`, any other content type gets a 415 |
| Express | Every V2 route not moved yet, behind a catch-all | Express's own parsers; Fastify never reads the body |

Both scopes answer with the same security headers, CORS, `x-request-id`, weak ETag and 304,
and the same `{ error, code }` error body. The native scope also gets what Express's global
middlewares give a V2 route (`http/native-middlewares.ts`):

- the pino-http access log, with the shell's request id;
- the latency histogram behind `/metrics`;
- the `global` limiter on `/api` and the `v1` limiter on `/api/v1`.

The limiters have the same names as Express's, so a caller has a single budget whichever
scope serves the route.

> [!NOTE]
> An OPTIONS preflight on a native path is answered by the Express scope's CORS middleware,
> exactly as V2 answered it. `@fastify/cors` would claim OPTIONS on every path, Express's
> included.

## Declaring an operation

An operation is declared with `defineCoreOperation` (`apps/server/src/operations/`). Its
types come from `@review/contracts`, and its runtime from `@review/core-server`. A malformed
declaration throws as soon as the module loads.

| Field | What it says | Rule |
|-------|--------------|------|
| `id` | The action | `domain.verbNoun`, e.g. `version.setStatus`; the MCP tool name is derived from it |
| `input`, `output` | Zod schemas | Every input is parsed; the output is checked before it is answered |
| `scope` | Token scope a token needs | Must be one of `ALL_SCOPES`; a session has no scopes |
| `access` | Who may run it | `project` with an intent (`read`, `write`, `manage`), `role`, or `signedIn` |
| `flags` | `readOnly`, `destructive`, `idempotent` | A read uses `GET` and emits nothing |
| `emits` | The event type and its payload schema | Required for every write; the type must be in the event registry |
| `rest` | Method, path, success status | Paths are absolute; two operations cannot share a route |

The registry (`core-registry.ts`) lists the core's operations. A test checks both ways that
every operation has a route and every generated route has an operation.

## What a run does

`runOperation` opens one transaction and runs these steps in order. The first refusal stops it:

1. **Scope**: a token without the operation's scope gets 403 `SCOPE_REQUIRED`, before its
   input is even read.
2. **Input**: route params, then the query (`GET`, `DELETE`) or the JSON body, parsed by the
   input schema. A failure gets 400, with V2's field errors in `details`.
3. **Access**: the project is resolved from the input. A missing target gets 404, and a token
   confined to another project gets 403. Then the host checks the caller's effective project
   role for the intent.
4. **Handler**: it receives `tx`, the transaction seen through Prisma (`tx.prisma`) and
   through Kysely (`tx.db`). Both use the same connection, so their writes commit together.
5. **Output**: the handler's result must match the output schema, or the run fails with 500.
6. **Event**: the declared event is written last, just before the commit. See
   [Event log](event-log.md).

`ctx.run(operation, input)` runs another operation inside the same transaction, as the same
caller, with its access checked again. Nesting stops at four levels.

## Side effects after the commit

Sockets, notifications, webhooks, queued jobs and audit lines must never announce a change
that then rolls back. A handler queues them with `ctx.afterCommit(effect)` instead of calling
them directly:

- they run in the order they were queued, nested operations' included, once the transaction
  has committed;
- after a rollback, none of them runs.

> [!IMPORTANT]
> An effect that throws is logged (`An effect queued after commit failed`), and the request
> still answers success, because the change itself is committed. Make effects idempotent:
> retrying one must not announce the change twice.

## Moving a V2 route to an operation

Do it in one change:

1. Keep the service's behaviour, and split its code into checks and writes that take a
   `Prisma.TransactionClient`, plus an announcement that the handler queues with `afterCommit`.
   `ReviewDecisionService.decideInTransaction` is the model.
2. Declare the operation with V2's validation, path and success status, and with the V2
   messages for its refusals.
3. Add its event type to `CORE_EVENT_TYPES`. If V2 published a webhook for this action, add
   the V2 webhook name to `EVENT_WEBHOOK_ALIASES`.
4. Delete the Express route in the same commit, and leave a comment pointing to the operation.
5. Write an integration test that replays V2's answers: success body, each refusal, and no
   write on a refusal.
