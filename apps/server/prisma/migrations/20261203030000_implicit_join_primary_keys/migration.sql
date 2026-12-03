-- Prisma 6+ gives implicit many-to-many join tables a composite primary key instead of a
-- unique index. Same columns, same uniqueness: no data changes.
--
-- Only these tables: the trigram search indexes (MediaObject.originalName, Version.name) are
-- deliberately outside the Prisma schema, so a schema diff always proposes to drop them.

-- AlterTable
ALTER TABLE "_AssetAssignees" ADD CONSTRAINT "_AssetAssignees_AB_pkey" PRIMARY KEY ("A", "B");

-- DropIndex
DROP INDEX "_AssetAssignees_AB_unique";

-- AlterTable
ALTER TABLE "_AssetDepartments" ADD CONSTRAINT "_AssetDepartments_AB_pkey" PRIMARY KEY ("A", "B");

-- DropIndex
DROP INDEX "_AssetDepartments_AB_unique";

-- AlterTable
ALTER TABLE "_AssetSequences" ADD CONSTRAINT "_AssetSequences_AB_pkey" PRIMARY KEY ("A", "B");

-- DropIndex
DROP INDEX "_AssetSequences_AB_unique";

-- AlterTable
ALTER TABLE "_AssetShots" ADD CONSTRAINT "_AssetShots_AB_pkey" PRIMARY KEY ("A", "B");

-- DropIndex
DROP INDEX "_AssetShots_AB_unique";

-- AlterTable
ALTER TABLE "_EpisodeAssignees" ADD CONSTRAINT "_EpisodeAssignees_AB_pkey" PRIMARY KEY ("A", "B");

-- DropIndex
DROP INDEX "_EpisodeAssignees_AB_unique";

-- AlterTable
ALTER TABLE "_SequenceAssignees" ADD CONSTRAINT "_SequenceAssignees_AB_pkey" PRIMARY KEY ("A", "B");

-- DropIndex
DROP INDEX "_SequenceAssignees_AB_unique";

-- AlterTable
ALTER TABLE "_SequenceDepartments" ADD CONSTRAINT "_SequenceDepartments_AB_pkey" PRIMARY KEY ("A", "B");

-- DropIndex
DROP INDEX "_SequenceDepartments_AB_unique";

-- AlterTable
ALTER TABLE "_ShotAssignees" ADD CONSTRAINT "_ShotAssignees_AB_pkey" PRIMARY KEY ("A", "B");

-- DropIndex
DROP INDEX "_ShotAssignees_AB_unique";

-- AlterTable
ALTER TABLE "_ShotDepartments" ADD CONSTRAINT "_ShotDepartments_AB_pkey" PRIMARY KEY ("A", "B");

-- DropIndex
DROP INDEX "_ShotDepartments_AB_unique";

-- AlterTable
ALTER TABLE "_UserDepartments" ADD CONSTRAINT "_UserDepartments_AB_pkey" PRIMARY KEY ("A", "B");

-- DropIndex
DROP INDEX "_UserDepartments_AB_unique";

