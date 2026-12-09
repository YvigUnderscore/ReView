// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import NotInBackupState from './NotInBackupState';
import { t } from '../../i18n';

describe('NotInBackupState', () => {
  it('says in plain words that the file is not in the backup and that the comments remain', () => {
    render(<NotInBackupState />);
    const status = screen.getByRole('status');
    expect(status).toHaveTextContent(t('media.notInBackup.title'));
    expect(status).toHaveTextContent(t('media.notInBackup.body'));
  });
});
