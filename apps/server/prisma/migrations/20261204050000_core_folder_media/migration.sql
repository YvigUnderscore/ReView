-- Core tree (phase 2b step 1): folders › media (version stacks) › versions, additive only.
--
-- Spec: specs/2026-12-02-core-folders-and-extension-contract-design.md §5. Nothing reads these
-- tables yet: the tree builder (step 2) fills them from the V2 pipeline, and `Version.media_id`
-- stays nullable until the task/asset parent is dropped (step 6).

CREATE EXTENSION IF NOT EXISTS ltree;

CREATE TYPE "pipeline_folder_kind" AS ENUM ('SHOTS_ROOT', 'ASSETS_ROOT', 'ASSET_TYPE', 'DEPARTMENT');
ALTER TABLE "Asset" ADD COLUMN "folder_id" INTEGER;
ALTER TABLE "Episode" ADD COLUMN "folder_id" INTEGER;
ALTER TABLE "MediaObject" ADD COLUMN "deleted_batch_id" UUID;
ALTER TABLE "Sequence" ADD COLUMN "folder_id" INTEGER;
ALTER TABLE "Shot" ADD COLUMN "folder_id" INTEGER;
ALTER TABLE "Task" ADD COLUMN "media_id" INTEGER;
ALTER TABLE "Version" ADD COLUMN "deleted_batch_id" UUID, ADD COLUMN "media_id" INTEGER;
CREATE TABLE "folder" ( "id" SERIAL NOT NULL, "project_id" INTEGER NOT NULL, "parent_id" INTEGER, "path" ltree NOT NULL DEFAULT ''::ltree, "name" TEXT NOT NULL, "order" INTEGER NOT NULL DEFAULT 0, "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "updated_at" TIMESTAMP(3) NOT NULL, "created_by_id" INTEGER, "deleted_at" TIMESTAMP(3), "deleted_batch_id" UUID, CONSTRAINT "folder_pkey" PRIMARY KEY ("id") );
CREATE TABLE "media" ( "id" SERIAL NOT NULL, "project_id" INTEGER NOT NULL, "folder_id" INTEGER NOT NULL, "name" TEXT NOT NULL, "order" INTEGER NOT NULL DEFAULT 0, "head_version_id" INTEGER, "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "updated_at" TIMESTAMP(3) NOT NULL, "deleted_at" TIMESTAMP(3), "deleted_batch_id" UUID, CONSTRAINT "media_pkey" PRIMARY KEY ("id") );
CREATE TABLE "pipeline_folder_label" ( "folder_id" INTEGER NOT NULL, "kind" "pipeline_folder_kind" NOT NULL, "department_id" INTEGER, "asset_type" TEXT, CONSTRAINT "pipeline_folder_label_pkey" PRIMARY KEY ("folder_id") );
CREATE INDEX "folder_project_id_parent_id_deleted_at_order_idx" ON "folder"("project_id", "parent_id", "deleted_at", "order");
CREATE INDEX "folder_parent_id_idx" ON "folder"("parent_id");
CREATE INDEX "folder_created_by_id_idx" ON "folder"("created_by_id");
CREATE INDEX "folder_deleted_batch_id_idx" ON "folder"("deleted_batch_id");
CREATE UNIQUE INDEX "media_head_version_id_key" ON "media"("head_version_id");
CREATE INDEX "media_folder_id_deleted_at_order_idx" ON "media"("folder_id", "deleted_at", "order");
CREATE INDEX "media_project_id_deleted_at_idx" ON "media"("project_id", "deleted_at");
CREATE INDEX "media_deleted_batch_id_idx" ON "media"("deleted_batch_id");
CREATE INDEX "pipeline_folder_label_department_id_idx" ON "pipeline_folder_label"("department_id");
CREATE UNIQUE INDEX "Asset_folder_id_key" ON "Asset"("folder_id");
CREATE UNIQUE INDEX "Episode_folder_id_key" ON "Episode"("folder_id");
CREATE UNIQUE INDEX "Sequence_folder_id_key" ON "Sequence"("folder_id");
CREATE UNIQUE INDEX "Shot_folder_id_key" ON "Shot"("folder_id");
CREATE UNIQUE INDEX "Task_media_id_key" ON "Task"("media_id");
CREATE INDEX "Version_media_id_deletedAt_createdAt_idx" ON "Version"("media_id", "deletedAt", "createdAt");
ALTER TABLE "Episode" ADD CONSTRAINT "Episode_folder_id_fkey" FOREIGN KEY ("folder_id") REFERENCES "folder"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "Sequence" ADD CONSTRAINT "Sequence_folder_id_fkey" FOREIGN KEY ("folder_id") REFERENCES "folder"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "Shot" ADD CONSTRAINT "Shot_folder_id_fkey" FOREIGN KEY ("folder_id") REFERENCES "folder"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "Asset" ADD CONSTRAINT "Asset_folder_id_fkey" FOREIGN KEY ("folder_id") REFERENCES "folder"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "Task" ADD CONSTRAINT "Task_media_id_fkey" FOREIGN KEY ("media_id") REFERENCES "media"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "Version" ADD CONSTRAINT "Version_media_id_fkey" FOREIGN KEY ("media_id") REFERENCES "media"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "folder" ADD CONSTRAINT "folder_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "Project"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "folder" ADD CONSTRAINT "folder_parent_id_fkey" FOREIGN KEY ("parent_id") REFERENCES "folder"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "folder" ADD CONSTRAINT "folder_created_by_id_fkey" FOREIGN KEY ("created_by_id") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "media" ADD CONSTRAINT "media_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "Project"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "media" ADD CONSTRAINT "media_folder_id_fkey" FOREIGN KEY ("folder_id") REFERENCES "folder"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "media" ADD CONSTRAINT "media_head_version_id_fkey" FOREIGN KEY ("head_version_id") REFERENCES "Version"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "pipeline_folder_label" ADD CONSTRAINT "pipeline_folder_label_folder_id_fkey" FOREIGN KEY ("folder_id") REFERENCES "folder"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "pipeline_folder_label" ADD CONSTRAINT "pipeline_folder_label_department_id_fkey" FOREIGN KEY ("department_id") REFERENCES "Department"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- ── Names ────────────────────────────────────────────────────────────────────
-- 1–255 chars, already trimmed, no path separator: a name is also a path segment on disk and in
-- the desktop's studio shares. chr(92) is the backslash, spelt so no string escaping applies.
ALTER TABLE "folder" ADD CONSTRAINT "folder_name_check"
  CHECK (char_length("name") BETWEEN 1 AND 255 AND "name" = btrim("name") AND strpos("name", '/') = 0 AND strpos("name", chr(92)) = 0);
ALTER TABLE "media" ADD CONSTRAINT "media_name_check"
  CHECK (char_length("name") BETWEEN 1 AND 255 AND "name" = btrim("name") AND strpos("name", '/') = 0 AND strpos("name", chr(92)) = 0);

-- Unique among live siblings, case-insensitive (a studio share on Windows cannot hold `Shot` and
-- `shot` side by side). Partial and on expressions, so SQL only (listed in prisma-drift-allowed).
CREATE UNIQUE INDEX "folder_live_sibling_name_key"
  ON "folder" ("project_id", coalesce("parent_id", 0), lower("name")) WHERE "deleted_at" IS NULL;
CREATE UNIQUE INDEX "media_live_sibling_name_key"
  ON "media" ("folder_id", lower("name")) WHERE "deleted_at" IS NULL;

-- Subtree queries (permissions, trash, search scope) are `path <@ $ancestor`.
CREATE INDEX "folder_path_gist_idx" ON "folder" USING GIST ("path");

-- Only a department label names a department (it may lose it: SET NULL when the department is
-- deleted), and exactly the asset-type labels carry a type.
ALTER TABLE "pipeline_folder_label" ADD CONSTRAINT "pipeline_folder_label_kind_check" CHECK (
  ("kind" = 'DEPARTMENT' OR "department_id" IS NULL)
  AND ("kind" = 'ASSET_TYPE') = ("asset_type" IS NOT NULL)
);

-- ── Folder path ──────────────────────────────────────────────────────────────
-- The path is kept here rather than in application code because two writers exist until 4a: the
-- operation registry (Kysely) and the V2 pipeline code (Prisma, which cannot compute an ltree).

-- Deep enough for the deepest studio layout (about 7), low enough to stop a runaway tree.
CREATE FUNCTION folder_max_depth() RETURNS integer LANGUAGE sql IMMUTABLE AS 'SELECT 32';

CREATE FUNCTION folder_set_path() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  parent_path ltree;
  parent_project integer;
BEGIN
  IF NEW."parent_id" IS NULL THEN
    NEW."path" := text2ltree(NEW."id"::text);
  ELSE
    SELECT "path", "project_id" INTO parent_path, parent_project FROM "folder" WHERE "id" = NEW."parent_id";
    IF parent_project <> NEW."project_id" THEN
      RAISE EXCEPTION 'folder % cannot sit under folder % of another project', NEW."id", NEW."parent_id"
        USING ERRCODE = 'check_violation';
    END IF;
    -- Moving under itself or a descendant would make a cycle.
    IF TG_OP = 'UPDATE' AND parent_path <@ OLD."path" THEN
      RAISE EXCEPTION 'folder % cannot move into its own subtree', NEW."id" USING ERRCODE = 'check_violation';
    END IF;
    NEW."path" := parent_path || text2ltree(NEW."id"::text);
  END IF;
  IF nlevel(NEW."path") > folder_max_depth() THEN
    RAISE EXCEPTION 'folder tree deeper than % levels', folder_max_depth() USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER folder_set_path_on_insert BEFORE INSERT ON "folder"
  FOR EACH ROW EXECUTE FUNCTION folder_set_path();
-- Renames do not touch the path; only a parent change does.
CREATE TRIGGER folder_set_path_on_move BEFORE UPDATE OF "parent_id" ON "folder"
  FOR EACH ROW WHEN (NEW."parent_id" IS DISTINCT FROM OLD."parent_id") EXECUTE FUNCTION folder_set_path();

-- A folder never changes project (3.0): moving across projects would strand its media's
-- denormalised project and every permission computed from it.
CREATE FUNCTION folder_keep_project() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'folder % cannot change project', OLD."id" USING ERRCODE = 'check_violation';
END;
$$;
CREATE TRIGGER folder_keep_project BEFORE UPDATE OF "project_id" ON "folder"
  FOR EACH ROW WHEN (NEW."project_id" IS DISTINCT FROM OLD."project_id") EXECUTE FUNCTION folder_keep_project();

-- After a move, the whole subtree gets the new prefix in one statement.
CREATE FUNCTION folder_rewrite_subtree() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  deepest integer;
BEGIN
  UPDATE "folder"
     SET "path" = NEW."path" || subpath("path", nlevel(OLD."path"))
   WHERE "path" <@ OLD."path" AND "id" <> NEW."id";
  SELECT max(nlevel("path")) INTO deepest FROM "folder" WHERE "path" <@ NEW."path";
  IF deepest > folder_max_depth() THEN
    RAISE EXCEPTION 'folder tree deeper than % levels', folder_max_depth() USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END;
$$;
CREATE TRIGGER folder_rewrite_subtree AFTER UPDATE OF "parent_id" ON "folder"
  FOR EACH ROW WHEN (NEW."parent_id" IS DISTINCT FROM OLD."parent_id") EXECUTE FUNCTION folder_rewrite_subtree();

-- ── Media project ────────────────────────────────────────────────────────────
-- `media.project_id` is a copy of its folder's project, so it is set here and never trusted from
-- the caller; a media cannot move to a folder of another project.
CREATE FUNCTION media_set_project() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  folder_project integer;
BEGIN
  SELECT "project_id" INTO folder_project FROM "folder" WHERE "id" = NEW."folder_id";
  IF TG_OP = 'UPDATE' AND folder_project <> OLD."project_id" THEN
    RAISE EXCEPTION 'media % cannot move to another project', NEW."id" USING ERRCODE = 'check_violation';
  END IF;
  NEW."project_id" := folder_project;
  RETURN NEW;
END;
$$;
CREATE TRIGGER media_set_project BEFORE INSERT OR UPDATE OF "folder_id", "project_id" ON "media"
  FOR EACH ROW EXECUTE FUNCTION media_set_project();
