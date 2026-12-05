// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, expect, it } from 'vitest';
import { findViolations } from './check-blob-store-boundary.mjs';

const file = (path, text) => ({ path, text });

describe('findViolations', () => {
  it('flags every way of reaching the SDK outside the adapter', () => {
    const text = [
      "import { S3Client } from '@aws-sdk/client-s3';",
      'import type { X } from "@aws-sdk/types";',
      "const m = await import('@aws-sdk/s3-request-presigner');",
      "const r = require('@aws-sdk/client-s3');",
      "vi.mock('@aws-sdk/client-s3', () => ({}));",
      "export { S3Client } from '@aws-sdk/client-s3';",
      "import '@aws-sdk/client-s3';",
    ].join('\n');
    expect(findViolations([file('apps/server/src/services/X.ts', text)]).map((v) => v.line)).toEqual([
      1, 2, 3, 4, 5, 6, 7,
    ]);
  });

  it('lets the adapter and its tests through', () => {
    const text = "import { S3Client } from '@aws-sdk/client-s3';";
    expect(
      findViolations([
        file('apps/server/src/lib/blob-store/s3-blob-store.ts', text),
        file('apps/server/src/lib/blob-store/s3-blob-store.test.ts', text),
        file('apps/server/src/lib/blob-store/s3-blob-store.ops.test.ts', text),
      ]),
    ).toEqual([]);
  });

  it('does not exempt a look-alike next to the adapter', () => {
    const text = "import { S3Client } from '@aws-sdk/client-s3';";
    expect(
      findViolations([file('apps/server/src/lib/blob-store/s3-blob-store-helper.ts', text)]),
    ).toHaveLength(1);
  });

  it('ignores prose, other packages and non-source files', () => {
    expect(
      findViolations([
        file('apps/server/src/a.ts', '// the S3 client comes from @aws-sdk/client-s3 in the adapter'),
        file('apps/server/src/b.ts', "import { x } from '@aws-sdkx/other';"),
        file('apps/server/package.json', '"@aws-sdk/client-s3": "^3.700.0"'),
      ]),
    ).toEqual([]);
  });
});
