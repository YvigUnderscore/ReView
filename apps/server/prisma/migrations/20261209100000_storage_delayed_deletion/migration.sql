-- Phase 3 step 6: delayed object deletion and the "not in the backup" flag.

-- Every object deletion is recorded here and applied after the grace delay.
CREATE TABLE "pending_object_deletion" (
    "id" SERIAL NOT NULL,
    "key" TEXT NOT NULL,
    "is_prefix" BOOLEAN NOT NULL,
    "requested_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "pending_object_deletion_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "pending_object_deletion_requested_at_idx" ON "pending_object_deletion"("requested_at");

-- A media whose file a selective backup left out; set by the restore.
ALTER TABLE "MediaObject" ADD COLUMN "not_in_backup" BOOLEAN NOT NULL DEFAULT false;
