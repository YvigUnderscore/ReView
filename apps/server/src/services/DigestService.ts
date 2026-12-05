// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import { prisma } from '../lib/prisma.js';
import { env } from '../config/env.js';
import { escapeHtml as esc } from '../lib/html.js';
import { logger } from '../lib/logger.js';
import { isMailerConfigured, sendMail } from '../lib/mailer.js';
import { unsubscribeUrl } from '../lib/unsubscribe.js';
import { mailLayout, MAIL_ACCENT, MAIL_BORDER, MAIL_MUTED } from '../lib/mailTemplate.js';
import { displayName } from '../lib/userView.js';
import { resolveUserLocale } from '../lib/settings.js';
import { versionParent, versionParentSelect, versionUnderShotOrAsset } from '../lib/versionParent.js';
import { formatTag, t, type Locale } from '../i18n/index.js';

/**
 * Daily email digest (backlog P2 10.G): summary of the previous day's activity, per project, sent to users
 * who enabled `preferences.emailDigest`. Triggered by the server's scheduler (see server.ts, DIGEST_HOUR).
 */

export interface ProjectDigest {
  projectId: number;
  projectName: string;
  versions: { label: string; author: string }[];
  media: { label: string; uploader: string }[];
  comments: { author: string; excerpt: string; mediaName: string }[];
}

/** Plain text bounded from the HTML content of a comment. */
export function excerptOf(html: string, max = 120): string {
  const text = html
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** Activity of a project since `since` (versions created, media published, comments). */
async function buildProjectDigest(
  projectId: number,
  projectName: string,
  since: Date,
  locale: Locale,
): Promise<ProjectDigest | null> {
  const inProject = versionUnderShotOrAsset({ projectId });
  const [versions, media, comments] = await Promise.all([
    prisma.version.findMany({
      where: { deletedAt: null, createdAt: { gte: since }, ...inProject },
      orderBy: { createdAt: 'desc' },
      take: 20,
      select: {
        name: true,
        author: {
          select: { name: true, username: true, firstName: true, lastName: true, email: true, id: true },
        },
        ...versionParentSelect(
          { name: true, shot: { select: { code: true } }, asset: { select: { name: true } } },
          { name: true },
        ),
      },
    }),
    prisma.mediaFile.findMany({
      where: { deletedAt: null, published: true, createdAt: { gte: since }, version: inProject },
      orderBy: { createdAt: 'desc' },
      take: 20,
      select: {
        originalName: true,
        uploader: {
          select: { name: true, username: true, firstName: true, lastName: true, email: true, id: true },
        },
        version: { select: { name: true } },
      },
    }),
    prisma.comment.findMany({
      where: { createdAt: { gte: since }, media: { deletedAt: null, version: inProject } },
      orderBy: { createdAt: 'desc' },
      take: 30,
      select: {
        content: true,
        guestName: true,
        author: {
          select: { name: true, username: true, firstName: true, lastName: true, email: true, id: true },
        },
        media: { select: { originalName: true } },
      },
    }),
  ]);
  if (versions.length === 0 && media.length === 0 && comments.length === 0) return null;

  const who = (u: { id: number; email: string } | null, guest?: string | null) =>
    u ? displayName(u) : (guest ?? t(locale, 'common.anonymous'));
  return {
    projectId,
    projectName,
    versions: versions.map((v) => {
      const { task, asset } = versionParent(v);
      return {
        label: `${v.name} — ${task ? `${task.shot?.code ?? task.asset?.name ?? ''} · ${task.name}` : (asset?.name ?? '')}`,
        author: who(v.author),
      };
    }),
    media: media.map((m) => ({
      label: `${m.originalName} (${m.version.name})`,
      uploader: who(m.uploader),
    })),
    comments: comments.map((c) => ({
      author: who(c.author, c.guestName),
      excerpt: excerptOf(c.content),
      mediaName: c.media.originalName,
    })),
  };
}

/** Full digest of a user: one block per project they are a member of, active only. */
export async function buildUserDigest(
  userId: number,
  since: Date,
  locale: Locale = 'en',
): Promise<ProjectDigest[]> {
  const memberships = await prisma.projectMembership.findMany({
    where: { userId, project: { deletedAt: null } },
    select: { project: { select: { id: true, name: true } } },
  });
  const digests: ProjectDigest[] = [];
  for (const { project } of memberships) {
    const d = await buildProjectDigest(project.id, project.name, since, locale);
    if (d) digests.push(d);
  }
  return digests;
}

/** HTML of the email (pure — unit tested). */
export function renderDigestHtml(
  locale: Locale,
  userName: string,
  digests: ProjectDigest[],
  date: Date,
): string {
  const day = date.toLocaleDateString(formatTag(locale), {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
  });
  const blocks = digests
    .map((d) => {
      const link = env.APP_URL ? `${env.APP_URL}/projects/${d.projectId}` : null;
      const title = link
        ? `<a href="${link}" style="color:${MAIL_ACCENT};text-decoration:none">${esc(d.projectName)}</a>`
        : esc(d.projectName);
      const list = (label: string, items: string[]) =>
        items.length
          ? `<p style="margin:8px 0 2px;font-weight:600">${label} (${items.length})</p><ul style="margin:2px 0 10px;padding-left:18px">${items.map((i) => `<li>${i}</li>`).join('')}</ul>`
          : '';
      return `<div style="margin:18px 0;padding:14px;border:1px solid ${MAIL_BORDER};border-radius:8px">
<h2 style="margin:0 0 6px;font-size:16px;font-weight:600">${title}</h2>
${list(
  t(locale, 'digest.versions'),
  d.versions.map(
    (v) =>
      `${esc(v.label)} <span style="color:${MAIL_MUTED}">${esc(t(locale, 'digest.by', { name: v.author }))}</span>`,
  ),
)}
${list(
  t(locale, 'digest.media'),
  d.media.map(
    (m) =>
      `${esc(m.label)} <span style="color:${MAIL_MUTED}">${esc(t(locale, 'digest.by', { name: m.uploader }))}</span>`,
  ),
)}
${list(
  t(locale, 'digest.comments'),
  d.comments.map(
    (c) =>
      `${esc(t(locale, 'digest.commentOn', { author: c.author, media: c.mediaName }))} : « ${esc(c.excerpt)} »`,
  ),
)}
</div>`;
    })
    .join('');
  const content = `<p>${esc(t(locale, 'digest.greeting', { name: userName }))}</p>
${blocks}
<p style="color:${MAIL_MUTED};font-size:12px">${t(locale, 'digest.optOut')}</p>`;
  return mailLayout(
    locale,
    t(locale, 'digest.title', { day }),
    content,
    t(locale, 'digest.preview', { count: digests.length }),
  );
}

/** Sends the daily digest to all subscribers (`emailDigest` preference). */
export async function sendDailyDigests(now = new Date()): Promise<number> {
  if (!(await isMailerConfigured())) {
    logger.info('[Digest] SMTP not configured: daily send skipped');
    return 0;
  }
  const since = new Date(now.getTime() - 24 * 60 * 60 * 1000);
  const users = await prisma.user.findMany({
    // Service accounts carry a non-routable address: there is nothing to send them.
    where: { isService: false },
    select: {
      id: true,
      email: true,
      name: true,
      username: true,
      firstName: true,
      lastName: true,
      preferences: true,
    },
  });
  let sent = 0;
  for (const u of users) {
    const prefs = (u.preferences ?? {}) as Record<string, unknown>;
    if (prefs.emailDigest !== true) continue;
    const locale = await resolveUserLocale(prefs);
    const digests = await buildUserDigest(u.id, since, locale);
    if (digests.length === 0) continue;
    const html = renderDigestHtml(locale, displayName(u), digests, now);
    // Recurring send: it carries its unsubscribe link in a header, which the mail client turns into a native
    // button. Without it, the only gesture within the reader's reach to opt out is "spam" — and the
    // reputation of all our sends pays for it.
    const sentOk = await sendMail(u.email, t(locale, 'digest.subject'), html, {
      unsubscribeUrl: unsubscribeUrl(u.id, 'emailDigest') ?? undefined,
    });
    if (sentOk) sent += 1;
  }
  logger.info(`[Digest] ${sent} email(s) sent`);
  return sent;
}
