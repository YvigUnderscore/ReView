-- Phase 2b step 6d (D5): the core preference tables point to core targets.
--
-- `Watch`, `Favorite` and `EntityVisit` store `targetType` as a string: `core.project`,
-- `core.folder`, `core.version`, or `<plugin>.<type>` for a plugin's entity type (no foreign key;
-- a disabled plugin's rows are hidden, its purge deletes them). Shots, sequences and assets are
-- folders since step 4, so their rows move to their folder. The web API keeps V2's names
-- (`lib/preferenceTargets.ts` translates).
--
-- Rows whose entity is gone (no foreign key ever held them) are deleted, and so are visits of the
-- types no list ever read back (project, task, media, playlist, board). No `DROP … CASCADE`.

BEGIN;

-- ── Watch: SHOT / ASSET → core.folder, VERSION → core.version ─────────────────

ALTER TABLE "Watch" ALTER COLUMN "targetType" TYPE text USING "targetType"::text;

UPDATE "Watch" w SET "targetType" = 'core.folder', "targetId" = s."folder_id"
  FROM "Shot" s WHERE w."targetType" = 'SHOT' AND s."id" = w."targetId" AND s."folder_id" IS NOT NULL;
UPDATE "Watch" w SET "targetType" = 'core.folder', "targetId" = a."folder_id"
  FROM "Asset" a WHERE w."targetType" = 'ASSET' AND a."id" = w."targetId" AND a."folder_id" IS NOT NULL;
UPDATE "Watch" SET "targetType" = 'core.version' WHERE "targetType" = 'VERSION';
DELETE FROM "Watch" w WHERE w."targetType" IN ('SHOT', 'ASSET')
   OR (w."targetType" = 'core.version' AND NOT EXISTS (SELECT 1 FROM "Version" v WHERE v."id" = w."targetId"));

-- ── Favorite: PROJECT → core.project, SEQUENCE / SHOT / ASSET → core.folder ──

ALTER TABLE "Favorite" RENAME COLUMN "type" TO "targetType";
ALTER TABLE "Favorite" RENAME COLUMN "entityId" TO "targetId";
ALTER INDEX "Favorite_userId_type_entityId_key" RENAME TO "Favorite_userId_targetType_targetId_key";
ALTER TABLE "Favorite" ALTER COLUMN "targetType" TYPE text USING "targetType"::text;

UPDATE "Favorite" f SET "targetType" = 'core.folder', "targetId" = q."folder_id"
  FROM "Sequence" q WHERE f."targetType" = 'SEQUENCE' AND q."id" = f."targetId" AND q."folder_id" IS NOT NULL;
UPDATE "Favorite" f SET "targetType" = 'core.folder', "targetId" = s."folder_id"
  FROM "Shot" s WHERE f."targetType" = 'SHOT' AND s."id" = f."targetId" AND s."folder_id" IS NOT NULL;
UPDATE "Favorite" f SET "targetType" = 'core.folder', "targetId" = a."folder_id"
  FROM "Asset" a WHERE f."targetType" = 'ASSET' AND a."id" = f."targetId" AND a."folder_id" IS NOT NULL;
UPDATE "Favorite" SET "targetType" = 'core.project' WHERE "targetType" = 'PROJECT';
DELETE FROM "Favorite" f WHERE f."targetType" IN ('SEQUENCE', 'SHOT', 'ASSET')
   OR (f."targetType" = 'core.project' AND NOT EXISTS (SELECT 1 FROM "Project" p WHERE p."id" = f."targetId"));

-- ── EntityVisit: SEQUENCE / SHOT / ASSET → core.folder; the never-read types go ──

DELETE FROM "EntityVisit" WHERE "targetType" NOT IN ('SEQUENCE', 'SHOT', 'ASSET');
ALTER TABLE "EntityVisit" ALTER COLUMN "targetType" TYPE text USING "targetType"::text;

UPDATE "EntityVisit" e SET "targetType" = 'core.folder', "targetId" = q."folder_id"
  FROM "Sequence" q WHERE e."targetType" = 'SEQUENCE' AND q."id" = e."targetId" AND q."folder_id" IS NOT NULL;
UPDATE "EntityVisit" e SET "targetType" = 'core.folder', "targetId" = s."folder_id"
  FROM "Shot" s WHERE e."targetType" = 'SHOT' AND s."id" = e."targetId" AND s."folder_id" IS NOT NULL;
UPDATE "EntityVisit" e SET "targetType" = 'core.folder', "targetId" = a."folder_id"
  FROM "Asset" a WHERE e."targetType" = 'ASSET' AND a."id" = e."targetId" AND a."folder_id" IS NOT NULL;
DELETE FROM "EntityVisit" WHERE "targetType" IN ('SEQUENCE', 'SHOT', 'ASSET');

-- ── A target type is `<owner>.<type>` ────────────────────────────────────────

ALTER TABLE "Watch" ADD CONSTRAINT "Watch_targetType_format" CHECK ("targetType" ~ '^[a-z][a-z0-9-]*\.[a-z][A-Za-z0-9]*$');
ALTER TABLE "Favorite" ADD CONSTRAINT "Favorite_targetType_format" CHECK ("targetType" ~ '^[a-z][a-z0-9-]*\.[a-z][A-Za-z0-9]*$');
ALTER TABLE "EntityVisit" ADD CONSTRAINT "EntityVisit_targetType_format" CHECK ("targetType" ~ '^[a-z][a-z0-9-]*\.[a-z][A-Za-z0-9]*$');

DROP TYPE "WatchTargetType";
DROP TYPE "EntityType";
DROP TYPE "VisitTargetType";

COMMIT;
