import { useCallback, useMemo, useState, useSyncExternalStore } from "react";
import { parseSectionRailOrder, sectionRailOrderKey } from "@/lib/section-rail";

const UPDATED = "paperclip:section-rail-order-updated";
const EMPTY = "[]";

function read(key: string | null) {
  try {
    return key ? localStorage.getItem(key) ?? EMPTY : EMPTY;
  } catch {
    return EMPTY;
  }
}

/**
 * Studio.37: the order of the rail's sections for this account, on this device (localStorage). Empty means
 * the default order. `save` writes a full list of keys; `reset` goes back to the default order.
 */
export function useSectionRailOrder(userId: string | null | undefined) {
  const key = sectionRailOrderKey(userId);
  const [error, setError] = useState<string | null>(null);
  const subscribe = useCallback((notify: () => void) => {
    const storage = (event: StorageEvent) => { if (event.key === key || event.key === null) notify(); };
    const updated = (event: Event) => { if ((event as CustomEvent<string>).detail === key) notify(); };
    window.addEventListener("storage", storage);
    window.addEventListener(UPDATED, updated);
    return () => { window.removeEventListener("storage", storage); window.removeEventListener(UPDATED, updated); };
  }, [key]);
  const snapshot = useSyncExternalStore(subscribe, () => read(key), () => EMPTY);
  const order = useMemo(() => parseSectionRailOrder(snapshot), [snapshot]);

  const write = useCallback((value: string[] | null) => {
    if (!key) return;
    try {
      if (value === null) localStorage.removeItem(key);
      else localStorage.setItem(key, JSON.stringify(value));
      setError(null);
      window.dispatchEvent(new CustomEvent(UPDATED, { detail: key }));
    } catch {
      setError("Couldn\u2019t save the section order. Allow browser storage and try again.");
    }
  }, [key]);

  return {
    order,
    canOrder: !!key,
    save: useCallback((keys: string[]) => write(keys), [write]),
    reset: useCallback(() => write(null), [write]),
    error,
  };
}
