// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

/**
 * Static check: queue declarations and worker files agree.
 *
 * The OCIO bake queue was declared in its own module, outside `QUEUE_NAMES`: it had no metrics label, was
 * not closed with the other queues and no test linked it to a worker. This test reads the sources (importing
 * them would open Redis connections) and checks both directions:
 * - every `new Queue(` and `new Worker(` in `src/` names its queue through `QUEUE_NAMES`, never a literal;
 * - every queue in `QUEUE_NAMES` is consumed by exactly one worker file, and no worker reads an unknown queue.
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

/** First argument of every `new Queue<…>(` / `new Worker<…>(` call: the queue name expression. */
function constructions(src: string, kind: 'Queue' | 'Worker'): string[] {
  const re = new RegExp(`new ${kind}\\b(?:<[^(]*>)?\\(\\s*([^,)]+)`, 'g');
  return [...src.matchAll(re)].flatMap((m) => (m[1] ? [m[1].trim()] : []));
}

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

  it('every queue and worker is named through QUEUE_NAMES', () => {
    const offenders = all.flatMap(({ file, src }) =>
      [...constructions(src, 'Queue'), ...constructions(src, 'Worker')]
        .filter((arg) => !/^QUEUE_NAMES\.\w+$/.test(arg))
        .map((arg) => `${file}: ${arg}`),
    );
    expect(offenders).toEqual([]);
  });

  const workerReads = all
    .filter(({ file }) => file.startsWith('workers/'))
    .flatMap(({ file, src }) =>
      constructions(src, 'Worker').map((arg) => ({ file, key: arg.replace(/^QUEUE_NAMES\./, '') })),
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
