# Event log

*Every domain change recorded in commit order, and how consumers read it without losing or repeating work.*

> Updated: 2026-12-04

Every write operation records what it changed as an event in `core.event`. The event is
written in the operation's own transaction, so it exists exactly when the change does.
Automations, webhooks, plugin reconciliation and the desktop outbox will read the log rather
than hook into each service.

![An operation takes the event log lock, inserts its event and commits, so ascending seq is commit order and an uncommitted event is never visible. A consumer reads the events after its cursor and moves the cursor only after handling them.](../assets/development/event-log-commit-order.svg)

## What an event holds

| Column | Content |
|--------|---------|
| `seq` | Position in the log, assigned at append; gaps are normal (a rolled-back append leaves one) |
| `id` | A UUID; a consumer deduplicates on it |
| `type` | `domain.pastTense`, e.g. `version.statusChanged`, checked by the table |
| `payload` | The operation's declared payload, validated by its Zod schema |
| `actor_user_id` | Who ran the operation; no foreign key, so the history outlives the account |
| `operation_id` | The operation that wrote it, e.g. `version.setStatus` |
| `created_at` | Time of the append |

The `core` schema holds `core.event` and the consumer cursors, `core.event_cursor`. The
tables are written through Kysely (`@review/core-server`, `events/event-log.ts`), not
modelled in `schema.prisma`. The drift check and the integration suite therefore recreate
their throwaway databases on every run: `migrate reset` only empties the schemas Prisma models.

## Commit order

A sequence alone does not give commit order. A transaction can take `seq` 41 and then commit
after another one has taken 42 and committed. A reader that already passed 42 never goes back,
so it loses event 41.

An append therefore takes a **transaction-level advisory lock** (`EVENT_LOG_LOCK_KEY`) before
inserting, and holds it until its transaction ends. The registry writes the event last, just
before the commit, so the lock covers only the end of the operation.

> [!WARNING]
> The lock serialises appends across the whole instance. A nested operation (`ctx.run`) writes
> its event when it returns, so the lock is then held for the rest of the outer handler, and
> every other writer waits. Call nested operations last, and queue slow work with `afterCommit`.

The integration suite checks this with 24 concurrent writers committing in shuffled order. A
cursor reader must see every committed event, ascending. With the lock removed, the test
failed in two runs out of three: it catches the regression often, not every time.

## Reading the log as a consumer

`consumeEvents(transaction, consumer, handle, { batchSize })` reads one batch per call. Each
call runs in a single transaction:

1. creates the consumer's cursor row if it is missing;
2. locks the cursor row (`FOR UPDATE`), so two processes never run the same consumer at once;
3. reads up to `batchSize` events after `last_seq`, ascending;
4. hands each event to `handle`, then moves `last_seq` to the last one.

If `handle` throws, the transaction rolls back and the cursor does not move. The whole batch
is handed over again on the next call, events already handled included. A handler must
therefore be **idempotent**: key what it does on the event `id`, so a second delivery changes
nothing. `consumeEvents` returns how many events it handled; call it until that is `0`.

## Event types and webhook names

`CORE_EVENT_TYPES` (`apps/server/src/operations/core-events.ts`) is the event registry. An
operation can only declare a listed type, and every listed type must be emitted by an
operation; a test checks both ways.

V2 webhooks used other names. Until 4.0, `EVENT_WEBHOOK_ALIASES` maps an event type to the
legacy name its subscribers know:

| Event type | V2 webhook name |
|------------|-----------------|
| `version.statusChanged` | `review.decision` |

The log stores only the new type. The legacy name is used only when a webhook is delivered.
