// @vitest-environment jsdom

import { act, type ComponentProps } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { IssueQueuedCommentQueue } from "@paperclipai/shared";
import { ThemeProvider } from "@/context/ThemeContext";
import { MemoryRouter } from "@/lib/router";
import {
  mergePendingIssueQueuedComments,
  normalizeIssueQueuedCommentQueue,
} from "@/lib/issue-queued-comment-queue";
import { TaskChatQueuedMessages } from "./TaskChatQueuedMessages";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

const queue: IssueQueuedCommentQueue = {
  issueId: "issue-1",
  queueId: "wake-1",
  state: "pending",
  targetRunId: "run-1",
  revision: "rev-1",
  protocol: "adapter_interactive_v1",
  steeringDisposition: "available",
  entries: ["Adjust the current task", "A second message remains visible"].map((body, position) => ({
    comment: {
      id: `comment-${position + 1}`,
      companyId: "company-1",
      issueId: "issue-1",
      authorType: "user",
      authorAgentId: null,
      authorUserId: "user-1",
      body,
      presentation: null,
      metadata: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    },
    position,
    canEdit: true,
    canDiscard: true,
  })),
};

describe("TaskChatQueuedMessages with a host-owned interactive adapter", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    flushSync(() => root.unmount());
    container.remove();
  });

  function render(overrides: Partial<ComponentProps<typeof TaskChatQueuedMessages>> = {}) {
    const props = {
      queue,
      onEdit: vi.fn(),
      onReorder: vi.fn().mockResolvedValue(undefined),
      onSteer: vi.fn().mockResolvedValue(undefined),
      onDiscard: vi.fn().mockResolvedValue(undefined),
      onInterrupt: vi.fn().mockResolvedValue(undefined),
      ...overrides,
    };
    flushSync(() => root.render(<MemoryRouter><ThemeProvider><TaskChatQueuedMessages {...props} /></ThemeProvider></MemoryRouter>));
    return props;
  }

  const button = (id: string) => container.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`);

  it("steers the exact message and revision without offering Interrupt", async () => {
    const pending = deferred();
    const props = render({ onSteer: vi.fn(() => pending.promise) });
    expect(button("task-chat-queued-interrupt-comment-1")).toBeNull();
    const steer = button("task-chat-queued-steer-comment-1")!;
    expect(steer.disabled).toBe(false);
    await act(async () => { steer.click(); });
    expect(props.onSteer).toHaveBeenCalledWith("comment-1", "rev-1");
    await act(async () => { pending.resolve(); });
    expect(props.onInterrupt).not.toHaveBeenCalled();
  });

  it.each([
    ["temporarily_unavailable", "Steering is temporarily unavailable"],
    ["unsupported", "This runner does not support steering"],
  ] as const)("keeps Steer disabled when the adapter is %s, with no implicit Interrupt", async (disposition, title) => {
    const props = render({ queue: { ...queue, steeringDisposition: disposition } });
    const steer = button("task-chat-queued-steer-comment-1")!;
    expect(steer.disabled).toBe(true);
    expect(steer.title).toBe(title);
    expect(button("task-chat-queued-interrupt-comment-1")).toBeNull();
    await act(async () => { steer.click(); });
    expect(props.onSteer).not.toHaveBeenCalled();
    expect(props.onInterrupt).not.toHaveBeenCalled();
  });

  it("keeps the explicit Interrupt button for the legacy protocol", () => {
    render({ queue: { ...queue, protocol: "legacy", steeringDisposition: "unsupported" } });
    expect(button("task-chat-queued-steer-comment-1")).toBeNull();
    expect(button("task-chat-queued-interrupt-comment-1")?.disabled).toBe(false);
  });

  it("disables adapter steering without a durable queue and leaves the message visible", () => {
    render({ queue: { ...queue, queueId: null } });
    expect(button("task-chat-queued-steer-comment-1")?.disabled).toBe(true);
    expect(button("task-chat-queued-message-comment-1")).not.toBeNull();
  });
});

describe("issue queued-comment queue with a host-owned interactive adapter", () => {
  it("keeps the adapter protocol from the server and falls back to legacy for anything unknown", () => {
    expect(normalizeIssueQueuedCommentQueue({ ...queue }, "issue-1").protocol).toBe("adapter_interactive_v1");
    expect(normalizeIssueQueuedCommentQueue({ ...queue, protocol: "something_else" }, "issue-1").protocol).toBe("legacy");
  });

  it("shows pending local messages for an adapter run as temporarily unavailable, not unsupported", () => {
    const [entry] = queue.entries;
    const merged = mergePendingIssueQueuedComments({
      issueId: "issue-1",
      authoritativeQueue: null,
      pendingComments: [{ comment: entry!.comment, targetRunId: "run-1" }],
      fallbackProtocol: "adapter_interactive_v1",
    });
    expect(merged).toMatchObject({ protocol: "adapter_interactive_v1", targetRunId: "run-1",
      steeringDisposition: "temporarily_unavailable" });
  });
});
