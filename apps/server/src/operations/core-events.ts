// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import type { EventType } from '@review/contracts';
import type { WebhookEvent } from '../lib/webhooks.js';

/**
 * The core's event types (`domain.pastTense`), the event registry: an operation may only emit a type
 * listed here, and every type listed here is emitted by an operation (two-way test). Empty until the
 * phase 2a pilot moves the first V2 action to the registry.
 */
export const CORE_EVENT_TYPES: readonly EventType[] = [];

/**
 * Legacy webhook names (V2, snake_case or not past tense) delivered for an event type, until 4.0.
 * Integrations subscribed to the old name keep receiving it; the event log stores only the new type.
 */
export const EVENT_WEBHOOK_ALIASES: Readonly<Partial<Record<EventType, WebhookEvent>>> = {};
