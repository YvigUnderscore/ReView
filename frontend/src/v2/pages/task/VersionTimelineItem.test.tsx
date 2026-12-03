// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, within } from '@testing-library/react';

// The live-session query joins a project room over the socket; no server answers in a unit test.
vi.mock('@/lib/socket', () => ({
  getSocket: () => ({ emit: vi.fn(), on: vi.fn(), off: vi.fn() }),
  disconnectSocket: vi.fn(),
  emitActivity: vi.fn(),
}));

import VersionTimelineItem from './VersionTimelineItem';
import { renderWithProviders } from '@/test/renderWithProviders';
import type { MockResolver } from '@/test/apiMock';
import type { AuthUser } from '../../stores/useAuth';
import type { VersionListItem } from '../../types/api';
import { t } from '../../i18n';

const VERSION: VersionListItem = {
  id: 21,
  name: 'v003',
  status: 'DRAFT',
  published: false,
  reviewStatus: null,
  createdAt: new Date().toISOString(),
  author: { id: 4, name: 'Mara' },
  _count: { media: 2 },
  draftCount: 2,
};

const handlers = () => ({
  onUpload: vi.fn(),
  onDropFiles: vi.fn(),
  onPublishVersion: vi.fn(),
  onDeleteVersion: vi.fn(),
  onPublishMedia: vi.fn(),
  onDeleteMedia: vi.fn(),
});

function mount({
  version = VERSION,
  defaultOpen = false,
  canCreate = true,
  canPublish = false,
  projectId = null,
  role = 'ADMIN',
  api = {},
}: {
  version?: VersionListItem;
  defaultOpen?: boolean;
  canCreate?: boolean;
  canPublish?: boolean;
  projectId?: number | null;
  role?: AuthUser['role'];
  api?: Record<string, MockResolver>;
} = {}) {
  const on = handlers();
  const result = renderWithProviders(
    <ul>
      <VersionTimelineItem
        version={version}
        isLast={false}
        defaultOpen={defaultOpen}
        view="cards"
        canCreate={canCreate}
        canPublish={canPublish}
        projectId={projectId}
        {...on}
      />
    </ul>,
    {
      user: { role },
      api: {
        'GET /api/watch': { watches: [] },
        [`GET /api/versions/${version.id}`]: { version: { ...version, taskId: 1, assetId: null, media: [] } },
        'GET /api/live/sessions': { sessions: [] },
        'GET /api/playlists': { playlists: [] },
        ...api,
      },
    },
  );
  return { ...result, on };
}

describe('VersionTimelineItem', () => {
  it('shows the header and routes each action to its version', () => {
    const { on } = mount();

    expect(screen.getByText('v003')).toBeInTheDocument();
    expect(screen.getByText(t('reviews.draft'))).toBeInTheDocument();
    expect(screen.getByText(/^Mara · /)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: t('review.export.media') }));
    expect(on.onUpload).toHaveBeenCalledWith(21);

    // Drafts of one's own remain: one gesture publishes them all.
    fireEvent.click(screen.getByRole('button', { name: t('version.publishAll', { count: 2 }) }));
    expect(on.onPublishVersion).toHaveBeenCalledWith(21);

    const buttons = screen.getAllByRole('button');
    fireEvent.click(buttons[buttons.length - 1]);
    expect(on.onDeleteVersion).toHaveBeenCalledWith(VERSION);
  });

  it('offers a supervisor the plain publish on a private version without drafts', () => {
    mount({ version: { ...VERSION, draftCount: 0, author: null }, canPublish: true });
    expect(screen.getByRole('button', { name: t('common.publish') })).toBeInTheDocument();
  });

  it('hides the authoring actions from a viewer and once the version is public', () => {
    mount({ version: { ...VERSION, published: true, status: 'PUBLISHED' }, canCreate: false });
    expect(screen.getByText(t('version.publishedFem'))).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: t('review.export.media') })).toBeNull();
    expect(screen.queryByRole('button', { name: t('common.publish') })).toBeNull();
    expect(screen.getAllByRole('button')).toHaveLength(1);
  });

  it('loads the media when opened and says when there are none', async () => {
    mount({ defaultOpen: true });
    expect(
      await screen.findByText(`${t('version.emptyMedia')} ${t('version.useMediaOrDrop')}`),
    ).toBeInTheDocument();
  });

  it('opens on click, and tells a viewer only that the version is empty', async () => {
    mount({ canCreate: false });
    fireEvent.click(screen.getByText('v003'));
    expect(await screen.findByText(t('version.emptyMedia'))).toBeInTheDocument();
  });

  it('turns a live session on one of its media into a badge that joins it', async () => {
    const { currentPath } = mount({
      projectId: 3,
      api: {
        'GET /api/live/sessions': {
          sessions: [
            {
              key: 'live-1',
              projectId: 3,
              mediaId: 77,
              versionId: 21,
              participantCount: 4,
              pilot: { id: 9, displayName: 'Ines', initials: 'IN', avatarUrl: null },
            },
          ],
        },
      },
    });

    const badge = await screen.findByTitle(new RegExp(t('live.runningWithPilot', { pilot: 'Ines' })));
    expect(within(badge).getByText(/4/)).toBeInTheDocument();
    fireEvent.click(badge);
    expect(currentPath()).toMatch(/\?live=1$/);
  });

  it('shows the decision entry to a supervisor, with follow and playlist entries', async () => {
    mount({ projectId: 3, role: 'SUPERVISOR' });
    fireEvent.contextMenu(screen.getByText('v003'));
    expect(await screen.findByText(t('version.decisionEllipsis'))).toBeInTheDocument();
    expect(screen.getByText(t('watch.followVersion'))).toBeInTheDocument();
    expect(screen.getByText(t('reviews.addToPlaylist'))).toBeInTheDocument();
  });

  it('shows a client the history only, with unfollow when already followed and no playlist', async () => {
    mount({
      role: 'CLIENT',
      projectId: 3,
      api: { 'GET /api/watch': { watches: [{ targetType: 'VERSION', targetId: 21 }] } },
    });
    // Let the follow state arrive before opening the menu.
    await screen.findByText('v003');
    await new Promise((r) => setTimeout(r, 0));
    fireEvent.contextMenu(screen.getByText('v003'));
    expect(await screen.findByText(t('version.historyEllipsis'))).toBeInTheDocument();
    expect(await screen.findByText(t('watch.unfollowVersion'))).toBeInTheDocument();
    expect(screen.queryByText(t('reviews.addToPlaylist'))).toBeNull();
  });
});
