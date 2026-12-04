import { describe, expect, it } from "vitest";
import { parseClaudeStreamJson, readClaudeRateLimitEvent } from "./parse.js";

const RESETS_AT = 1_765_000_000;

function rateLimitLine(info: Record<string, unknown>) {
  return JSON.stringify({ type: "rate_limit_event", rate_limit_info: info, session_id: "s1" });
}

const init = JSON.stringify({ type: "system", subtype: "init", session_id: "s1", model: "claude-opus-5-5" });
const result = JSON.stringify({ type: "result", subtype: "success", session_id: "s1", result: "done", usage: {} });

describe("readClaudeRateLimitEvent (STUDIO-0144)", () => {
  it("reads included usage", () => {
    expect(readClaudeRateLimitEvent({
      type: "rate_limit_event",
      rate_limit_info: {
        status: "allowed", resetsAt: RESETS_AT, rateLimitType: "seven_day", utilization: 0.42,
        overageStatus: "allowed", isUsingOverage: false,
      },
    })).toEqual({
      status: "allowed", isUsingOverage: false, overageStatus: "allowed", rateLimitType: "seven_day",
      resetsAt: new Date(RESETS_AT * 1000).toISOString(), overageResetsAt: null, utilization: 0.42,
    });
  });

  it("reads usage that consumes paid credits", () => {
    const read = readClaudeRateLimitEvent({
      rate_limit_info: {
        status: "allowed_warning", resetsAt: RESETS_AT, rateLimitType: "seven_day_overage_included",
        overageStatus: "allowed", overageResetsAt: RESETS_AT + 60, isUsingOverage: true,
      },
    });
    expect(read?.isUsingOverage).toBe(true);
    expect(read?.overageResetsAt).toBe(new Date((RESETS_AT + 60) * 1000).toISOString());
  });

  it("keeps the event when isUsingOverage is absent, as unknown", () => {
    expect(readClaudeRateLimitEvent({ rate_limit_info: { status: "rejected", resetsAt: RESETS_AT } })?.isUsingOverage).toBeNull();
  });

  it("ignores an event whose shape is not the known one", () => {
    expect(readClaudeRateLimitEvent({})).toBeNull();
    expect(readClaudeRateLimitEvent({ rate_limit_info: [] })).toBeNull();
    expect(readClaudeRateLimitEvent({ rate_limit_info: { status: "limited" } })).toBeNull();
    expect(readClaudeRateLimitEvent({ rate_limit_info: { status: 1 } })).toBeNull();
    expect(readClaudeRateLimitEvent({ rate_limit_info: { status: "allowed", isUsingOverage: "yes" } })).toBeNull();
  });

  it("drops a reset time that is not epoch seconds", () => {
    expect(readClaudeRateLimitEvent({ rate_limit_info: { status: "allowed", resetsAt: "tomorrow" } })?.resetsAt).toBeNull();
  });
});

describe("parseClaudeStreamJson rate limit (STUDIO-0144)", () => {
  it("returns null when the run has no rate_limit_event", () => {
    expect(parseClaudeStreamJson([init, result].join("\n")).rateLimit).toBeNull();
  });

  it("returns null when the only event has an unknown shape", () => {
    const stdout = [init, rateLimitLine({ state: "ok" }), result].join("\n");
    expect(parseClaudeStreamJson(stdout).rateLimit).toBeNull();
  });

  it("keeps the last recognised event and remembers paid credits seen earlier in the run", () => {
    const stdout = [
      init,
      rateLimitLine({ status: "allowed", isUsingOverage: true, resetsAt: RESETS_AT }),
      rateLimitLine({ status: "allowed", isUsingOverage: false, resetsAt: RESETS_AT + 1 }),
      rateLimitLine({ status: "allowed", isUsingOverage: "changed" }),
      result,
    ].join("\n");
    const { rateLimit } = parseClaudeStreamJson(stdout);
    expect(rateLimit?.isUsingOverage).toBe(false);
    expect(rateLimit?.overageSeen).toBe(true);
    expect(rateLimit?.resetsAt).toBe(new Date((RESETS_AT + 1) * 1000).toISOString());
  });

  it("returns the snapshot even when the run has no final result", () => {
    const stdout = [init, rateLimitLine({ status: "rejected", resetsAt: RESETS_AT, isUsingOverage: false })].join("\n");
    const parsed = parseClaudeStreamJson(stdout);
    expect(parsed.resultJson).toBeNull();
    expect(parsed.rateLimit).toMatchObject({ status: "rejected", isUsingOverage: false, overageSeen: false });
  });
});
