// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

/**
 * Static check: queue declarations and worker files agree.
 *
 * The OCIO bake queue was declared in its own module, outside `QUEUE_NAMES`: it had no metrics label, was
 * not closed with the other queues and no test linked it to a worker. This test reads the sources and checks:
 * - every queue argument of a `jobQueue.<method>(` call in `src/` comes from `QUEUE_NAMES` (or a local or
 *   map holding one), never a string literal;
 * - every queue in `QUEUE_NAMES` has its definition in `QUEUE_LABELS`, is consumed by exactly one worker
 *   file, and no worker reads an unknown queue;
 * - only the pg-boss adapter imports `pg-boss`, and nothing imports `bullmq` any more: the library stays
 *   behind the `JobQueue` port.
 */

const SRC_DIR = path.join(import.meta.dirname, '..');

function sources(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) out.push(...sources(full));
    else if (name.endsWith('.ts') && !name.includes('.test.') && !name.endsWith('.d.ts')) out.push(full);
  }
  return out;
}

/** The `JobQueue` methods whose first argument is a queue name. */
const QUEUE_METHODS = [
  'enqueue',
  'work',
  'schedule',
  'unschedule',
  'schedules',
  'counts',
  'list',
  'getJob',
  'retry',
  'remove',
  'cleanFailed',
];

/** First argument of every `jobQueue.<method>(` / `jobQueue.<method><…>(` call: the queue name expression. */
function portCalls(src: string, methods: readonly string[] = QUEUE_METHODS): string[] {
  const re = new RegExp(String.raw`\bjobQueue\s*\.(?:${methods.join('|')})\b(?:<[^(]*>)?\(\s*([^,)]+)`, 'g');
  return [...src.matchAll(re)].flatMap((m) => (m[1] ? [m[1].trim()] : []));
}

/** A queue name taken from `QUEUE_NAMES`, a local copy of one, or the dashboard map (`QUEUES[…]`). */
const NAMED_QUEUE = /^(QUEUE_NAMES\.\w+|queue|definition\.name|QUEUES\[.*)$/;

const queuesSource = readFileSync(path.join(SRC_DIR, 'lib', 'queues.ts'), 'utf8');
const namesBlock = /export const QUEUE_NAMES = \{([^}]*)\}/.exec(queuesSource)?.[1] ?? '';
const declaredKeys = [...namesBlock.matchAll(/^\s*(\w+):/gm)].flatMap((m) => (m[1] ? [m[1]] : []));

describe('queue and worker wiring', () => {
  it('reads the QUEUE_NAMES declaration', () => {
    expect(declaredKeys.length).toBeGreaterThanOrEqual(8);
  });

  const all = sources(SRC_DIR).map((file) => ({
    file: path.relative(SRC_DIR, file).replace(/\\/g, '/'),
    src: readFileSync(file, 'utf8'),
  }));

  it('finds the port calls it checks', () => {
    expect(all.flatMap(({ src }) => portCalls(src)).length).toBeGreaterThanOrEqual(20);
  });

  it('every queue is named through QUEUE_NAMES, never a literal', () => {
    const offenders = all.flatMap(({ file, src }) =>
      portCalls(src)
        .filter((arg) => !NAMED_QUEUE.test(arg))
        .map((arg) => `${file}: ${arg}`),
    );
    expect(offenders).toEqual([]);
  });

  it('every queue of QUEUE_NAMES has its definition in QUEUE_LABELS', () => {
    const labelsBlock = /export const QUEUE_LABELS = \{([^}]*)\}/.exec(queuesSource)?.[1] ?? '';
    const definitionVars = [...labelsBlock.matchAll(/:\s*(\w+),/g)].flatMap((m) => (m[1] ? [m[1]] : []));
    const definedKeys = definitionVars.flatMap((variable) => {
      const re = new RegExp(String.raw`const ${variable}: QueueDefinition = \{\s*name: QUEUE_NAMES\.(\w+)`);
      const key = re.exec(queuesSource)?.[1];
      return key ? [key] : [];
    });
    expect(definedKeys.sort()).toEqual([...declaredKeys].sort());
  });

  it('only the pg-boss adapter imports pg-boss, and nothing imports bullmq', () => {
    const importers = (library: string) =>
      all.filter(({ src }) => src.includes(`from '${library}'`)).map(({ file }) => file);
    expect(importers('pg-boss')).toEqual(['lib/job-queue/pg-boss-job-queue.ts']);
    expect(importers('bullmq')).toEqual([]);
  });

  const workerReads = all
    .filter(({ file }) => file.startsWith('workers/'))
    .flatMap(({ file, src }) =>
      portCalls(src, ['work']).map((arg) => ({ file, key: arg.replace(/^QUEUE_NAMES\./, '') })),
    );

  for (const key of declaredKeys) {
    it(`QUEUE_NAMES.${key} is consumed by exactly one worker`, () => {
      expect(workerReads.filter((w) => w.key === key).map((w) => w.file)).toHaveLength(1);
    });
  }

  it('no worker reads a queue missing from QUEUE_NAMES', () => {
    expect(workerReads.filter((w) => !declaredKeys.includes(w.key))).toEqual([]);
  });
});
