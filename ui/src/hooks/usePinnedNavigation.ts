import { useCallback } from "react";
import { useAccountNavigationList } from "./useAccountNavigationList";

const UPDATED = "paperclip:pinned-navigation-updated";

function parse(value: string | null): string[] {
  if (!value) return [];
  try {
    const entries: unknown = JSON.parse(value);
    return Array.isArray(entries) ? [...new Set(entries.filter((entry): entry is string => typeof entry === "string"))] : [];
  } catch { return []; }
}

export function pinnedNavigationKey(userId: string | null | undefined) {
  return userId ? `paperclip.coordinator.pinned-nav.v1:${encodeURIComponent(userId)}` : null;
}

/**
 * Personal navigation preference. Stores route names, never work data. STUDIO-0120: kept on the
 * account (the same on every device); this browser's copy is the cache and the offline fallback.
 */
export function usePinnedNavigation(userId: string | null | undefined) {
  const list = useAccountNavigationList({
    userId,
    field: "pinnedNavigation",
    storageKey: pinnedNavigationKey(userId),
    eventName: UPDATED,
    parse,
    storageErrorMessage: "Couldn’t save pinned items. Allow browser storage and try again.",
    accountErrorMessage: "Couldn’t save pinned items to your account. Try again.",
  });
  const { current, commit } = list;

  const toggle = useCallback((to: string) => {
    if (!list.enabled) return;
    const pins = current();
    commit(pins.includes(to) ? pins.filter(entry => entry !== to) : [...pins, to]);
  }, [list.enabled, current, commit]);

  const reorder = useCallback((visibleOrder: string[]) => {
    if (!list.enabled) return;
    const pins = current();
    const currentKeys = new Set(pins);
    const ordered = [...new Set(visibleOrder)].filter(entry => currentKeys.has(entry));
    const visible = new Set(ordered);
    let index = 0;
    commit(pins.map(entry => visible.has(entry) ? ordered[index++] : entry));
  }, [list.enabled, current, commit]);

  return { pins: list.value, toggle, reorder, canPin: list.enabled, error: list.error };
}
