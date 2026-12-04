// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @review/core-server — Domain services, operation registry, event log, jobs, plugin loader.
 *
 * Phase 2a brings the operation registry (declaration, access, one transaction, generated REST v1
 * routes), the Kysely bound to the registry's transaction, and the event log.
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
