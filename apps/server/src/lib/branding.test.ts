// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import { beforeEach, describe, expect, it, vi } from 'vitest';

const { getPresignedPutUrl } = vi.hoisted(() => ({
  getPresignedPutUrl: vi.fn((key: string) => Promise.resolve(`https://store.test/${key}`)),
}));
vi.mock('./blob-store/index.js', () => ({ blobStore: { getPresignedPutUrl } }));

import { brandingUploadSchema, presignBrandingUpload } from './branding.js';

beforeEach(() => {
  getPresignedPutUrl.mockClear();
});

describe('brandingUploadSchema', () => {
  it('accepts the raster formats', () => {
    for (const contentType of ['image/png', 'image/jpeg', 'image/jpg', 'image/webp']) {
      expect(brandingUploadSchema.safeParse({ contentType }).success, contentType).toBe(true);
    }
  });

  it('refuses SVG, a scriptable document served from the app origin', () => {
    expect(brandingUploadSchema.safeParse({ contentType: 'image/svg+xml' }).success).toBe(false);
  });

  it('refuses a type that only contains an accepted one', () => {
    expect(brandingUploadSchema.safeParse({ contentType: 'text/html; image/png' }).success).toBe(false);
  });
});

describe('presignBrandingUpload', () => {
  it('names the key after the prefix with the extension of the type, and signs it for 15 minutes', async () => {
    const { key, url } = await presignBrandingUpload('logo', 'image/webp');

    expect(key).toMatch(/^branding\/logo-\d+\.webp$/);
    expect(url).toBe(`https://store.test/${key}`);
    expect(getPresignedPutUrl).toHaveBeenCalledWith(key, 'image/webp', 900);
  });

  it('maps png to .png and jpeg to .jpg', async () => {
    expect((await presignBrandingUpload('login-bg', 'image/png')).key).toMatch(/\.png$/);
    expect((await presignBrandingUpload('sso', 'image/jpeg')).key).toMatch(/\.jpg$/);
  });
});
