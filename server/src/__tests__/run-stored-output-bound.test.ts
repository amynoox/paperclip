import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { agents, companies, createDb, heartbeatRuns, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { drainHeartbeatRunsToQuiescence } from "./helpers/drain-heartbeat-runs.js";
import { heartbeatService } from "../services/heartbeat.js";
import {
  HEARTBEAT_RUN_STORED_OUTPUT_HEAD_CHARS,
  HEARTBEAT_RUN_STORED_OUTPUT_TAIL_CHARS,
} from "../services/heartbeat-run-summary.js";

// STUDIO-0153: a real child's large stdout is kept in result_json as a bounded head and tail.
const support = await getEmbeddedPostgresTestSupport();
describe.skipIf(!support.supported)("stored adapter output bound, real process", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let root: string;
  let heartbeat: ReturnType<typeof heartbeatService>;
  beforeAll(async () => {
    root = await mkdtemp(path.join(tmpdir(), "paperclip-stored-output-bound-"));
    vi.stubEnv("PAPERCLIP_HOME", path.join(root, "home"));
    database = await startEmbeddedPostgresTestDatabase("stored-output-bound");
    db = createDb(database.connectionString);
    heartbeat = heartbeatService(db);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);
  afterAll(async () => {
    if (db && heartbeat) await drainHeartbeatRunsToQuiescence(db, heartbeat);
    await db?.$client.end({ timeout: 5 });
    await database?.cleanup();
    vi.unstubAllEnvs();
    if (root) await rm(root, { recursive: true, force: true });
  }, 60_000);

  async function runChild(lineCount: number, middleLine?: string) {
    const companyId = randomUUID(), agentId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Stored output bound", issuePrefix: `B${companyId.slice(0, 7)}` });
    const middle = middleLine ? ` if (i === ${Math.floor(lineCount / 2)}) console.log(${JSON.stringify(middleLine)});` : "";
    const childScript = `console.log("FIRST LINE"); for (let i = 0; i < ${lineCount}; i++) {${middle} console.log("middle line " + i + " " + "x".repeat(60)); } console.log("LAST LINE");`;
    await db.insert(agents).values({ id: agentId, companyId, name: "Loud worker", adapterType: "process", status: "idle",
      adapterConfig: { command: process.execPath, args: ["-e", childScript], cwd: root, timeoutSec: 20 } });
    const run = await heartbeat.wakeup(agentId, { source: "on_demand", triggerDetail: "manual",
      requestedByActorType: "user", requestedByActorId: "responsible-user" });
    expect(run).not.toBeNull();
    await vi.waitFor(async () => {
      const [row] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, run!.id));
      expect(row?.status).toBe("succeeded");
    }, { timeout: 25_000 });
    await drainHeartbeatRunsToQuiescence(db, heartbeat);
    const [row] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, run!.id));
    return { row: row!, fetched: await heartbeat.getRun(run!.id) };
  }

  it("keeps the first and last lines, marks the cut and records the original length", async () => {
    const { row, fetched } = await runChild(4_000);
    const stored = row.resultJson as Record<string, unknown>;
    const stdout = stored.stdout as string;
    expect(stdout.length).toBeLessThanOrEqual(HEARTBEAT_RUN_STORED_OUTPUT_HEAD_CHARS + HEARTBEAT_RUN_STORED_OUTPUT_TAIL_CHARS + 100);
    expect(stdout.startsWith("FIRST LINE\n")).toBe(true);
    expect(stdout.trimEnd().endsWith("LAST LINE")).toBe(true);
    expect(stdout).toMatch(/\n…\[\d+ characters omitted; full output in the run log\]\nmiddle line \d+ x+\n/);
    expect(stored.stdoutTruncated).toBe(true);
    expect(stored.stdoutOriginalChars).toBeGreaterThan(4_000 * 70);
    expect(fetched?.resultJson).toMatchObject({ stdoutTruncated: true, stdoutOriginalChars: stored.stdoutOriginalChars });
    expect((fetched?.resultJson as Record<string, unknown>).stdout).toBe(stdout);
  });

  it("classifies liveness at completion on the whole output, not on the stored bound", async () => {
    // The only blocker and next-action lines sit in the middle that the stored result omits. A real process run
    // always records action evidence, so only a declared blocker (checked before that evidence) shows which text
    // the classifier read: the whole output says "blocked", the stored bound alone would say "advanced".
    const { row } = await runChild(4_000,
      "Cannot proceed without the build server credential.\nNext action: ask for the build server credential");
    const stored = row.resultJson as Record<string, unknown>;
    expect(stored.stdoutTruncated).toBe(true);
    expect(stored.stdout).not.toContain("build server credential");
    expect(row.livenessState).toBe("blocked");
    expect(row.nextAction).toBe("ask for the build server credential");
  });

  it("leaves a small output whole and unmarked", async () => {
    const { row } = await runChild(3);
    const stored = row.resultJson as Record<string, unknown>;
    expect(stored.stdout).toMatch(/^FIRST LINE\n(middle line \d x{60}\n){3}LAST LINE\n?$/);
    expect(stored).not.toHaveProperty("stdoutTruncated");
    expect(stored).not.toHaveProperty("stdoutOriginalChars");
  });
});
