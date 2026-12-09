// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import { useState } from 'react';
import { Link } from 'react-router-dom';
import { fmtBytes } from './adminShared';
import type { AdminStorageReport } from '../../types/api';
import { useT } from '../../i18n';
import { Hint } from '../../components/ui/hint';

/** Rows shown at first, and added by each "show more": the heaviest projects come first. */
export const PROJECT_ROWS_STEP = 10;

/** Originals per project, revealed a step at a time: a studio with hundreds of projects keeps a short page. */
export default function ProjectOriginalsList({ projects }: { projects: AdminStorageReport['projects'] }) {
  const t = useT();
  const [shown, setShown] = useState(PROJECT_ROWS_STEP);
  if (projects.length === 0) return <Hint>{t('storage.noOriginal')}</Hint>;
  const visible = projects.slice(0, shown);
  return (
    <div className="space-y-1.5">
      {visible.map((p) => (
        <div key={p.slug} className="flex items-center justify-between gap-2 text-sm">
          <span className="min-w-0 truncate">
            {p.projectId ? (
              <Link to={`/admin/projects/${p.projectId}`} className="font-medium hover:underline">
                {p.name ?? p.slug}
              </Link>
            ) : (
              <span className="font-medium">{p.slug}</span>
            )}
            <span className="ml-1 text-xs text-muted-foreground">projects/{p.slug}/</span>
            {p.deleted && <span className="ml-1 text-xs text-destructive">{t('common.inTrash')}</span>}
            {!p.projectId && (
              <span className="ml-1 text-xs text-destructive">{t('storage.orphanProject')}</span>
            )}
          </span>
          <span className="shrink-0 text-xs text-muted-foreground">
            {t('storage.objShort', { count: p.objects })} · {fmtBytes(p.bytes)}
          </span>
        </div>
      ))}
      {projects.length > PROJECT_ROWS_STEP && (
        <div className="flex gap-3 pt-1">
          {shown < projects.length && (
            <button
              type="button"
              onClick={() => setShown((n) => n + PROJECT_ROWS_STEP)}
              className="text-xs text-primary hover:underline"
            >
              {t('storage.showMoreProjects')}
            </button>
          )}
          {shown > PROJECT_ROWS_STEP && (
            <button
              type="button"
              onClick={() => setShown(PROJECT_ROWS_STEP)}
              className="text-xs text-primary hover:underline"
            >
              {t('storage.showFewerProjects')}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
