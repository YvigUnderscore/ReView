// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import type { OperationSurface } from '@review/contracts';
import type { RestRoute } from './rest-surface.js';
import type { OperationRegistry } from './registry.js';

/**
 * The surfaces generated today. MCP tools arrive in phase 5, automation nodes and the desktop outbox
 * later; each joins this list with its generator, and the coverage check below then holds it too.
 */
export const ACTIVE_SURFACES: readonly OperationSurface[] = ['rest'];

/**
 * The registry's two-way check: every operation has a generated route, and every generated route
 * belongs to a registered operation. Returns the problems found, empty when both hold.
 */
export function surfaceCoverageProblems<Tx>(
  registry: OperationRegistry<Tx>,
  restRoutes: readonly RestRoute[],
): string[] {
  const problems: string[] = [];
  const served = new Map(restRoutes.map((route) => [route.operationId, route]));
  for (const operation of registry.list()) {
    const route = served.get(operation.id);
    if (route === undefined) {
      problems.push(`operation "${operation.id}" has no REST route`);
    } else if (route.method !== operation.rest.method || route.path !== operation.rest.path) {
      problems.push(
        `operation "${operation.id}" is served at ${route.method} ${route.path}, not where it declares`,
      );
    }
  }
  for (const route of restRoutes) {
    if (registry.get(route.operationId) === undefined) {
      problems.push(`REST route ${route.method} ${route.path} serves no registered operation`);
    }
  }
  return problems;
}

/**
 * The event registry's other direction: every declared event type is emitted by a registered operation,
 * or by something named in `emittedElsewhere` (a data migration, for instance). Returns the orphans.
 */
export function eventTypeCoverageProblems<Tx>(
  registry: OperationRegistry<Tx>,
  declared: readonly string[],
  emittedElsewhere: readonly string[] = [],
): string[] {
  const emitted = new Set([
    ...registry.list().flatMap((operation) => operation.emits?.type ?? []),
    ...emittedElsewhere,
  ]);
  return declared
    .filter((type) => !emitted.has(type))
    .map((type) => `event type "${type}" is declared but nothing emits it`);
}
