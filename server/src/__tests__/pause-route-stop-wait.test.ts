import { afterEach, describe, expect, it, vi } from "vitest";
import { awaitPauseStopWithin, PAUSE_ROUTE_STOP_WAIT_MS, pauseRouteStopWaitMs } from "../services/pause-route-stop-wait.js";
import { idleWorkSnapshot } from "../services/task-admission.js";

describe("STUDIO-0159: the pause route waits for the runs' stop within a bound", () => {
  afterEach(() => { vi.useRealTimers(); });

  it("returns at once when the stop settles within the bound", async () => {
    await expect(awaitPauseStopWithin(Promise.resolve(), 1_000, { agentId: "a" })).resolves.toEqual({ stopPending: false });
  });

  it("throws a stop failure that happens within the bound, as before", async () => {
    const failure = new Error("adapter_stop_pending");
    await expect(awaitPauseStopWithin(Promise.reject(failure), 1_000, { agentId: "a" })).rejects.toBe(failure);
  });

  it("answers at the bound while the stop goes on, counted as server work, and logs a late failure", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let fail!: (error: Error) => void;
    const stop = new Promise<void>((_, reject) => { fail = reject; });
    const late = vi.fn();
    const before = idleWorkSnapshot().active;
    const answer = awaitPauseStopWithin(stop, 10_000, { agentId: "a" }, late);
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(answer).resolves.toEqual({ stopPending: true });
    expect(idleWorkSnapshot().active).toBe(before + 1);
    const error = new Error("stop failed later");
    fail(error);
    await vi.waitFor(() => expect(late).toHaveBeenCalledWith(error));
    expect(idleWorkSnapshot().active).toBe(before);
  });

  it("reads the bound from PAPERCLIP_PAUSE_ROUTE_STOP_WAIT_MS, whole milliseconds only", () => {
    expect(pauseRouteStopWaitMs({})).toBe(PAUSE_ROUTE_STOP_WAIT_MS);
    expect(pauseRouteStopWaitMs({ PAPERCLIP_PAUSE_ROUTE_STOP_WAIT_MS: "2500" })).toBe(2_500);
    expect(pauseRouteStopWaitMs({ PAPERCLIP_PAUSE_ROUTE_STOP_WAIT_MS: "0" })).toBe(0);
    expect(pauseRouteStopWaitMs({ PAPERCLIP_PAUSE_ROUTE_STOP_WAIT_MS: "-1" })).toBe(PAUSE_ROUTE_STOP_WAIT_MS);
    expect(pauseRouteStopWaitMs({ PAPERCLIP_PAUSE_ROUTE_STOP_WAIT_MS: "soon" })).toBe(PAUSE_ROUTE_STOP_WAIT_MS);
  });
});
