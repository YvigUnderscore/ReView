// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import { eventTypeCoverageProblems } from '@review/core-server';
import { isEventType } from '@review/contracts';
import { describe, expect, it } from 'vitest';
import { isWebhookEvent } from '../lib/webhooks.js';
import { buildOperationRegistry } from './core-registry.js';
import { CORE_EVENT_TYPES, EVENT_WEBHOOK_ALIASES } from './core-events.js';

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
