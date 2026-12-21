import { describe, expect, it, vi } from "vitest";
import type { AdapterExecutionContext, AdapterInteractiveControl } from "@paperclipai/adapter-utils";
import {
  AdapterSteeringError,
  getAdapterInteractiveSteeringState,
  hasAdapterInteractiveControl,
  selectsAdapterInteractiveControl,
  steerAdapterInteractive,
  withAdapterInteractiveControl,
} from "./adapter-interactive-control.js";

const defer = <T = void>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
};

const COMPANY = "company-1";
const RUN = "run-1";
type Receipt = { turnId: string; correlationId: string };
type Persist = Parameters<typeof withAdapterInteractiveControl>[2];

/** Holds one run open while `callback` acts on it; only the provider and the receipts are fixtures. */
async function withRun(
  input: { liveSteering?: boolean; signal?: AbortSignal; steer?: AdapterInteractiveControl["steer"]; persist?: Persist },
  callback: (context: AdapterExecutionContext) => Promise<void>,
) {
  const end = defer();
  const ready = defer<AdapterExecutionContext>();
  const lifetime = withAdapterInteractiveControl({
    runId: RUN,
    agent: { id: "agent-1", companyId: COMPANY },
    config: { experimentalLiveSteering: input.liveSteering ?? true },
    signal: input.signal,
  } as unknown as AdapterExecutionContext, async (context) => {
    if (input.steer) {
      context.registerInteractiveControl!({ protocol: "adapter_interactive_v1",
        snapshot: () => ({ activeTurnId: "turn-1", steering: true }), steer: input.steer });
    }
    ready.resolve(context);
    await end.promise;
  }, input.persist ?? (async () => {}));
  try {
    await callback(await ready.promise);
  } finally {
    end.resolve();
    await lifetime;
  }
}

describe("adapter interactive control", () => {
  it("exposes no registration to the adapter when live steering is off", async () => {
    await withRun({ liveSteering: false }, async (context) => {
      expect(context.registerInteractiveControl).toBeUndefined();
      expect(hasAdapterInteractiveControl(COMPANY, RUN)).toBe(false);
    });
  });

  it("saves an acknowledgement that comes after the timeout and never sends the message twice", async () => {
    const acknowledged = defer<Receipt>();
    const steer = vi.fn(() => acknowledged.promise);
    const receipts: string[] = [];
    await withRun({ steer, persist: async (receipt) => { receipts.push(receipt.phase); } }, async () => {
      const message = { companyId: COMPANY, runId: RUN, correlationId: "comment-1", message: "Apply this correction" };
      const timedOut = await steerAdapterInteractive({ ...message, timeoutMs: 5 }).catch((error: unknown) => error);
      expect(timedOut).toBeInstanceOf(AdapterSteeringError);
      expect(timedOut).toMatchObject({ code: "steering_timeout", deliveryUncertain: true });
      expect(receipts).toEqual(["attempt"]);

      acknowledged.resolve({ turnId: "turn-1", correlationId: "comment-1" });
      await expect(steerAdapterInteractive(message)).resolves.toMatchObject({ turnId: "turn-1" });
      expect(steer).toHaveBeenCalledTimes(1);
      expect(receipts).toEqual(["attempt", "acknowledged"]);
    });
  });

  it("removes the control when the run is cancelled, before the run has ended", async () => {
    const abort = new AbortController();
    const steer = vi.fn(async (input: { expectedTurnId: string; correlationId: string }) =>
      ({ turnId: input.expectedTurnId, correlationId: input.correlationId }));
    await withRun({ steer, signal: abort.signal }, async (context) => {
      expect(hasAdapterInteractiveControl(COMPANY, RUN)).toBe(true);
      abort.abort(new Error("operator cancel"));
      expect(hasAdapterInteractiveControl(COMPANY, RUN)).toBe(false);
      expect(getAdapterInteractiveSteeringState(COMPANY, RUN))
        .toEqual({ disposition: "temporarily_unavailable", activeTurnId: null });
      await expect(steerAdapterInteractive({ companyId: COMPANY, runId: RUN, correlationId: "comment-1", message: "x" }))
        .rejects.toMatchObject({ code: "steering_temporarily_unavailable" });
      expect(() => context.registerInteractiveControl!({ protocol: "adapter_interactive_v1",
        snapshot: () => ({ activeTurnId: "turn-1", steering: true }), steer })).toThrow(/no longer active/);
      expect(steer).not.toHaveBeenCalled();
    });
  });

  it("keeps the protocol a run was dispatched with, whatever the settings say later", () => {
    const resolvedAt = new Date();
    const on = { experimentalLiveSteering: true };
    expect(selectsAdapterInteractiveControl({ runtimeModeResolvedAt: resolvedAt, runnerProfileJson: {} }, on)).toBe(false);
    expect(selectsAdapterInteractiveControl({ runtimeModeResolvedAt: resolvedAt,
      runnerProfileJson: { adapterInteractiveProtocol: "adapter_interactive_v1" } }, {})).toBe(true);
    expect(selectsAdapterInteractiveControl({ runtimeModeResolvedAt: null }, on)).toBe(true);
    expect(selectsAdapterInteractiveControl({ runtimeModeResolvedAt: null }, {})).toBe(false);
  });

  it("refuses another company the control of a run, before any provider access", async () => {
    const steer = vi.fn(async () => ({ turnId: "turn-1", correlationId: "comment-1" }));
    await withRun({ steer }, async () => {
      expect(hasAdapterInteractiveControl("company-2", RUN)).toBe(false);
      await expect(steerAdapterInteractive({ companyId: "company-2", runId: RUN, correlationId: "comment-1", message: "x" }))
        .rejects.toMatchObject({ code: "steering_temporarily_unavailable" });
      expect(steer).not.toHaveBeenCalled();
    });
  });
});
