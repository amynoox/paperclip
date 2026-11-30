import { useCallback } from "react";
import { parseSectionRailOrder, sectionRailOrderKey } from "@/lib/section-rail";
import { useAccountNavigationList } from "./useAccountNavigationList";

const UPDATED = "paperclip:section-rail-order-updated";

/**
 * Studio.37: the order of the rail's sections for this account. Empty means the default order. `save` writes a
 * full list of keys; `reset` goes back to the default order. STUDIO-0120: kept on the account (the same on every
 * device); this browser's copy is the cache and the offline fallback.
 */
export function useSectionRailOrder(userId: string | null | undefined) {
  const list = useAccountNavigationList({
    userId,
    field: "sectionRailOrder",
    storageKey: sectionRailOrderKey(userId),
    eventName: UPDATED,
    parse: parseSectionRailOrder,
    storageErrorMessage: "Couldn\u2019t save the section order. Allow browser storage and try again.",
    accountErrorMessage: "Couldn\u2019t save the section order to your account. Try again.",
  });
  const { commit } = list;

  return {
    order: list.value,
    canOrder: list.enabled,
    save: useCallback((keys: string[]) => commit(keys), [commit]),
    reset: useCallback(() => commit(null), [commit]),
    error: list.error,
  };
}
