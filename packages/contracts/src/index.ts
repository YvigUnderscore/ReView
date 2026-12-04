// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: Apache-2.0

/**
 * @review/contracts — OpenAPI types, event schemas, plugin, widget and navigation manifests.
 *
 * Grows phase by phase: the operation registry's shared names and shapes first (phase 2a).
 */
export {
  OPERATION_SURFACES,
  isEventType,
  isOperationId,
  toMcpToolName,
  type EventType,
  type OperationFlags,
  type OperationId,
  type OperationSurface,
  type ProjectIntent,
  type RestBinding,
  type RestMethod,
} from './operations.js';
