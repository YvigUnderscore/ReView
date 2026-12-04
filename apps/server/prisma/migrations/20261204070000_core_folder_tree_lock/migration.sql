-- Core tree (phase 2b step 3): folder writes of one project run one after another.
--
-- The operations take a transaction-level advisory lock (FOLDER_TREE_LOCK_KEY, project id) before
-- they check anything. The path trigger takes the same lock, so a writer that skips the operations
-- (V2 code through Prisma) cannot race them: two crossing moves (A into B, B into A) would each pass
-- the cycle check on their own snapshot, and a folder inserted under a folder being moved would
-- copy its old path. Under READ COMMITTED the parent is read after the lock, so it is the committed
-- one. The key is copied from `@review/core-server` (a test compares them).

CREATE OR REPLACE FUNCTION folder_set_path() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  parent_path ltree;
  parent_project integer;
BEGIN
  PERFORM pg_advisory_xact_lock(1953654117, NEW."project_id");
  IF NEW."parent_id" IS NULL THEN
    NEW."path" := text2ltree(NEW."id"::text);
  ELSE
    SELECT "path", "project_id" INTO parent_path, parent_project FROM "folder" WHERE "id" = NEW."parent_id";
    IF parent_project <> NEW."project_id" THEN
      RAISE EXCEPTION 'folder % cannot sit under folder % of another project', NEW."id", NEW."parent_id"
        USING ERRCODE = 'check_violation';
    END IF;
    -- Moving under itself or a descendant would make a cycle. The folder's own path is read again
    -- too: a move committed while this one waited for the lock may have rewritten it.
    IF TG_OP = 'UPDATE' AND parent_path <@ (SELECT "path" FROM "folder" WHERE "id" = NEW."id") THEN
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
