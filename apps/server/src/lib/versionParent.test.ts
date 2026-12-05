// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect } from 'vitest';
import { PipelineFolderKind } from '../generated/prisma/client.js';
import {
  assetHasOwnVersion,
  taskHasVersion,
  versionOwnAssetIs,
  versionParent,
  versionsOfAsset,
  versionsOfTask,
  versionTaskIs,
  versionUnderAssetIs,
  type VersionParentRow,
} from './versionParent.js';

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

describe('version filters on any task or asset condition', () => {
  it('passes the task condition through the media', () => {
    expect(versionTaskIs({ shotId: { in: [1, 2] } })).toEqual({
      stack: { is: { task: { is: { shotId: { in: [1, 2] } } } } },
    });
  });

  it("puts the asset condition on the asset's folder and on the folder above a department", () => {
    const where = versionOwnAssetIs({ projectId: 3 });
    expect(where).toEqual({
      stack: {
        is: {
          task: { is: null },
          folder: {
            OR: [
              { asset: { is: { projectId: 3 } } },
              {
                pipeline: { is: { kind: PipelineFolderKind.DEPARTMENT } },
                parent: { is: { asset: { is: { projectId: 3 } } } },
              },
            ],
          },
        },
      },
    });
  });

  it("joins an asset's own versions and its tasks' versions", () => {
    expect(versionUnderAssetIs({ id: 9 })).toEqual({
      OR: [versionOwnAssetIs({ id: 9 }), versionTaskIs({ asset: { is: { id: 9 } } })],
    });
  });

  it('finds tasks and assets by their versions, the asset through its own media only', () => {
    expect(taskHasVersion({ deletedAt: null })).toEqual({
      media: { is: { versions: { some: { deletedAt: null } } } },
    });
    const media = { some: { task: { is: null }, versions: { some: { deletedAt: null } } } };
    expect(assetHasOwnVersion({ deletedAt: null })).toEqual({
      folder: {
        is: {
          OR: [
            { media },
            { children: { some: { pipeline: { is: { kind: PipelineFolderKind.DEPARTMENT } }, media } } },
          ],
        },
      },
    });
  });
});
