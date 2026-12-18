import { describe, expect, it } from "vitest";
import type { AttentionItem } from "@paperclipai/shared";
import { needsYouSection } from "./NeedsYouCardKit";

// STUDIO-0136: a pending card whose task's card list cannot be read (the card reads "This decision is
// no longer available") asks no gesture of the reader: the Inbox lists it under Problems, not Decisions.
describe("needsYouSection for a card its task cannot serve", () => {
  const card = (extra: Partial<AttentionItem> = {}) => ({
    sourceKind: "issue_thread_interaction",
    subject: { kind: "interaction", id: "card", companyId: "company", title: "Go ahead?", identifier: null, status: "pending", href: null, metadata: {} },
    ...extra,
  }) as AttentionItem;

  it("keeps a readable pending card under Decisions", () => {
    expect(needsYouSection(card())).toBe("decisions");
  });

  it("moves an unreadable pending card to Problems", () => {
    expect(needsYouSection(card({ notAnswerableReason: "unreadable" }))).toBe("problems");
  });
});
