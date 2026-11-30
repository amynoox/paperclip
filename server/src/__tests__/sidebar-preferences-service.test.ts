import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { createDb, userSidebarPreferences } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { sidebarPreferenceService } from "../services/sidebar-preferences.js";

const support = await getEmbeddedPostgresTestSupport();
const describeDatabase = support.supported ? describe : describe.skip;

const COMPANY_A = "11111111-1111-4111-8111-111111111111";
const COMPANY_B = "22222222-2222-4222-8222-222222222222";

describeDatabase("sidebar preference service: navigation lists on the account (STUDIO-0120)", () => {
  let db: ReturnType<typeof createDb>;
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("sidebar-preferences-service-");
    db = createDb(database.connectionString);
  });
  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await database?.cleanup();
  });

  it("reads null before any value, writes each list alone and keeps the company order", async () => {
    const svc = sidebarPreferenceService(db);
    expect(await svc.getCompanyOrder("user-a")).toEqual({
      orderedIds: [], updatedAt: null, pinnedNavigation: null, sectionRailOrder: null,
    });

    await svc.upsertCompanyOrder("user-a", [COMPANY_B, COMPANY_A]);
    await svc.upsertUserPreferences("user-a", { pinnedNavigation: ["/issues", "/issues", " agent-chat:c:a "] });
    let read = await svc.getCompanyOrder("user-a");
    expect(read.orderedIds).toEqual([COMPANY_B, COMPANY_A]);
    expect(read.pinnedNavigation).toEqual(["/issues", "agent-chat:c:a"]);
    expect(read.sectionRailOrder).toBeNull();

    await svc.upsertUserPreferences("user-a", { sectionRailOrder: ["more", "issues"] });
    await svc.upsertCompanyOrder("user-a", [COMPANY_A]);
    read = await svc.getCompanyOrder("user-a");
    expect(read).toMatchObject({
      orderedIds: [COMPANY_A],
      pinnedNavigation: ["/issues", "agent-chat:c:a"],
      sectionRailOrder: ["more", "issues"],
    });

    // A reset stores an empty order, which stays a value of the account (not "no value").
    await svc.upsertUserPreferences("user-a", { sectionRailOrder: [] });
    expect((await svc.getCompanyOrder("user-a")).sectionRailOrder).toEqual([]);
  });

  it("leaves other users' values untouched", async () => {
    const svc = sidebarPreferenceService(db);
    await svc.upsertUserPreferences("user-b", { orderedIds: [COMPANY_A], pinnedNavigation: ["/agents"], sectionRailOrder: ["agents"] });
    await svc.upsertUserPreferences("user-c", { pinnedNavigation: ["/costs"] });
    await svc.upsertUserPreferences("user-c", { sectionRailOrder: ["costs"] });

    expect(await svc.getCompanyOrder("user-b")).toMatchObject({
      orderedIds: [COMPANY_A], pinnedNavigation: ["/agents"], sectionRailOrder: ["agents"],
    });
    expect(await svc.getCompanyOrder("user-c")).toMatchObject({
      orderedIds: [], pinnedNavigation: ["/costs"], sectionRailOrder: ["costs"],
    });
  });

  it("stores the lists after the company ids, so a reader of the company order alone sees only ids", async () => {
    const svc = sidebarPreferenceService(db);
    await svc.upsertUserPreferences("user-d", { orderedIds: [COMPANY_A, COMPANY_B], pinnedNavigation: ["/issues"] });
    const [row] = await db.select().from(userSidebarPreferences).where(eq(userSidebarPreferences.userId, "user-d"));
    const stored = row.companyOrder as unknown[];
    expect(stored.slice(0, 2)).toEqual([COMPANY_A, COMPANY_B]);
    expect(stored.filter((entry) => typeof entry === "string")).toEqual([COMPANY_A, COMPANY_B]);
    expect(stored).toHaveLength(3);
  });
});
