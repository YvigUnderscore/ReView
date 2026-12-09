// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @review/core-server — Domain services, operation registry, event log, jobs, plugin loader.
 *
 * Phase 2a brings the operation registry (declaration, access, one transaction, generated REST v1
 * routes), the Kysely bound to the registry's transaction, and the event log. Phase 2b adds the
 * core tree's writes: folders and media (version stacks), their moves and their trash batches.
 */
export {
  OperationDeclarationError,
  operationDefiner,
  type AnyOperation,
  type Caller,
  type EmittedEvent,
  type EventDeclaration,
  type Operation,
  type OperationAccess,
  type AfterCommitEffect,
  type OperationContext,
  type OperationDeclaration,
} from './operations/define-operation.js';
export { OperationError, fieldErrors, type FieldErrors } from './operations/errors.js';
export { OperationRegistry, restRouteKey, type OperationRegistryOptions } from './operations/registry.js';
export {
  registerRestSurface,
  type RestAuthenticator,
  type RestRoute,
  type RestSurfaceOptions,
} from './operations/rest-surface.js';
export { MAX_OPERATION_DEPTH, runOperation, type OperationHost } from './operations/run-operation.js';
export {
  ACTIVE_SURFACES,
  eventTypeCoverageProblems,
  surfaceCoverageProblems,
} from './operations/surfaces.js';
export {
  EVENT_LOG_LOCK_KEY,
  appendEvent,
  consumeEvents,
  readEvents,
  type ConsumeOptions,
  type EventCursorTable,
  type EventHandler,
  type EventLogDatabase,
  type EventLogTransaction,
  type EventTable,
  type LoggedEvent,
  type NewEvent,
} from './events/event-log.js';
export {
  TransactionOwnershipError,
  kyselyOnTransaction,
  type RawSqlExecutor,
} from './db/transaction-kysely.js';
export { FOLDER_MAX_DEPTH, TREE_NAME_MAX_CHARS, treeName } from './tree/names.js';
export type { FolderTable, MediaTable, TreeDatabase, VersionTable } from './tree/tables.js';
export {
  FOLDER_TREE_LOCK_KEY,
  folderProjectId,
  lockProjectTree,
  mediaProjectId,
  type FolderRecord,
  type MediaRecord,
  type TreeBatch,
} from './tree/shared.js';
export {
  createFolder,
  moveFolder,
  renameFolder,
  restoreFolder,
  trashFolder,
  type CreateFolderInput,
  type FolderMoved,
  type FolderRenamed,
} from './tree/folders.js';
export { createMedia, moveMedia, renameMedia, restoreMedia, trashMedia } from './tree/media.js';
export {
  JOB_STATES,
  UnsupportedJobFeatureError,
  type EnqueueOptions,
  type JobCompletedListener,
  type JobContext,
  type JobCounts,
  type JobFailedListener,
  type JobHandler,
  type JobProgress,
  type JobQueue,
  type JobQueueCapabilities,
  type JobRecord,
  type JobState,
  type JobTransaction,
  type JobWorker,
  type ListOptions,
  type QueueDefinition,
  type RetentionRule,
  type RetryOutcome,
  type ScheduleOptions,
  type ScheduleRecord,
  type ScheduleTiming,
  type WorkOptions,
} from './jobs/job-queue.js';
export {
  BusPayloadTooLargeError,
  EVENT_BUS_MAX_PAYLOAD_BYTES,
  EventBusClosedError,
  InvalidBusChannelError,
  assertBusChannel,
  assertBusPayload,
  busPayloadBytes,
  type BusMessageHandler,
  type BusSubscription,
  type EventBus,
} from './bus/event-bus.js';
export {
  createMemoryEventHub,
  type MemoryEventBusOptions,
  type MemoryEventHub,
} from './bus/memory-event-bus.js';
