// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import { ArchiveX } from 'lucide-react';
import { useT } from '../../i18n';

/**
 * What the viewer shows for a media whose file a restore did not bring back (`notInBackup`): the
 * selective backup kept the comments and drawings, not the file. A plain message in place of the
 * player; the comment thread beside it stays readable.
 */
export default function NotInBackupState() {
  const t = useT();
  return (
    <div
      role="status"
      className="flex min-h-0 flex-1 items-center justify-center rounded-lg border border-border bg-card/40 p-6"
    >
      <div className="max-w-md space-y-2 text-center text-sm text-muted-foreground">
        <ArchiveX size={20} className="mx-auto" aria-hidden />
        <p className="font-medium text-foreground">{t('media.notInBackup.title')}</p>
        <p>{t('media.notInBackup.body')}</p>
      </div>
    </div>
  );
}
