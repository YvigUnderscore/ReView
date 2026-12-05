# Folders and media

*The core tree every version lives in, how the V2 pipeline is mapped onto it, and the rules a writer must keep.*

> Updated: 2026-12-05

Every version in ReView hangs off a **media** (a version stack), and every media sits in a
**folder** of its project. Folders nest. This tree is a core primitive: a freelancer who drops
`clip.mov` into a folder gets a media `clip` with version `v1`, with no shot or task in sight.

The V2 pipeline (episodes, sequences, shots, assets, departments, tasks) is still in the core
until the `tracking` plugin is extracted. Until then it is mapped onto the tree: each pipeline
entity *is* a folder or a media, and its table only carries a pointer to it. This page explains
the model, the operations that write it, and how the V2 writes keep it in step.

## The model

| Table | What it holds | Rules |
|-------|---------------|-------|
| `folder` | `projectId`, `parentId` (null at the top), `name`, `order`, `path`, trash columns | Name 1–255 characters, trimmed, no `/` or `\`, unique among live siblings ignoring case. Depth at most 32. |
| `media` | `folderId` (never null), `name`, `order`, `headVersionId`, trash columns | Same name rules among the live media of a folder. `projectId` is copied from the folder by a trigger. |
| `Version` | `mediaId` (never null), `name` | `@@unique([mediaId, name])`, trash included: a version number never comes back. |
| `MediaObject` (`MediaFile` in code) | The files of a version | Unchanged table, renamed in Prisma only, so it is not confused with `media`. |

`path` is an `ltree` of ids from the top folder down (`12.45.78`). It answers subtree questions
(trash, permissions, search scope) with one indexed query. Database triggers write it, on insert and
when a folder moves, rewriting the whole subtree in one statement. Application code never writes
`path`, because Prisma cannot compute an `ltree`.

`headVersionId` is the latest live version of the media. It drives the thumbnail and the approval
badge, and the core keeps it current.

## Operations

Writes to the tree go through the [operation registry](operations.md), so each one checks access,
runs in the transaction the registry opens, and appends its event to the [event log](event-log.md).
The path rules live in `@review/core-server` (`src/tree/`), written with Kysely.

| Operation | REST v1 | Event |
|-----------|---------|-------|
| `folder.create` | `POST /api/folders` | `folder.created` |
| `folder.rename` | `PATCH /api/folders/:id` | `folder.renamed` |
| `folder.move` | `POST /api/folders/:id/move` | `folder.moved` |
| `folder.delete` | `DELETE /api/folders/:id` | `folder.trashed` |
| `folder.restore` | `POST /api/folders/:id/restore` | `folder.restored` |
| `media.create` | `POST /api/stacks` | `media.created` |
| `media.rename` | `PATCH /api/stacks/:id` | `media.renamed` |
| `media.move` | `POST /api/stacks/:id/move` | `media.moved` |
| `media.delete` | `DELETE /api/stacks/:id` | `media.trashed` |
| `media.restore` | `POST /api/stacks/:id/restore` | `media.restored` |

Folder operations need the `folders:write` scope, media operations `media:write`, and both the right to
manage the project. A folder never
moves into its own subtree, and nothing moves across projects. Renaming does not touch `path`.

Each write first takes a transaction-level advisory lock on the project's tree
(`FOLDER_TREE_LOCK_KEY`, then the project id). Two moves that cross each other (A into B, and B
into A) would each pass their check on their own snapshot and leave a cycle. Under the lock they
run one after the other, so a check made under it still holds at commit.

> [!IMPORTANT]
> Any new code that writes `folder` or `media` must take the same lock (`lockProjectTree`), or go
> through the operations. The migration `core_folder_tree_lock` repeats the key, and a test
> compares the two values.

### Trash

Deleting a folder trashes its subtree (folders, media and their versions) under one
`deletedBatchId`. Restoring the folder restores that batch, and nothing trashed earlier on its
own. Its trashed ancestors come back too, since a restored folder needs a live path. If a live
sibling took the name in the meantime, the restore is refused: rename one of them first. Only a
purge removes rows.

## How the V2 pipeline maps onto the tree

![A project tree: a Shots root holds episode, sequence and shot folders, an Assets root holds asset-type and asset folders, department folders sit under a shot or asset, and each task is a media holding its versions. An asset's versions without a task sit in its main media.](../assets/development/folders-and-media-tree.svg)

The tree was built once from the V2 data by a forward-only SQL migration
(`core_folder_tree_backfill`). The rules:

- a `Shots` root, then a folder per episode (only when the project uses episodes), per sequence and
  per shot; a shot without a sequence sits directly under `Shots`;
- an `Assets` root, then a folder per asset type (the V2 type label, or the type name) and per
  asset;
- under a shot or an asset, a folder per department its tasks use, named after the department;
  a task without a department sits directly in the shot or asset folder;
- a media per task, named after the task; an asset's versions with no task go in a media
  `main`, one per asset and department;
- two names that collide among siblings get ` (2)`, ` (3)` and so on.

**Folder and media names are the codes.** The shot code is its folder's name and the task name is
its media's name. Renaming a shot in V2 renames its folder.

### Labels: who says what a folder is

![The V2 tables Episode, Sequence, Shot and Asset each point to one folder, and Task points to one media. The roots, asset types and departments are labelled through pipeline_folder_label. Version points to its media only.](../assets/development/folders-and-media-labels.svg)

The tree itself does not know about shots. What a folder *means* is written beside it, as a
label:

| Label | Where it is stored |
|-------|--------------------|
| Episode, sequence, shot, asset | `folder_id` on `Episode`, `Sequence`, `Shot`, `Asset` |
| Task | `media_id` on `Task` |
| `Shots` and `Assets` roots, asset type, department | a row in `pipeline_folder_label` (`kind`, plus `departmentId` or `assetType`) |

A version has one parent: its media. Its shot, task, asset or department is read through the
media and its folders (`lib/pipeline.ts`), and the web API and the frozen pipeline API v1 still
answer `taskId` and `assetId` that way. When `tracking` is extracted, these labels move into the
plugin's schema and the core keeps only the tree.

### Keeping the tree in step with V2 writes

About 120 V2 call sites write shots, sequences, episodes, assets and tasks, many outside a
transaction, and so does the tracker sync. Rather than touch each one, the migration
`core_pipeline_tree_mirror` adds triggers: a V2 write that places a row (code, parent, type,
department, trash state) updates its folder or media in the same transaction, with the same
naming rules as the builder. Restoring a V2 entity whose name a live sibling took adds a
` (n)` suffix instead of failing, because the V2 write cannot be refused at that point. The mirror writes no event, since these are V2 writes with their own
activity entries.

Versions are the exception. A V2 writer names the version's media itself
(`resolveVersionStack`): the task's media, or the asset's `main` for that department.

> [!WARNING]
> `pipeline_tree_drift()` lists every V2 row whose folder or media disagrees with the rules. The
> integration tests assert it returns no rows after each write path. If you add a V2 write that
> places a row, add its test too, or the tree drifts silently. Phase 4a drops the mirror
> triggers when `tracking` takes over through its hooks.

## Preferences and share links

Two V2 features pointed at shots and tasks by type and id. They now point at the tree:

- **Watches, favourites and visits** store a target type as a string, `core.project`,
  `core.folder` or `core.version`. A shot, sequence or asset is stored as its folder.
  `lib/preferenceTargets.ts` translates in both directions, so the web API keeps its V2 names.
- **Share links**: the scope that lists files explicitly is now named `FILES` (it was
  `MEDIA`). Existing links expose exactly the same files. Scopes that share a whole folder or a
  media arrive with the folder-sharing screen.

## What is not here yet

The folder browser screen, restricted folders and their access lists, page cards for folder
contents and media stacks, and the context-menu and palette entries for these operations come in
phase 4a, with the card registry and the folder screen. Until then the operations are reachable
through REST v1 only.
