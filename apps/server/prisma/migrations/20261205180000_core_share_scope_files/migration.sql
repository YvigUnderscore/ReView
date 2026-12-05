-- Phase 2b step 6d (D6 of the core folders spec, section 9b): the V2 `MEDIA` share scope, an
-- explicit list of files (`ShareLinkMedia`), is renamed `FILES`. Renaming the enum value keeps
-- every existing link on the same rows, so each one exposes exactly the files it exposed before.
-- The name `MEDIA` is left free for sharing a media stack, which lands with folder sharing.
ALTER TYPE "ShareScope" RENAME VALUE 'MEDIA' TO 'FILES';
