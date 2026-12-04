import { useEffect } from "react";
import { useQuery } from "@tanstack/react-query";
import type { AttentionSummary } from "@paperclipai/shared";
import { attentionApi } from "@/api/attention";
import { coordinatorAttentionQueryKey, coordinatorAttentionSummaryQueryKey, coordinatorAttentionTasksQueryKey } from "@/lib/coordinator-attention";
import { useLocation } from "@/lib/router";
import { syncAppBadge } from "@/lib/web-push";

/** Navigation never starts a full-feed read. Reuse it on pages that own one;
 * elsewhere desktop and mobile navigation share the same count-only read. */
export function useCoordinatorAttentionCount(companyId: string | null | undefined, enabled = true) {
  const location = useLocation();
  const feedPage = location.pathname.endsWith("/decisions");
  const taskPage = location.pathname.endsWith("/issues") && new URLSearchParams(location.search).get("view") === "needs_attention";
  const attention = useQuery({ queryKey: coordinatorAttentionQueryKey(companyId!),
    queryFn: () => attentionApi.list(companyId!, { all: true }), enabled: false });
  const summary = useQuery({ queryKey: coordinatorAttentionSummaryQueryKey(companyId!),
    queryFn: () => attentionApi.summary(companyId!), enabled: enabled && !!companyId && !feedPage && !taskPage });
  const tasks = useQuery({ queryKey: coordinatorAttentionTasksQueryKey(companyId!),
    queryFn: () => attentionApi.taskIndex(companyId!), enabled: false });
  // These are three projections of the same company/person count. Keep the
  // newest known count during route changes, including an explicit fresh zero.
  // Server generation time wins over a delayed older response arriving later.
  const snapshots = feedPage ? [attention, tasks, summary] : taskPage ? [tasks, attention, summary] : [summary, attention, tasks];
  const newest = snapshots.filter(snapshot => snapshot.data !== undefined)
    .sort((a, b) => ((Date.parse(b.data?.generatedAt ?? "") || 0) - (Date.parse(a.data?.generatedAt ?? "") || 0))
      || b.dataUpdatedAt - a.dataUpdatedAt)[0]?.data;
  const count = coordinatorDecisionCount(newest);
  // STUDIO-0140: the app icon badge follows the Inbox count each time it is read,
  // so opening the app re-syncs a badge left by a push. Nothing before a first read.
  const known = newest !== undefined;
  useEffect(() => { if (known) syncAppBadge(count); }, [known, count]);
  return count;
}

/** STUDIO-0136: the Inbox badge is the number of decisions waiting for the
 * reader, the rows the Inbox page lists as decisions (`decisionCount`), not
 * every row of the feed (`totalCount`): on 3 Dec 2026 the badge showed 6 beside
 * 2 decision cards. A snapshot from a server without the field keeps its total. */
export function coordinatorDecisionCount(snapshot: Pick<AttentionSummary, "totalCount"> & { decisionCount?: number } | null | undefined) {
  if (!snapshot) return 0;
  return typeof snapshot.decisionCount === "number" ? snapshot.decisionCount : snapshot.totalCount ?? 0;
}
