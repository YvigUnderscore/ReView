// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect } from 'vitest';
import { PipelineFolderKind } from '../generated/prisma/client.js';
import { versionParent, versionsOfAsset, versionsOfTask, type VersionParentRow } from './versionParent.js';

type Row = VersionParentRow<{ id: number }, { id: number }>;
const folder = (over: Partial<NonNullable<Row['stack']>['folder']> = {}) => ({
  asset: null,
  pipeline: null,
  parent: null,
  ...over,
});

describe('versionParent', () => {
  it('names the task whose media holds the version', () => {
    const row: Row = { stack: { task: { id: 4 }, folder: folder({ asset: { id: 9 } }) } };
    expect(versionParent(row)).toEqual({ task: { id: 4 }, asset: null });
  });

  it('names the asset whose folder holds the media', () => {
    const row: Row = { stack: { task: null, folder: folder({ asset: { id: 9 } }) } };
    expect(versionParent(row)).toEqual({ task: null, asset: { id: 9 } });
  });

  it('climbs one department folder to the asset', () => {
    const row: Row = {
      stack: {
        task: null,
        folder: folder({ pipeline: { kind: PipelineFolderKind.DEPARTMENT }, parent: { asset: { id: 9 } } }),
      },
    };
    expect(versionParent(row)).toEqual({ task: null, asset: { id: 9 } });
  });

  it('does not climb out of a folder that is not a department', () => {
    const row: Row = {
      stack: {
        task: null,
        folder: folder({ pipeline: { kind: PipelineFolderKind.ASSET_TYPE }, parent: { asset: { id: 9 } } }),
      },
    };
    expect(versionParent(row)).toEqual({ task: null, asset: null });
  });

  it('has no parent without a media or in a free media', () => {
    expect(versionParent({ stack: null })).toEqual({ task: null, asset: null });
    expect(versionParent({ stack: { task: null, folder: folder() } })).toEqual({ task: null, asset: null });
  });
});

describe('version filters', () => {
  it('filters a task through its media', () => {
    expect(versionsOfTask(4)).toEqual({ stack: { is: { task: { is: { id: 4 } } } } });
  });

  it('filters an asset through its folder or a department folder under it, tasks excluded', () => {
    const where = versionsOfAsset(9);
    expect(where.stack).toMatchObject({ is: { task: { is: null } } });
    expect(JSON.stringify(where)).toContain(PipelineFolderKind.DEPARTMENT);
  });
});
