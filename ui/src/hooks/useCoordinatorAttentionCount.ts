import { useEffect } from "react";
import { queryKeys } from "@/lib/queryKeys";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { AttentionSummary } from "@paperclipai/shared";
import { attentionApi } from "@/api/attention";
import { isAttentionFeedLocation, isAttentionTasksLocation } from "@/lib/live-invalidation-policy";
import { OFF_SURFACE_ATTENTION_SPACING_MS } from "@/lib/query-invalidation-batcher";
import { useCoordinatorWorkspaceEnabled } from "./useCoordinatorWorkspaceEnabled";
import { coordinatorAttentionQueryKey, coordinatorAttentionSummaryQueryKey, coordinatorAttentionTasksQueryKey } from "@/lib/coordinator-attention";
import { useLocation } from "@/lib/router";
import { syncAppBadge } from "@/lib/web-push";

/** Navigation never starts a full-feed read. Reuse it on pages that own one;
 * elsewhere (including `/decisions/queues/:key`, which uses a queue-specific
 * query) desktop and mobile navigation share the same count-only summary read. */
export function useCoordinatorAttentionCount(companyId: string | null | undefined, enabled = true) {
  const { userId } = useCoordinatorWorkspaceEnabled();
  const location = useLocation();
  const canRead = enabled && !!companyId && !!userId;
  const feedPage = isAttentionFeedLocation(location.pathname);
  const taskPage = isAttentionTasksLocation(location.pathname, location.search ?? "");
  const attention = useQuery({ queryKey: coordinatorAttentionQueryKey(companyId!, userId, "mine"),
    queryFn: () => attentionApi.list(companyId!, { all: true, view: "mine" }), enabled: false });
  const summary = useQuery({ queryKey: coordinatorAttentionSummaryQueryKey(companyId!, userId),
    queryFn: () => attentionApi.summary(companyId!), enabled: canRead && !feedPage && !taskPage,
    staleTime: OFF_SURFACE_ATTENTION_SPACING_MS });
  const tasks = useQuery({ queryKey: coordinatorAttentionTasksQueryKey(companyId!, userId),
    queryFn: () => attentionApi.taskIndex(companyId!), enabled: false });
  // These are three projections of the same company/person count. Keep the
  // newest known count during route changes, including an explicit fresh zero.
  // Server generation time wins over a delayed older response arriving later.
  const queryClient = useQueryClient();
  const snapshots = feedPage ? [attention, tasks, summary] : taskPage ? [tasks, attention, summary] : [summary, attention, tasks];
  const latest = snapshots.filter(snapshot => snapshot.data !== undefined)
    .sort((a, b) => ((Date.parse(b.data?.generatedAt ?? "") || 0) - (Date.parse(a.data?.generatedAt ?? "") || 0))
      || b.dataUpdatedAt - a.dataUpdatedAt)[0]?.data;
  const nextSnoozeAt = latest?.nextSnoozeAt;
  useEffect(() => {
    if (!canRead || !companyId || !nextSnoozeAt) return;
    // One deadline per viewer. A hidden tab catches up on focus.
    const due = Date.parse(nextSnoozeAt);
    if (!Number.isFinite(due)) return;
    let timer: number;
    const schedule = () => {
      const remaining = due - Date.now();
      if (remaining <= 0) {
        void queryClient.invalidateQueries({ queryKey: queryKeys.attention(companyId) }, { cancelRefetch: false });
      } else {
        timer = window.setTimeout(schedule, Math.min(remaining, 2_147_483_647));
      }
    };
    schedule();
    return () => window.clearTimeout(timer);
  }, [canRead, companyId, nextSnoozeAt, queryClient]);
  const count = canRead ? coordinatorDecisionCount(latest) : 0;
  // STUDIO-0140: the app icon badge follows the Inbox decision count each time it
  // is read, so opening the app re-syncs a badge left by a push. Nothing before a first read.
  const known = canRead && latest !== undefined;
  useEffect(() => { if (known) syncAppBadge(count); }, [known, count]);
  return count;
}

/** STUDIO-0136: the Inbox badge is the number of decisions waiting for the
 * reader (`decisionCount`), the cards the Inbox page lists under Decisions, not
 * every "For you" card (`deskBadgeCount`, which also counts problems): on
 * 3 Dec 2026 the badge showed 6 beside 2 decision cards. A snapshot from a
 * server without the field keeps the For you count. */
export function coordinatorDecisionCount(snapshot: Pick<AttentionSummary, "deskBadgeCount" | "decisionCount"> | null | undefined) {
  if (!snapshot) return 0;
  return typeof snapshot.decisionCount === "number" ? snapshot.decisionCount : snapshot.deskBadgeCount ?? 0;
}
