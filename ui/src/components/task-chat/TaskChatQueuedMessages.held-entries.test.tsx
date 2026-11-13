// @vitest-environment jsdom

import { act, type ComponentProps } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { IssueQueuedCommentQueue } from "@paperclipai/shared";
import { ThemeProvider } from "@/context/ThemeContext";
import { MemoryRouter } from "@/lib/router";
import { TaskChatQueuedMessages } from "./TaskChatQueuedMessages";

const queue: IssueQueuedCommentQueue = {
  issueId: "issue-1",
  queueId: "wake-1",
  state: "deferred",
  targetRunId: "run-1",
  revision: "rev-1",
  protocol: "paperclip_runner_v1",
  steeringDisposition: "available",
  entries: ["First queued message", "Second queued message"].map(
    (body, position) => ({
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
    }),
  ),
};

describe("TaskChatQueuedMessages with entries the server does not hold yet", () => {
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

  function render(
    overrides: Partial<ComponentProps<typeof TaskChatQueuedMessages>> = {},
  ) {
    const props = {
      queue,
      onEdit: vi.fn(),
      onReorder: vi.fn().mockResolvedValue(undefined),
      onSteer: vi.fn().mockResolvedValue(undefined),
      onDiscard: vi.fn().mockResolvedValue(undefined),
      ...overrides,
    };
    flushSync(() => root.render(<MemoryRouter><ThemeProvider><TaskChatQueuedMessages {...props} /></ThemeProvider></MemoryRouter>));
    return props;
  }

  // STUDIO-0021: TR-626, 13 Nov 2026. A message shown locally but not yet in
  // the server queue must not silently disable Steer on the messages the
  // server does hold.
  it("steers a held message while another entry awaits the server, and says why the other waits", async () => {
    const merged = { ...queue, queueId: null, protocol: "adapter_interactive_v1" as const,
      acknowledgedQueueId: "wake-1", unacknowledgedCommentIds: ["comment-2"] };
    const props = render({ queue: merged });
    const held = container.querySelector<HTMLButtonElement>('[data-testid="task-chat-queued-steer-comment-1"]')!;
    const waiting = container.querySelector<HTMLButtonElement>('[data-testid="task-chat-queued-steer-comment-2"]')!;
    expect(held.disabled).toBe(false);
    expect(waiting.disabled).toBe(true);
    expect(waiting.title).toContain("Waiting for the server to queue this message");
    await act(async () => { held.click(); });
    expect(props.onSteer).toHaveBeenCalledWith("comment-1", "rev-1");
  });

  it("keeps Steer disabled on every entry when the server holds no queue", () => {
    render({ queue: { ...queue, queueId: null, acknowledgedQueueId: null,
      unacknowledgedCommentIds: ["comment-1", "comment-2"] } as typeof queue });
    for (const id of ["comment-1", "comment-2"]) {
      expect(container.querySelector<HTMLButtonElement>(`[data-testid="task-chat-queued-steer-${id}"]`)!.disabled).toBe(true);
    }
  });
});
