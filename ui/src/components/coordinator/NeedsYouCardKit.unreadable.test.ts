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

  // STUDIO-0136: "Choose how this task continues" is counted by the badge, so the Inbox lists it under Decisions.
  it("lists a review with no one left to carry it under Decisions", () => {
    expect(needsYouSection(card({ sourceKind: "review",
      subject: { ...card().subject, kind: "issue", metadata: { reviewAttentionState: "stalled" } } }))).toBe("decisions");
  });

  // STUDIO-0140: such a card is listed only while its agent cannot run; the agent answers it, not the reader.
  it("lists a card addressed to an agent under Problems and one addressed to a person or to nobody under Decisions", () => {
    const audience = (extra: Partial<NonNullable<AttentionItem["resolverAudience"]>> = {}) => ({
      addresseeAgentId: null, addresseeUserId: null, addresseeName: null, ...extra,
    }) as NonNullable<AttentionItem["resolverAudience"]>;
    expect(needsYouSection(card({ resolverAudience: audience({ addresseeAgentId: "agent-2", addresseeName: "Paused role" }) }))).toBe("problems");
    expect(needsYouSection(card({ resolverAudience: audience({ addresseeUserId: "owner" }) }))).toBe("decisions");
    expect(needsYouSection(card({ resolverAudience: audience() }))).toBe("decisions");
  });
});
