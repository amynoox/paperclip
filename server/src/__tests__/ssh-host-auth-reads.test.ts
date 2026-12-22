import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * STUDIO-0178: an SSH environment saved before useHostAuth existed keeps the
 * agent's AI account; only an explicit true uses the remote user's own login.
 * Each read below was reviewed for that rule. A new read, or one more in a
 * reviewed file, fails here until someone checks that it treats a missing
 * value as "not true" (an upgrade must not silently drop the agent's account).
 */
const REVIEWED_READS: Record<string, number> = {
  // validateManagedAgentBinding probe skip, Test binding drop and promotion, Runner home of the Test.
  "server/src/routes/agents.ts": 5,
  // Schema only: a value that is not given is stored absent, on create too (STUDIO-0179).
  "server/src/services/environment-config.ts": 1,
  // The spec the adapters read: absent stays absent (STUDIO-0179), any other value is an explicit true or false.
  "server/src/services/environment-execution-target.ts": 3,
  // Run admission, before account routing and the usage-limit wait.
  "server/src/services/heartbeat/environment-selection.ts": 1,
  // Run preparation: account drop and the refusal of an explicit false without an account.
  "server/src/services/heartbeat/execution-configuration.ts": 2,
  // Session fingerprint category.
  "server/src/services/heartbeat/session-fingerprint-inputs.ts": 1,
  // Payload, the read of a saved environment (absent stays absent, STUDIO-0179), and the form state.
  "ui/src/pages/CompanyEnvironments.tsx": 5,
};

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

function sourceFiles(directory: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "__tests__") continue;
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...sourceFiles(full));
    else if (/\.tsx?$/.test(entry.name) && !/\.(test|spec)[.-]/.test(entry.name)) files.push(full);
  }
  return files;
}

describe("useHostAuth reads", () => {
  it("lists every reviewed read of useHostAuth in the server and the UI", () => {
    const found: Record<string, number> = {};
    for (const root of ["server/src", "ui/src"]) {
      for (const file of sourceFiles(path.join(repoRoot, root))) {
        const count = readFileSync(file, "utf8").match(/\buseHostAuth\b/g)?.length ?? 0;
        if (count > 0) found[path.relative(repoRoot, file).split(path.sep).join("/")] = count;
      }
    }
    expect(found).toEqual(REVIEWED_READS);
  });
});
