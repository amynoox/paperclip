import { describe, expect, it, vi } from "vitest";
import type { HostServices } from "../src/host-client-factory.js";
import { CapabilityDeniedError, createHostClientHandlers } from "../src/host-client-factory.js";
import { createTestHarness } from "../src/testing.js";

// STUDIO-0196
const params = { issueId: "issue-1", interactionId: "card-1", companyId: "company-1", idempotencyKey: "key-1" };

describe("issues.withdrawInteraction", () => {
  it("needs the capability to create cards", async () => {
    const withdrawInteraction = vi.fn(async () => ({ id: "card-1" }));
    const services = { issues: { withdrawInteraction } } as unknown as HostServices;
    const context = { invocationScope: { companyId: "company-1" } };
    const without = createHostClientHandlers({ pluginId: "paperclip.test", capabilities: ["issues.read"], services });
    await expect(without["issues.withdrawInteraction"](params, context)).rejects.toBeInstanceOf(CapabilityDeniedError);
    expect(withdrawInteraction).not.toHaveBeenCalled();
    const withIt = createHostClientHandlers({ pluginId: "paperclip.test", capabilities: ["issue.interactions.create"], services });
    await expect(withIt["issues.withdrawInteraction"](params, context)).resolves.toEqual({ id: "card-1" });
    expect(withdrawInteraction).toHaveBeenCalledWith(params);
  });

  it("follows the same rules in the test harness", async () => {
    const harness = createTestHarness({
      manifest: {
        id: "paperclip.test", apiVersion: 1, version: "0.1.0", displayName: "Test", description: "Test", author: "Test",
        categories: ["automation"], capabilities: ["issue.interactions.create", "issues.read"], entrypoints: { worker: "./worker.js" },
      } as any,
    });
    harness.seed({ issues: [{ id: "issue-1", companyId: "company-1", title: "Task", status: "in_progress" } as any] });
    const card = await harness.ctx.issues.createInteraction("issue-1", {
      kind: "ask_user_questions", idempotencyKey: "key-1",
      payload: { version: 1, questions: [{ id: "q", prompt: "?", selectionMode: "single", options: [{ id: "a", label: "A" }] }] },
    } as any, "company-1");
    const call = (key: string, companyId = "company-1") =>
      harness.ctx.issues.withdrawInteraction("issue-1", card.id, { idempotencyKey: key, reason: " Served. " }, companyId);
    await expect(call("other")).rejects.toThrow("Interaction not found");
    await expect(call("key-1", "company-2")).rejects.toThrow("Issue not found");
    await expect(call("key-1")).resolves.toMatchObject({
      status: "cancelled", result: { version: 1, outcome: "withdrawn", reason: "Served.", answers: [], summaryMarkdown: null },
    });
    await expect(call("key-1")).resolves.toMatchObject({ status: "cancelled" });
  });
});
