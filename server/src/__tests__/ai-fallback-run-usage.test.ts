import { describe, expect, it } from "vitest";
import { readClaudeRunRateLimit, runUsageState } from "../services/ai-fallback-run-usage.js";
import { PROVIDER_LIMIT_DEFAULT_COOLDOWN_MS } from "../services/system-recovery-state.js";

/** STUDIO-0144: what one run said about its Claude account, included usage and paid credits never mixed. */
describe("run usage state", () => {
  const now = new Date();
  const at = (hours: number) => new Date(now.getTime() + hours * 60 * 60_000).toISOString();
  const read = (value: Record<string, unknown>) => readClaudeRunRateLimit(value)!;

  it("reads the snapshot the adapter kept, and nothing of an unknown shape", () => {
    expect(readClaudeRunRateLimit({ status: "allowed", isUsingOverage: true, resetsAt: at(5), rateLimitType: "seven_day", overageStatus: "allowed" }))
      .toEqual({ status: "allowed", isUsingOverage: true, overageSeen: true, overageStatus: "allowed", rateLimitType: "seven_day", resetsAt: at(5) });
    expect(readClaudeRunRateLimit({ status: "allowed", isUsingOverage: false, overageSeen: true })?.overageSeen).toBe(true);
    expect(readClaudeRunRateLimit({ status: "allowed", resetsAt: "soon" })).toMatchObject({ isUsingOverage: null, resetsAt: null });
    for (const odd of [null, [], "x", {}, { status: "limited" }, { status: "allowed", isUsingOverage: "yes" }, { status: "allowed", overageSeen: 1 }]) {
      expect(readClaudeRunRateLimit(odd)).toBeNull();
    }
  });

  it("tells included usage, paid credits and the limit reached, each with the time included usage comes back", () => {
    expect(runUsageState(read({ status: "allowed", isUsingOverage: false, resetsAt: at(5) }), now, now))
      .toEqual({ state: "included", until: null, untilReported: false });
    expect(runUsageState(read({ status: "allowed_warning", isUsingOverage: true, resetsAt: at(5) }), now, now))
      .toEqual({ state: "paid_credits", until: new Date(at(5)), untilReported: true });
    expect(runUsageState(read({ status: "rejected", isUsingOverage: false, resetsAt: at(30) }), now, now))
      .toEqual({ state: "no_credits", until: new Date(at(30)), untilReported: true });
    // No reset time given: the default wait from the run's end.
    expect(runUsageState(read({ status: "rejected" }), now, now))
      .toEqual({ state: "no_credits", until: new Date(now.getTime() + PROVIDER_LIMIT_DEFAULT_COOLDOWN_MS), untilReported: false });
  });

  it("gives no state when the run cannot tell or its reset has passed", () => {
    expect(runUsageState(read({ status: "allowed" }), now, now)).toBeNull();
    expect(runUsageState(read({ status: "allowed_warning" }), now, now)).toBeNull();
    expect(runUsageState(read({ status: "allowed", isUsingOverage: true, resetsAt: at(-1) }), now, now)).toBeNull();
  });
});
