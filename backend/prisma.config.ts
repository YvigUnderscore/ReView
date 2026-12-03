// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

// Prisma CLI configuration (generate, migrate, seed). The CLI no longer reads `.env` by itself, hence
// the explicit import. The application does not use this file: src/lib/prisma.ts builds its own pool.
import 'dotenv/config';
import { defineConfig } from 'prisma/config';

export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: {
    path: 'prisma/migrations',
    seed: 'tsx prisma/seed.ts',
  },
  datasource: {
    // Read leniently, not with env(): `prisma generate` runs at install time (postinstall, image
    // build) where no database exists. migrate and seed fail on their own with a clear connection error.
    url: process.env.DATABASE_URL ?? '',
    // Only for `migrate diff --from-migrations` (scripts/check-prisma-drift.mjs), which replays the
    // migrations into this throwaway database.
    ...(process.env.SHADOW_DATABASE_URL ? { shadowDatabaseUrl: process.env.SHADOW_DATABASE_URL } : {}),
  },
});
