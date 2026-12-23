// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../../api/api-error";
import { publishRunAccessChange } from "../../lib/run-access-changes";
import type { HeartbeatRun } from "@paperclipai/shared";
import { runToShow } from "../../lib/run-access-changes";
import { LogViewer } from "./LogViewer";

const api = vi.hoisted(() => ({ log: vi.fn(), events: vi.fn(), workspaceOperations: vi.fn(async () => []) }));
vi.mock("../../api/heartbeats", () => ({ heartbeatsApi: api }));
vi.mock("../../api/instanceSettings", () => ({ instanceSettingsApi: { getGeneral: async () => ({}) } }));
vi.mock("../../api/tools", () => ({ toolsApi: { getRunDecisionLookup: async () => null } }));
vi.mock("../transcript/RunTranscriptView", () => ({
  RunTranscriptView: ({ entries }: { entries: unknown }) => <pre>{JSON.stringify(entries)}</pre>,
}));

const closed = () => new ApiError("Heartbeat run not found", 404, null);
const page = (chunk: string) => ({
  runId: "shown", store: "local_file", logRef: "shown.ndjson",
  content: `${JSON.stringify({ ts: "2026-01-01T00:00:00.000Z", stream: "stdout", chunk, seq: 1 })}\n`,
});
const event = { id: 1, runId: "shown", companyId: "company-1", agentId: "agent-1", seq: 1, eventType: "error",
  stream: "system", level: "error", color: null, message: "private event", payload: null, createdAt: "2026-01-01T00:00:00.000Z" };
const run = { id: "shown", companyId: "company-1", agentId: "agent-1", status: "failed", logRef: "shown.ndjson", logBytes: 90,
  error: "private error", errorCode: "adapter_failed", stderrExcerpt: "private excerpt", stdoutExcerpt: null,
  resultJson: { summary: "private result" }, contextSnapshot: { taskKey: "private" } } as unknown as HeartbeatRun;

describe("LogViewer and a restricted run", () => {
  let container: HTMLDivElement;
  let root: Root;
  let client: QueryClient;

  beforeEach(() => {
    vi.clearAllMocks();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  });

  afterEach(async () => {
    await act(async () => { root.unmount(); });
    client.clear();
    container.remove();
  });

  const text = () => container.textContent ?? "";
  const render = () => act(async () => {
    root.render(<QueryClientProvider client={client}><LogViewer run={run} adapterType="process" /></QueryClientProvider>);
  });
  const open = () => { api.events.mockResolvedValue([event]); api.log.mockResolvedValue(page("private line")); };
  const close = () => { api.events.mockRejectedValue(closed()); api.log.mockRejectedValue(closed()); };

  it("drops the events and the log on screen once the run is restricted, and shows them again once lifted", async () => {
    open();
    await render();
    await vi.waitFor(() => { expect(text()).toContain("private event"); expect(text()).toContain("private line"); });

    close();
    await act(async () => { publishRunAccessChange("shown"); });
    await vi.waitFor(() => expect(text()).toContain("The content of this run is not available."));
    expect(text()).not.toContain("private event");
    expect(text()).not.toContain("private line");

    open();
    await act(async () => { publishRunAccessChange("shown"); });
    await vi.waitFor(() => { expect(text()).toContain("private event"); expect(text()).toContain("private line"); });
  });

  it("reads the whole run again on Retry", async () => {
    close();
    await render();
    await vi.waitFor(() => expect(text()).toContain("The content of this run is not available."));
    open();
    const retry = [...container.querySelectorAll("button")].find((button) => button.textContent === "Retry events");
    await act(async () => { retry!.click(); });
    await vi.waitFor(() => { expect(text()).toContain("private event"); expect(text()).toContain("private line"); });
    expect(api.events.mock.lastCall?.[1]).toBe(0);
  });

  it("shows nothing of the content of a run whose own read answers 404", () => {
    expect(runToShow(run, null)).toBe(run);
    expect(runToShow(run, new ApiError("Unavailable", 503, null))).toBe(run);
    const shown = runToShow(run, closed());
    expect(shown).toMatchObject({ id: "shown", status: "failed", error: null, errorCode: null });
    expect(JSON.stringify(shown)).not.toContain("private");
  });
});
