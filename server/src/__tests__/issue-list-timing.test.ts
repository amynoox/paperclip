import { describe, expect, it } from "vitest";
import { createIssueListTiming, issueListPhasesForLog } from "../services/issue-list-timing.js";

describe("issue list phase timing", () => {
  it("times route phases and the service's phases under a list_ prefix", async () => {
    const timing = createIssueListTiming();
    await timing.time("access", async () => "ok");
    await timing.listPhases("query", async () => [1, 2]);
    const phases = new Map(timing.phases());
    expect([...phases.keys()]).toEqual(["access", "list_query"]);
    for (const duration of phases.values()) expect(duration).toBeGreaterThanOrEqual(0);
    expect(timing.header()).toMatch(/^paperclip_issue_list;dur=\d+\.\d, issue_list_access;dur=\d+\.\d, issue_list_list_query;dur=\d+\.\d$/);
  });

  it("accumulates a phase that runs more than once and records a phase that throws", async () => {
    const timing = createIssueListTiming();
    await timing.time("actor_filter", async () => undefined);
    await timing.time("actor_filter", async () => undefined);
    await expect(timing.time("list", async () => { throw new Error("read failed"); })).rejects.toThrow("read failed");
    expect(timing.phases().map(([phase]) => phase)).toEqual(["actor_filter", "list"]);
  });

  it("reports a shared read's phases for a coalesced request, its own phases first", async () => {
    const timing = createIssueListTiming();
    await timing.time("access", async () => undefined);
    const merged = new Map(timing.merged([["access", 9_999], ["list_query", 4_000]]));
    expect(merged.get("list_query")).toBe(4_000);
    expect(merged.get("access")).toBeLessThan(9_999);
    expect(timing.header([["list_query", 4_000]])).toContain("issue_list_list_query;dur=4000.0");
  });

  it("rounds durations to whole milliseconds for the log line", () => {
    expect(issueListPhasesForLog([["access", 1.4], ["list_query", 3990.6]])).toEqual({ access: 1, list_query: 3991 });
  });
});
