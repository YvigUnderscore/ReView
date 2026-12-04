// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import type { VersionParentRow } from './versionParent.js';

/**
 * Test fixture: the `stack` a version row selected with `versionParentSelect` carries for a parent
 * given the V2 way (`task`, or `asset` for a version made on the asset itself). The asset sits
 * directly in the asset's folder; `versionParent` reads it back as the same pair.
 */
export function stackOf<T, A>(parent: {
  task?: T | null;
  asset?: A | null;
}): VersionParentRow<T, A>['stack'] {
  const task = parent.task ?? null;
  return {
    task,
    folder: { asset: task ? null : (parent.asset ?? null), pipeline: null, parent: null },
  };
}

/** A mocked version row in V2 shape (`task`, `asset`) turned into the shape the tree reads return. */
export function withStack<R extends { task?: unknown; asset?: unknown }>(
  row: R,
): Omit<R, 'task' | 'asset'> & { stack: VersionParentRow<R['task'], R['asset']>['stack'] } {
  const { task, asset, ...rest } = row;
  return { ...rest, stack: stackOf({ task, asset }) };
}
