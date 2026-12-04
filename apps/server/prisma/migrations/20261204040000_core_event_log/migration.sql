-- Event log (phase 2a step 6): every domain change in commit order, and one cursor per consumer.
--
-- In the `core` schema, outside schema.prisma: Kysely reads and writes these tables on the operation
-- registry's transaction. Only these two tables are created here; moving the other core tables to
-- `core` is a separate migration.

CREATE SCHEMA IF NOT EXISTS core;

CREATE TABLE core.event (
  -- Assigned under the append's advisory lock, so ascending `seq` is commit order. Rolled-back
  -- appends leave gaps; readers never rely on `seq` being dense.
  seq bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  -- What a consumer deduplicates on when it is handed the same event twice.
  id uuid NOT NULL DEFAULT gen_random_uuid() UNIQUE,
  -- `domain.pastTense`, for example `version.statusChanged`.
  type text NOT NULL CHECK (type ~ '^[a-z][a-zA-Z0-9]*(\.[a-z][a-zA-Z0-9]*)+$'),
  payload jsonb NOT NULL,
  -- No foreign key: the log outlives the accounts it names (a deleted user's history stays).
  actor_user_id integer,
  operation_id text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX event_type_seq_idx ON core.event (type, seq);

CREATE TABLE core.event_cursor (
  consumer text PRIMARY KEY,
  last_seq bigint NOT NULL DEFAULT 0 CHECK (last_seq >= 0),
  updated_at timestamptz NOT NULL DEFAULT now()
);
