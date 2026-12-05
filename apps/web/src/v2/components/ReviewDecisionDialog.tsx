// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import { useMemo, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { api } from '../../lib/apiClient';
import { qk } from '../lib/query';
import { useReviewStatusesQuery } from '../lib/queries';
import { timeAgo } from '../lib/time';
import { Button } from './ui/button';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from './ui/dialog';
import { Textarea } from './ui/textarea';
import ReviewDecisionBadge from './ReviewDecisionBadge';
import ReviewAssignees from './ReviewAssignees';
import { pickPreselectedStatus, reviewStatusStyle } from './reviewDecision.helpers';
import { useTheme } from '../stores/useTheme';
import type { ReviewDecision, ReviewStatus } from '../types/api';
import { useT } from '../i18n';

/**
 * Review decision for a version (Phase 31): sets a status (SUPERVISOR+)
 * with an optional comment and full history (who, when, comment).
 * Opened from the right click of a version card or the review header.
 */
export default function ReviewDecisionDialog({
  versionId,
  versionName,
  open,
  onOpenChange,
  canDecide,
  projectId,
}: {
  versionId: number;
  versionName: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  canDecide: boolean;
  /** Restricts the proposed statuses to the project's vocabulary (ShotGrid where applicable). */
  projectId?: number;
}) {
  const t = useT();
  const theme = useTheme((s) => s.theme);
  const qc = useQueryClient();
  const statusesQ = useReviewStatusesQuery(open, projectId);
  const historyQ = useQuery({
    queryKey: qk.versionDecisions(versionId),
    queryFn: () =>
      api
        .get<{ decisions: ReviewDecision[] }>(`/api/versions/${versionId}/decisions`)
        .then((d) => d.decisions),
    enabled: open,
  });
  // Stable reference required by the pre-selection effect (exhaustive-deps).
  const statuses = useMemo(() => statusesQ.data ?? [], [statusesQ.data]);
  const history = historyQ.data ?? [];
  const current = history[0]?.status ?? null;

  // The status the reviewer clicked; until then the pre-selection applies: current decision,
  // otherwise the studio's default status (derived, so it follows the queries as they load).
  const [pickedStatusId, setStatusId] = useState<number | null>(null);
  const statusId = pickedStatusId ?? pickPreselectedStatus(current, statuses);
  const [comment, setComment] = useState('');
  const [saving, setSaving] = useState(false);

  // Each opening starts from a clean form: adjusted during render when `open` flips, not in an
  // effect, so the dialog never paints once with the previous answer.
  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) {
      setComment('');
      setStatusId(null);
    }
  }

  const submit = async () => {
    if (statusId === null) return;
    setSaving(true);
    try {
      await api.post(`/api/versions/${versionId}/decision`, {
        statusId,
        ...(comment.trim() ? { comment: comment.trim() } : {}),
      });
      toast.success(t('decision.saved'));
      await Promise.all([
        qc.invalidateQueries({ queryKey: qk.versionDecisions(versionId) }),
        qc.invalidateQueries({ queryKey: ['versions'] }),
        qc.invalidateQueries({ queryKey: qk.version(versionId) }),
        qc.invalidateQueries({ queryKey: ['reviews'] }),
      ]);
      onOpenChange(false);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : t('decision.notSaved'));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>{t('decision.dialogTitle', { version: versionName })}</DialogTitle>
          <DialogDescription>
            {current ? (
              <>
                {t('decision.current')} <ReviewDecisionBadge status={current} />
              </>
            ) : (
              t('decision.none')
            )}
          </DialogDescription>
        </DialogHeader>

        {canDecide && (
          <div className="space-y-3">
            <div className="flex flex-wrap gap-1.5">
              {statuses.map((s: ReviewStatus) => (
                <button
                  key={s.id}
                  onClick={() => setStatusId(s.id)}
                  className={`rounded-md border px-2 py-1 text-xs transition-colors ${
                    statusId === s.id ? 'ring-1 ring-ring' : 'opacity-70 hover:opacity-100'
                  }`}
                  style={reviewStatusStyle(s.color, theme === 'dark', statusId === s.id)}
                >
                  {s.name}
                </button>
              ))}
            </div>
            <Textarea
              value={comment}
              onChange={(e) => setComment(e.target.value)}
              placeholder={t('decision.comment.placeholder')}
              aria-label={t('decision.comment.placeholder')}
              rows={2}
            />
            <div className="flex justify-end">
              <Button size="sm" onClick={submit} disabled={saving || statusId === null}>
                {t('decision.set')}
              </Button>
            </div>
          </div>
        )}

        {/* À qui on demande de regarder (Phase 49) : avant l'historique, parce que c'est la
            question qui se pose au moment où l'on ouvre cette fenêtre sans décider. */}
        <ReviewAssignees versionId={versionId} projectId={projectId} canAssign={canDecide} enabled={open} />

        <div className="max-h-56 space-y-2 overflow-y-auto border-t border-border pt-3">
          {history.length === 0 ? (
            <p className="text-xs text-muted-foreground">{t('decision.empty')}</p>
          ) : (
            history.map((d) => (
              <div key={d.id} className="flex items-start gap-2 text-xs">
                <ReviewDecisionBadge status={d.status} />
                <div className="min-w-0">
                  <span className="text-muted-foreground">
                    {d.author?.name ?? d.guestName ?? t('admin.tab.system')}
                    {/* Un avis venu d'un lien n'a pas posé le statut de la version : le dire
                        ici, sinon la ligne se lit comme une décision du studio. */}
                    {!d.author && d.guestName && ` · ${t('decision.fromShare')}`} · {timeAgo(d.createdAt)}
                  </span>
                  {d.comment && <p className="mt-0.5 text-foreground">{d.comment}</p>}
                </div>
              </div>
            ))
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
