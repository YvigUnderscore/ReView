-- Phase 2b step 6c: a version belongs to its media only; V2's task / asset parent columns go.
--
-- Since step 6a every V2 version write names its media (`lib/versionStack.ts`), and since step 6b
-- every read and response derives the task and the asset from the tree (`version_parent`). This
-- migration contracts the schema:
--   - the mirror's version triggers stop reading `taskId` / `assetId`: the BEFORE trigger only keeps
--     the trash batch, the AFTER trigger follows `media_id` (head and empty pipeline media);
--   - `pipeline_asset_main_media` finds an asset's `main` by its folder, not by `Version.assetId`;
--   - purging a shot or an asset deletes its folder, and with it its versions;
--   - the drift probe checks versions through the tree;
--   - `Version.media_id` becomes NOT NULL with `(media_id, name)` unique; the XOR check, the two
--     foreign keys, the two unique and the two history indexes, then the two columns are dropped.
-- No `DROP … CASCADE`: every dependent object is named and dropped first.

BEGIN;

-- ── Version triggers ─────────────────────────────────────────────────────────

DROP TRIGGER "pipeline_version_set_media" ON "Version";
DROP TRIGGER "pipeline_version_written" ON "Version";

-- A version trashed on its own gets its own batch; a restore clears it. The media is the writer's.
CREATE OR REPLACE FUNCTION pipeline_version_set_media() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."deletedAt" IS NULL THEN
    NEW."deleted_batch_id" := NULL;
  ELSIF NEW."deleted_batch_id" IS NULL THEN
    NEW."deleted_batch_id" := gen_random_uuid();
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER pipeline_version_set_media BEFORE INSERT OR UPDATE OF "deletedAt" ON "Version"
  FOR EACH ROW EXECUTE FUNCTION pipeline_version_set_media();

-- Same body as before (it only reads `media_id`); it now fires when the media changes.
CREATE TRIGGER pipeline_version_written
  AFTER INSERT OR UPDATE OF "media_id", "deletedAt", "createdAt" OR DELETE ON "Version"
  FOR EACH ROW EXECUTE FUNCTION pipeline_version_written();

-- ── An asset's `main` media, found by its folder ─────────────────────────────

-- The `main` of an asset (or of one of its department folders) is the media of that folder that is
-- not a task's and already holds another version; a new one is made when there is none.
CREATE OR REPLACE FUNCTION pipeline_asset_main_media(p_asset integer, p_department integer, p_version integer, p_current integer)
RETURNS integer LANGUAGE plpgsql AS $$
DECLARE
  v_project integer;
  v_container integer;
  v_target integer;
  v_media integer;
BEGIN
  SELECT a."projectId", a."folder_id" INTO v_project, v_container FROM "Asset" a WHERE a."id" = p_asset;
  IF v_project IS NULL THEN RETURN NULL; END IF;
  PERFORM pipeline_lock(v_project);
  IF v_container IS NULL THEN v_container := pipeline_sync_asset(p_asset); END IF;
  v_target := CASE WHEN p_department IS NOT NULL
                   THEN pipeline_department_folder(v_container, p_department) ELSE v_container END;
  IF p_current IS NOT NULL AND EXISTS (
       SELECT 1 FROM "media" m WHERE m."id" = p_current AND m."folder_id" = v_target
          AND NOT EXISTS (SELECT 1 FROM "Task" t WHERE t."media_id" = m."id")) THEN
    RETURN p_current;
  END IF;
  SELECT m."id" INTO v_media FROM "media" m
   WHERE m."folder_id" = v_target
     AND NOT EXISTS (SELECT 1 FROM "Task" t WHERE t."media_id" = m."id")
     AND EXISTS (SELECT 1 FROM "Version" v WHERE v."media_id" = m."id" AND v."id" <> p_version)
   ORDER BY m."id" LIMIT 1;
  IF v_media IS NULL THEN v_media := pipeline_new_media(v_target, 'main'); END IF;
  RETURN v_media;
END;
$$;

-- ── Purge: the entity's folder takes its versions ────────────────────────────

-- V2 purges a shot or an asset by deleting the row; its versions went with it through
-- `Version.taskId` / `assetId` (ON DELETE CASCADE). Those keys are gone: the versions now go with
-- the entity's folder (media → `Version.media_id` → files, all ON DELETE CASCADE). The folder is
-- still kept while another entity's folder sits under it (a sequence's shots are moved out first).
CREATE OR REPLACE FUNCTION pipeline_drop_folder(p_folder integer) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
  f record;
BEGIN
  SELECT * INTO f FROM "folder" WHERE "id" = p_folder;
  IF NOT FOUND THEN RETURN; END IF;
  IF EXISTS (SELECT 1 FROM "folder" d
              WHERE d."path" <@ f."path" AND d."id" <> f."id"
                AND (EXISTS (SELECT 1 FROM "Episode" x WHERE x."folder_id" = d."id")
                  OR EXISTS (SELECT 1 FROM "Sequence" x WHERE x."folder_id" = d."id")
                  OR EXISTS (SELECT 1 FROM "Shot" x WHERE x."folder_id" = d."id")
                  OR EXISTS (SELECT 1 FROM "Asset" x WHERE x."folder_id" = d."id"))) THEN
    RETURN;
  END IF;
  DELETE FROM "folder" WHERE "id" = p_folder;
  PERFORM pipeline_prune(f."parent_id");
END;
$$;

-- ── Drift probe, through the tree ────────────────────────────────────────────

CREATE OR REPLACE FUNCTION pipeline_tree_drift() RETURNS TABLE (entity text, entity_id integer, problem text)
LANGUAGE sql STABLE AS $$
  WITH root AS (
    SELECT f."project_id", l."kind", min(f."id") AS "folder_id"
      FROM "pipeline_folder_label" l JOIN "folder" f ON f."id" = l."folder_id"
     WHERE l."kind" IN ('SHOTS_ROOT', 'ASSETS_ROOT')
     GROUP BY f."project_id", l."kind"
  ),
  placed AS (
    SELECT 'Episode' AS entity, e."id" AS entity_id, e."folder_id", r."folder_id" AS expected_parent,
           pipeline_safe_name(e."code", 'Episode ' || e."id") AS base, e."deletedAt" AS deleted_at,
           p."episodesEnabled" AS expected
      FROM "Episode" e JOIN "Project" p ON p."id" = e."projectId"
      LEFT JOIN root r ON r."project_id" = e."projectId" AND r."kind" = 'SHOTS_ROOT'
    UNION ALL
    SELECT 'Sequence', s."id", s."folder_id",
           coalesce(CASE WHEN p."episodesEnabled" THEN e."folder_id" END, r."folder_id"),
           pipeline_safe_name(s."code", 'Sequence ' || s."id"), s."deletedAt", true
      FROM "Sequence" s JOIN "Project" p ON p."id" = s."projectId"
      LEFT JOIN "Episode" e ON e."id" = s."episodeId"
      LEFT JOIN root r ON r."project_id" = s."projectId" AND r."kind" = 'SHOTS_ROOT'
    UNION ALL
    SELECT 'Shot', s."id", s."folder_id", coalesce(q."folder_id", r."folder_id"),
           pipeline_safe_name(s."code", 'Shot ' || s."id"), s."deletedAt", true
      FROM "Shot" s
      LEFT JOIN "Sequence" q ON q."id" = s."sequenceId"
      LEFT JOIN root r ON r."project_id" = s."projectId" AND r."kind" = 'SHOTS_ROOT'
    UNION ALL
    SELECT 'Asset', a."id", a."folder_id",
           (SELECT min(f."id") FROM "pipeline_folder_label" l JOIN "folder" f ON f."id" = l."folder_id"
             WHERE l."kind" = 'ASSET_TYPE' AND f."parent_id" = r."folder_id"
               AND lower(l."asset_type") = lower(pipeline_asset_type_name(a."type"::text, a."typeLabel"))),
           pipeline_safe_name(a."name", 'Asset ' || a."id"), a."deletedAt", true
      FROM "Asset" a
      LEFT JOIN root r ON r."project_id" = a."projectId" AND r."kind" = 'ASSETS_ROOT'
  ),
  department_folder AS (
    SELECT f."parent_id" AS container_id, l."department_id", min(f."id") AS folder_id
      FROM "pipeline_folder_label" l JOIN "folder" f ON f."id" = l."folder_id"
     WHERE l."kind" = 'DEPARTMENT' AND l."department_id" IS NOT NULL
     GROUP BY f."parent_id", l."department_id"
  ),
  problems AS (
    SELECT p.entity, p.entity_id,
           CASE
             WHEN NOT p.expected AND p."folder_id" IS NOT NULL THEN 'folder while the project hides episodes'
             WHEN NOT p.expected THEN NULL
             WHEN f."id" IS NULL THEN 'no folder'
             WHEN f."parent_id" IS DISTINCT FROM p.expected_parent THEN 'wrong parent'
             WHEN NOT pipeline_name_fits(f."name", p.base) THEN 'wrong name'
             WHEN p.deleted_at IS NOT NULL AND f."deleted_at" IS NULL THEN 'live folder for a trashed entity'
             WHEN p.deleted_at IS NULL AND f."deleted_at" IS NOT NULL
                  AND NOT EXISTS (SELECT 1 FROM "folder" a
                                   WHERE a."path" @> f."path" AND a."id" <> f."id" AND a."deleted_at" IS NOT NULL)
               THEN 'trashed folder for a live entity'
           END AS problem
      FROM placed p LEFT JOIN "folder" f ON f."id" = p."folder_id"
    UNION ALL
    SELECT 'Task', t."id",
           CASE
             WHEN c."id" IS NULL THEN NULL
             WHEN m."id" IS NULL THEN 'no media'
             WHEN m."folder_id" IS DISTINCT FROM
                  CASE WHEN t."departmentId" IS NULL THEN c."id" ELSE df.folder_id END THEN 'wrong folder'
             WHEN NOT pipeline_name_fits(m."name", pipeline_safe_name(t."name", 'Task ' || t."id")) THEN 'wrong name'
           END
      FROM "Task" t
      LEFT JOIN "Shot" s ON s."id" = t."shotId"
      LEFT JOIN "Asset" a ON a."id" = t."assetId"
      LEFT JOIN "folder" c ON c."id" = coalesce(s."folder_id", a."folder_id")
      LEFT JOIN department_folder df ON df.container_id = c."id" AND df."department_id" = t."departmentId"
      LEFT JOIN "media" m ON m."id" = t."media_id"
    UNION ALL
    SELECT 'Version', v."id", CASE WHEN v."media_id" IS NULL THEN 'no media' END
      FROM "Version" v
    UNION ALL
    -- An asset's own versions in one folder (the asset's or a department's) share one `main`.
    SELECT 'Asset', p."asset_id", 'versions of one department in several main media'
      FROM "version_parent" p
      JOIN "Version" v ON v."id" = p."version_id"
      JOIN "media" m ON m."id" = v."media_id"
     WHERE p."asset_id" IS NOT NULL
     GROUP BY p."asset_id", m."folder_id" HAVING count(DISTINCT m."id") > 1
    UNION ALL
    SELECT 'Media', m."id", 'head is not the latest live version'
      FROM "media" m
     WHERE EXISTS (SELECT 1 FROM "Version" v WHERE v."media_id" = m."id")
       AND m."head_version_id" IS DISTINCT FROM
           (SELECT v."id" FROM "Version" v WHERE v."media_id" = m."id" AND v."deletedAt" IS NULL
             ORDER BY v."createdAt" DESC, v."id" DESC LIMIT 1)
    UNION ALL
    SELECT 'Folder', f."id",
           CASE
             WHEN NOT EXISTS (SELECT 1 FROM "folder" c WHERE c."parent_id" = f."id")
                  AND NOT EXISTS (SELECT 1 FROM "media" m WHERE m."folder_id" = f."id") THEN 'empty pipeline folder'
             WHEN l."kind" = 'DEPARTMENT' AND NOT pipeline_name_fits(f."name",
                    (SELECT pipeline_safe_name(d."name", 'Department ' || d."id") FROM "Department" d
                      WHERE d."id" = l."department_id")) THEN 'wrong department name'
           END
      FROM "pipeline_folder_label" l JOIN "folder" f ON f."id" = l."folder_id"
     WHERE l."kind" IN ('DEPARTMENT', 'ASSET_TYPE')
  )
  SELECT entity, entity_id, problem FROM problems WHERE problem IS NOT NULL ORDER BY entity, entity_id
$$;

-- ── Contract the schema ──────────────────────────────────────────────────────

ALTER TABLE "Version" ALTER COLUMN "media_id" SET NOT NULL;
CREATE UNIQUE INDEX "Version_media_id_name_key" ON "Version"("media_id", "name");

ALTER TABLE "Version" DROP CONSTRAINT "Version_parent_xor";
ALTER TABLE "Version" DROP CONSTRAINT "Version_taskId_fkey";
ALTER TABLE "Version" DROP CONSTRAINT "Version_assetId_fkey";
DROP INDEX "Version_taskId_name_key";
DROP INDEX "Version_assetId_name_key";
DROP INDEX "Version_taskId_deletedAt_createdAt_idx";
DROP INDEX "Version_assetId_deletedAt_createdAt_idx";
ALTER TABLE "Version" DROP COLUMN "taskId";
ALTER TABLE "Version" DROP COLUMN "assetId";

COMMIT;
