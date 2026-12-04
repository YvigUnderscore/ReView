// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: Apache-2.0

/**
 * Names and shapes shared by every surface of the operation registry (REST v1 now; MCP tools,
 * automation nodes and the desktop outbox later). A domain action is declared once, in
 * `@review/core-server`; these are the parts a client, a plugin or a generator needs without
 * depending on the server.
 */

/** `domain.verbNoun`, for example `version.setStatus`; a plugin prefixes its id: `tracking.shot.create`. */
export type OperationId = `${string}.${string}`;

/** `domain.pastTense`, for example `version.statusChanged`. */
export type EventType = `${string}.${string}`;

/**
 * One or more lower-camel segments joined by dots, at least two, the last one a verb phrase. The check
 * stays lexical: the verb is the reviewer's call, the shape is the machine's.
 */
const OPERATION_ID_PATTERN = /^[a-z][a-zA-Z0-9]*(?:\.[a-z][a-zA-Z0-9]*)+$/;

/** Same lexical shape as an operation id; past tense is a naming rule, checked in review. */
const EVENT_TYPE_PATTERN = OPERATION_ID_PATTERN;

export function isOperationId(value: string): value is OperationId {
  return OPERATION_ID_PATTERN.test(value);
}

export function isEventType(value: string): value is EventType {
  return EVENT_TYPE_PATTERN.test(value);
}

/**
 * The MCP tool name generated from an operation id: dots and camel humps become underscores
 * (`version.setStatus` → `version_set_status`).
 */
export function toMcpToolName(id: OperationId): string {
  return id.replace(/\./g, '_').replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);
}

/**
 * What an operation does to the data, read by every surface: REST picks GET for a read, MCP marks
 * the tool's hints, an automation node warns before a destructive step, the desktop outbox retries
 * only what is idempotent.
 */
export interface OperationFlags {
  /** Changes nothing and emits no event. */
  readOnly: boolean;
  /** Removes or overwrites something a user would want back (trash, purge, replace). */
  destructive: boolean;
  /** Running it twice with the same input leaves the same state as running it once. */
  idempotent: boolean;
}

/** What the caller does with the project an operation touches, as V2's project guard reads it. */
export type ProjectIntent = 'read' | 'write' | 'manage';

export type RestMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

/** Where the generated REST v1 route answers. Path parameters (`:id`) become input fields. */
export interface RestBinding {
  method: RestMethod;
  /** Absolute path, for example `/api/versions/:id/status`. */
  path: string;
  /** Status of a successful answer; 200 when absent. */
  successStatus?: 200 | 201 | 204;
}

/** The surfaces generated from the registry, in the order the phases bring them. */
export const OPERATION_SURFACES = ['rest', 'mcp', 'automationNode', 'desktopOutbox'] as const;

export type OperationSurface = (typeof OPERATION_SURFACES)[number];
