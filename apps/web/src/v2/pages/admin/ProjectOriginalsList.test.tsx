// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import { afterEach, describe, expect, it } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import ProjectOriginalsList, { PROJECT_ROWS_STEP } from './ProjectOriginalsList';
import type { AdminStorageReport } from '../../types/api';
import { t } from '../../i18n';

const PROJECT_COUNT = 25;

const projects: AdminStorageReport['projects'] = Array.from({ length: PROJECT_COUNT }, (_, i) => ({
  slug: `project-${String(i)}`,
  objects: 1,
  bytes: 1000 - i,
  projectId: null,
  name: null,
  deleted: false,
}));

const mount = (list: AdminStorageReport['projects']) =>
  render(
    <MemoryRouter>
      <ProjectOriginalsList projects={list} />
    </MemoryRouter>,
  );

const rows = () => screen.queryAllByText(/^projects\/project-\d+\/$/);

afterEach(cleanup);

describe('ProjectOriginalsList', () => {
  it('shows the first step, then more on demand, then folds back', () => {
    mount(projects);
    expect(rows()).toHaveLength(PROJECT_ROWS_STEP);
    expect(screen.queryByText(t('storage.showFewerProjects'))).toBeNull();

    fireEvent.click(screen.getByText(t('storage.showMoreProjects')));
    expect(rows()).toHaveLength(PROJECT_ROWS_STEP * 2);

    fireEvent.click(screen.getByText(t('storage.showMoreProjects')));
    expect(rows()).toHaveLength(PROJECT_COUNT);
    expect(screen.queryByText(t('storage.showMoreProjects'))).toBeNull();

    fireEvent.click(screen.getByText(t('storage.showFewerProjects')));
    expect(rows()).toHaveLength(PROJECT_ROWS_STEP);
  });

  it('has no buttons when every project fits', () => {
    mount(projects.slice(0, PROJECT_ROWS_STEP));
    expect(rows()).toHaveLength(PROJECT_ROWS_STEP);
    expect(screen.queryByText(t('storage.showMoreProjects'))).toBeNull();
  });

  it('says so when there is no original', () => {
    mount([]);
    expect(screen.getByText(t('storage.noOriginal'))).toBeTruthy();
  });
});
