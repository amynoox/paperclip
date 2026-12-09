import { describe, expect, it } from "vitest";
import {
  boundHeartbeatRunStoredOutput,
  HEARTBEAT_RUN_STORED_OUTPUT_HEAD_CHARS,
  HEARTBEAT_RUN_STORED_OUTPUT_TAIL_CHARS,
  mergeHeartbeatRunResultJson,
} from "../services/heartbeat-run-summary.ts";
import { classifyRunLiveness, type RunLivenessClassificationInput } from "../services/run-liveness.ts";

// STUDIO-0153: the stored result keeps a bounded head and tail of the engine output. The liveness
// classification ("next action") must read the same on the stored result as on the whole output, for
// every engine whose result carries its raw output.

type EngineOutput = {
  /** One agent message as the engine prints it on stdout. */
  message: (text: string) => string;
  /** One tool step with its output, as the engine prints it on stdout. */
  tool: (command: string, output: string) => string;
  /** The adapter's result_json for that stdout (before the run summary is merged in). */
  resultJson: (stdout: string, stderr: string) => Record<string, unknown>;
};

const json = (value: unknown) => JSON.stringify(value);

const ENGINES: Record<string, EngineOutput> = {
  codex_local: {
    message: (text) => json({ type: "item.completed", item: { id: "item_1", type: "agent_message", text } }),
    tool: (command, output) => json({ type: "item.completed", item: { id: "item_2", type: "command_execution", command, aggregated_output: output, exit_code: 0 } }),
    resultJson: (stdout, stderr) => ({ stdout, stderr }),
  },
  // The success path stores the parsed result event (no raw output); timeouts and failures store the raw stream.
  claude_local: {
    message: (text) => json({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text }] } }),
    tool: (command, output) => json({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: `${command}\n${output}` }] } }),
    resultJson: (stdout, stderr) => ({ stdout, stderr, errorFamily: "transient_upstream" }),
  },
  // Without a final result event the adapter stores the raw stream.
  gemini_local: {
    message: (text) => json({ type: "message", role: "assistant", content: text }),
    tool: (command, output) => json({ type: "tool_result", tool_id: "run_shell_command", output: `${command}\n${output}` }),
    resultJson: (stdout, stderr) => ({ stdout, stderr }),
  },
  opencode_local: {
    message: (text) => json({ type: "text", part: { type: "text", text } }),
    tool: (command, output) => json({ type: "tool_use", part: { tool: "bash", state: { input: { command }, output } } }),
    resultJson: (stdout, stderr) => ({ adapterExecutionTimeout: null, stdout, stderr }),
  },
  cursor_local: {
    message: (text) => json({ type: "assistant", message: { content: [{ type: "text", text }] } }),
    tool: (command, output) => json({ type: "tool_call", subtype: "completed", tool_call: { shellToolCall: { args: { command }, result: { success: { stdout: output } } } } }),
    resultJson: (stdout, stderr) => ({ stdout, stderr }),
  },
  pi_local: {
    message: (text) => json({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text }] } }),
    tool: (command, output) => json({ type: "tool_execution_end", toolName: "bash", args: { command }, result: output }),
    resultJson: (stdout, stderr) => ({ stdout, stderr }),
  },
  grok_local: {
    message: (text) => json({ type: "assistant", text }),
    tool: (command, output) => json({ type: "tool", name: "shell", command, output }),
    resultJson: (stdout, stderr) => ({ stdout, stderr }),
  },
  kimi_local: {
    message: (text) => json({ role: "assistant", content: text }),
    tool: (command, output) => json({ role: "tool", content: `${command}\n${output}` }),
    resultJson: (stdout, stderr) => ({ stdout, stderr }),
  },
  // Plain text engines (process, hermes): lines as written.
  process: {
    message: (text) => text,
    tool: (command, output) => `$ ${command}\n${output}`,
    resultJson: (stdout, stderr) => ({ stdout, stderr }),
  },
};

const ISSUE = { status: "in_progress", title: "Fix the failing build", description: "The nightly build fails on the shop screen." };

function toolOutput(seed: number, lines: number) {
  return Array.from({ length: lines }, (_, i) => `src/Shop/ShopScreen.cs:${seed + i}: warning CS0168 the variable is declared but never used`).join("\n");
}

/** A long run: an opening plan, many tool steps (some with planning words inside), and a closing message. */
function longStdout(engine: EngineOutput, closing: string) {
  const lines: string[] = [
    engine.message("I'll inspect the build log first, then fix the shop screen."),
    engine.tool("git status --short", " M Assets/Scripts/Shop/ShopScreen.cs"),
  ];
  for (let step = 0; step < 120; step++) {
    lines.push(engine.tool(`dotnet build Ranchers.sln -p:step=${step}`, toolOutput(step * 10, 12)));
    if (step % 15 === 7) lines.push(engine.message(`Next, I will check the shop prefab references (step ${step}).`));
    if (step === 60) lines.push(engine.message("Waiting on the build server is not needed; I can proceed locally."));
  }
  lines.push(engine.message(closing));
  return `${lines.join("\n")}\n`;
}

type Scenario = {
  name: string;
  runStatus: string;
  closing: string;
  summary: string | null;
  errorCode?: string | null;
  issueStatus?: string;
  evidence?: RunLivenessClassificationInput["evidence"];
  stderr?: string;
};

const SCENARIOS: Scenario[] = [
  { name: "finished with a summary and progress evidence", runStatus: "succeeded", closing: "Done: the shop screen builds again and the PR is open.",
    summary: "Done: the shop screen builds again and the PR is open.", evidence: { issueCommentsCreated: 1, toolOrActionEventsCreated: 40, latestEvidenceAt: new Date("2026-12-09T08:00:00Z") } },
  { name: "finished with a summary only", runStatus: "succeeded", closing: "The fix is in ShopScreen.cs; the build passes.",
    summary: "The fix is in ShopScreen.cs; the build passes." },
  { name: "finished with a planning summary", runStatus: "succeeded", closing: "Next steps: run pnpm test and open the PR.",
    summary: "Next steps: run pnpm test and open the PR." },
  { name: "finished with a declared blocker", runStatus: "succeeded", closing: "Blocked: I need the Steam API key to continue.",
    summary: "Blocked: I need the Steam API key to continue." },
  { name: "finished without a summary", runStatus: "succeeded", closing: "Let me check the remaining warnings next.", summary: null },
  { name: "finished on a done issue", runStatus: "succeeded", closing: "Closing.", summary: "Closing.", issueStatus: "done" },
  { name: "failed", runStatus: "failed", closing: "The build still fails.", summary: null, errorCode: "adapter_failed", stderr: toolOutput(1, 4000) },
  { name: "timed out", runStatus: "timed_out", closing: "Still building.", summary: null, errorCode: "timeout" },
  { name: "interrupted", runStatus: "interrupted", closing: "Stopping.", summary: null, errorCode: "server_shutdown_interrupted" },
];

function inputFor(resultJson: Record<string, unknown> | null, scenario: Scenario): RunLivenessClassificationInput {
  return {
    runStatus: scenario.runStatus,
    issue: { ...ISSUE, status: scenario.issueStatus ?? ISSUE.status },
    resultJson,
    stdoutExcerpt: null,
    stderrExcerpt: null,
    error: scenario.errorCode ? `Run ${scenario.runStatus}` : null,
    errorCode: scenario.errorCode ?? null,
    continuationAttempt: 0,
    evidence: scenario.evidence ?? null,
  };
}

describe("run liveness reads the same on the bounded stored output", () => {
  for (const [engineName, engine] of Object.entries(ENGINES)) {
    it.each(SCENARIOS)(`${engineName}: $name`, (scenario) => {
      const stdout = longStdout(engine, scenario.closing);
      expect(stdout.length).toBeGreaterThan(HEARTBEAT_RUN_STORED_OUTPUT_HEAD_CHARS + HEARTBEAT_RUN_STORED_OUTPUT_TAIL_CHARS);
      const whole = mergeHeartbeatRunResultJson(engine.resultJson(stdout, scenario.stderr ?? ""), scenario.summary);
      const stored = boundHeartbeatRunStoredOutput(whole);

      // The bound really applied: the comparison is not between two identical objects.
      expect(stored).not.toBe(whole);
      expect(stored?.stdoutTruncated).toBe(true);
      expect((stored?.stdout as string).length).toBeLessThan(stdout.length);

      expect(classifyRunLiveness(inputFor(stored, scenario))).toEqual(classifyRunLiveness(inputFor(whole, scenario)));
    });
  }
});
