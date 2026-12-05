-- Phase 2b step 5: a version's pipeline parent, read through its media and folder only.
--
-- `Version.taskId` and `Version.assetId` go away in step 6. Until 4a moves the pipeline into the
-- `tracking` plugin, the core still answers with them (API v1 and the web API keep their shapes), so
-- every read derives them from the tree the mirror keeps (migration core_pipeline_tree_mirror):
--   - task: the task whose media holds the version (`Task.media_id`);
--   - asset: for a version made on the asset itself, the asset whose folder holds the media, either
--     directly (`main`) or through a department folder under it.
-- A version in a free media (not the pipeline's) has neither. `project_id` is the media's.
-- Raw SQL joins this view; Prisma code uses the matching select in `lib/versionParent.ts`.

BEGIN;

CREATE VIEW "version_parent" AS
SELECT v."id" AS "version_id",
       t."id" AS "task_id",
       CASE WHEN t."id" IS NULL THEN coalesce(own."id", above."id") END AS "asset_id",
       m."project_id"
  FROM "Version" v
  JOIN "media" m ON m."id" = v."media_id"
  JOIN "folder" f ON f."id" = m."folder_id"
  LEFT JOIN "Task" t ON t."media_id" = m."id"
  LEFT JOIN "Asset" own ON own."folder_id" = f."id"
  LEFT JOIN "pipeline_folder_label" l ON l."folder_id" = f."id" AND l."kind" = 'DEPARTMENT'
  LEFT JOIN "Asset" above ON l."folder_id" IS NOT NULL AND above."folder_id" = f."parent_id";

COMMIT;
