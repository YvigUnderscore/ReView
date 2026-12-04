// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, expect, it, vi, beforeEach } from 'vitest';

vi.mock('../lib/prisma.js', () => ({
  prisma: { setting: { findUnique: vi.fn() } },
}));

import express from 'express';
import request from 'supertest';
import docsRoutes from './docs.routes.js';
import { prisma } from '../lib/prisma.js';

const findUnique = vi.mocked(prisma.setting.findUnique);
const app = express().use('/api', docsRoutes);

beforeEach(() => vi.clearAllMocks());

/**
 * `/api/docs` is served without authentication: it is a network surface in the sense of AGPL §13, just
 * like the login page. It must therefore carry the legal notice and the offer of the corresponding source code.
 */
describe('GET /api/docs — public surface', () => {
  it('carries copyright, license, no-warranty notice and source link', async () => {
    findUnique.mockResolvedValue({ value: 'https://git.studio.tld/review' } as never);
    const res = await request(app).get('/api/docs');
    expect(res.status).toBe(200);
    expect(res.text).toContain('Copyright © 2026 Yvig Bidon');
    expect(res.text).toContain('AGPL-3.0');
    // The notice is rendered in the base language, like the rest of the product: it was hard-coded in
    // French, and therefore said something different from the same notice on the front end.
    expect(res.text).toContain('with no warranty');
    expect(res.text).toContain('>Source code</a>');
    expect(res.text).toContain('href="https://git.studio.tld/review"');
  });

  it("renders the legal notice in the reader's language", async () => {
    findUnique.mockResolvedValue(null);
    const fr = await request(app).get('/api/docs').set('Accept-Language', 'fr');
    expect(fr.text).toContain('Logiciel libre');
    expect(fr.text).toContain('>Code source</a>');
    expect(fr.text).toContain('<html lang="fr">');

    const ja = await request(app).get('/api/docs').set('Accept-Language', 'ja,en;q=0.5');
    expect(ja.text).toContain('ソースコード');
    expect(ja.text).toContain('<html lang="ja">');
  });

  it('declares Vary: Accept-Language, otherwise a cache serves one language to everyone', async () => {
    findUnique.mockResolvedValue(null);
    const res = await request(app).get('/api/docs');
    expect(res.headers.vary).toContain('Accept-Language');
  });

  it('falls back to the upstream repository when the studio setting is empty', async () => {
    findUnique.mockResolvedValue(null);
    const res = await request(app).get('/api/docs');
    expect(res.text).toContain('href="https://github.com/YvigUnderscore/ReView"');
  });

  it('does not inject a hostile setting URL into the href attribute', async () => {
    findUnique.mockResolvedValue({ value: 'javascript:alert(1)' } as never);
    const res = await request(app).get('/api/docs');
    expect(res.text).not.toContain('javascript:');
    expect(res.text).toContain('href="https://github.com/YvigUnderscore/ReView"');
  });

  it('pins Scalar to an exact version and checks its fingerprint', async () => {
    findUnique.mockResolvedValue(null);
    const res = await request(app).get('/api/docs');
    const tag = /<script src="([^"]+)" integrity="([^"]+)" crossorigin="anonymous"><\/script>/.exec(res.text);
    expect(tag).not.toBeNull();
    const [, src, integrity] = tag!;
    // `@latest` implicit means tomorrow's code, unreviewed: the version must be in the URL.
    expect(src).toMatch(/@scalar\/api-reference@\d+\.\d+\.\d+\//);
    expect(src).not.toMatch(/@scalar\/api-reference(["/]|@latest)/);
    expect(integrity).toMatch(/^sha(256|384|512)-[A-Za-z0-9+/]+={0,2}$/);
  });

  it('no longer allows inline script and bounds the source to the pinned package', async () => {
    findUnique.mockResolvedValue(null);
    const res = await request(app).get('/api/docs');
    const header = String(res.headers['content-security-policy']);
    const directives = Object.fromEntries(
      header
        .split(';')
        .map((d) => d.trim())
        .map((d) => [d.split(' ')[0], d]),
    ) as Record<string, string>;

    expect(directives['script-src']).not.toContain("'unsafe-inline'");
    expect(directives['script-src']).toContain('/npm/@scalar/api-reference@');
    // The whole CDN is no longer a script source: only this version is.
    expect(directives['script-src']).not.toMatch(/cdn\.jsdelivr\.net\s*($|;)/);
    // No more "any https" (the bare scheme, without host) for fonts or images.
    expect(directives['font-src']).not.toMatch(/\shttps:(\s|$)/);
    expect(directives['img-src']).not.toMatch(/\shttps:(\s|$)/);
    expect(directives['connect-src']).toBe("connect-src 'self'");
    expect(directives['object-src']).toBe("object-src 'none'");
    expect(directives['frame-ancestors']).toBe("frame-ancestors 'none'");
  });

  it('draws a nonce per response, and it is the one on the inline tag', async () => {
    findUnique.mockResolvedValue(null);
    const first = await request(app).get('/api/docs');
    const second = await request(app).get('/api/docs');
    const nonceOf = (res: { headers: Record<string, unknown> }) =>
      /'nonce-([^']+)'/.exec(String(res.headers['content-security-policy']))?.[1] ?? '';

    expect(first.text).toContain(`<script nonce="${nonceOf(first)}" id="api-reference"`);
    expect(nonceOf(first)).not.toBe(nonceOf(second));
  });

  it('declares the license in the OpenAPI document, which is also public', async () => {
    const res = await request(app).get('/api/openapi.json');
    expect(res.status).toBe(200);
    expect(res.body.info.license).toEqual({
      name: 'AGPL-3.0-or-later',
      url: 'https://www.gnu.org/licenses/agpl-3.0.html',
    });
  });
});
