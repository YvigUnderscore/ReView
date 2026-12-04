// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';

const tx = {
  episode: { createManyAndReturn: vi.fn() },
  sequence: { createManyAndReturn: vi.fn(), update: vi.fn(), updateMany: vi.fn() },
  shot: { createManyAndReturn: vi.fn(), update: vi.fn(), updateMany: vi.fn() },
  task: { createMany: vi.fn(), update: vi.fn(), updateMany: vi.fn() },
};

/** Honest `updateMany`: it returns the number of rows it claims to have touched. */
const countsMatched = (args: { where: { id: { in: number[] } } }) =>
  Promise.resolve({ count: args.where.id.in.length });

vi.mock('../lib/prisma.js', () => ({
  prisma: {
    project: { findFirst: vi.fn() },
    episode: { findMany: vi.fn() },
    sequence: { findMany: vi.fn() },
    shot: { findMany: vi.fn() },
    task: { findMany: vi.fn() },
    user: { findMany: vi.fn() },
    $transaction: vi.fn(),
  },
}));
vi.mock('../lib/projectGuard.js', () => ({ assertProjectWritable: vi.fn() }));
vi.mock('./AuditService.js', () => ({ logAudit: vi.fn() }));
vi.mock('./SocketService.js', () => ({ emitToProject: vi.fn() }));
vi.mock('./PipelineStatusService.js', () => ({ listForProject: vi.fn() }));
vi.mock('./DepartmentService.js', () => ({ listForProject: vi.fn() }));

import { prisma } from '../lib/prisma.js';
import { parseProjectCsv } from '../lib/projectCsvParse.js';
import * as DepartmentService from './DepartmentService.js';
import * as PipelineStatusService from './PipelineStatusService.js';
import { commit, preview, template } from './ProjectImportService.js';

type Reader = Mock<(args?: unknown) => Promise<unknown>>;
type TxRunner = Mock<(run: (client: typeof tx) => Promise<void>, options?: unknown) => Promise<void>>;

const mocked = prisma as unknown as {
  project: { findFirst: Reader };
  episode: { findMany: Reader };
  sequence: { findMany: Reader };
  shot: { findMany: Reader };
  task: { findMany: Reader };
  user: { findMany: Reader };
  $transaction: TxRunner;
};

beforeEach(() => {
  vi.clearAllMocks();
  mocked.project.findFirst.mockResolvedValue({ id: 1, startFrame: 1001, episodesEnabled: false });
  mocked.episode.findMany.mockResolvedValue([]);
  mocked.sequence.findMany.mockResolvedValue([]);
  mocked.shot.findMany.mockResolvedValue([]);
  mocked.task.findMany.mockResolvedValue([]);
  mocked.user.findMany.mockResolvedValue([
    { id: 40, email: 'mia@studio.tld', name: 'Mia Okafor', username: 'mia', firstName: null, lastName: null },
  ]);
  vi.mocked(PipelineStatusService.listForProject).mockResolvedValue([]);
  vi.mocked(DepartmentService.listForProject).mockResolvedValue([]);
  tx.episode.createManyAndReturn.mockResolvedValue([]);
  tx.sequence.createManyAndReturn.mockResolvedValue([]);
  tx.shot.createManyAndReturn.mockResolvedValue([]);
  tx.task.createMany.mockResolvedValue({ count: 0 });
  tx.sequence.updateMany.mockImplementation(countsMatched);
  tx.shot.updateMany.mockImplementation(countsMatched);
  tx.task.updateMany.mockImplementation(countsMatched);
  mocked.$transaction.mockImplementation(async (fn: (c: typeof tx) => Promise<void>) => fn(tx));
});

describe('template', () => {
  it('reads back through the import: the template is a valid file', () => {
    const parse = parseProjectCsv(template());
    expect(parse.issues).toEqual([]);
    expect(parse.entries.map((e) => e.shot)).toEqual(['SH0010', 'SH0020']);
    expect(parse.entries[0]).toMatchObject({ episode: 'EP01', sequence: 'SQ010', startFrame: 1001 });
    expect(parse.entries[0]!.tasks[0]).toMatchObject({ name: 'Anim', department: 'ANIMATION' });
  });
});

describe('preview', () => {
  it('writes nothing and returns the plan', async () => {
    const report = await preview(1, 'sequence,shot,tasks\nSQ010,SH0010,Anim');
    expect(report.committed).toBe(false);
    expect(mocked.$transaction).not.toHaveBeenCalled();
    expect(report.counts).toMatchObject({ sequencesToCreate: 1, shotsToCreate: 1, tasksToCreate: 1 });
    expect(report.columns.map((c) => c.field)).toEqual(['sequence', 'shot', 'task']);
  });

  it('bounds the report and flags it', async () => {
    const lines = ['shot'];
    for (let i = 0; i < 1200; i++) lines.push(`SH${String(i).padStart(4, '0')}`);
    const report = await preview(1, lines.join('\n'));
    expect(report.counts.shotsToCreate).toBe(1200);
    expect(report.rows).toHaveLength(1000);
    expect(report.truncated).toBe(true);
  });
});

describe('commit', () => {
  const user = { id: 9, role: 'ADMIN' as const };

  it('writes in batches within a bounded transaction', async () => {
    tx.sequence.createManyAndReturn.mockResolvedValue([{ id: 3, code: 'SQ010' }]);
    tx.shot.createManyAndReturn.mockResolvedValue([{ id: 8, code: 'SH0010', sequenceId: 3 }]);

    const report = await commit(user, 1, 'sequence,shot,tasks\nSQ010,SH0010,Anim');

    expect(report.committed).toBe(true);
    expect(mocked.$transaction).toHaveBeenCalledWith(expect.any(Function), {
      timeout: 120_000,
      maxWait: 15_000,
    });
    expect(tx.sequence.createManyAndReturn).toHaveBeenCalledTimes(1);
    expect(tx.shot.createManyAndReturn).toHaveBeenCalledTimes(1);
    // The task is attached to the just-created shot, by its (sequence, code) pair.
    expect(tx.task.createMany).toHaveBeenCalledWith({
      data: [expect.objectContaining({ shotId: 8, name: 'Anim' })],
    });
  });

  it('splits grouped writes beyond the batch size', async () => {
    const lines = ['shot'];
    for (let i = 0; i < 1100; i++) lines.push(`SH${String(i).padStart(4, '0')}`);
    await commit(user, 1, lines.join('\n'));
    expect(tx.shot.createManyAndReturn).toHaveBeenCalledTimes(3);
  });

  it('rewrites nothing when the file is replayed', async () => {
    mocked.sequence.findMany.mockResolvedValue([{ id: 3, code: 'SQ010', episodeId: null, deletedAt: null }]);
    mocked.shot.findMany.mockResolvedValue([
      {
        id: 8,
        code: 'SH0010',
        sequenceId: 3,
        name: 'SH0010',
        description: null,
        startFrame: null,
        endFrame: null,
        pipelineStatusId: null,
        order: 0,
        deletedAt: null,
      },
    ]);
    mocked.task.findMany.mockResolvedValue([
      {
        id: 11,
        shotId: 8,
        name: 'Anim',
        department: null,
        departmentId: null,
        pipelineStatusId: null,
        assigneeId: null,
        startDate: null,
        dueDate: null,
      },
    ]);

    const report = await commit(user, 1, 'sequence,shot,tasks\nSQ010,SH0010,Anim');

    expect(report.counts).toMatchObject({ shotsUnchanged: 1, tasksUnchanged: 1, shotsToCreate: 0 });
    expect(tx.shot.createManyAndReturn).not.toHaveBeenCalled();
    expect(tx.shot.update).not.toHaveBeenCalled();
    expect(tx.shot.updateMany).not.toHaveBeenCalled();
    expect(tx.task.update).not.toHaveBeenCalled();
    expect(tx.task.updateMany).not.toHaveBeenCalled();
    expect(tx.task.createMany).not.toHaveBeenCalled();
  });

  it('writes task dates at midnight UTC', async () => {
    tx.shot.createManyAndReturn.mockResolvedValue([{ id: 8, code: 'SH0010', sequenceId: null }]);
    await commit(user, 1, 'shot,tasks,due_date\nSH0010,Anim,15/09/2026');
    expect(tx.task.createMany).toHaveBeenCalledWith({
      data: [expect.objectContaining({ dueDate: new Date('2026-09-15T00:00:00.000Z') })],
    });
  });
});
