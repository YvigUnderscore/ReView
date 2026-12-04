// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('./prisma.js', () => ({
  prisma: { project: { findFirst: vi.fn() } },
}));

import { assertProjectWritable } from './projectGuard.js';
import { prisma } from './prisma.js';
import { AppError } from './errors.js';

const findFirst = vi.mocked(prisma.project.findFirst);

beforeEach(() => vi.clearAllMocks());

describe('projectGuard.assertProjectWritable — archive lock (38.B)', () => {
  it('lets an ACTIVE project through', async () => {
    findFirst.mockResolvedValue({ status: 'ACTIVE' } as never);
    await expect(assertProjectWritable(1)).resolves.toBeUndefined();
  });

  it('refuses an ARCHIVED project with a 403 PROJECT_ARCHIVED', async () => {
    findFirst.mockResolvedValue({ status: 'ARCHIVED' } as never);
    try {
      await assertProjectWritable(1);
      expect.fail('aurait dû lever');
    } catch (e) {
      expect(e).toBeInstanceOf(AppError);
      expect((e as AppError).statusCode).toBe(403);
      expect((e as AppError).code).toBe('PROJECT_ARCHIVED');
    }
  });

  it('404 if the project is not found (or deleted)', async () => {
    findFirst.mockResolvedValue(null);
    await expect(assertProjectWritable(999)).rejects.toMatchObject({ statusCode: 404 });
  });
});
