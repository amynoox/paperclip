import { afterAll, describe, expect, it } from "vitest";
import {
  accountReadDueAt, forgetAccountUsage, lastFullAccountUsage, lastKnownAccountUsage, readAccountUsage, rememberAccountUsage, setAiFallbackUsageProbeForTests,
} from "../services/ai-fallback-usage.js";

/** STUDIO-0204: when an account that holds work is read again. No provider, no database, and a clock the test moves. */
const MINUTE = 60_000;
const realNow = Date.now;
let clock = realNow();
const at = (ms: number) => { clock = ms; Date.now = () => clock; };
const account = { companyId: "company", connectionId: "connection", grantId: "grant" };
const full = (returnsInMinutes: number | null) => ({ id: "codex.primary_window", label: "Codex", scope: null, usedPercent: 100,
  resetsAt: returnsInMinutes === null ? null : new Date(clock + returnsInMinutes * MINUTE).toISOString() });
let reads = 0;
const answer = (result: () => Record<string, unknown>) => {
  reads = 0;
  setAiFallbackUsageProbeForTests(async () => { reads += 1; return { checkedAt: new Date(clock).toISOString(), limits: [], ...result() } as never; });
};
const read = () => readAccountUsage(null as never, account);

describe("reads of an account that holds work", () => {
  afterAll(() => { Date.now = realNow; setAiFallbackUsageProbeForTests(); });

  it("204.9 reads an account held for an hour four times, whatever the number of roles", async () => {
    const start = realNow();
    at(start);
    answer(() => ({ status: "ok", limits: [full(50 * 60)] }));
    expect(accountReadDueAt(account)).toBe(0);
    for (let minute = 0; minute < 60; minute += 1) {
      at(start + minute * MINUTE);
      for (let role = 0; role < 10; role += 1) if (accountReadDueAt(account) <= clock) await read();
    }
    expect(reads).toBe(4);
  });

  it("204.10 waits twice as long after each refused read, two hours at most", async () => {
    at(realNow());
    answer(() => ({ status: "unavailable", errorCode: "rate_limited" }));
    const waits: number[] = [];
    for (let attempt = 0; attempt < 5; attempt += 1) {
      await read();
      waits.push((accountReadDueAt(account) - clock) / MINUTE);
      at(accountReadDueAt(account));
    }
    expect(waits).toEqual([30, 60, 120, 120, 120]);
    // One good read, and the usual rhythm is back.
    answer(() => ({ status: "ok", limits: [full(50 * 60)] }));
    await read();
    expect((accountReadDueAt(account) - clock) / MINUTE).toBe(15);
  });

  it("reads just after the return a full window announced, and stops trusting the last read then", async () => {
    at(realNow());
    answer(() => ({ status: "ok", limits: [full(6)] }));
    await read();
    expect(accountReadDueAt(account) - clock).toBe(6 * MINUTE + 5_000);
    expect(lastKnownAccountUsage(account, new Date(clock + 5 * MINUTE))?.status).toBe("ok");
    expect(lastKnownAccountUsage(account, new Date(clock + 7 * MINUTE))).toBeNull();
  });

  it("keeps a full account full while a newer read is refused or still under way", async () => {
    at(realNow());
    let shape: "full" | "refused" | "slow" = "full";
    setAiFallbackUsageProbeForTests(async () => {
      if (shape === "slow") return new Promise<never>(() => {});
      return { checkedAt: new Date(clock).toISOString(), ...(shape === "full" ? { status: "ok", limits: [full(120), { ...full(5), id: "five_hour" }] }
        : { status: "unavailable", errorCode: "rate_limited", limits: [] }) } as never;
    });
    await read();
    const ids = () => lastFullAccountUsage(account, new Date(clock))?.limits.map(limit => limit.id);
    for (const next of ["refused", "slow"] as const) {
      at(clock + 3 * MINUTE);
      shape = next;
      if (next === "refused") await read(); else void read();
      expect(lastKnownAccountUsage(account, new Date(clock))).toBeNull();
      // The short window came back in the meantime; the long one is still full.
      expect(ids()).toEqual(next === "refused" ? ["codex.primary_window", "five_hour"] : ["codex.primary_window"]);
    }
    at(clock + 120 * MINUTE);
    expect(ids()).toBeUndefined();
  });

  it("does not take an old read that showed the account free for what it is now", async () => {
    at(realNow());
    let refused = false;
    setAiFallbackUsageProbeForTests(async () => ({ checkedAt: new Date(clock).toISOString(), ...(refused
      ? { status: "unavailable", errorCode: "rate_limited", limits: [] } : { status: "ok", limits: [{ ...full(120), usedPercent: 20 }] }) } as never));
    await read();
    expect(lastKnownAccountUsage(account, new Date(clock))?.status).toBe("ok");
    at(clock + 3 * MINUTE);
    refused = true;
    await read();
    expect(lastKnownAccountUsage(account, new Date(clock))).toBeNull();
    expect(lastFullAccountUsage(account, new Date(clock))).toBeNull();
  });

  it("does not answer with a read made just before a full window came back", async () => {
    const start = realNow();
    at(start);
    answer(() => ({ status: "ok", limits: [full(1)] }));
    await read();
    at(start + MINUTE / 2);
    await read();
    expect(reads).toBe(1);
    at(start + MINUTE + 1_000);
    await read();
    expect(reads).toBe(2);
  });

  it("takes a read made for the accounts screen, and forgets a connection that was signed in again", () => {
    at(realNow());
    answer(() => ({ status: "ok" }));
    const usage = { ...account, provider: "openai", method: "subscription", checkedAt: new Date(clock).toISOString(), limits: [full(null)],
      overage: { available: true } };
    expect(rememberAccountUsage("company", { ...usage, status: "unavailable" } as never)).toBe(false);
    expect(accountReadDueAt(account)).toBe(0);
    expect(rememberAccountUsage("company", { ...usage, status: "ok" } as never)).toBe(true);
    // Credits left on a subscription of this kind mean a full account goes on with them.
    expect(lastKnownAccountUsage(account, new Date(clock))?.overage).toEqual({ enabled: true, available: true });
    forgetAccountUsage("company", "another");
    expect((accountReadDueAt(account) - clock) / MINUTE).toBe(15);
    forgetAccountUsage("company", "connection");
    expect(accountReadDueAt(account)).toBe(0);
    expect(reads).toBe(0);
  });
});
