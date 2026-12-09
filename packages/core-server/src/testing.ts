// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @review/core-server/testing — suites that an adapter of a core port runs against itself.
 * Test code only: it imports vitest, so the runtime entry (`.`) never re-exports it.
 */
export { describeJobQueueContract, type JobQueueHarness } from './jobs/job-queue-contract.js';
export { describeEventBusContract, type EventBusHarness } from './bus/event-bus-contract.js';
