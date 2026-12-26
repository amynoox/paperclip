import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agents, companies, createDb, heartbeatRuns, issues } from "@paperclipai/db";
import { createLongTaskContext } from "@paperclipai/adapter-utils/test-fixtures/long-task-context";
import { issueStartInputSize } from "../services/issue-start-input.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const support = await getEmbeddedPostgresTestSupport();
const suite = support.supported ? describe : describe.skip;
suite("size of the text a start of an issue sends", () => {
  let db: ReturnType<typeof createDb>;
  let temporaryDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  beforeAll(async () => {
    temporaryDb = await startEmbeddedPostgresTestDatabase("issue-start-input-");
    db = createDb(temporaryDb.connectionString);
  }, 60_000);
  afterAll(async () => { await temporaryDb?.cleanup(); });

  it("measures the newest run that recorded the history, in counts only", async () => {
    const companyId = randomUUID(), agentId = randomUUID(), issueId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Start fixture", issuePrefix: `X${companyId.slice(0, 6)}` });
    await db.insert(agents).values({ id: agentId, companyId, name: "Codie", role: "engineer", status: "idle", adapterType: "codex_local" });
    await db.insert(issues).values({ id: issueId, companyId, title: "Long", status: "in_progress", assigneeAgentId: agentId });
    const issue = { id: issueId, assigneeAgentId: agentId };
    expect(await issueStartInputSize(db, companyId, issue)).toBeNull();

    const measured = randomUUID();
    await db.insert(heartbeatRuns).values([
      { id: measured, companyId, agentId, scopeKind: "issue", issueId, status: "failed", createdAt: new Date("2026-01-01T00:00:00Z"),
        contextSnapshot: createLongTaskContext({ comments: 452, commentChars: 1_300, results: 129, resultChars: 1_650 }) },
      // A run cancelled before its context was built says nothing.
      { id: randomUUID(), companyId, agentId, scopeKind: "issue", issueId, status: "cancelled", createdAt: new Date("2026-01-02T00:00:00Z"), contextSnapshot: { issueId } },
    ]);
    const size = await issueStartInputSize(db, companyId, issue);
    expect(size).toMatchObject({ runId: measured, agentId, adapterType: "codex_local", engineLimitChars: 1_048_576, resumedSession: null });
    expect(size!.freshSession.counts.comments).toBe(452);
    expect(size!.freshSession.totalChars).toBeLessThan(size!.freshSessionUnshortenedChars);
    expect(JSON.stringify(size)).not.toContain("Progress");
  });
});
