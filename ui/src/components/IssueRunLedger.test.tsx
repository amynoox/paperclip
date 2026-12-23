// @vitest-environment jsdom

import { act } from "react";
import type { ComponentProps, ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RunForIssue } from "../api/activity";
import { IssueRunLedgerContent } from "./IssueRunLedger";

vi.mock("./RunnerInspector", () => ({
  RunnerInspector: ({ run }: { run: { resultJson?: unknown } }) => <div data-inspected>{JSON.stringify(run.resultJson)}</div>,
}));

vi.mock("@/lib/router", () => ({
  Link: ({ children, to, ...props }: { children: ReactNode; to: string } & ComponentProps<"a">) => (
    <a href={to} {...props}>{children}</a>
  ),
}));

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-04-18T20:00:00.000Z"));
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
});

function render(ui: ReactNode) {
  act(() => {
    root.render(ui);
  });
}

function createRun(overrides: Partial<RunForIssue> = {}): RunForIssue {
  return {
    runId: "run-00000000",
    status: "succeeded",
    agentId: "agent-1",
    adapterType: "codex_local",
    startedAt: "2026-04-18T19:58:00.000Z",
    finishedAt: "2026-04-18T19:59:00.000Z",
    createdAt: "2026-04-18T19:58:00.000Z",
    invocationSource: "assignment",
    usageJson: null,
    resultJson: null,
    livenessState: "advanced",
    livenessReason: "Run produced concrete action evidence: 2 activity event(s)",
    continuationAttempt: 0,
    lastUsefulActionAt: "2026-04-18T19:59:00.000Z",
    nextAction: null,
    ...overrides,
  };
}

function renderLedger(props: Partial<ComponentProps<typeof IssueRunLedgerContent>> = {}) {
  render(
    <IssueRunLedgerContent
      runs={props.runs ?? []}
      liveRuns={props.liveRuns}
      activeRun={props.activeRun}
      issueStatus={props.issueStatus ?? "in_progress"}
      childIssues={props.childIssues ?? []}
      agentMap={props.agentMap ?? new Map([["agent-1", { name: "CodexCoder" }]])}
      activityEvents={props.activityEvents}
      renderActivityEvent={props.renderActivityEvent}
      resolveUserLabel={props.resolveUserLabel}
    />,
  );
}

// STUDIO-0186: the inspector follows the list, so what a closed run said does not stay in an inspector already open.
describe("IssueRunLedger open inspector", () => {
  it("shows the run as the list has it now", () => {
    window.history.replaceState(null, "", "/?inspectRun=run-00000000");
    renderLedger({ runs: [createRun({ resultJson: { summary: "private result" } })] });
    expect(document.querySelector("[data-inspected]")?.textContent).toContain("private result");
    renderLedger({ runs: [createRun({ resultJson: null })] });
    expect(document.querySelector("[data-inspected]")?.textContent).toBe("null");
    window.history.replaceState(null, "", "/");
  });
});

// STUDIO-0164: a wake the dependency gate refused before any start is a wait for the blocking tasks.
describe("IssueRunLedger blocker wait", () => {
  it("shows a wake refused for open blockers as a wait, not as a cancelled run", () => {
    const refused = {
      status: "cancelled", errorCode: "issue_dependencies_blocked", livenessState: null, livenessReason: null,
      continuationAttempt: undefined, lastUsefulActionAt: null, nextAction: null, resultJson: null,
    };
    renderLedger({ runs: [createRun({ ...refused, startedAt: null })] });
    expect(container.textContent).toContain("Last useful action Waiting for blocking tasks");
    expect(container.textContent).toContain("Stop Waiting for blocking tasks");
    expect(container.textContent).not.toContain("cancelled");
    expect(container.textContent).not.toContain("Unavailable");

    renderLedger({ runs: [createRun(refused)] });
    expect(container.textContent).toContain("cancelled");
  });
});
