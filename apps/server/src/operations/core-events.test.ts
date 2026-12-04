// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { EVENT_LOG_LOCK_KEY, eventTypeCoverageProblems } from '@review/core-server';
import { isEventType } from '@review/contracts';
import { describe, expect, it } from 'vitest';
import { isWebhookEvent } from '../lib/webhooks.js';
import { buildOperationRegistry } from './core-registry.js';
import { CORE_EVENT_TYPES, EVENT_WEBHOOK_ALIASES, MIGRATION_EVENT_TYPES } from './core-events.js';

describe('core event registry', () => {
  it('names every type `domain.pastTense`, once', () => {
    for (const type of CORE_EVENT_TYPES) expect(isEventType(type), type).toBe(true);
    expect(new Set(CORE_EVENT_TYPES).size).toBe(CORE_EVENT_TYPES.length);
  });

  it('holds both ways: every declared type is emitted, every emitted type is declared', () => {
    // The second half is enforced by the registry itself: building it throws on an undeclared type.
    expect(eventTypeCoverageProblems(buildOperationRegistry(), CORE_EVENT_TYPES)).toEqual([]);
  });

  it('aliases only declared types, to names V2 webhooks really carry', () => {
    for (const [type, legacy] of Object.entries(EVENT_WEBHOOK_ALIASES)) {
      expect(CORE_EVENT_TYPES, type).toContain(type);
      expect(isWebhookEvent(legacy ?? ''), legacy).toBe(true);
    }
  });
});

const MIGRATIONS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../prisma/migrations');

/** Every migration script that writes into the event log, by folder name. */
const migrationsWritingEvents = () =>
  readdirSync(MIGRATIONS_DIR, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => ({
      name: entry.name,
      sql: readFileSync(path.join(MIGRATIONS_DIR, entry.name, 'migration.sql'), 'utf8'),
    }))
    .filter(({ sql }) => /insert\s+into\s+core\.event\b/i.test(sql));

describe('event types written by migrations', () => {
  it('are named like any event and are not also emitted by an operation', () => {
    for (const type of MIGRATION_EVENT_TYPES) {
      expect(isEventType(type), type).toBe(true);
      expect(CORE_EVENT_TYPES, type).not.toContain(type);
    }
  });

  it('hold both ways: each is written by a migration, and a migration writes no other type', () => {
    const written = migrationsWritingEvents().flatMap(({ sql }) =>
      [...sql.matchAll(/'([a-z][a-zA-Z0-9]*(?:\.[a-z][a-zA-Z0-9]*)+)'/g)]
        .map((match) => match[1] ?? '')
        .filter((literal) => isEventType(literal)),
    );
    expect(new Set(written)).toEqual(new Set(MIGRATION_EVENT_TYPES));
  });

  it('append under the event log lock, with its key copied right', () => {
    for (const { name, sql } of migrationsWritingEvents()) {
      expect(sql, name).toContain(`pg_advisory_xact_lock(${EVENT_LOG_LOCK_KEY.toString()})`);
    }
  });
});
