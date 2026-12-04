-- Core tree backfill (phase 2b step 2): every V2 shot, asset and task gets its folder or media,
-- and every version its stack (`Version.media_id`).
--
-- Spec: specs/2026-12-02-core-folders-and-extension-contract-design.md §8 steps 2–4 and the §9b
-- calls. Pure SQL: it bypasses the operation registry and writes one `project.organisedAsFolders`
-- event per project it organised, not one per row.
--
-- Re-runnable: it only places what has no folder or media yet (`folder_id`/`media_id` null), and
-- reuses the roots and department folders a previous run made. The integration test runs this
-- file again on data it creates, which is how the tree is checked on more than an empty database.
--
-- The tree of a project:
--   Shots/ [Episode/] [Sequence/] Shot/ [Department/] task media
--   Assets/ AssetType/ Asset/ [Department/] task media, `main` media (versions put on the asset)
-- Episode folders exist only where the project has episodes enabled, as V2 shows them.
--
-- Names are the V2 codes (shots, sequences, episodes) and names (assets, tasks, departments),
-- made legal as folder names: trimmed, `/` and `\` replaced by `_`, cut to 255 characters, and a
-- placeholder (`Shot 12`) when nothing is left. Two siblings whose names differ only by case, or
-- which V2 allowed twice, get ` (2)`, ` (3)`… in V2 order.
--
-- Trash: a trashed V2 entity gives a trashed folder with the same date and its own batch, and the
-- folders and media under it join that batch (restoring the entity restores what V2 hid with it).
-- Versions and files keep their own `deletedAt`; a trashed one gets its own batch, so restoring a
-- folder never revives a version someone trashed on its own.

-- All or nothing: Prisma 7 does not wrap a PostgreSQL migration in a transaction.
BEGIN;

-- A legal folder or media name from a V2 code, or `fallback` when nothing usable is left.
CREATE FUNCTION pg_temp.folder_safe_name(raw text, fallback text) RETURNS text
LANGUAGE sql IMMUTABLE AS $$
  SELECT coalesce(nullif(btrim(left(btrim(translate(coalesce(raw, ''), '/' || chr(92), '__')), 255)), ''), fallback)
$$;

-- `base` with the ` (n)` suffix for the n-th sibling of that name (n = 1 keeps the name).
CREATE FUNCTION pg_temp.folder_numbered_name(base text, n bigint) RETURNS text
LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE WHEN n <= 1 THEN base
              ELSE btrim(left(base, 255 - length(' (' || n || ')'))) || ' (' || n || ')' END
$$;

-- Live siblings already named like `base` (case-insensitive), so a re-run numbers after them.
CREATE FUNCTION pg_temp.folder_taken(p_project integer, p_parent integer, base text) RETURNS bigint
LANGUAGE sql STABLE AS $$
  SELECT count(*) FROM "folder"
   WHERE "project_id" = p_project AND "parent_id" IS NOT DISTINCT FROM p_parent
     AND lower("name") = lower(base) AND "deleted_at" IS NULL
$$;

CREATE FUNCTION pg_temp.media_taken(p_folder integer, base text) RETURNS bigint
LANGUAGE sql STABLE AS $$
  SELECT count(*) FROM "media" WHERE "folder_id" = p_folder AND lower("name") = lower(base) AND "deleted_at" IS NULL
$$;

-- The next `order` among a parent's children, so a re-run appends.
CREATE FUNCTION pg_temp.folder_next_order(p_project integer, p_parent integer) RETURNS integer
LANGUAGE sql STABLE AS $$
  SELECT coalesce(max("order") + 1, 0) FROM "folder"
   WHERE "project_id" = p_project AND "parent_id" IS NOT DISTINCT FROM p_parent
$$;

-- Folders placed by this run (the trash pass and the events only look at these).
CREATE TEMP TABLE tree_new_folder (id integer PRIMARY KEY, project_id integer NOT NULL);
CREATE TEMP TABLE tree_new_media (id integer PRIMARY KEY, project_id integer NOT NULL);

-- One planned row per folder to create, filled level by level (a level's parents must exist).
CREATE TEMP TABLE tree_plan (
  id integer PRIMARY KEY,
  project_id integer NOT NULL,
  parent_id integer,
  base text NOT NULL,
  sort_order integer NOT NULL,
  sort_key text NOT NULL,
  deleted_at timestamp(3),
  entity_id integer,
  kind text,
  department_id integer,
  asset_type text
);

-- Turns the planned level into folders: numbers same-name siblings, sets the order, gives each
-- trashed folder its own batch, and records the ids. Called after each level is planned.
CREATE FUNCTION pg_temp.tree_place_level() RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO "folder" ("id", "project_id", "parent_id", "name", "order", "updated_at", "deleted_at", "deleted_batch_id")
  SELECT p."id", p."project_id", p."parent_id",
         pg_temp.folder_numbered_name(p."base",
           row_number() OVER (PARTITION BY p."project_id", p."parent_id", lower(p."base")
                              ORDER BY p."deleted_at" NULLS FIRST, p."sort_order", p."sort_key", p."id")
           + pg_temp.folder_taken(p."project_id", p."parent_id", p."base")),
         pg_temp.folder_next_order(p."project_id", p."parent_id")
           + (row_number() OVER (PARTITION BY p."project_id", p."parent_id"
                                 ORDER BY p."sort_order", p."sort_key", p."id"))::integer - 1,
         now(), p."deleted_at",
         CASE WHEN p."deleted_at" IS NOT NULL THEN gen_random_uuid() END
    FROM tree_plan p
   ORDER BY p."id";
  -- Parents before children inside a level does not matter: a level's parents are all older.
  INSERT INTO tree_new_folder SELECT "id", "project_id" FROM tree_plan;
  INSERT INTO "pipeline_folder_label" ("folder_id", "kind", "department_id", "asset_type")
  SELECT "id", "kind"::pipeline_folder_kind, "department_id", "asset_type" FROM tree_plan WHERE "kind" IS NOT NULL;
END;
$$;

-- ── Roots ────────────────────────────────────────────────────────────────────
-- `Shots` where the project has an unplaced episode, sequence or shot; `Assets` where it has an
-- unplaced asset. A root a previous run made is reused.
INSERT INTO tree_plan ("id", "project_id", "parent_id", "base", "sort_order", "sort_key", "kind")
SELECT nextval(pg_get_serial_sequence('"folder"', 'id')), r."project_id", NULL, r."name", r."sort_order", '', r."kind"
  FROM (
    SELECT p."id" AS "project_id", 'Shots' AS "name", 0 AS "sort_order", 'SHOTS_ROOT' AS "kind"
      FROM "Project" p
     WHERE (EXISTS (SELECT 1 FROM "Shot" s WHERE s."projectId" = p."id" AND s."folder_id" IS NULL)
         OR EXISTS (SELECT 1 FROM "Sequence" s WHERE s."projectId" = p."id" AND s."folder_id" IS NULL)
         OR (p."episodesEnabled" AND EXISTS (SELECT 1 FROM "Episode" e WHERE e."projectId" = p."id" AND e."folder_id" IS NULL)))
    UNION ALL
    SELECT p."id", 'Assets', 1, 'ASSETS_ROOT'
      FROM "Project" p
     WHERE EXISTS (SELECT 1 FROM "Asset" a WHERE a."projectId" = p."id" AND a."folder_id" IS NULL)
  ) r
 WHERE NOT EXISTS (
   SELECT 1 FROM "pipeline_folder_label" l JOIN "folder" f ON f."id" = l."folder_id"
    WHERE f."project_id" = r."project_id" AND l."kind" = r."kind"::pipeline_folder_kind);
SELECT pg_temp.tree_place_level();
TRUNCATE tree_plan;

CREATE TEMP VIEW tree_root AS
SELECT f."project_id", l."kind"::text AS "kind", min(f."id") AS "folder_id"
  FROM "pipeline_folder_label" l JOIN "folder" f ON f."id" = l."folder_id"
 WHERE l."kind" IN ('SHOTS_ROOT', 'ASSETS_ROOT')
 GROUP BY f."project_id", l."kind";

-- ── Episodes, sequences, shots ───────────────────────────────────────────────
INSERT INTO tree_plan ("id", "project_id", "parent_id", "base", "sort_order", "sort_key", "deleted_at", "entity_id")
SELECT nextval(pg_get_serial_sequence('"folder"', 'id')), e."projectId", r."folder_id",
       pg_temp.folder_safe_name(e."code", 'Episode ' || e."id"), e."order", e."code", e."deletedAt", e."id"
  FROM "Episode" e
  JOIN "Project" p ON p."id" = e."projectId" AND p."episodesEnabled"
  JOIN tree_root r ON r."project_id" = e."projectId" AND r."kind" = 'SHOTS_ROOT'
 WHERE e."folder_id" IS NULL;
SELECT pg_temp.tree_place_level();
UPDATE "Episode" e SET "folder_id" = p."id" FROM tree_plan p WHERE p."entity_id" = e."id";
TRUNCATE tree_plan;

INSERT INTO tree_plan ("id", "project_id", "parent_id", "base", "sort_order", "sort_key", "deleted_at", "entity_id")
SELECT nextval(pg_get_serial_sequence('"folder"', 'id')), s."projectId",
       -- Under its episode where the project shows episodes, else directly under `Shots`.
       coalesce(CASE WHEN p."episodesEnabled" THEN e."folder_id" END, r."folder_id"),
       pg_temp.folder_safe_name(s."code", 'Sequence ' || s."id"), s."order", s."code", s."deletedAt", s."id"
  FROM "Sequence" s
  JOIN "Project" p ON p."id" = s."projectId"
  JOIN tree_root r ON r."project_id" = s."projectId" AND r."kind" = 'SHOTS_ROOT'
  LEFT JOIN "Episode" e ON e."id" = s."episodeId"
 WHERE s."folder_id" IS NULL;
SELECT pg_temp.tree_place_level();
UPDATE "Sequence" s SET "folder_id" = p."id" FROM tree_plan p WHERE p."entity_id" = s."id";
TRUNCATE tree_plan;

INSERT INTO tree_plan ("id", "project_id", "parent_id", "base", "sort_order", "sort_key", "deleted_at", "entity_id")
SELECT nextval(pg_get_serial_sequence('"folder"', 'id')), s."projectId", coalesce(q."folder_id", r."folder_id"),
       pg_temp.folder_safe_name(s."code", 'Shot ' || s."id"), s."order", s."code", s."deletedAt", s."id"
  FROM "Shot" s
  JOIN tree_root r ON r."project_id" = s."projectId" AND r."kind" = 'SHOTS_ROOT'
  LEFT JOIN "Sequence" q ON q."id" = s."sequenceId"
 WHERE s."folder_id" IS NULL;
SELECT pg_temp.tree_place_level();
UPDATE "Shot" s SET "folder_id" = p."id" FROM tree_plan p WHERE p."entity_id" = s."id";
TRUNCATE tree_plan;

-- ── Asset types and assets ───────────────────────────────────────────────────
-- The type folder is named after the studio's own label when the asset has one, else after the
-- type. Folder names are data, not interface text: they are not translated.
CREATE TEMP VIEW tree_asset_type AS
SELECT a."id" AS "asset_id", a."projectId" AS "project_id",
       pg_temp.folder_safe_name(a."typeLabel",
         CASE a."type"::text WHEN 'CHARACTER' THEN 'Character' WHEN 'PROP' THEN 'Prop'
                             WHEN 'ENVIRONMENT' THEN 'Environment' WHEN 'VEHICLE' THEN 'Vehicle'
                             WHEN 'FX' THEN 'FX' ELSE 'Other' END) AS "type_name"
  FROM "Asset" a;

INSERT INTO tree_plan ("id", "project_id", "parent_id", "base", "sort_order", "sort_key", "kind", "asset_type")
SELECT nextval(pg_get_serial_sequence('"folder"', 'id')), t."project_id", r."folder_id", t."type_name", 0, t."type_name",
       'ASSET_TYPE', t."type_name"
  FROM (SELECT DISTINCT ON (t."project_id", lower(t."type_name")) t."project_id", t."type_name"
          FROM tree_asset_type t JOIN "Asset" a ON a."id" = t."asset_id"
         WHERE a."folder_id" IS NULL
         ORDER BY t."project_id", lower(t."type_name"), t."type_name") t
  JOIN tree_root r ON r."project_id" = t."project_id" AND r."kind" = 'ASSETS_ROOT'
 WHERE NOT EXISTS (
   SELECT 1 FROM "pipeline_folder_label" l JOIN "folder" f ON f."id" = l."folder_id"
    WHERE l."kind" = 'ASSET_TYPE' AND f."parent_id" = r."folder_id" AND lower(l."asset_type") = lower(t."type_name"));
SELECT pg_temp.tree_place_level();
TRUNCATE tree_plan;

INSERT INTO tree_plan ("id", "project_id", "parent_id", "base", "sort_order", "sort_key", "deleted_at", "entity_id")
SELECT nextval(pg_get_serial_sequence('"folder"', 'id')), a."projectId", tf."id",
       pg_temp.folder_safe_name(a."name", 'Asset ' || a."id"), 0, a."name", a."deletedAt", a."id"
  FROM "Asset" a
  JOIN tree_asset_type t ON t."asset_id" = a."id"
  JOIN tree_root r ON r."project_id" = a."projectId" AND r."kind" = 'ASSETS_ROOT'
  JOIN LATERAL (
    SELECT min(f."id") AS "id" FROM "pipeline_folder_label" l JOIN "folder" f ON f."id" = l."folder_id"
     WHERE l."kind" = 'ASSET_TYPE' AND f."parent_id" = r."folder_id" AND lower(l."asset_type") = lower(t."type_name")
  ) tf ON tf."id" IS NOT NULL
 WHERE a."folder_id" IS NULL;
SELECT pg_temp.tree_place_level();
UPDATE "Asset" a SET "folder_id" = p."id" FROM tree_plan p WHERE p."entity_id" = a."id";
TRUNCATE tree_plan;

-- ── Department folders ───────────────────────────────────────────────────────
-- One per department used under a shot or asset: by its tasks, and for an asset by the versions
-- put directly on it (§9b: their `main` media goes in the department folder).
CREATE TEMP VIEW tree_department_use AS
SELECT coalesce(s."folder_id", a."folder_id") AS "container_id", t."departmentId" AS "department_id"
  FROM "Task" t
  LEFT JOIN "Shot" s ON s."id" = t."shotId"
  LEFT JOIN "Asset" a ON a."id" = t."assetId"
 WHERE t."departmentId" IS NOT NULL AND t."media_id" IS NULL
UNION
SELECT a."folder_id", v."departmentId"
  FROM "Version" v JOIN "Asset" a ON a."id" = v."assetId"
 WHERE v."departmentId" IS NOT NULL AND v."media_id" IS NULL;

INSERT INTO tree_plan ("id", "project_id", "parent_id", "base", "sort_order", "sort_key", "kind", "department_id")
SELECT nextval(pg_get_serial_sequence('"folder"', 'id')), c."project_id", u."container_id",
       pg_temp.folder_safe_name(d."name", 'Department ' || d."id"), d."order", d."name", 'DEPARTMENT', d."id"
  FROM tree_department_use u
  JOIN "folder" c ON c."id" = u."container_id"
  JOIN "Department" d ON d."id" = u."department_id"
 WHERE u."container_id" IS NOT NULL
   AND NOT EXISTS (
     SELECT 1 FROM "pipeline_folder_label" l JOIN "folder" f ON f."id" = l."folder_id"
      WHERE l."kind" = 'DEPARTMENT' AND l."department_id" = u."department_id" AND f."parent_id" = u."container_id");
SELECT pg_temp.tree_place_level();
TRUNCATE tree_plan;

CREATE TEMP VIEW tree_department_folder AS
SELECT f."parent_id" AS "container_id", l."department_id", min(f."id") AS "folder_id"
  FROM "pipeline_folder_label" l JOIN "folder" f ON f."id" = l."folder_id"
 WHERE l."kind" = 'DEPARTMENT' AND l."department_id" IS NOT NULL
 GROUP BY f."parent_id", l."department_id";

-- ── Media ────────────────────────────────────────────────────────────────────
-- One media per task, named after it; one `main` media per asset and department for the versions
-- put directly on the asset. In a folder, tasks are numbered before `main`, so a task keeps its
-- name and the asset's own versions become `main (2)`.
CREATE TEMP TABLE tree_media_plan (
  id integer PRIMARY KEY,
  folder_id integer NOT NULL,
  base text NOT NULL,
  rank integer NOT NULL,
  sort_order integer NOT NULL,
  sort_key text NOT NULL,
  task_id integer,
  asset_id integer,
  department_id integer
);

INSERT INTO tree_media_plan
SELECT nextval(pg_get_serial_sequence('"media"', 'id')),
       coalesce(df."folder_id", c."id"),
       pg_temp.folder_safe_name(t."name", 'Task ' || t."id"), 0, t."order", t."name", t."id", NULL, NULL
  FROM "Task" t
  LEFT JOIN "Shot" s ON s."id" = t."shotId"
  LEFT JOIN "Asset" a ON a."id" = t."assetId"
  JOIN "folder" c ON c."id" = coalesce(s."folder_id", a."folder_id")
  LEFT JOIN tree_department_folder df ON df."container_id" = c."id" AND df."department_id" = t."departmentId"
 WHERE t."media_id" IS NULL;

INSERT INTO tree_media_plan
SELECT nextval(pg_get_serial_sequence('"media"', 'id')), g."folder_id", 'main', 1, 0, 'main', NULL, g."asset_id", g."department_id"
  FROM (
    SELECT DISTINCT a."id" AS "asset_id", v."departmentId" AS "department_id",
           coalesce(df."folder_id", a."folder_id") AS "folder_id"
      FROM "Version" v
      JOIN "Asset" a ON a."id" = v."assetId"
      LEFT JOIN tree_department_folder df ON df."container_id" = a."folder_id" AND df."department_id" = v."departmentId"
     WHERE v."media_id" IS NULL AND a."folder_id" IS NOT NULL
  ) g;

INSERT INTO "media" ("id", "project_id", "folder_id", "name", "order", "updated_at")
SELECT m."id", f."project_id", m."folder_id",
       pg_temp.folder_numbered_name(m."base",
         row_number() OVER (PARTITION BY m."folder_id", lower(m."base") ORDER BY m."rank", m."sort_order", m."sort_key", m."id")
         + pg_temp.media_taken(m."folder_id", m."base")),
       (SELECT coalesce(max(x."order") + 1, 0) FROM "media" x WHERE x."folder_id" = m."folder_id")
         + (row_number() OVER (PARTITION BY m."folder_id" ORDER BY m."rank", m."sort_order", m."sort_key", m."id"))::integer - 1,
       now()
  FROM tree_media_plan m JOIN "folder" f ON f."id" = m."folder_id";
INSERT INTO tree_new_media SELECT m."id", f."project_id" FROM tree_media_plan m JOIN "folder" f ON f."id" = m."folder_id";

UPDATE "Task" t SET "media_id" = m."id" FROM tree_media_plan m WHERE m."task_id" = t."id";

-- ── Versions ─────────────────────────────────────────────────────────────────
UPDATE "Version" v SET "media_id" = t."media_id"
  FROM "Task" t WHERE t."id" = v."taskId" AND v."media_id" IS NULL;
UPDATE "Version" v SET "media_id" = m."id"
  FROM tree_media_plan m
 WHERE m."asset_id" = v."assetId" AND m."department_id" IS NOT DISTINCT FROM v."departmentId" AND v."media_id" IS NULL;

-- Latest live version of each new media.
UPDATE "media" m SET "head_version_id" = h."id"
  FROM (SELECT DISTINCT ON (v."media_id") v."media_id", v."id"
          FROM "Version" v WHERE v."deletedAt" IS NULL AND v."media_id" IS NOT NULL
         ORDER BY v."media_id", v."createdAt" DESC, v."id" DESC) h
 WHERE h."media_id" = m."id" AND m."id" IN (SELECT "id" FROM tree_new_media);

-- ── Trash ────────────────────────────────────────────────────────────────────
-- What sits under a trashed folder joins the nearest trashed ancestor's batch.
UPDATE "folder" d SET "deleted_at" = a."deleted_at", "deleted_batch_id" = a."deleted_batch_id"
  FROM (SELECT DISTINCT ON (d."id") d."id" AS "folder_id", a."deleted_at", a."deleted_batch_id"
          FROM "folder" d
          JOIN "folder" a ON a."path" @> d."path" AND a."id" <> d."id" AND a."deleted_at" IS NOT NULL
         WHERE d."deleted_at" IS NULL AND d."id" IN (SELECT "id" FROM tree_new_folder)
         ORDER BY d."id", nlevel(a."path") DESC) a
 WHERE d."id" = a."folder_id";

UPDATE "media" m SET "deleted_at" = f."deleted_at", "deleted_batch_id" = f."deleted_batch_id"
  FROM "folder" f
 WHERE f."id" = m."folder_id" AND f."deleted_at" IS NOT NULL AND m."deleted_at" IS NULL
   AND m."id" IN (SELECT "id" FROM tree_new_media);

UPDATE "Version" SET "deleted_batch_id" = gen_random_uuid() WHERE "deletedAt" IS NOT NULL AND "deleted_batch_id" IS NULL;
UPDATE "MediaObject" SET "deleted_batch_id" = gen_random_uuid() WHERE "deletedAt" IS NOT NULL AND "deleted_batch_id" IS NULL;

-- ── Events ───────────────────────────────────────────────────────────────────
-- One per project organised by this run, for the activity feed; under the append lock, like any
-- append, so `seq` stays commit order.
-- The key is EVENT_LOG_LOCK_KEY (packages/core-server/src/events/event-log.ts), 0x5245564945574556.
SELECT pg_advisory_xact_lock(5928239357199074646);
INSERT INTO core.event ("type", "payload")
SELECT 'project.organisedAsFolders',
       jsonb_build_object('projectId', p."project_id", 'folders', p."folders", 'media', coalesce(m."media", 0))
  FROM (SELECT "project_id", count(*) AS "folders" FROM tree_new_folder GROUP BY "project_id") p
  LEFT JOIN (SELECT "project_id", count(*) AS "media" FROM tree_new_media GROUP BY "project_id") m
    ON m."project_id" = p."project_id"
 ORDER BY p."project_id";

DROP VIEW tree_department_folder, tree_department_use, tree_asset_type, tree_root;
DROP TABLE tree_media_plan, tree_plan, tree_new_media, tree_new_folder;

COMMIT;
