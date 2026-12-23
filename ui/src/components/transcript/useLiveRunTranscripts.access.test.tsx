// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../../api/api-error";
import { publishRunAccessChange } from "../../lib/run-access-changes";
import { useLiveRunTranscripts } from "./useLiveRunTranscripts";

const logMock = vi.hoisted(() => vi.fn());
vi.mock("../../api/heartbeats", () => ({ heartbeatsApi: { log: logMock } }));
vi.mock("../../api/instanceSettings", () => ({ instanceSettingsApi: { getGeneral: async () => ({}) } }));

const closed = () => new ApiError("Heartbeat run not found", 404, null);
const page = (chunk: string) => ({
  runId: "shown", store: "local_file", logRef: "shown.ndjson",
  content: `${JSON.stringify({ ts: "2026-01-01T00:00:00.000Z", stream: "stdout", chunk, seq: 1 })}\n`,
});

describe("useLiveRunTranscripts and a restricted run", () => {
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

  let state: ReturnType<typeof useLiveRunTranscripts>;
  function Probe() {
    state = useLiveRunTranscripts({ companyId: "company-1", runs: [{ id: "shown", status: "succeeded", adapterType: "process" }] });
    return null;
  }
  const render = () => act(async () => { root.render(<QueryClientProvider client={client}><Probe /></QueryClientProvider>); });
  const shown = () => JSON.stringify(state.transcriptByRun.get("shown") ?? []);

  it("drops the log it holds once the run is restricted, and reads it again from the start once lifted", async () => {
    logMock.mockResolvedValue(page("private line"));
    await render();
    await vi.waitFor(() => expect(shown()).toContain("private line"));

    logMock.mockRejectedValue(closed());
    await act(async () => { publishRunAccessChange("shown"); });
    expect(shown()).not.toContain("private line");
    expect(state.hasOutputForRun("shown")).toBe(false);

    logMock.mockResolvedValue(page("private line"));
    await act(async () => { publishRunAccessChange("shown"); });
    expect(logMock.mock.lastCall?.[1]).toBe(0);
    expect(shown()).toContain("private line");
  });

  it("drops the log it holds when the server stops serving it, without being told", async () => {
    logMock.mockResolvedValue(page("private line"));
    await render();
    await vi.waitFor(() => expect(shown()).toContain("private line"));
    logMock.mockRejectedValue(closed());
    await act(async () => { state.retry(); });
    expect(shown()).not.toContain("private line");
  });
});
