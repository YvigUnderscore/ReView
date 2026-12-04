-- Core tree mirror (phase 2b step 4): every V2 pipeline write keeps the folder tree in step.
--
-- Until `tracking` leaves the core (4a), shots, sequences, episodes, assets, tasks and versions
-- are written by about 120 V2 call sites, many outside a transaction, plus the tracker sync. The
-- tree follows them here, in the same transaction by construction, with the rules of the step 2
-- builder (20261204060000_core_folder_tree_backfill): same names, same ` (n)` suffixes, same
-- roots, asset-type and department folders, task media and asset `main` media. 4a drops this
-- file's triggers when `tracking` takes over through its hooks.
--
-- Triggers watch only the V2 columns that place a row (`UPDATE OF code, "sequenceId", …`), so the
-- `folder_id`/`media_id` they write back never fire them again. Every function that writes the
-- tree first takes the project's tree lock (FOLDER_TREE_LOCK_KEY in @review/core-server), like
-- the operations do.
--
-- Trash follows V2's transitions: trashing an entity trashes its folder and what is live under it
-- in one new batch; restoring it restores that batch, renaming with ` (n)` where a live sibling
-- took the name meanwhile, and what V2 still keeps in the trash stays there. Version `deletedAt` is
-- never written here (V2 does not trash versions with their shot). V2 may restore a shot under a
-- trashed sequence: the mirror follows (a live folder under a trashed one).
--
-- The mirror writes no `core.event`: these are V2 writes, which have their own activity entries.
-- `pipeline_tree_drift()` lists every V2 row whose folder or media disagrees with these rules; the
-- integration tests assert it is empty after each write path.

BEGIN;

-- ── Names ────────────────────────────────────────────────────────────────────
-- Same rules as the builder's temporary functions (folder_safe_name, folder_numbered_name).

CREATE FUNCTION pipeline_safe_name(raw text, fallback text) RETURNS text
LANGUAGE sql IMMUTABLE AS $$
  SELECT coalesce(nullif(btrim(left(btrim(translate(coalesce(raw, ''), '/' || chr(92), '__')), 255)), ''), fallback)
$$;

CREATE FUNCTION pipeline_numbered_name(base text, n bigint) RETURNS text
LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE WHEN n <= 1 THEN base
              ELSE btrim(left(base, 255 - length(' (' || n || ')'))) || ' (' || n || ')' END
$$;

-- True when `current_name` is `base` or one of its numbered forms (`base (2)`…): such a name is
-- left alone, so an entity keeps its suffix until its code changes.
CREATE FUNCTION pipeline_name_fits(current_name text, base text) RETURNS boolean
LANGUAGE sql IMMUTABLE AS $$
  SELECT current_name = base
      OR coalesce(
           substring(current_name FROM ' \(([0-9]{1,9})\)$')::bigint >= 2
           AND current_name = pipeline_numbered_name(base, substring(current_name FROM ' \(([0-9]{1,9})\)$')::bigint),
           false)
$$;

-- The asset-type folder name: the studio's own label, else the type. Data, not interface text.
CREATE FUNCTION pipeline_asset_type_name(asset_type text, type_label text) RETURNS text
LANGUAGE sql IMMUTABLE AS $$
  SELECT pipeline_safe_name(type_label,
    CASE asset_type WHEN 'CHARACTER' THEN 'Character' WHEN 'PROP' THEN 'Prop'
                    WHEN 'ENVIRONMENT' THEN 'Environment' WHEN 'VEHICLE' THEN 'Vehicle'
                    WHEN 'FX' THEN 'FX' ELSE 'Other' END)
$$;

-- The smallest numbered form of `base` no live sibling uses (case-insensitive), `self` excluded.
CREATE FUNCTION pipeline_free_folder_name(p_project integer, p_parent integer, p_base text, p_self integer)
RETURNS text LANGUAGE plpgsql STABLE AS $$
DECLARE
  n bigint := 1;
  candidate text;
BEGIN
  LOOP
    candidate := pipeline_numbered_name(p_base, n);
    EXIT WHEN NOT EXISTS (
      SELECT 1 FROM "folder" f
       WHERE f."project_id" = p_project AND f."parent_id" IS NOT DISTINCT FROM p_parent
         AND lower(f."name") = lower(candidate) AND f."deleted_at" IS NULL AND f."id" IS DISTINCT FROM p_self);
    n := n + 1;
  END LOOP;
  RETURN candidate;
END;
$$;

CREATE FUNCTION pipeline_free_media_name(p_folder integer, p_base text, p_self integer)
RETURNS text LANGUAGE plpgsql STABLE AS $$
DECLARE
  n bigint := 1;
  candidate text;
BEGIN
  LOOP
    candidate := pipeline_numbered_name(p_base, n);
    EXIT WHEN NOT EXISTS (
      SELECT 1 FROM "media" m
       WHERE m."folder_id" = p_folder AND lower(m."name") = lower(candidate)
         AND m."deleted_at" IS NULL AND m."id" IS DISTINCT FROM p_self);
    n := n + 1;
  END LOOP;
  RETURN candidate;
END;
$$;

-- The key is FOLDER_TREE_LOCK_KEY (packages/core-server/src/tree/shared.ts); a test compares them.
CREATE FUNCTION pipeline_lock(p_project integer) RETURNS void
LANGUAGE sql AS $$ SELECT pg_advisory_xact_lock(1953654117, p_project) $$;

-- ── Folder and media writes ──────────────────────────────────────────────────

-- A new folder at the end of its parent, born in its parent's trash state (what is created under a
-- trashed folder is hidden with it, as the builder does).
CREATE FUNCTION pipeline_new_folder(p_project integer, p_parent integer, p_base text,
                                    p_kind pipeline_folder_kind, p_department integer, p_asset_type text)
RETURNS integer LANGUAGE plpgsql AS $$
DECLARE
  v_deleted timestamp(3);
  v_batch uuid;
  v_id integer;
BEGIN
  SELECT f."deleted_at", f."deleted_batch_id" INTO v_deleted, v_batch FROM "folder" f WHERE f."id" = p_parent;
  INSERT INTO "folder" ("project_id", "parent_id", "name", "order", "updated_at", "deleted_at", "deleted_batch_id")
  VALUES (p_project, p_parent, pipeline_free_folder_name(p_project, p_parent, p_base, NULL),
          (SELECT coalesce(max(f."order") + 1, 0) FROM "folder" f
            WHERE f."project_id" = p_project AND f."parent_id" IS NOT DISTINCT FROM p_parent),
          now(), v_deleted, v_batch)
  RETURNING "id" INTO v_id;
  IF p_kind IS NOT NULL THEN
    INSERT INTO "pipeline_folder_label" ("folder_id", "kind", "department_id", "asset_type")
    VALUES (v_id, p_kind, p_department, p_asset_type);
  END IF;
  RETURN v_id;
END;
$$;

CREATE FUNCTION pipeline_new_media(p_folder integer, p_base text) RETURNS integer
LANGUAGE plpgsql AS $$
DECLARE
  v_id integer;
BEGIN
  INSERT INTO "media" ("project_id", "folder_id", "name", "order", "updated_at", "deleted_at", "deleted_batch_id")
  SELECT f."project_id", f."id", pipeline_free_media_name(f."id", p_base, NULL),
         (SELECT coalesce(max(m."order") + 1, 0) FROM "media" m WHERE m."folder_id" = f."id"),
         now(), f."deleted_at", f."deleted_batch_id"
    FROM "folder" f WHERE f."id" = p_folder
  RETURNING "id" INTO v_id;
  RETURN v_id;
END;
$$;

-- An asset-type or department folder left empty goes away (the builder makes only used ones).
CREATE FUNCTION pipeline_prune(p_folder integer) RETURNS void
LANGUAGE sql AS $$
  DELETE FROM "folder" f
   WHERE f."id" = p_folder
     AND EXISTS (SELECT 1 FROM "pipeline_folder_label" l
                  WHERE l."folder_id" = f."id" AND l."kind" IN ('DEPARTMENT', 'ASSET_TYPE'))
     AND NOT EXISTS (SELECT 1 FROM "folder" c WHERE c."parent_id" = f."id")
     AND NOT EXISTS (SELECT 1 FROM "media" m WHERE m."folder_id" = f."id")
$$;

-- Puts a folder under `p_parent` with a name that fits `p_base`; writes nothing when both already
-- hold. A moved folder keeps its trash state (V2 decides it).
CREATE FUNCTION pipeline_place_folder(p_folder integer, p_parent integer, p_base text) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
  f record;
  v_name text;
BEGIN
  SELECT * INTO f FROM "folder" WHERE "id" = p_folder;
  IF NOT FOUND THEN RETURN; END IF;
  IF f."parent_id" IS NOT DISTINCT FROM p_parent AND pipeline_name_fits(f."name", p_base) THEN RETURN; END IF;
  IF pipeline_name_fits(f."name", p_base)
     AND pipeline_free_folder_name(f."project_id", p_parent, f."name", f."id") = f."name" THEN
    v_name := f."name";
  ELSE
    v_name := pipeline_free_folder_name(f."project_id", p_parent, p_base, f."id");
  END IF;
  UPDATE "folder" SET "parent_id" = p_parent, "name" = v_name, "updated_at" = now() WHERE "id" = p_folder;
  IF f."parent_id" IS DISTINCT FROM p_parent THEN
    PERFORM pipeline_prune(f."parent_id");
  END IF;
END;
$$;

-- Same for a media. Pipeline media are never trashed on their own (tasks have no trash), so a
-- moved media takes its new folder's trash state.
CREATE FUNCTION pipeline_place_media(p_media integer, p_folder integer, p_base text) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
  m record;
  target record;
  v_name text;
BEGIN
  SELECT * INTO m FROM "media" WHERE "id" = p_media;
  IF NOT FOUND THEN RETURN; END IF;
  IF m."folder_id" = p_folder AND pipeline_name_fits(m."name", p_base) THEN RETURN; END IF;
  IF pipeline_name_fits(m."name", p_base)
     AND pipeline_free_media_name(p_folder, m."name", m."id") = m."name" THEN
    v_name := m."name";
  ELSE
    v_name := pipeline_free_media_name(p_folder, p_base, m."id");
  END IF;
  IF m."folder_id" = p_folder THEN
    UPDATE "media" SET "name" = v_name, "updated_at" = now() WHERE "id" = p_media;
  ELSE
    SELECT f."deleted_at", f."deleted_batch_id" INTO target FROM "folder" f WHERE f."id" = p_folder;
    UPDATE "media"
       SET "folder_id" = p_folder, "name" = v_name, "updated_at" = now(),
           "deleted_at" = target."deleted_at", "deleted_batch_id" = target."deleted_batch_id"
     WHERE "id" = p_media;
    PERFORM pipeline_prune(m."folder_id");
  END IF;
END;
$$;

-- ── Trash ────────────────────────────────────────────────────────────────────

-- Trashes a live folder and everything live under it in one new batch.
CREATE FUNCTION pipeline_trash_folder(p_folder integer, p_at timestamp(3)) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
  v_path ltree;
  v_batch uuid := gen_random_uuid();
BEGIN
  SELECT f."path" INTO v_path FROM "folder" f WHERE f."id" = p_folder AND f."deleted_at" IS NULL;
  IF NOT FOUND THEN RETURN; END IF;
  UPDATE "folder" SET "deleted_at" = p_at, "deleted_batch_id" = v_batch, "updated_at" = now()
   WHERE "path" <@ v_path AND "deleted_at" IS NULL;
  UPDATE "media" SET "deleted_at" = p_at, "deleted_batch_id" = v_batch, "updated_at" = now()
   WHERE "deleted_at" IS NULL AND "folder_id" IN (SELECT f."id" FROM "folder" f WHERE f."path" <@ v_path);
END;
$$;

-- Restores a trashed folder with what went to the trash in its batch. A name a live sibling took
-- meanwhile gets the next ` (n)`; an entity V2 still keeps in the trash is trashed again on its own.
CREATE FUNCTION pipeline_restore_folder(p_folder integer) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
  f record;
  r record;
BEGIN
  SELECT * INTO f FROM "folder" WHERE "id" = p_folder AND "deleted_at" IS NOT NULL;
  IF NOT FOUND THEN RETURN; END IF;
  FOR r IN
    SELECT d."id", d."project_id", d."parent_id", d."name" FROM "folder" d
     WHERE d."path" <@ f."path"
       AND (d."id" = f."id" OR (f."deleted_batch_id" IS NOT NULL AND d."deleted_batch_id" = f."deleted_batch_id"))
     ORDER BY nlevel(d."path"), d."id"
  LOOP
    UPDATE "folder"
       SET "name" = pipeline_free_folder_name(r."project_id", r."parent_id", r."name", r."id"),
           "deleted_at" = NULL, "deleted_batch_id" = NULL, "updated_at" = now()
     WHERE "id" = r."id";
  END LOOP;
  IF f."deleted_batch_id" IS NOT NULL THEN
    FOR r IN
      SELECT m."id", m."folder_id", m."name" FROM "media" m JOIN "folder" d ON d."id" = m."folder_id"
       WHERE d."path" <@ f."path" AND m."deleted_batch_id" = f."deleted_batch_id"
       ORDER BY m."id"
    LOOP
      UPDATE "media"
         SET "name" = pipeline_free_media_name(r."folder_id", r."name", r."id"),
             "deleted_at" = NULL, "deleted_batch_id" = NULL, "updated_at" = now()
       WHERE "id" = r."id";
    END LOOP;
  END IF;
  FOR r IN
    SELECT e."folder_id", e."deleted_at"
      FROM (SELECT "folder_id", "deletedAt" AS "deleted_at" FROM "Episode" WHERE "deletedAt" IS NOT NULL
            UNION ALL SELECT "folder_id", "deletedAt" FROM "Sequence" WHERE "deletedAt" IS NOT NULL
            UNION ALL SELECT "folder_id", "deletedAt" FROM "Shot" WHERE "deletedAt" IS NOT NULL
            UNION ALL SELECT "folder_id", "deletedAt" FROM "Asset" WHERE "deletedAt" IS NOT NULL) e
      JOIN "folder" d ON d."id" = e."folder_id"
     WHERE d."path" <@ f."path" AND d."id" <> f."id" AND d."deleted_at" IS NULL
     ORDER BY nlevel(d."path"), d."id"
  LOOP
    PERFORM pipeline_trash_folder(r."folder_id", r."deleted_at");
  END LOOP;
END;
$$;

-- ── Fixed folders ────────────────────────────────────────────────────────────

-- `Shots` or `Assets`: the oldest one of the project (as the builder reads it), made on first use.
CREATE FUNCTION pipeline_root(p_project integer, p_kind pipeline_folder_kind) RETURNS integer
LANGUAGE plpgsql AS $$
DECLARE
  v_id integer;
BEGIN
  SELECT min(f."id") INTO v_id FROM "pipeline_folder_label" l JOIN "folder" f ON f."id" = l."folder_id"
   WHERE f."project_id" = p_project AND l."kind" = p_kind;
  IF v_id IS NULL THEN
    v_id := pipeline_new_folder(p_project, NULL, CASE p_kind WHEN 'SHOTS_ROOT' THEN 'Shots' ELSE 'Assets' END,
                                p_kind, NULL, NULL);
  END IF;
  RETURN v_id;
END;
$$;

CREATE FUNCTION pipeline_asset_type_folder(p_project integer, p_type_name text) RETURNS integer
LANGUAGE plpgsql AS $$
DECLARE
  v_root integer := pipeline_root(p_project, 'ASSETS_ROOT');
  v_id integer;
BEGIN
  SELECT min(f."id") INTO v_id FROM "pipeline_folder_label" l JOIN "folder" f ON f."id" = l."folder_id"
   WHERE l."kind" = 'ASSET_TYPE' AND f."parent_id" = v_root AND lower(l."asset_type") = lower(p_type_name);
  IF v_id IS NULL THEN
    v_id := pipeline_new_folder(p_project, v_root, p_type_name, 'ASSET_TYPE', NULL, p_type_name);
  END IF;
  RETURN v_id;
END;
$$;

CREATE FUNCTION pipeline_department_folder(p_container integer, p_department integer) RETURNS integer
LANGUAGE plpgsql AS $$
DECLARE
  v_id integer;
  v_project integer;
BEGIN
  SELECT min(f."id") INTO v_id FROM "pipeline_folder_label" l JOIN "folder" f ON f."id" = l."folder_id"
   WHERE l."kind" = 'DEPARTMENT' AND l."department_id" = p_department AND f."parent_id" = p_container;
  IF v_id IS NULL THEN
    SELECT f."project_id" INTO v_project FROM "folder" f WHERE f."id" = p_container;
    v_id := pipeline_new_folder(v_project, p_container,
              (SELECT pipeline_safe_name(d."name", 'Department ' || d."id") FROM "Department" d WHERE d."id" = p_department),
              'DEPARTMENT', p_department, NULL);
  END IF;
  RETURN v_id;
END;
$$;

-- ── One entity in place ──────────────────────────────────────────────────────
-- Each returns the entity's folder (or media), creating it when missing: a child placed before its
-- parent (a shot whose sequence has no folder yet) places the parent first.

CREATE FUNCTION pipeline_sync_episode(p_id integer) RETURNS integer
LANGUAGE plpgsql AS $$
DECLARE
  e record;
  v_root integer;
  v_base text;
  v_folder integer;
BEGIN
  SELECT x.*, p."episodesEnabled" AS "enabled" INTO e
    FROM "Episode" x JOIN "Project" p ON p."id" = x."projectId" WHERE x."id" = p_id;
  -- Episodes get a folder only where the project shows them; the toggle trigger handles the switch.
  IF NOT FOUND OR NOT e."enabled" THEN RETURN NULL; END IF;
  PERFORM pipeline_lock(e."projectId");
  v_root := pipeline_root(e."projectId", 'SHOTS_ROOT');
  v_base := pipeline_safe_name(e."code", 'Episode ' || e."id");
  v_folder := e."folder_id";
  IF v_folder IS NULL THEN
    v_folder := pipeline_new_folder(e."projectId", v_root, v_base, NULL, NULL, NULL);
    UPDATE "Episode" SET "folder_id" = v_folder WHERE "id" = e."id";
    IF e."deletedAt" IS NOT NULL THEN PERFORM pipeline_trash_folder(v_folder, e."deletedAt"); END IF;
  ELSE
    PERFORM pipeline_place_folder(v_folder, v_root, v_base);
  END IF;
  RETURN v_folder;
END;
$$;

CREATE FUNCTION pipeline_sync_sequence(p_id integer) RETURNS integer
LANGUAGE plpgsql AS $$
DECLARE
  s record;
  v_parent integer;
  v_base text;
  v_folder integer;
BEGIN
  SELECT x.*, p."episodesEnabled" AS "enabled" INTO s
    FROM "Sequence" x JOIN "Project" p ON p."id" = x."projectId" WHERE x."id" = p_id;
  IF NOT FOUND THEN RETURN NULL; END IF;
  PERFORM pipeline_lock(s."projectId");
  IF s."enabled" AND s."episodeId" IS NOT NULL THEN
    SELECT e."folder_id" INTO v_parent FROM "Episode" e WHERE e."id" = s."episodeId";
    IF v_parent IS NULL THEN v_parent := pipeline_sync_episode(s."episodeId"); END IF;
  END IF;
  v_parent := coalesce(v_parent, pipeline_root(s."projectId", 'SHOTS_ROOT'));
  v_base := pipeline_safe_name(s."code", 'Sequence ' || s."id");
  v_folder := s."folder_id";
  IF v_folder IS NULL THEN
    v_folder := pipeline_new_folder(s."projectId", v_parent, v_base, NULL, NULL, NULL);
    UPDATE "Sequence" SET "folder_id" = v_folder WHERE "id" = s."id";
    IF s."deletedAt" IS NOT NULL THEN PERFORM pipeline_trash_folder(v_folder, s."deletedAt"); END IF;
  ELSE
    PERFORM pipeline_place_folder(v_folder, v_parent, v_base);
  END IF;
  RETURN v_folder;
END;
$$;

CREATE FUNCTION pipeline_sync_shot(p_id integer) RETURNS integer
LANGUAGE plpgsql AS $$
DECLARE
  s record;
  v_parent integer;
  v_base text;
  v_folder integer;
BEGIN
  SELECT * INTO s FROM "Shot" WHERE "id" = p_id;
  IF NOT FOUND THEN RETURN NULL; END IF;
  PERFORM pipeline_lock(s."projectId");
  IF s."sequenceId" IS NOT NULL THEN
    SELECT q."folder_id" INTO v_parent FROM "Sequence" q WHERE q."id" = s."sequenceId";
    IF v_parent IS NULL THEN v_parent := pipeline_sync_sequence(s."sequenceId"); END IF;
  END IF;
  v_parent := coalesce(v_parent, pipeline_root(s."projectId", 'SHOTS_ROOT'));
  v_base := pipeline_safe_name(s."code", 'Shot ' || s."id");
  v_folder := s."folder_id";
  IF v_folder IS NULL THEN
    v_folder := pipeline_new_folder(s."projectId", v_parent, v_base, NULL, NULL, NULL);
    UPDATE "Shot" SET "folder_id" = v_folder WHERE "id" = s."id";
    IF s."deletedAt" IS NOT NULL THEN PERFORM pipeline_trash_folder(v_folder, s."deletedAt"); END IF;
  ELSE
    PERFORM pipeline_place_folder(v_folder, v_parent, v_base);
  END IF;
  RETURN v_folder;
END;
$$;

CREATE FUNCTION pipeline_sync_asset(p_id integer) RETURNS integer
LANGUAGE plpgsql AS $$
DECLARE
  a record;
  v_parent integer;
  v_base text;
  v_folder integer;
BEGIN
  SELECT * INTO a FROM "Asset" WHERE "id" = p_id;
  IF NOT FOUND THEN RETURN NULL; END IF;
  PERFORM pipeline_lock(a."projectId");
  v_parent := pipeline_asset_type_folder(a."projectId", pipeline_asset_type_name(a."type"::text, a."typeLabel"));
  v_base := pipeline_safe_name(a."name", 'Asset ' || a."id");
  v_folder := a."folder_id";
  IF v_folder IS NULL THEN
    v_folder := pipeline_new_folder(a."projectId", v_parent, v_base, NULL, NULL, NULL);
    UPDATE "Asset" SET "folder_id" = v_folder WHERE "id" = a."id";
    IF a."deletedAt" IS NOT NULL THEN PERFORM pipeline_trash_folder(v_folder, a."deletedAt"); END IF;
  ELSE
    PERFORM pipeline_place_folder(v_folder, v_parent, v_base);
  END IF;
  RETURN v_folder;
END;
$$;

-- A task is a media named after it, in its department folder under its shot or asset.
CREATE FUNCTION pipeline_sync_task(p_id integer) RETURNS integer
LANGUAGE plpgsql AS $$
DECLARE
  t record;
  v_project integer;
  v_container integer;
  v_target integer;
  v_base text;
  v_media integer;
BEGIN
  SELECT * INTO t FROM "Task" WHERE "id" = p_id;
  IF NOT FOUND THEN RETURN NULL; END IF;
  IF t."shotId" IS NOT NULL THEN
    SELECT s."projectId", s."folder_id" INTO v_project, v_container FROM "Shot" s WHERE s."id" = t."shotId";
    IF v_project IS NOT NULL AND v_container IS NULL THEN v_container := pipeline_sync_shot(t."shotId"); END IF;
  ELSIF t."assetId" IS NOT NULL THEN
    SELECT a."projectId", a."folder_id" INTO v_project, v_container FROM "Asset" a WHERE a."id" = t."assetId";
    IF v_project IS NOT NULL AND v_container IS NULL THEN v_container := pipeline_sync_asset(t."assetId"); END IF;
  END IF;
  IF v_container IS NULL THEN RETURN t."media_id"; END IF;
  PERFORM pipeline_lock(v_project);
  v_target := CASE WHEN t."departmentId" IS NOT NULL
                   THEN pipeline_department_folder(v_container, t."departmentId") ELSE v_container END;
  v_base := pipeline_safe_name(t."name", 'Task ' || t."id");
  v_media := t."media_id";
  IF v_media IS NULL THEN
    v_media := pipeline_new_media(v_target, v_base);
    UPDATE "Task" SET "media_id" = v_media WHERE "id" = t."id";
  ELSE
    PERFORM pipeline_place_media(v_media, v_target, v_base);
  END IF;
  RETURN v_media;
END;
$$;

-- The `main` media of an asset for one department: versions put directly on the asset. Keeps the
-- version's current one while it still fits, else joins the asset's other versions of that
-- department, else makes a new `main`.
CREATE FUNCTION pipeline_asset_main_media(p_asset integer, p_department integer, p_version integer, p_current integer)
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
  SELECT v."media_id" INTO v_media FROM "Version" v JOIN "media" m ON m."id" = v."media_id"
   WHERE v."assetId" = p_asset AND v."departmentId" IS NOT DISTINCT FROM p_department
     AND v."id" <> p_version AND m."folder_id" = v_target
   ORDER BY v."id" LIMIT 1;
  IF v_media IS NULL THEN v_media := pipeline_new_media(v_target, 'main'); END IF;
  RETURN v_media;
END;
$$;

-- The head of a media is its latest live version.
CREATE FUNCTION pipeline_refresh_head(p_media integer) RETURNS void
LANGUAGE sql AS $$
  UPDATE "media" m SET "head_version_id" = h."id"
    FROM (SELECT (SELECT v."id" FROM "Version" v WHERE v."media_id" = p_media AND v."deletedAt" IS NULL
                   ORDER BY v."createdAt" DESC, v."id" DESC LIMIT 1) AS "id") h
   WHERE m."id" = p_media AND m."head_version_id" IS DISTINCT FROM h."id"
$$;

-- A media a version left: dropped when nothing holds it any more (an asset's `main` emptied by a
-- department change, a deleted task's media), else its head is recomputed. Until step 6 every
-- version has a task or an asset, so a media that held one is a pipeline media.
CREATE FUNCTION pipeline_settle_media(p_media integer) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
  v_folder integer;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM "Version" v WHERE v."media_id" = p_media)
     AND NOT EXISTS (SELECT 1 FROM "Task" t WHERE t."media_id" = p_media) THEN
    DELETE FROM "media" WHERE "id" = p_media RETURNING "folder_id" INTO v_folder;
    PERFORM pipeline_prune(v_folder);
  ELSE
    PERFORM pipeline_refresh_head(p_media);
  END IF;
END;
$$;

-- Deletes the folder of a purged entity, unless something still under it would go with it: a
-- version (`Version.media_id` cascades on delete) or another entity's folder.
CREATE FUNCTION pipeline_drop_folder(p_folder integer) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
  f record;
BEGIN
  SELECT * INTO f FROM "folder" WHERE "id" = p_folder;
  IF NOT FOUND THEN RETURN; END IF;
  IF EXISTS (SELECT 1 FROM "Version" v JOIN "media" m ON m."id" = v."media_id" JOIN "folder" d ON d."id" = m."folder_id"
              WHERE d."path" <@ f."path")
     OR EXISTS (SELECT 1 FROM "folder" d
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

-- ── Triggers: episodes, sequences, shots, assets ─────────────────────────────

CREATE FUNCTION pipeline_entity_written() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND NEW."deletedAt" IS DISTINCT FROM OLD."deletedAt" AND NEW."folder_id" IS NOT NULL THEN
    PERFORM pipeline_lock(NEW."projectId");
    IF NEW."deletedAt" IS NULL THEN
      PERFORM pipeline_restore_folder(NEW."folder_id");
    ELSE
      PERFORM pipeline_trash_folder(NEW."folder_id", NEW."deletedAt");
    END IF;
  END IF;
  -- After a restore too: the folder's name may have taken a ` (n)` that no longer fits.
  CASE TG_TABLE_NAME
    WHEN 'Episode' THEN PERFORM pipeline_sync_episode(NEW."id");
    WHEN 'Sequence' THEN PERFORM pipeline_sync_sequence(NEW."id");
    WHEN 'Shot' THEN PERFORM pipeline_sync_shot(NEW."id");
    ELSE PERFORM pipeline_sync_asset(NEW."id");
  END CASE;
  RETURN NULL;
END;
$$;

CREATE TRIGGER pipeline_episode_written AFTER INSERT OR UPDATE OF "code", "deletedAt" ON "Episode"
  FOR EACH ROW EXECUTE FUNCTION pipeline_entity_written();
CREATE TRIGGER pipeline_sequence_written AFTER INSERT OR UPDATE OF "code", "episodeId", "deletedAt" ON "Sequence"
  FOR EACH ROW EXECUTE FUNCTION pipeline_entity_written();
CREATE TRIGGER pipeline_shot_written AFTER INSERT OR UPDATE OF "code", "sequenceId", "deletedAt" ON "Shot"
  FOR EACH ROW EXECUTE FUNCTION pipeline_entity_written();
CREATE TRIGGER pipeline_asset_written AFTER INSERT OR UPDATE OF "name", "type", "typeLabel", "deletedAt" ON "Asset"
  FOR EACH ROW EXECUTE FUNCTION pipeline_entity_written();

-- Purge. Before an episode or sequence goes, its children's folders move to `Shots` (where V2
-- puts them: `episodeId`/`sequenceId` are SET NULL), so deleting its folder takes no shot with
-- it. Skipped when the whole project is being deleted (its folders cascade with it).
CREATE FUNCTION pipeline_entity_deleting() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  r record;
  v_root integer;
BEGIN
  IF OLD."folder_id" IS NULL OR NOT EXISTS (SELECT 1 FROM "Project" p WHERE p."id" = OLD."projectId") THEN
    RETURN OLD;
  END IF;
  PERFORM pipeline_lock(OLD."projectId");
  v_root := pipeline_root(OLD."projectId", 'SHOTS_ROOT');
  IF TG_TABLE_NAME = 'Episode' THEN
    FOR r IN SELECT q."id", q."code", q."folder_id" FROM "Sequence" q WHERE q."episodeId" = OLD."id" AND q."folder_id" IS NOT NULL LOOP
      PERFORM pipeline_place_folder(r."folder_id", v_root, pipeline_safe_name(r."code", 'Sequence ' || r."id"));
    END LOOP;
  ELSE
    FOR r IN SELECT s."id", s."code", s."folder_id" FROM "Shot" s WHERE s."sequenceId" = OLD."id" AND s."folder_id" IS NOT NULL LOOP
      PERFORM pipeline_place_folder(r."folder_id", v_root, pipeline_safe_name(r."code", 'Shot ' || r."id"));
    END LOOP;
  END IF;
  RETURN OLD;
END;
$$;

CREATE TRIGGER pipeline_episode_deleting BEFORE DELETE ON "Episode"
  FOR EACH ROW EXECUTE FUNCTION pipeline_entity_deleting();
CREATE TRIGGER pipeline_sequence_deleting BEFORE DELETE ON "Sequence"
  FOR EACH ROW EXECUTE FUNCTION pipeline_entity_deleting();

-- The folder goes at commit, once every cascade has run: a shot's versions go two levels down
-- (shot, task, version), after this row's own AFTER triggers. Deferred, so one per transaction end.
CREATE FUNCTION pipeline_entity_deleted() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF OLD."folder_id" IS NOT NULL AND EXISTS (SELECT 1 FROM "Project" p WHERE p."id" = OLD."projectId") THEN
    PERFORM pipeline_lock(OLD."projectId");
    PERFORM pipeline_drop_folder(OLD."folder_id");
  END IF;
  RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER pipeline_episode_deleted AFTER DELETE ON "Episode"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION pipeline_entity_deleted();
CREATE CONSTRAINT TRIGGER pipeline_sequence_deleted AFTER DELETE ON "Sequence"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION pipeline_entity_deleted();
CREATE CONSTRAINT TRIGGER pipeline_shot_deleted AFTER DELETE ON "Shot"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION pipeline_entity_deleted();
CREATE CONSTRAINT TRIGGER pipeline_asset_deleted AFTER DELETE ON "Asset"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION pipeline_entity_deleted();

-- ── Triggers: tasks ──────────────────────────────────────────────────────────

CREATE FUNCTION pipeline_task_written() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pipeline_sync_task(NEW."id");
  RETURN NULL;
END;
$$;

CREATE TRIGGER pipeline_task_written AFTER INSERT OR UPDATE OF "name", "shotId", "assetId", "departmentId" ON "Task"
  FOR EACH ROW EXECUTE FUNCTION pipeline_task_written();

CREATE FUNCTION pipeline_task_deleted() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF OLD."media_id" IS NOT NULL THEN
    PERFORM pipeline_lock(m."project_id") FROM "media" m WHERE m."id" = OLD."media_id";
    PERFORM pipeline_settle_media(OLD."media_id");
  END IF;
  RETURN NULL;
END;
$$;

-- Deferred for the same reason: the task's versions must be gone before its media is settled.
CREATE CONSTRAINT TRIGGER pipeline_task_deleted AFTER DELETE ON "Task"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION pipeline_task_deleted();

-- ── Triggers: versions ───────────────────────────────────────────────────────

-- A version's stack follows its task or asset (and department, for an asset's own versions). A
-- version V2 trashes gets a batch of its own, as the builder gave existing ones, so restoring a
-- folder never revives it; `deletedAt` itself stays V2's.
CREATE FUNCTION pipeline_version_set_media() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  -- A trash or restore alone keeps the stack: the step 3 tree functions trash versions in place.
  IF TG_OP = 'UPDATE' AND NEW."taskId" IS NOT DISTINCT FROM OLD."taskId"
     AND NEW."assetId" IS NOT DISTINCT FROM OLD."assetId"
     AND NEW."departmentId" IS NOT DISTINCT FROM OLD."departmentId" THEN
    NULL;
  ELSIF NEW."taskId" IS NOT NULL THEN
    NEW."media_id" := coalesce((SELECT t."media_id" FROM "Task" t WHERE t."id" = NEW."taskId"),
                               pipeline_sync_task(NEW."taskId"));
  ELSIF NEW."assetId" IS NOT NULL THEN
    NEW."media_id" := pipeline_asset_main_media(NEW."assetId", NEW."departmentId", NEW."id",
                                                CASE WHEN TG_OP = 'UPDATE' THEN OLD."media_id" END);
  END IF;
  IF NEW."deletedAt" IS NULL THEN
    NEW."deleted_batch_id" := NULL;
  ELSIF NEW."deleted_batch_id" IS NULL THEN
    NEW."deleted_batch_id" := gen_random_uuid();
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER pipeline_version_set_media BEFORE INSERT OR UPDATE OF "taskId", "assetId", "departmentId", "deletedAt" ON "Version"
  FOR EACH ROW EXECUTE FUNCTION pipeline_version_set_media();

-- The media a version left is settled first, so a head moving between two media never holds the
-- unique `head_version_id` twice.
CREATE FUNCTION pipeline_version_written() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD."media_id" IS NOT NULL THEN PERFORM pipeline_settle_media(OLD."media_id"); END IF;
    RETURN NULL;
  END IF;
  IF TG_OP = 'UPDATE' AND OLD."media_id" IS NOT NULL AND OLD."media_id" IS DISTINCT FROM NEW."media_id" THEN
    PERFORM pipeline_settle_media(OLD."media_id");
  END IF;
  IF NEW."media_id" IS NOT NULL THEN PERFORM pipeline_refresh_head(NEW."media_id"); END IF;
  RETURN NULL;
END;
$$;

CREATE TRIGGER pipeline_version_written
  AFTER INSERT OR UPDATE OF "taskId", "assetId", "departmentId", "deletedAt", "createdAt" OR DELETE ON "Version"
  FOR EACH ROW EXECUTE FUNCTION pipeline_version_written();

-- ── Triggers: departments and the episodes switch ────────────────────────────

CREATE FUNCTION pipeline_department_renamed() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT f."id", f."project_id", f."parent_id" FROM "pipeline_folder_label" l JOIN "folder" f ON f."id" = l."folder_id"
     WHERE l."kind" = 'DEPARTMENT' AND l."department_id" = NEW."id" ORDER BY f."project_id", f."id"
  LOOP
    PERFORM pipeline_lock(r."project_id");
    PERFORM pipeline_place_folder(r."id", r."parent_id", pipeline_safe_name(NEW."name", 'Department ' || NEW."id"));
  END LOOP;
  RETURN NULL;
END;
$$;

CREATE TRIGGER pipeline_department_renamed AFTER UPDATE OF "name" ON "Department"
  FOR EACH ROW WHEN (NEW."name" IS DISTINCT FROM OLD."name") EXECUTE FUNCTION pipeline_department_renamed();

-- Turning episodes on gives them folders and moves their sequences in; turning them off moves the
-- sequences back under `Shots` and removes the episode folders.
CREATE FUNCTION pipeline_episodes_switched() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  r record;
BEGIN
  PERFORM pipeline_lock(NEW."id");
  IF NEW."episodesEnabled" THEN
    FOR r IN SELECT e."id" FROM "Episode" e WHERE e."projectId" = NEW."id" ORDER BY e."order", e."code", e."id" LOOP
      PERFORM pipeline_sync_episode(r."id");
    END LOOP;
  END IF;
  FOR r IN SELECT q."id" FROM "Sequence" q WHERE q."projectId" = NEW."id" AND q."episodeId" IS NOT NULL ORDER BY q."id" LOOP
    PERFORM pipeline_sync_sequence(r."id");
  END LOOP;
  IF NOT NEW."episodesEnabled" THEN
    FOR r IN SELECT e."folder_id" FROM "Episode" e WHERE e."projectId" = NEW."id" AND e."folder_id" IS NOT NULL LOOP
      PERFORM pipeline_drop_folder(r."folder_id");
    END LOOP;
  END IF;
  RETURN NULL;
END;
$$;

CREATE TRIGGER pipeline_episodes_switched AFTER UPDATE OF "episodesEnabled" ON "Project"
  FOR EACH ROW WHEN (NEW."episodesEnabled" IS DISTINCT FROM OLD."episodesEnabled")
  EXECUTE FUNCTION pipeline_episodes_switched();

-- ── Drift probe ──────────────────────────────────────────────────────────────
-- Every V2 row whose folder or media disagrees with the rules above, with the first problem found.
-- Empty when the tree is in step. A live folder under a trashed one is allowed (V2 can restore a
-- shot under a trashed sequence); a trashed folder for a live entity only under a trashed ancestor.

CREATE FUNCTION pipeline_tree_drift() RETURNS TABLE (entity text, entity_id integer, problem text)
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
    SELECT 'Version', v."id",
           CASE
             WHEN v."media_id" IS NULL THEN 'no media'
             WHEN v."taskId" IS NOT NULL AND v."media_id" IS DISTINCT FROM t."media_id" THEN 'not in its task media'
             WHEN v."assetId" IS NOT NULL
                  AND (m."folder_id" IS DISTINCT FROM
                         CASE WHEN v."departmentId" IS NULL THEN a."folder_id" ELSE df.folder_id END
                       OR EXISTS (SELECT 1 FROM "Task" x WHERE x."media_id" = v."media_id"))
               THEN 'not in its asset main media'
           END
      FROM "Version" v
      LEFT JOIN "Task" t ON t."id" = v."taskId"
      LEFT JOIN "Asset" a ON a."id" = v."assetId"
      LEFT JOIN department_folder df ON df.container_id = a."folder_id" AND df."department_id" = v."departmentId"
      LEFT JOIN "media" m ON m."id" = v."media_id"
    UNION ALL
    SELECT 'Asset', v."assetId", 'versions of one department in several main media'
      FROM "Version" v WHERE v."assetId" IS NOT NULL
     GROUP BY v."assetId", v."departmentId" HAVING count(DISTINCT v."media_id") > 1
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

COMMIT;
