import { useCallback, useState } from "react";

/**
 * STUDIO-0133: a pending decision card can be folded to one bar and reopened.
 * The folded state is kept on this device, per card id, so a reload keeps a
 * folded card folded; a card never folded before arrives open. Observed on
 * 3 Dec 2026: an always-open card docked above the input covered more than
 * half of the screen and hid the comments behind it.
 */
const STORAGE_KEY = "paperclip:decision-card-collapsed:v1";
/** Old entries are dropped past this many, newest folds kept first. */
const MAX_ENTRIES = 200;

function loadCollapsedCards(): Record<string, number> {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return Object.fromEntries(
      Object.entries(parsed as Record<string, unknown>).filter(
        (entry): entry is [string, number] => typeof entry[1] === "number",
      ),
    );
  } catch {
    return {};
  }
}

export function isDecisionCardCollapsed(cardId: string): boolean {
  return cardId in loadCollapsedCards();
}

export function saveDecisionCardCollapsed(cardId: string, collapsed: boolean): void {
  try {
    const cards = loadCollapsedCards();
    if (collapsed) cards[cardId] = Date.now();
    else delete cards[cardId];
    const kept = Object.entries(cards)
      .sort((left, right) => right[1] - left[1])
      .slice(0, MAX_ENTRIES);
    if (kept.length === 0) localStorage.removeItem(STORAGE_KEY);
    else localStorage.setItem(STORAGE_KEY, JSON.stringify(Object.fromEntries(kept)));
  } catch {
    // Storage may be full or blocked; the fold still applies to this view.
  }
}

/** Folded state of one card; `null` means no card, which is never folded. */
export function useCollapsedDecisionCard(
  cardId: string | null,
): [boolean, (collapsed: boolean) => void] {
  const [state, setState] = useState(() => ({
    cardId,
    collapsed: cardId ? isDecisionCardCollapsed(cardId) : false,
  }));
  let current = state;
  if (state.cardId !== cardId) {
    // Another card took this place: read its own state, never the previous one's.
    current = { cardId, collapsed: cardId ? isDecisionCardCollapsed(cardId) : false };
    setState(current);
  }
  const setCollapsed = useCallback(
    (collapsed: boolean) => {
      if (!cardId) return;
      saveDecisionCardCollapsed(cardId, collapsed);
      setState({ cardId, collapsed });
    },
    [cardId],
  );
  return [current.collapsed, setCollapsed];
}
