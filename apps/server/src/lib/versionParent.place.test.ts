// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, expect, it, vi } from 'vitest';

vi.mock('./prisma.js', () => ({ prisma: {} }));

import { placeParentIds } from './versionParent.js';

describe('placeParentIds (phase 2b step 6b)', () => {
  it('puts the ids where the V2 columns sat, right after deletedAt', () => {
    const row = { id: 1, name: 'V01', deletedAt: null, mediaId: 7, author: { id: 2 } };
    const out = placeParentIds(row, { taskId: 3, assetId: null });
    expect(Object.keys(out)).toEqual(['id', 'name', 'deletedAt', 'taskId', 'assetId', 'mediaId', 'author']);
    expect(out).toMatchObject({ taskId: 3, assetId: null, mediaId: 7 });
  });

  it('replaces stale column values with the ids it is given', () => {
    const row = { id: 1, deletedAt: null, taskId: 99, assetId: 98, mediaId: 7 };
    const out = placeParentIds(row, { taskId: null, assetId: 5 });
    expect(Object.keys(out)).toEqual(['id', 'deletedAt', 'taskId', 'assetId', 'mediaId']);
    expect(out).toMatchObject({ taskId: null, assetId: 5 });
  });

  it('appends the ids to a row without deletedAt', () => {
    expect(Object.keys(placeParentIds({ id: 1, name: 'V01' }, { taskId: 3, assetId: null }))).toEqual([
      'id',
      'name',
      'taskId',
      'assetId',
    ]);
  });
});
