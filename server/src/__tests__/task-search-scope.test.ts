import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { companies, createDb, documents, issueComments, issueDocuments, issues, projects, getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "@paperclipai/db";
import { issueService } from "../services/issues.js";

const support = await getEmbeddedPostgresTestSupport();

// A filtered list search (project, status, assignee...) must return exactly what the company-wide search returns
// once the same filters are applied, while its comment, document and fuzzy-title scans stay inside the filters.
describe.skipIf(!support.supported)("task search bounded by the list filters (real PostgreSQL)", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  const companyId = randomUUID();
  const projectA = randomUUID();
  const projectB = randomUUID();
  const ids = new Map<string, string>();
  const keyOf = (id: string) => [...ids.entries()].find(([, value]) => value === id)?.[0] ?? id;

  async function addIssue(key: string, projectId: string | null, title: string, extra: { comment?: string; document?: string; status?: string } = {}) {
    const id = randomUUID();
    ids.set(key, id);
    await db.insert(issues).values({ id, companyId, projectId, title, identifier: `SCOPE-${ids.size}`, status: extra.status ?? "todo" });
    if (extra.comment) await db.insert(issueComments).values({ companyId, issueId: id, body: extra.comment });
    if (extra.document) {
      const documentId = randomUUID();
      await db.insert(documents).values({ id: documentId, companyId, title: "Plan", latestBody: extra.document, format: "markdown" });
      await db.insert(issueDocuments).values({ companyId, issueId: id, documentId, key: "plan" });
    }
  }

  async function keys(filters: Parameters<ReturnType<typeof issueService>["list"]>[1]) {
    return (await issueService(db).list(companyId, { limit: 50, ...filters })).map((row) => keyOf(row.id));
  }

  // The company-wide search, with the list filter applied afterwards: what a bounded search must return.
  async function unboundedKeys(q: string, projectId: string) {
    const rows = await issueService(db).list(companyId, { q, limit: 500 });
    return rows.filter((row) => row.projectId === projectId).map((row) => keyOf(row.id));
  }

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-search-scope-");
    db = createDb(tempDb.connectionString);
    await db.insert(companies).values({ id: companyId, name: "Search scope", issuePrefix: "SCOPE" });
    await db.insert(projects).values([{ id: projectA, companyId, name: "Bugs" }, { id: projectB, companyId, name: "Contenu" }]);
    await addIssue("a-title", projectA, "Arrosoir bleu introuvable");
    await addIssue("a-comment", projectA, "Menu principal", { comment: "Le joueur dit que l'arrosoir fuit au lancement." });
    await addIssue("a-document", projectA, "Fenêtre des options", { document: "Étapes : connexion, lancement, puis écran noir." });
    await addIssue("a-done", projectA, "Arrosoir doré", { status: "done" });
    await addIssue("a-other", projectA, "Réparer le vélo du facteur");
    await addIssue("b-title", projectB, "Arrosoirs neufs pour la ferme");
    await addIssue("b-comment", projectB, "Boutique", { comment: "Ajouter un arrosoir à la boutique." });
    await addIssue("b-document", projectB, "Lanceur", { document: "connexion lancement sans réseau" });
    await addIssue("none", null, "Arrosoir sans projet");
  }, 120_000);

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  it("finds title, comment and document matches inside the project only", async () => {
    const found = await keys({ q: "arrosoir", projectId: projectA });
    expect(new Set(found)).toEqual(new Set(["a-title", "a-comment", "a-done"]));
    expect(found).toEqual(await unboundedKeys("arrosoir", projectA));
    expect(await keys({ q: "connexion lancement", projectId: projectA })).toEqual(["a-document"]);
    expect(await keys({ q: "connexion lancement", projectId: projectB })).toEqual(["b-document"]);
  });

  it("keeps the fuzzy title fallback inside the project when another project has the literal match", async () => {
    // "arrosoirs" is literal only in project B; in project A it is a one-letter typo of "Arrosoir".
    const found = await keys({ q: "arrosoirs", projectId: projectA });
    expect(found).toEqual(expect.arrayContaining(["a-title", "a-done"]));
    expect(found).not.toContain("b-title");
    // Not compared with the company-wide search: there the literal match in project B switches the fallback off,
    // while the filtered list already fell back inside the project before this change (same result on the base).
  });

  it("applies the status and assignee filters to the bounded search", async () => {
    expect(await keys({ q: "arrosoir", projectId: projectA, status: "done" })).toEqual(["a-done"]);
    expect(new Set(await keys({ q: "arrosoir", status: "todo" }))).toEqual(new Set(["a-title", "a-comment", "b-title", "b-comment", "none"]));
    expect(await keys({ q: "arrosoir", projectId: projectA, assigneeAgentId: "null" })).toHaveLength(3);
  });

  it("leaves the company-wide search unchanged", async () => {
    expect(new Set(await keys({ q: "arrosoir" }))).toEqual(new Set(["a-title", "a-comment", "a-done", "b-title", "b-comment", "none"]));
    expect(await keys({ q: "quasarxylophone", projectId: projectA })).toEqual([]);
  });

  it.runIf(process.env.SEARCH_SCOPE_SCALE === "1")("measures a project search over 20k tasks / 60k comments", async () => {
    const scaleProjects = Array.from({ length: 20 }, () => randomUUID());
    await db.insert(projects).values(scaleProjects.map((id, index) => ({ id, companyId, name: `Projet ${index}` })));
    await db.execute(sql`
      INSERT INTO issues (company_id, project_id, title, description, identifier)
      SELECT ${companyId}, (${sql.raw(`ARRAY[${scaleProjects.map((id) => `'${id}'::uuid`).join(",")}]`)})[1 + n % 20],
        'Point de suivi du build numéro ' || n,
        repeat('Relire la sortie du build et mettre à jour la liste de contrôle. ', 5), 'LOAD-' || n
      FROM generate_series(1, 20000) n
    `);
    await db.execute(sql`
      INSERT INTO issue_comments (company_id, issue_id, body)
      SELECT ${companyId}, id, repeat('Rapport de progression : sortie vérifiée, constats notés dans le ticket. ', 5)
      FROM issues CROSS JOIN generate_series(1, 3) n
      WHERE company_id = ${companyId} AND identifier LIKE 'LOAD-%'
    `);
    await db.execute(sql`ANALYZE issues`);
    await db.execute(sql`ANALYZE issue_comments`);
    const projectId = scaleProjects[3]!;
    const latency: Array<{ q: string; scope: string; firstMs: number; medianMs: number }> = [];
    for (const q of ["vélo", "arrosoir", "connexion lancement", "rapport progression", "sortie"]) {
      for (const scope of ["project", "company"] as const) {
        const durations: number[] = [];
        for (let i = 0; i < 9; i++) {
          const start = performance.now();
          await issueService(db).list(companyId, { q, limit: 12, ...(scope === "project" ? { projectId } : {}) });
          durations.push(performance.now() - start);
        }
        latency.push({ q, scope, firstMs: Math.round(durations[0]!), medianMs: Math.round([...durations.slice(1)].sort((a, b) => a - b)[4]!) });
      }
    }
    console.log("SEARCH SCOPE LATENCY", JSON.stringify(latency));
  }, 600_000);
});
