// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Guardrails on continuous integration.
 *
 * The `scripts/validate.sh` suite is a protected principle: CI must replay it as it is, never a subset.
 * These checks lock down what a YAML file cannot say about itself — that the command is neither truncated
 * nor neutralised by a `|| true`, that the workspace is indeed installed (the notice freshness check reads
 * `node_modules`), that the Node version does not drift from that of the runtime images, and that `.github/`
 * is not re-ignored (the default flagged by the audit of 2026-08-21: a workflow present but never committed).
 *
 * Deliberately textual reading: no YAML parser is declared among the repository's dependencies, and adding
 * one for a configuration test would be disproportionate.
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => readFileSync(path.join(ROOT, rel), 'utf8');

/** Strips the comment lines: we check the configuration, not what it says about itself. */
export function stripComments(text) {
  return text
    .split('\n')
    .filter((line) => !line.trim().startsWith('#'))
    .join('\n');
}

const WORKFLOW = stripComments(read('.github/workflows/validate.yml'));

/** The parts of the suite, as validate.sh declares them (`PARTS="checks backend …"`). */
const PARTS = /^PARTS="([^"]+)"$/m.exec(read('scripts/validate.sh'))?.[1].split(' ') ?? [];

/**
 * Isolates the block of a job: from its key (two spaces of indentation) up to the next key at
 * the same level, or the end of the file.
 */
export function jobBlock(text, id) {
  const start = text.indexOf(`\n  ${id}:\n`);
  if (start === -1) return null;
  const rest = text.slice(start + 1);
  const next = rest.slice(1).search(/\n {2}[a-z][\w-]*:\n/);
  return next === -1 ? rest : rest.slice(0, next + 1);
}

/** Node major version required by an image (`FROM node:26-slim@sha256:…` → `26`). */
export function dockerNodeMajor(dockerfile) {
  return dockerfile.match(/^FROM node:(\d+)/m)?.[1] ?? null;
}

describe('validation workflow', () => {
  it('triggers on push and pull request', () => {
    expect(WORKFLOW).toMatch(/^on:$/m);
    expect(WORKFLOW).toMatch(/^ {2}push:$/m);
    expect(WORKFLOW).toMatch(/^ {2}pull_request:$/m);
  });

  it('only asks to read the repository', () => {
    expect(WORKFLOW).toMatch(/^permissions:\n {2}contents: read$/m);
  });

  it('defines one job per part, the Python client and the gate', () => {
    for (const id of [...PARTS, 'python-client', 'validation']) {
      expect(jobBlock(WORKFLOW, id), id).not.toBeNull();
    }
  });

  it('runs every part of the suite exactly once, never a subset of a part', () => {
    // The parts never overlap (validate.sh): running each one once is running the whole suite.
    expect(PARTS).toEqual(['checks', 'backend', 'frontend', 'e2e']);
    const invocations = WORKFLOW.split('\n').filter((line) => line.includes('scripts/validate.sh'));
    expect(invocations).toHaveLength(PARTS.length);
    for (const part of PARTS) {
      const options = part === 'backend' ? ' --with-integration' : '';
      expect(jobBlock(WORKFLOW, part)).toMatch(
        new RegExp(`^ +run: bash scripts/validate\\.sh --part=${part}${options}$`, 'm'),
      );
    }
  });

  it('makes every job blocking', () => {
    expect(WORKFLOW).not.toMatch(/continue-on-error/);
  });

  it('gates the merge on every other job, even when one fails', () => {
    const gate = jobBlock(WORKFLOW, 'validation');
    expect(gate).toMatch(/^ {4}if: always\(\)$/m);
    const needs = /^ {4}needs: \[([^\]]+)\]$/m
      .exec(gate)?.[1]
      .split(',')
      .map((s) => s.trim());
    expect(needs?.sort()).toEqual([...PARTS, 'python-client'].sort());
    expect(gate).toMatch(/if \[ "\$result" != "success" \]; then/);
  });

  it('installs the packages each part needs from the lockfiles', () => {
    // One root lockfile: a job installs the whole workspace, or one package with `--filter`.
    const installs = {
      checks: 'run: pnpm install --frozen-lockfile\n',
      backend: 'run: pnpm install --frozen-lockfile\n',
      frontend: 'run: pnpm install --frozen-lockfile --filter @review/web\n',
      e2e: 'run: pnpm install --frozen-lockfile\n',
    };
    for (const [id, command] of Object.entries(installs)) {
      const block = jobBlock(WORKFLOW, id);
      expect(block, id).toContain(command);
      expect(block, id).not.toMatch(/run: pnpm install[^\n]*\n +working-directory:/);
    }
    // An install allowed to rewrite the lockfile would make the freshness of the notices mean
    // nothing; npm would not even read the pnpm lockfile.
    expect(WORKFLOW).not.toMatch(/run: npm (ci|install)/);
    expect(WORKFLOW).not.toMatch(/run: pnpm install(?! --frozen-lockfile)/);
  });

  it('installs ruff where the Python checks run', () => {
    expect(jobBlock(WORKFLOW, 'checks')).toMatch(/pip install "ruff==/);
  });

  it('provides Postgres, Redis and MinIO with their counterpart on the job side', () => {
    for (const id of ['backend', 'e2e']) {
      const block = jobBlock(WORKFLOW, id);
      expect(block, id).toMatch(/image: postgres:/);
      expect(block, id).toMatch(/image: redis:/);
      expect(block, id).toMatch(/pnpm exec prisma migrate deploy/);
    }
    // The drift check runs in the backend part, which has the database: there it must not skip.
    expect(jobBlock(WORKFLOW, 'backend')).toMatch(/REVIEW_REQUIRE_DRIFT_CHECK: '1'/);
  });

  it('tests the PostgreSQL 18 that studios run, pinned as in docker-compose.yml', () => {
    // The stack baseline is PostgreSQL 18; CI must test the exact image (tag and digest) the
    // compose file ships, or a green run says nothing about what a studio starts.
    const compose = read('docker-compose.yml');
    const pinned = /^ {4}image: (postgres:18\.\d+-alpine@sha256:[0-9a-f]{64})$/m.exec(compose);
    expect(pinned).not.toBeNull();
    for (const id of ['backend', 'e2e']) {
      expect(jobBlock(WORKFLOW, id), id).toContain(`image: ${pinned[1]}`);
    }
    // 18+ keeps its data in /var/lib/postgresql/<major>/docker: mounting the old data path
    // would leave the database in the container layer, lost on the next recreate.
    expect(compose).toMatch(/^ {6}- pgdata:\/var\/lib\/postgresql$/m);
  });

  it('tests the MinIO that studios run, pinned as in docker-compose.yml', () => {
    // The job pulled `minio/minio:latest`: the day this repository left Docker Hub, it fell over
    // on its own, while the compose file pointed to a different version from the one tested.
    const pinned = /^ {4}image: (\S+):\$\{MINIO_VERSION:-([^}]+)\}$/m.exec(read('docker-compose.yml'));
    expect(pinned).not.toBeNull();
    for (const id of ['backend', 'e2e']) {
      const block = jobBlock(WORKFLOW, id);
      expect(block, id).toContain(`${pinned[1]}:${pinned[2]} server /data`);
      // The bucket is created with the `mc` of the server image, not with a second image.
      expect(block, id).toMatch(/docker exec [^\n]*\\\n +minio mc mb /);
    }
  });

  it('follows the Node version of the runtime images', () => {
    const backend = dockerNodeMajor(read('apps/server/Dockerfile'));
    const frontend = dockerNodeMajor(read('apps/web/Dockerfile'));
    expect(backend).toBe(frontend);
    expect(WORKFLOW).toMatch(new RegExp(`^ +NODE_VERSION: '${backend}'$`, 'm'));
  });
});

/** Every `uses:` reference of a workflow, comments removed. */
export function actionRefs(text) {
  return [...text.matchAll(/^\s*(?:- )?uses: (\S+)/gm)].map((m) => m[1]);
}

describe('security tooling', () => {
  const SECURITY = stripComments(read('.github/workflows/security.yml'));
  const RELEASE = stripComments(read('.github/workflows/release.yml'));

  it('scans on push, pull request and a weekly schedule, read-only', () => {
    expect(SECURITY).toMatch(/^ {2}push:$/m);
    expect(SECURITY).toMatch(/^ {2}pull_request:$/m);
    expect(SECURITY).toMatch(/^ {2}schedule:$/m);
    expect(SECURITY).toMatch(/^permissions:\n {2}contents: read$/m);
  });

  it('blocks on findings', () => {
    // One lockfile for the whole pnpm workspace, at the repository root.
    expect(jobBlock(SECURITY, 'dependencies')).toMatch(/--lockfile=pnpm-lock.yaml/);
    expect(jobBlock(SECURITY, 'secrets')).toMatch(/sha256sum -c -/);
    // An OSV exception must expire: a permanent one would hide the advisory for good.
    expect(jobBlock(SECURITY, 'dependencies')).toMatch(/--config=osv-scanner\.toml/);
    const ignores = read('osv-scanner.toml').split('[[IgnoredVulns]]').slice(1);
    for (const entry of ignores) {
      expect(entry).toMatch(/^effectiveUntil = \d{4}-\d\d-\d\d$/m);
      expect(entry).toMatch(/^reason = ".+"$/m);
    }
    expect(SECURITY).not.toMatch(/continue-on-error|\|\| true/);
  });

  it('pins every action of the security and release workflows to a commit', () => {
    // A tag can be moved after the fact; these workflows run with publishing permissions.
    for (const ref of [...actionRefs(SECURITY), ...actionRefs(RELEASE)]) {
      expect(ref).toMatch(/@[0-9a-f]{40}$/);
    }
  });

  it('scans each release image before pushing it', () => {
    const images = jobBlock(RELEASE, 'images');
    const gate = images.indexOf('name: Scan the image (gate)');
    const push = images.indexOf('push: ${{ needs.guard.outputs.publish');
    expect(gate).toBeGreaterThan(-1);
    expect(push).toBeGreaterThan(gate);
    expect(images.slice(gate, push)).toMatch(/exit-code: '1'/);
  });

  it('pins every runner to an explicit Ubuntu release', () => {
    // `ubuntu-latest` moved to 26.04 under our feet and broke the Playwright install.
    for (const file of ['validate.yml', 'security.yml', 'release.yml']) {
      const runners = [...read(`.github/workflows/${file}`).matchAll(/runs-on: (\S+)/g)].map((m) => m[1]);
      expect(runners.length).toBeGreaterThan(0);
      for (const runner of runners) expect(runner).toMatch(/^ubuntu-\d\d\.\d\d$/);
    }
  });

  it('sends dependency updates to dev, never to main', () => {
    const renovate = read('.github/renovate.json5');
    expect(renovate).toMatch(/baseBranchPatterns: \['dev'\]/);
    expect(renovate).not.toMatch(/'main'/);
  });
});

describe('public repository tooling', () => {
  it('leaves .github committable', () => {
    const ignored = read('.gitignore')
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith('#'));
    expect(ignored.some((line) => line.replace(/^\/+|\/+$/g, '') === '.github')).toBe(false);
  });

  it('reminds the validation suite and the CLA in the pull request template', () => {
    const template = read('.github/pull_request_template.md');
    expect(template).toMatch(/scripts\/validate\.sh/);
    expect(template).toMatch(/CLA\.md/);
  });

  it('routes vulnerabilities to the security policy rather than to a public ticket', () => {
    expect(read('.github/ISSUE_TEMPLATE/bug_report.yml')).toMatch(/SECURITY\.md/);
    expect(read('SECURITY.md')).toMatch(/Report a vulnerability/);
  });
});
