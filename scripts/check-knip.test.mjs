// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, expect, it } from 'vitest';
import { compareWithBaseline, countFindings, lowerBaseline, parseReport } from './check-knip.mjs';

const issue = (file, fields) => ({ file, exports: [], types: [], files: [], devDependencies: [], ...fields });

describe('countFindings', () => {
  it('counts each issue type per file, under a knip/ rule', () => {
    const report = {
      issues: [
        issue('a.ts', { exports: [{ name: 'x' }, { name: 'y' }], types: [{ name: 'T' }] }),
        issue('package.json', { devDependencies: [{ name: 'left-pad' }] }),
      ],
    };
    expect(countFindings(report)).toEqual([
      { rule: 'knip/devDependencies', file: 'package.json', count: 1 },
      { rule: 'knip/exports', file: 'a.ts', count: 2 },
      { rule: 'knip/types', file: 'a.ts', count: 1 },
    ]);
  });

  it('counts object-shaped groups by key and skips empty ones', () => {
    const report = { issues: [issue('b.ts', { duplicates: { 0: [], 1: [] }, enumMembers: {} })] };
    expect(countFindings(report)).toEqual([{ rule: 'knip/duplicates', file: 'b.ts', count: 2 }]);
  });
});

describe('compareWithBaseline', () => {
  const baseline = [
    { rule: 'knip/exports', file: 'a.ts', count: 2 },
    { rule: 'semgrep/env', file: 'a.ts', count: 5 },
  ];

  it('accepts counts equal to the baseline', () => {
    const current = [{ rule: 'knip/exports', file: 'a.ts', count: 2 }];
    expect(compareWithBaseline(baseline, current)).toEqual({ increased: [], decreased: [] });
  });

  it('fails a count above its baseline and a file with no entry', () => {
    const current = [
      { rule: 'knip/exports', file: 'a.ts', count: 3 },
      { rule: 'knip/files', file: 'new.ts', count: 1 },
    ];
    expect(compareWithBaseline(baseline, current).increased).toEqual([
      { rule: 'knip/exports', file: 'a.ts', count: 3, allowed: 2 },
      { rule: 'knip/files', file: 'new.ts', count: 1, allowed: 0 },
    ]);
  });

  it('reports a count that went down, so the baseline follows it', () => {
    expect(compareWithBaseline(baseline, []).decreased).toEqual([
      { rule: 'knip/exports', file: 'a.ts', count: 0, allowed: 2 },
    ]);
  });

  it('ignores the entries of other rules', () => {
    expect(compareWithBaseline(baseline, []).decreased.map((e) => e.rule)).not.toContain('semgrep/env');
  });
});

describe('lowerBaseline', () => {
  it('lowers knip entries, drops the ones at zero and keeps other rules', () => {
    const baseline = [
      { rule: 'knip/exports', file: 'a.ts', count: 3 },
      { rule: 'knip/files', file: 'b.ts', count: 1 },
      { rule: 'semgrep/env', file: 'a.ts', count: 5 },
    ];
    const current = [{ rule: 'knip/exports', file: 'a.ts', count: 1 }];
    expect(lowerBaseline(baseline, current)).toEqual([
      { rule: 'knip/exports', file: 'a.ts', count: 1 },
      { rule: 'semgrep/env', file: 'a.ts', count: 5 },
    ]);
  });

  it('refuses to raise the baseline', () => {
    expect(() => lowerBaseline([], [{ rule: 'knip/files', file: 'c.ts', count: 1 }])).toThrow(/raise/);
  });
});

describe('parseReport', () => {
  it('finds the JSON line among the logs of config files', () => {
    expect(parseReport('◇ injected env (0) from .env\n{"issues":[]}\n')).toEqual({ issues: [] });
  });

  it('fails loudly when knip printed no report', () => {
    expect(() => parseReport('ERROR: something')).toThrow(/no JSON report/);
  });
});
