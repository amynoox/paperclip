import { describe, expect, it } from "vitest";
import { claudeModelFamily, readClaudeRunRateLimit, runUsageForModel, runUsageState } from "../services/ai-fallback-run-usage.js";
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

/** STUDIO-0201: one state per account and model family. The runs are given the latest first. */
describe("what an account's runs say of one model", () => {
  const now = new Date("2026-12-23T14:40:00.000Z");
  const FABLE = "claude-fable-5-2", OPUS = "claude-opus-5-6";
  const at = (hours: number) => new Date(now.getTime() + hours * 60 * 60_000).toISOString();
  const included = { status: "allowed", isUsingOverage: false, rateLimitType: "five_hour", resetsAt: at(3) };
  const modelPaid = { status: "allowed", isUsingOverage: true, rateLimitType: "seven_day_overage_included", resetsAt: at(5) };
  const modelRefused = { status: "rejected", isUsingOverage: false, rateLimitType: "seven_day_overage_included", resetsAt: at(50) };
  const accountRefused = { status: "rejected", isUsingOverage: false, rateLimitType: "five_hour", resetsAt: at(2) };
  let id = 0;
  const runs = (...list: Array<[string | null, unknown]>) => list.map(([model, rateLimit], index) => ({
    id: `run-${id++}`, agentId: "agent", connectionId: "account", observedAt: new Date(now.getTime() - (index + 1) * 10 * 60_000), model, rateLimit }));
  const states = (...list: Array<[string | null, unknown]>) => {
    const rows = runs(...list);
    return [FABLE, OPUS].map(model => runUsageForModel(rows, model, now)?.state ?? null);
  };

  it("names the family of a model", () => {
    expect(["claude-fable-5-2", "fable", "opus[1m]", "us.anthropic.claude-sonnet-5-6", "claude-3-5-haiku-latest"].map(claudeModelFamily))
      .toEqual(["fable", "fable", "opus", "sonnet", "haiku"]);
    expect(["mixed", "unknown", "", null, undefined].map(claudeModelFamily)).toEqual([null, null, null, null, null]);
  });

  it("closes a model's limit for that model only, whatever another model ran since", () => {
    expect(states([FABLE, modelPaid])).toEqual(["paid_credits", null]);
    expect(states([FABLE, modelRefused])).toEqual(["no_credits", null]);
    expect(states([OPUS, included], [FABLE, modelPaid])).toEqual(["paid_credits", "included"]);
    expect(states([FABLE, modelPaid], [OPUS, included])).toEqual(["paid_credits", "included"]);
    // The model itself ran on included usage since: open again.
    expect(states([FABLE, included], [FABLE, modelRefused])).toEqual(["included", "included"]);
  });

  it("closes the account's limit for every model, until any run finds the account open", () => {
    expect(states([FABLE, accountRefused], [OPUS, included])).toEqual(["no_credits", "no_credits"]);
    expect(states([OPUS, included], [FABLE, accountRefused])).toEqual(["included", "included"]);
    // Open for the account, still closed for the model that has its own limit.
    expect(states([OPUS, included], [FABLE, accountRefused], [FABLE, modelRefused])).toEqual(["no_credits", "included"]);
  });

  it("does not let a silent run of another model hide what the model's own run said", () => {
    expect(states([OPUS, undefined], [FABLE, modelRefused])).toEqual(["no_credits", null]);
    expect(states([FABLE, undefined], [FABLE, modelRefused])).toEqual([null, null]);
  });

  it("counts a run whose model was not kept for every model, as before", () => {
    expect(states([null, modelPaid])).toEqual(["paid_credits", "paid_credits"]);
    expect(states(["mixed", included], [FABLE, modelRefused])).toEqual(["included", "included"]);
    expect(runUsageForModel(runs([null, included]), FABLE, now)?.sameModel).toBe(false);
    expect(runUsageForModel(runs([FABLE, included]), FABLE, now)?.sameModel).toBe(true);
  });

  it("forgets a limit whose reset has passed", () => {
    expect(states([FABLE, { ...modelRefused, resetsAt: at(-1) }])).toEqual([null, null]);
  });
});
