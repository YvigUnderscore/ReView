// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import type { OperationId, RestBinding } from '@review/contracts';
import { type AnyOperation, OperationDeclarationError } from './define-operation.js';

export interface OperationRegistryOptions {
  /** Every token scope the host grants: an operation naming another one could never be run by a token. */
  knownScopes: readonly string[];
  /** The event registry: an operation may only emit a declared event type. */
  knownEventTypes: readonly string[];
}

/**
 * The one list of domain actions. Every surface (REST v1 now; MCP tools, automation nodes, the
 * desktop outbox later) is generated from it, so an action exists everywhere or nowhere.
 */
export class OperationRegistry<Tx> {
  readonly #operations = new Map<OperationId, AnyOperation<Tx>>();
  readonly #restRoutes = new Map<string, OperationId>();
  readonly #knownScopes: ReadonlySet<string>;
  readonly #knownEventTypes: ReadonlySet<string>;

  constructor(options: OperationRegistryOptions) {
    this.#knownScopes = new Set(options.knownScopes);
    this.#knownEventTypes = new Set(options.knownEventTypes);
  }

  register(...operations: AnyOperation<Tx>[]): this {
    for (const operation of operations) this.#add(operation);
    return this;
  }

  get(id: OperationId): AnyOperation<Tx> | undefined {
    return this.#operations.get(id);
  }

  /** In registration order, which is the order of the API reference. */
  list(): readonly AnyOperation<Tx>[] {
    return [...this.#operations.values()];
  }

  #add(operation: AnyOperation<Tx>): void {
    const fail = (reason: string): never => {
      throw new OperationDeclarationError(`Operation "${operation.id}": ${reason}`);
    };
    if (this.#operations.has(operation.id)) fail('registered twice');
    if (!this.#knownScopes.has(operation.scope)) fail(`unknown token scope "${operation.scope}"`);
    const emitted = operation.emits?.type;
    if (emitted !== undefined && !this.#knownEventTypes.has(emitted)) {
      fail(`event type "${emitted}" is not in the event registry`);
    }
    const route = restRouteKey(operation);
    const taken = this.#restRoutes.get(route);
    if (taken !== undefined) fail(`${route} is already served by "${taken}"`);
    this.#operations.set(operation.id, operation);
    this.#restRoutes.set(route, operation.id);
  }
}

/** `METHOD /path`, with parameter names erased: `/a/:id` and `/a/:key` are the same route. */
export function restRouteKey(operation: { readonly rest: RestBinding }): string {
  const path = operation.rest.path.replace(/:[^/]+/g, ':');
  return `${operation.rest.method} ${path}`;
}
