// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Inventory of every route the V2 Express app serves, for tests that must reach all of them.
 *
 * Express 5 does not keep mount paths in a readable form (its router compiles them into matchers),
 * so the inventory is recorded as routers are built: `use()` and `route()` are wrapped before the
 * app's modules load. Call `recordExpressRoutes()` first, then import the app dynamically.
 */
import express, { type Express } from 'express';

interface MethodTable {
  methods: Record<string, boolean | undefined>;
}

type Entry =
  | { kind: 'use'; paths: string[]; handlers: unknown[] }
  | { kind: 'route'; paths: string[]; route: MethodTable };

export interface ExpressRoute {
  method: string;
  path: string;
}

const recorded = new WeakMap<object, Entry[]>();
let installed = false;

const pathsOf = (value: unknown): string[] | null => {
  const flat = Array.isArray(value) ? (value.flat(Infinity) as unknown[]) : [value];
  return flat.every((p): p is string => typeof p === 'string') ? flat : null;
};

function record(router: object, entry: Entry): void {
  const entries = recorded.get(router) ?? [];
  entries.push(entry);
  recorded.set(router, entries);
}

export function recordExpressRoutes(): void {
  if (installed) return;
  installed = true;
  const proto = (express.Router as unknown as { prototype: Record<string, (...args: unknown[]) => unknown> })
    .prototype;
  const originalUse = proto.use!;
  const originalRoute = proto.route!;
  proto.use = function use(this: object, ...args: unknown[]) {
    const explicit =
      typeof args[0] !== 'function' && !(Array.isArray(args[0]) && typeof args[0][0] === 'function');
    const paths = explicit ? pathsOf(args[0]) : ['/'];
    const handlers = (explicit ? args.slice(1) : args).flat(Infinity);
    // A regular-expression mount cannot be listed; no V2 router uses one.
    if (paths) record(this, { kind: 'use', paths, handlers });
    return originalUse.apply(this, args);
  };
  proto.route = function route(this: object, path: unknown) {
    const created = originalRoute.call(this, path) as MethodTable;
    const paths = pathsOf(path);
    if (paths) record(this, { kind: 'route', paths, route: created });
    return created;
  };
}

const join = (prefix: string, path: string): string =>
  `${prefix}/${path}`.replace(/\/{2,}/g, '/').replace(/(.)\/$/, '$1');

function walk(router: object, prefix: string, out: ExpressRoute[]): void {
  for (const entry of recorded.get(router) ?? []) {
    for (const path of entry.paths) {
      const full = join(prefix, path);
      if (entry.kind === 'route') {
        for (const [method, on] of Object.entries(entry.route.methods)) {
          if (on && method !== '_all') out.push({ method: method.toUpperCase(), path: full });
        }
      } else {
        for (const handler of entry.handlers) {
          if (typeof handler === 'function' && recorded.has(handler)) walk(handler, full, out);
        }
      }
    }
  }
}

/** Every `(method, path)` pair the app serves, mount prefixes included, in declaration order. */
export function listExpressRoutes(app: Express): ExpressRoute[] {
  const out: ExpressRoute[] = [];
  walk((app as unknown as { router: object }).router, '', out);
  const seen = new Set<string>();
  return out.filter(({ method, path }) => {
    const key = `${method} ${path}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
