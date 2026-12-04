// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import { beforeEach, describe, expect, it, vi } from 'vitest';

const { resolveProjectAccess } = vi.hoisted(() => ({ resolveProjectAccess: vi.fn() }));
vi.mock('../lib/prisma.js', () => ({ prisma: {} }));
vi.mock('../middleware/rbac.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../middleware/rbac.js')>()),
  resolveProjectAccess,
}));

import type { PrismaClient } from '../generated/prisma/client.js';
import { AppError } from '../lib/errors.js';
import { buildOperationRegistry, CORE_OPERATIONS } from './core-registry.js';
import { prismaOperationHost } from './host.js';

/** A Prisma client whose interactive transaction hands over a recording raw executor. */
function fakePrisma() {
  const statements: string[] = [];
  const tx = {
    $queryRawUnsafe: (query: string) => {
      statements.push(query);
      return Promise.resolve([{ one: 1 }]);
    },
    $executeRawUnsafe: (query: string) => {
      statements.push(query);
      return Promise.resolve(0);
    },
  };
  const prisma = { $transaction: (work: (client: typeof tx) => Promise<unknown>) => work(tx) };
  return { statements, prisma: prisma as unknown as PrismaClient };
}

beforeEach(() => {
  resolveProjectAccess.mockReset();
});

describe('prismaOperationHost', () => {
  it('hands the operation one transaction, seen through Prisma and through a Kysely bound to it', async () => {
    const { prisma, statements } = fakePrisma();
    const rows = await prismaOperationHost(prisma).transaction(async ({ db }) =>
      db.selectNoFrom((eb) => eb.lit(1).as('one')).execute(),
    );
    expect(rows).toEqual([{ one: 1 }]);
    expect(statements).toEqual(['select 1 as "one"']);
  });

  it("reads V2's scopes, legacy and admin included", () => {
    const host = prismaOperationHost(fakePrisma().prisma);
    expect(host.hasScope(['shots:write'], 'shots:write')).toBe(true);
    expect(host.hasScope(['write'], 'shots:write')).toBe(true);
    expect(host.hasScope(['admin'], 'versions:write')).toBe(true);
    expect(host.hasScope(['shots:read'], 'shots:write')).toBe(false);
  });

  it("answers V2's project refusals with the operation's intent", async () => {
    const host = prismaOperationHost(fakePrisma().prisma);
    const caller = { userId: 3, role: 'ARTIST' };
    resolveProjectAccess.mockResolvedValue('granted');
    await expect(host.assertProjectAccess(caller, 7, 'write')).resolves.toBeUndefined();
    expect(resolveProjectAccess).toHaveBeenCalledWith(3, 'ARTIST', 7, { intent: 'write' });

    resolveProjectAccess.mockResolvedValue('insufficient-role');
    const refusal = await host.assertProjectAccess(caller, 7, 'write').catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(AppError);
    expect(refusal).toMatchObject({ statusCode: 403, code: 'ROLE_FORBIDDEN' });

    resolveProjectAccess.mockResolvedValue('unavailable');
    await expect(host.assertProjectAccess(caller, 7, 'read')).rejects.toMatchObject({ statusCode: 404 });
  });
});

describe('core operation registry', () => {
  it('holds the core operations, plus the ones a test adds', () => {
    expect(buildOperationRegistry().list()).toEqual(CORE_OPERATIONS);
  });
});
