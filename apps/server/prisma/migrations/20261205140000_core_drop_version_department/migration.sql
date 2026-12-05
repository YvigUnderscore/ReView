-- Phase 2b step 6d: `Version.departmentId` goes.
--
-- Since step 6c a version's place is its media: an asset version's department is the department
-- folder holding its `main` media (`lib/versionStack.ts`, `stackDepartmentId`). No code writes or
-- reads the column any more. No `DROP … CASCADE`: the index and the foreign key are named first.

BEGIN;

DROP INDEX "Version_departmentId_idx";
ALTER TABLE "Version" DROP CONSTRAINT "Version_departmentId_fkey";
ALTER TABLE "Version" DROP COLUMN "departmentId";

COMMIT;
