import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { companies, companyMemberships, createDb, issues, principalPermissionGrants } from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { errorHandler } from "../middleware/index.js";
import { logger } from "../middleware/logger.js";
import { issueRoutes } from "../routes/issues.js";
import { ensureHumanRoleDefaultGrants } from "../services/principal-access-compatibility.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres issue list phase timing tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

describeEmbeddedPostgres("issue list route phase timing", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-issue-list-phase-timing-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  afterEach(async () => {
    vi.restoreAllMocks();
    await db.delete(issues);
    await db.delete(principalPermissionGrants);
    await db.delete(companyMemberships);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  function createApp(companyId: string) {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      (req as any).actor = {
        type: "board",
        userId: "cloud-user-1",
        companyIds: [companyId],
        memberships: [{ companyId, membershipRole: "owner", status: "active" }],
        source: "cloud_tenant",
        isInstanceAdmin: false,
        runId: "run-phase-timing",
      };
      next();
    });
    app.use("/api", issueRoutes(db, {} as any));
    app.use(errorHandler);
    return app;
  }

  async function seedCompany() {
    const companyId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `P${randomUUID().replace(/-/g, "").slice(0, 4).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(companyMemberships).values({
      companyId,
      principalType: "user",
      principalId: "cloud-user-1",
      status: "active",
      membershipRole: "owner",
      updatedAt: new Date(),
    });
    await ensureHumanRoleDefaultGrants(db, {
      companyId,
      principalId: "cloud-user-1",
      membershipRole: "owner",
      grantedByUserId: null,
    });
    await db.insert(issues).values([
      { companyId, title: "Watering can tilts on the vertical axis", status: "todo", priority: "medium" },
      { companyId, title: "Unrelated task", status: "todo", priority: "medium" },
    ]);
    return companyId;
  }

  function phaseLogCalls() {
    const info = vi.spyOn(logger, "info");
    const debug = vi.spyOn(logger, "debug");
    return () => [...info.mock.calls, ...debug.mock.calls]
      .map(([fields]) => fields as unknown)
      .filter((fields): fields is Record<string, unknown> =>
        typeof fields === "object" && fields !== null && (fields as Record<string, unknown>).event === "issue_list_phases");
  }

  it("reports the search phases in Server-Timing and logs them with the run id, without the search text", async () => {
    const companyId = await seedCompany();
    const calls = phaseLogCalls();
    const searchText = "watering";

    const res = await request(createApp(companyId))
      .get(`/api/companies/${companyId}/issues`)
      .query({ q: searchText, limit: "12" });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toHaveLength(1);
    const header = String(res.headers["server-timing"] ?? "");
    expect(header).toMatch(/^paperclip_issues;dur=/);
    for (const phase of ["access", "list", "query", "redact_edges", "execution_holds"]) {
      expect(header).toMatch(new RegExp(`issues_${phase};dur=\\d`));
    }

    const logged = calls();
    expect(logged).toHaveLength(1);
    expect(logged[0]).toMatchObject({
      event: "issue_list_phases",
      companyId,
      runId: "run-phase-timing",
      search: true,
      rows: 1,
      clientClosedAfterMs: null,
    });
    expect(logged[0]!.phases).toMatchObject({ access: expect.any(Number), query: expect.any(Number), execution_holds: expect.any(Number) });
    expect(JSON.stringify(logged[0])).not.toContain(searchText);
  });

  it("marks a list without a search", async () => {
    const companyId = await seedCompany();
    const calls = phaseLogCalls();

    const res = await request(createApp(companyId)).get(`/api/companies/${companyId}/issues`);

    expect(res.status).toBe(200);
    expect(String(res.headers["server-timing"] ?? "")).toMatch(/issues_query;dur=/);
    expect(calls()[0]).toMatchObject({ search: false, rows: 2 });
  });

  it("logs only its own phases for a list served from the cache", async () => {
    const companyId = await seedCompany();
    const calls = phaseLogCalls();
    const app = createApp(companyId);
    const read = () => request(app).get(`/api/companies/${companyId}/issues`).query({ view: "compact", limit: "20" });

    const built = await read();
    expect(built.status, JSON.stringify(built.body)).toBe(200);
    const cached = await read();
    expect(cached.status).toBe(200);
    expect(cached.body).toEqual(built.body);

    const logged = calls();
    expect(logged.map((line) => line.cacheStatus)).toEqual(["miss", "hit"]);
    expect(logged[0]!.phases).toMatchObject({ access: expect.any(Number), query: expect.any(Number) });
    // The body of the second list comes from the first read; that read's
    // phases are not work this request did.
    expect(logged[1]!.phases).toEqual({ access: expect.any(Number) });
  });
});
