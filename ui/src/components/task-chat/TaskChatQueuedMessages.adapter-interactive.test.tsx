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
  let reject!: (error: unknown) => void;
  const promise = new Promise<void>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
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
    const snapshot = { ...queue, entries: [...queue.entries] };
    const props = render({ queue: snapshot, onSteer: vi.fn(() => pending.promise) });
    expect(button("task-chat-queued-interrupt-comment-1")).toBeNull();
    const steer = button("task-chat-queued-steer-comment-1")!;
    expect(steer.disabled).toBe(false);
    await act(async () => { steer.click(); });
    expect(props.onSteer).toHaveBeenCalledWith("comment-1", "rev-1");
    expect(props.onInterrupt).not.toHaveBeenCalled();
    // While the steer is in flight: the row is hidden at once, the queue snapshot is not mutated, the status says
    // it is being steered, and the other row cannot be steered meanwhile.
    expect(button("task-chat-queued-message-comment-1")).toBeNull();
    expect(snapshot.entries).toHaveLength(2);
    expect(container.textContent).toContain("Steering queued message.");
    expect(container.textContent).not.toContain("Message steered into the active turn.");
    expect(button("task-chat-queued-steer-comment-2")?.disabled).toBe(true);
    await act(async () => { pending.resolve(); });
    expect(container.textContent).toContain("Message steered into the active turn.");
    expect(button("task-chat-queued-steer-comment-2")?.disabled).toBe(false);
    expect(props.onInterrupt).not.toHaveBeenCalled();
  });

  it("restores the latest polled queue when steering is rejected, shows the error, and never falls back to Interrupt", async () => {
    const pending = deferred();
    const props = render({ queue: { ...queue, entries: [queue.entries[0]!] }, onSteer: vi.fn(() => pending.promise) });
    await act(async () => { button("task-chat-queued-steer-comment-1")!.click(); });
    // A poll during the steer brings a newer revision with a saved edit; the row stays hidden meanwhile.
    const [first] = queue.entries;
    const polled = { ...queue, revision: "rev-2", entries: [{ ...first!, comment: { ...first!.comment, body: "Latest saved edit" } }] };
    await act(async () => { render({ ...props, queue: polled }); });
    expect(button("task-chat-queued-message-comment-1")).toBeNull();
    await act(async () => {
      pending.reject(Object.assign(new Error("No provider acknowledgement"), { body: { code: "adapter_interactive_delivery_uncertain" } }));
    });
    expect(button("task-chat-queued-message-comment-1")).not.toBeNull();
    expect(container.textContent).toContain("Latest saved edit");
    expect(container.textContent).toContain("Couldn’t steer. Message is still queued.");
    expect(button("task-chat-queued-interrupt-comment-1")).toBeNull();
    expect(props.onSteer).toHaveBeenCalledTimes(1);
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

  it("disables steering on a capability loss at rerender, without sending or interrupting", async () => {
    const props = render();
    expect(button("task-chat-queued-steer-comment-1")?.disabled).toBe(false);
    await act(async () => { render({ ...props, queue: { ...queue, revision: "rev-2", steeringDisposition: "temporarily_unavailable" } }); });
    expect(button("task-chat-queued-steer-comment-1")?.disabled).toBe(true);
    await act(async () => { render({ ...props, queue: { ...queue, revision: "rev-3" } }); });
    expect(button("task-chat-queued-steer-comment-1")?.disabled).toBe(false);
    expect(props.onSteer).not.toHaveBeenCalled();
    expect(props.onInterrupt).not.toHaveBeenCalled();
  });

  it("keeps the explicit Interrupt button for the legacy protocol and calls only that action", async () => {
    const props = render({ queue: { ...queue, protocol: "legacy", steeringDisposition: "unsupported" } });
    expect(button("task-chat-queued-steer-comment-1")).toBeNull();
    const interrupt = button("task-chat-queued-interrupt-comment-1")!;
    expect(interrupt.disabled).toBe(false);
    expect(interrupt.textContent?.trim()).toBe("Interrupt");
    expect(props.onInterrupt).not.toHaveBeenCalled();
    await act(async () => { interrupt.click(); });
    expect(props.onInterrupt).toHaveBeenCalledTimes(1);
    expect(props.onSteer).not.toHaveBeenCalled();
  });

  it("disables adapter steering without a durable queue and leaves the message visible", async () => {
    const props = render({ queue: { ...queue, queueId: null } });
    const steer = button("task-chat-queued-steer-comment-1")!;
    expect(steer.disabled).toBe(true);
    await act(async () => { steer.click(); });
    expect(props.onSteer).not.toHaveBeenCalled();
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
