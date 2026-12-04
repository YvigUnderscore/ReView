// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import { Role, AnnouncementType, AnnouncementFrequency, Prisma } from '../generated/prisma/client.js';
import { prisma } from '../lib/prisma.js';
import { notFound } from '../lib/errors.js';
import { logAudit } from './AuditService.js';

/**
 * Studio announcements (Phase 22): admin CRUD + resolution of the "active" announcements for a user
 * according to the period, role targeting and frequency (permanent / first login / first of the day),
 * driven by read acknowledgements (`AnnouncementRead`).
 */

type SessionUser = { id: number; role: Role };

export interface AnnouncementInput {
  title: string;
  body: string;
  type: AnnouncementType;
  frequency: AnnouncementFrequency;
  roles: Role[];
  startsAt?: string | null;
  endsAt?: string | null;
  active: boolean;
}

const data = (i: AnnouncementInput) => ({
  title: i.title,
  body: i.body,
  type: i.type,
  frequency: i.frequency,
  roles: i.roles as unknown as Prisma.InputJsonValue,
  startsAt: i.startsAt ? new Date(i.startsAt) : null,
  endsAt: i.endsAt ? new Date(i.endsAt) : null,
  active: i.active,
});

/** Full list (admin) + number of read acknowledgements. */
export async function list() {
  return prisma.announcement.findMany({
    orderBy: { createdAt: 'desc' },
    include: { _count: { select: { reads: true } } },
  });
}

export async function create(user: SessionUser, input: AnnouncementInput) {
  const a = await prisma.announcement.create({ data: data(input) });
  logAudit({ userId: user.id, action: 'ANNOUNCEMENT_CREATE', entityType: 'Announcement', entityId: a.id });
  return a;
}

export async function update(user: SessionUser, id: number, input: AnnouncementInput) {
  if (!(await prisma.announcement.findUnique({ where: { id } }))) throw notFound('Announcement not found');
  const a = await prisma.announcement.update({ where: { id }, data: data(input) });
  logAudit({ userId: user.id, action: 'ANNOUNCEMENT_UPDATE', entityType: 'Announcement', entityId: id });
  return a;
}

export async function remove(user: SessionUser, id: number) {
  if (!(await prisma.announcement.findUnique({ where: { id } }))) throw notFound('Announcement not found');
  await prisma.announcement.delete({ where: { id } });
  logAudit({ userId: user.id, action: 'ANNOUNCEMENT_DELETE', entityType: 'Announcement', entityId: id });
}

/** A read on the same UTC calendar day (first-of-day frequency: deterministic, timezone-free). */
function readToday(readAt: Date, now: Date): boolean {
  return (
    readAt.getUTCFullYear() === now.getUTCFullYear() &&
    readAt.getUTCMonth() === now.getUTCMonth() &&
    readAt.getUTCDate() === now.getUTCDate()
  );
}

/** Decides whether an announcement should be shown to this user, based on frequency and the last acknowledgement. */
export function shouldShow(frequency: AnnouncementFrequency, lastReadAt: Date | null, now: Date): boolean {
  if (frequency === AnnouncementFrequency.PERMANENT) return true;
  if (!lastReadAt) return true;
  if (frequency === AnnouncementFrequency.FIRST_LOGIN) return false;
  // FIRST_OF_DAY: show again if the last acknowledgement is not from today.
  return !readToday(lastReadAt, now);
}

/** Announcements to present to the user now (period + role + frequency). */
export async function active(user: SessionUser) {
  const now = new Date();
  const rows = await prisma.announcement.findMany({
    where: {
      active: true,
      AND: [
        { OR: [{ startsAt: null }, { startsAt: { lte: now } }] },
        { OR: [{ endsAt: null }, { endsAt: { gte: now } }] },
      ],
    },
    orderBy: { createdAt: 'desc' },
    include: { reads: { where: { userId: user.id }, select: { readAt: true } } },
  });
  return rows
    .filter((a) => {
      const roles = Array.isArray(a.roles) ? (a.roles as string[]) : [];
      if (roles.length > 0 && !roles.includes(user.role)) return false;
      return shouldShow(a.frequency, a.reads[0]?.readAt ?? null, now);
    })
    .map(({ reads: _reads, ...a }) => a);
}

/** Read acknowledgement (upsert): hides the announcement according to its frequency. */
export async function acknowledge(user: SessionUser, id: number) {
  if (!(await prisma.announcement.findUnique({ where: { id }, select: { id: true } })))
    throw notFound('Announcement not found');
  await prisma.announcementRead.upsert({
    where: { announcementId_userId: { announcementId: id, userId: user.id } },
    update: { readAt: new Date() },
    create: { announcementId: id, userId: user.id },
  });
}
