import { describe, expect, it } from "vitest";
import { classifyContinuationFailure } from "./recovery/service.js";
import { findWorkspaceRestoreLockBusy, WORKSPACE_RESTORE_LOCK_BUSY_CODE } from "./workspace-restore-lock-busy.js";

// STUDIO-0190
describe("a busy workspace restore lock", () => {
  it("retries as transient infra in issue recovery", () => {
    const latestRun = { id: "run-1", agentId: "agent-1", status: "failed", error: null, errorCode: WORKSPACE_RESTORE_LOCK_BUSY_CODE,
      contextSnapshot: {}, livenessState: null } as unknown as Parameters<typeof classifyContinuationFailure>[0];
    const classification = classifyContinuationFailure(latestRun);
    expect(classification.kind).toBe("transient_infra");
    expect(classification.maxAttempts).toBeGreaterThan(0);
  });

  it("is not read from another workspace failure", () => {
    expect(findWorkspaceRestoreLockBusy(new Error("copy failed", { cause: Object.assign(new Error("disk full"), { code: "ENOSPC" }) }))).toBeNull();
  });
});
