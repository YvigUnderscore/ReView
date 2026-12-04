// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';

/**
 * PERF-10 — cost of the CSV import's updates, measured in **number of writes** emitted in the transaction.
 * This is the right unit: what hurts is not the duration of the import
 * but the time during which it holds its locks, and this time is proportional to the number of round trips
 * with PostgreSQL.
 */

const tx = {
  episode: { createManyAndReturn: vi.fn() },
  sequence: { createManyAndReturn: vi.fn(), update: vi.fn(), updateMany: vi.fn() },
  shot: { createManyAndReturn: vi.fn(), update: vi.fn(), updateMany: vi.fn() },
  task: { createMany: vi.fn(), update: vi.fn(), updateMany: vi.fn() },
};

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
vi.mock('./PipelineStatusService.js', () => ({ listForProject: vi.fn() }));
vi.mock('./DepartmentService.js', () => ({ listForProject: vi.fn() }));

import { prisma } from '../lib/prisma.js';
import * as DepartmentService from './DepartmentService.js';
import * as PipelineStatusService from './PipelineStatusService.js';
import { applyGroupedUpdates, commit } from './ProjectImportService.js';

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

const user = { id: 9, role: 'ADMIN' as const };

/** ISO day shifted by `offset` days from 1 September 2026. */
const day = (offset: number) => new Date(Date.UTC(2026, 8, 1 + offset)).toISOString().slice(0, 10);

interface ExistingShot {
  id: number;
  code: string;
  sequenceId: number;
  name: string;
  description: string | null;
  startFrame: number | null;
  endFrame: number | null;
  pipelineStatusId: number | null;
  order: number;
  deletedAt: Date | null;
}

/**
 * Project already in the database — `shots` shots, `tasksPerShot` tasks each — and the tracking CSV which
 * re-imports them by changing only one deadline. `dueFor` decides whether
 * the file carries the same date everywhere (sweep, the frequent case) or one per shot (re-scheduling).
 */
function fixture(shots: number, tasksPerShot: number, dueFor: (i: number) => string) {
  const existingShots: ExistingShot[] = [];
  const existingTasks: Record<string, unknown>[] = [];
  const lines = ['sequence,shot,tasks,due_date'];
  let taskId = 1;
  for (let i = 0; i < shots; i++) {
    const code = `SH${String(i).padStart(4, '0')}`;
    existingShots.push({
      id: 1000 + i,
      code,
      sequenceId: 3,
      name: code,
      description: null,
      startFrame: null,
      endFrame: null,
      pipelineStatusId: null,
      order: i,
      deletedAt: null,
    });
    const names = Array.from({ length: tasksPerShot }, (_, j) => `T${j}`);
    for (const name of names) {
      existingTasks.push({
        id: taskId++,
        shotId: 1000 + i,
        name,
        department: null,
        departmentId: null,
        pipelineStatusId: null,
        assigneeId: null,
        startDate: null,
        dueDate: null,
      });
    }
    lines.push(`SQ010,${code},${names.join('|')},${dueFor(i)}`);
  }
  mocked.shot.findMany.mockResolvedValue(existingShots);
  mocked.task.findMany.mockResolvedValue(existingTasks);
  return { csv: lines.join('\n'), taskCount: existingTasks.length };
}

type ManyCall = { where: { id: { in: number[] } }; data: Record<string, unknown> };

/** All the rows targeted by an entity's `updateMany`, in emission order. */
const writtenIds = (calls: unknown[][]) => calls.flatMap((c) => (c[0] as ManyCall).where.id.in);

/**
 * The grouping rendered row by row: `id → payload`. This is the shape the unit `update` calls used to write,
 * hence the one to compare to prove equivalence.
 */
function writtenPerRow(calls: unknown[][]): Map<number, unknown> {
  const out = new Map<number, unknown>();
  for (const call of calls) {
    const { where, data } = call[0] as ManyCall;
    for (const id of where.id.in) out.set(id, data);
  }
  return out;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocked.project.findFirst.mockResolvedValue({ id: 1, startFrame: 1001, episodesEnabled: false });
  mocked.episode.findMany.mockResolvedValue([]);
  mocked.sequence.findMany.mockResolvedValue([{ id: 3, code: 'SQ010', episodeId: null, deletedAt: null }]);
  mocked.shot.findMany.mockResolvedValue([]);
  mocked.task.findMany.mockResolvedValue([]);
  mocked.user.findMany.mockResolvedValue([]);
  vi.mocked(PipelineStatusService.listForProject).mockResolvedValue([]);
  vi.mocked(DepartmentService.listForProject).mockResolvedValue([]);
  tx.episode.createManyAndReturn.mockResolvedValue([]);
  tx.sequence.createManyAndReturn.mockResolvedValue([]);
  tx.shot.createManyAndReturn.mockResolvedValue([]);
  tx.task.createMany.mockResolvedValue({ count: 0 });
  const matched = (args: { where: { id: { in: number[] } } }) =>
    Promise.resolve({ count: args.where.id.in.length });
  tx.sequence.updateMany.mockImplementation(matched);
  tx.shot.updateMany.mockImplementation(matched);
  tx.task.updateMany.mockImplementation(matched);
  mocked.$transaction.mockImplementation(async (fn: (c: typeof tx) => Promise<void>) => fn(tx));
});

describe('CSV import: cost of updates', () => {
  it('re-scheduling (400 shots, 2,000 tasks, one deadline per shot): 2,000 writes → 400', async () => {
    const { csv, taskCount } = fixture(400, 5, (i) => day(i));
    const report = await commit(user, 1, csv);

    expect(taskCount).toBe(2000);
    expect(report.counts.tasksToUpdate).toBe(2000); // 2,000 `tx.task.update` before the fix
    expect(tx.task.update).not.toHaveBeenCalled();
    // One write per distinct deadline: the five tasks of a shot share theirs.
    expect(tx.task.updateMany).toHaveBeenCalledTimes(400);
    // And exactly the same rows as before, no more and no fewer.
    expect(writtenIds(tx.task.updateMany.mock.calls)).toHaveLength(2000);
    expect(new Set(writtenIds(tx.task.updateMany.mock.calls)).size).toBe(2000);

    // Output equivalence, deduced from the file and not from the implementation: task number `id` belongs to
    // shot `(id - 1) / 5`, whose deadline the CSV carries.
    const written = writtenPerRow(tx.task.updateMany.mock.calls);
    const expected = new Map(
      Array.from({ length: 2000 }, (_, i) => [
        i + 1,
        { dueDate: new Date(`${day(Math.floor(i / 5))}T00:00:00.000Z`) },
      ]),
    );
    expect(written).toEqual(expected);
  });

  it('homogeneous sweep (same deadline everywhere): 2,000 writes → 4 batches of 500', async () => {
    const { csv } = fixture(400, 5, () => day(0));
    await commit(user, 1, csv);
    expect(tx.task.updateMany).toHaveBeenCalledTimes(4);
    expect(writtenIds(tx.task.updateMany.mock.calls)).toHaveLength(2000);
  });

  it('writes the date at midnight UTC, once for the whole group', async () => {
    const { csv } = fixture(3, 2, () => '15/09/2026');
    await commit(user, 1, csv);
    expect(tx.task.updateMany).toHaveBeenCalledTimes(1);
    expect(tx.task.updateMany).toHaveBeenCalledWith({
      where: { id: { in: [1, 2, 3, 4, 5, 6] } },
      data: { dueDate: new Date('2026-09-15T00:00:00.000Z') },
    });
  });

  it('also groups shots: a single updateMany for a common rename', async () => {
    fixture(3, 1, () => day(0));
    const lines = ['sequence,shot,name'];
    for (let i = 0; i < 3; i++) lines.push(`SQ010,SH${String(i).padStart(4, '0')},Rooftop`);
    await commit(user, 1, lines.join('\n'));
    expect(tx.shot.update).not.toHaveBeenCalled();
    expect(tx.shot.updateMany).toHaveBeenCalledTimes(1);
    expect(tx.shot.updateMany).toHaveBeenCalledWith({
      where: { id: { in: [1000, 1001, 1002] } },
      data: { name: 'Rooftop' },
    });
  });

  it('groups the attachment of sequences to an episode', async () => {
    mocked.project.findFirst.mockResolvedValue({ id: 1, startFrame: 1001, episodesEnabled: true });
    mocked.episode.findMany.mockResolvedValue([{ id: 20, code: 'EP01', deletedAt: null }]);
    mocked.sequence.findMany.mockResolvedValue([
      { id: 3, code: 'SQ010', episodeId: null, deletedAt: null },
      { id: 4, code: 'SQ020', episodeId: null, deletedAt: null },
    ]);
    tx.shot.createManyAndReturn.mockResolvedValue([]);

    await commit(user, 1, 'episode,sequence,shot\nEP01,SQ010,SH0010\nEP01,SQ020,SH0020');

    expect(tx.sequence.update).not.toHaveBeenCalled();
    expect(tx.sequence.updateMany).toHaveBeenCalledTimes(1);
    expect(tx.sequence.updateMany).toHaveBeenCalledWith({
      where: { id: { in: [3, 4] } },
      data: { episodeId: 20 },
    });
  });

  it('a row that vanished between the plan and the write aborts the import', async () => {
    const { csv } = fixture(3, 1, () => day(0));
    tx.task.updateMany.mockResolvedValue({ count: 2 }); // one of the three rows no longer exists
    await expect(commit(user, 1, csv)).rejects.toMatchObject({ code: 'IMPORT_RACE', statusCode: 409 });
  });
});

describe('applyGroupedUpdates', () => {
  const write = (seen: { ids: number[]; data: unknown }[]) => (ids: number[], data: unknown) => {
    seen.push({ ids, data });
    return Promise.resolve({ count: ids.length });
  };

  it('does nothing without an update', async () => {
    const seen: { ids: number[]; data: unknown }[] = [];
    await applyGroupedUpdates([], write(seen), 'Task');
    expect(seen).toEqual([]);
  });

  it('groups regardless of the order of the payload keys', async () => {
    const seen: { ids: number[]; data: unknown }[] = [];
    await applyGroupedUpdates(
      [
        { id: 1, data: { name: 'a', order: 2 } },
        { id: 2, data: { order: 2, name: 'a' } },
      ],
      write(seen),
      'Shot',
    );
    expect(seen).toHaveLength(1);
    expect(seen[0]!.ids).toEqual([1, 2]);
  });

  it('closes the batch when an identifier comes back, so that the last write wins', async () => {
    const seen: { ids: number[]; data: unknown }[] = [];
    await applyGroupedUpdates(
      [
        { id: 1, data: { name: 'a' } },
        { id: 2, data: { name: 'b' } },
        { id: 1, data: { name: 'c' } },
      ],
      write(seen),
      'Shot',
    );
    // The first two leave together, the retake on id 1 comes after: the order that decides the final value is
    // preserved.
    expect(seen.map((s) => s.ids)).toEqual([[1], [2], [1]]);
    expect(seen.at(-1)!.data).toEqual({ name: 'c' });
  });

  it('splits a group beyond 500 identifiers', async () => {
    const seen: { ids: number[]; data: unknown }[] = [];
    const updates = Array.from({ length: 1200 }, (_, i) => ({ id: i + 1, data: { name: 'a' } }));
    await applyGroupedUpdates(updates, write(seen), 'Shot');
    expect(seen.map((s) => s.ids.length)).toEqual([500, 500, 200]);
  });
});
