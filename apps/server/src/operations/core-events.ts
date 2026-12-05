// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import type { EventType } from '@review/contracts';
import type { WebhookEvent } from '../lib/webhooks.js';

/**
 * The core's event types (`domain.pastTense`), the event registry: an operation may only emit a type
 * listed here, and every type listed here is emitted by an operation (two-way test).
 */
export const CORE_EVENT_TYPES: readonly EventType[] = [
  'version.statusChanged',
  'folder.created',
  'folder.renamed',
  'folder.moved',
  'folder.trashed',
  'folder.restored',
  'media.created',
  'media.renamed',
  'media.moved',
  'media.trashed',
  'media.restored',
];

/**
 * Event types a migration writes straight into the log, outside any operation: a data migration
 * bypasses the registry and records one summary event instead of one per row. Consumers read
 * them like any other type; the test checks that each is written by a migration and only there.
 */
export const MIGRATION_EVENT_TYPES: readonly EventType[] = ['project.organisedAsFolders'];

/**
 * Legacy webhook names (V2, snake_case or not past tense) delivered for an event type, until 4.0.
 * Integrations subscribed to the old name keep receiving it; the event log stores only the new type.
 */
export const EVENT_WEBHOOK_ALIASES: Readonly<Partial<Record<EventType, WebhookEvent>>> = {
  'version.statusChanged': 'review.decision',
};
