-- Phase 2b step 6a: the writer names a version's media; the mirror keeps it when it is valid.
--
-- V2 writes now resolve the media themselves (`lib/versionStack.ts`, which calls the functions
-- below) and pass it with the version. On insert the trigger used to ignore that value: for an
-- asset version it looked for another version of the asset and, finding none, made a second
-- `main` media beside the one the writer had just made (on update, after a change of asset, the
-- same). It now hands `NEW.media_id` to `pipeline_asset_main_media` as the current media, which
-- keeps it when it is a `main` in the right folder. A writer that passes no media leaves
-- `NEW.media_id` as it was (`OLD.media_id` on update, null on insert), so V2 behaviour is unchanged. Task versions are unchanged: both sides read the task's media. Step 6c drops this
-- trigger with the `taskId` / `assetId` columns.

CREATE OR REPLACE FUNCTION pipeline_version_set_media() RETURNS trigger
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
                                                NEW."media_id");
  END IF;
  IF NEW."deletedAt" IS NULL THEN
    NEW."deleted_batch_id" := NULL;
  ELSIF NEW."deleted_batch_id" IS NULL THEN
    NEW."deleted_batch_id" := gen_random_uuid();
  END IF;
  RETURN NEW;
END;
$$;
