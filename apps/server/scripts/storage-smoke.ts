// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Smoke test for the BlobStore (check 8.1):
 *  1. ensureBucket
 *  2. upload via presigned PUT URL (direct HTTP, like the browser)
 *  3. read via presigned GET URL
 *  4. cleanup
 *
 * Run: `tsx scripts/storage-smoke.ts` (with MinIO started + .env configured).
 */
import { blobStore } from '../src/lib/blob-store/index.js';

async function main(): Promise<void> {
  const key = `__smoke__/${Date.now()}.txt`;
  const payload = 'ReView 2.0 storage smoke test';

  await blobStore.ensureBucket();
  console.info('✓ bucket OK');

  const putUrl = await blobStore.getPresignedPutUrl(key, 'text/plain');
  const putRes = await fetch(putUrl, {
    method: 'PUT',
    headers: { 'content-type': 'text/plain' },
    body: payload,
  });
  if (!putRes.ok) throw new Error(`PUT présigné échoué : ${putRes.status}`);
  console.info('✓ upload présigné PUT OK');

  const getUrl = await blobStore.getPresignedGetUrl(key);
  const getRes = await fetch(getUrl);
  const body = await getRes.text();
  if (body !== payload) throw new Error(`Contenu lu incohérent : « ${body} »`);
  console.info('✓ lecture présignée GET OK');

  await blobStore.remove({ key });
  console.info('✓ suppression OK');
  console.info('✅ BlobStore opérationnel — aucun fichier écrit sur le FS du backend.');
}

main().catch((e) => {
  console.error('❌ smoke test échoué :', e);
  process.exit(1);
});
