import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agents, applyPendingMigrations, companies, createDb, heartbeatRuns, issues,
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS } from "@paperclipai/db";
import { taskInterruptionPresentations } from "../services/task-interruption-presentation.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";
import { captureInterruptionQuery } from "./helpers/task-interruption-fixture.js";

const externalDatabaseUrl = resolveExternalTestDatabaseUrl("PAPERCLIP_TASK_INTERRUPTION_TEST_DATABASE_URL");
const support = externalDatabaseUrl ? { supported: true } : await getEmbeddedPostgresTestSupport();

// STUDIO-0109. A run's result_json can carry its whole output. A list of finished tasks does not show anything of it, so
// it must not read it, not even to look at its type.
describe.skipIf(!support.supported)("task list: the results of finished runs are not read", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  beforeAll(async () => {
    if (externalDatabaseUrl) await applyPendingMigrations(externalDatabaseUrl);
    database = externalDatabaseUrl ? { connectionString: externalDatabaseUrl, cleanup: async () => {} }
      : await startEmbeddedPostgresTestDatabase("interruption-finished-");
    db = createDb(database.connectionString);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);
  afterAll(async () => { await db?.$client.end(); await database?.cleanup(); });

  it("lists a hundred finished tasks without reading their large results, and still shows why an open task stopped", async () => {
    const companyId = randomUUID(), agentId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Finished tasks", issuePrefix: `F${companyId.slice(0, 7)}` });
    await db.insert(agents).values({ id: agentId, companyId, name: "Worker", adapterType: "process" });
    const tasks = await db.insert(issues).values(Array.from({ length: 100 }, (_, n) => ({
      companyId, title: `Finished ${n}`, status: "done", assigneeAgentId: agentId }))).returning();
    // About 100 kB per run that does not compress, thirteen pages out of line. liveness_state stays null.
    await db.$client.unsafe(`insert into heartbeat_runs (company_id, agent_id, status, started_at, finished_at, created_at, context_snapshot, result_json)
      select $1::uuid, $2::uuid, 'succeeded', now(), now(), now() - k * interval '1 minute', jsonb_build_object('issueId', task.id::text),
        jsonb_build_object('stdout', (select string_agg(md5(random()::text || i::text || task.id::text || k::text), '') from generate_series(1, 3200) i))
      from unnest($3::uuid[]) task(id) cross join generate_series(1, 2) k`, [companyId, agentId, tasks.map(task => task.id)]);
    await db.$client.unsafe("vacuum analyze heartbeat_runs");

    const query = await captureInterruptionQuery(db, taskInterruptionPresentations, companyId, tasks);
    const read = async (sql: string, params: unknown[]) => {
      const [row] = await db.$client.unsafe(`explain (analyze, buffers, format json) ${sql}`, params as never[]);
      const plan = (row!["QUERY PLAN"] as [{ Plan: { "Shared Hit Blocks": number; "Shared Read Blocks": number } }])[0].Plan;
      return plan["Shared Hit Blocks"] + plan["Shared Read Blocks"];
    };
    const list = await read(query.sql, query.params);
    const whole = await read("select sum(length(result_json::text)) from heartbeat_runs where company_id = $1::uuid", [companyId]);
    expect(whole).toBeGreaterThan(2_000);
    // One latest run per task would be half of all the results: 1,300 pages and more.
    expect(list).toBeLessThan(1_300);

    const [open] = await db.insert(issues).values({ companyId, title: "Open task", status: "in_progress", assigneeAgentId: agentId }).returning();
    const [failed] = await db.insert(heartbeatRuns).values({ companyId, agentId, issueId: open!.id, scopeKind: "issue", status: "failed",
      errorCode: "adapter_failed", finishedAt: new Date(), resultJson: { stdout: "x".repeat(600_000), stopReason: "provider_failure",
        providerFailure: { schema: "paperclip.provider-failure.v1", provider: "anthropic", phase: "startup", category: "overloaded",
          message: "Provider is overloaded.", httpStatus: 529, retryability: "transient" } } }).returning();
    const presentations = await taskInterruptionPresentations(db, companyId, [...tasks, open!]);
    expect(presentations.get(open!.id)).toMatchObject({ observedRunId: failed!.id,
      providerFailure: { httpStatus: 529, message: "Provider is overloaded." } });
    expect([...presentations.values()].filter(value => value?.providerFailure)).toHaveLength(1);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);
});
