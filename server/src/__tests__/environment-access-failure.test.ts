import { describe, expect, it } from "vitest";
import {
  classifyEnvironmentCheckError,
  classifyEnvironmentCheckResult,
  environmentAccessFailureText,
  nameEnvironmentAccessFailure,
  publishableEnvironmentName,
  readEnvironmentAccessFailure,
  recordEnvironmentAccessFailure,
} from "../lib/environment-access-failure.js";

const result = (patch: Partial<Parameters<typeof classifyEnvironmentCheckResult>[1]>) =>
  ({ exitCode: 255 as number | null, timedOut: false, stdout: "", stderr: "", ...patch });

describe("environment access failures (STUDIO-0193)", () => {
  it.each([
    ["key_refused", { stderr: "worker@203.0.113.9: Permission denied (publickey)." }],
    ["key_unusable", { stderr: "Load key \"/tmp/key\": invalid format\r\nworker@203.0.113.9: Permission denied (publickey)." }],
    ["key_unusable", { stderr: "Load key \"/tmp/key\": error in libcrypto\nworker@203.0.113.9: Permission denied (publickey)." }],
    ["host_key_refused", { stderr: "Host key verification failed." }],
    ["name_unknown", { stderr: "ssh: Could not resolve hostname worker.example: Name or service not known" }],
    ["connection_refused", { stderr: "ssh: connect to host 203.0.113.9 port 22: Connection refused" }],
    ["timed_out", { exitCode: null, timedOut: true }],
    ["project_file_unreadable", { exitCode: 43 }],
    ["login_refused", { exitCode: 1, stdout: "This account is currently not available." }],
    ["directory_unavailable", { exitCode: 1, stderr: "sh: 1: cd: can't cd to /srv/work" }],
    ["ssh_failed", { stderr: "something new" }],
    ["check_failed", { exitCode: 127, stderr: "node: not found" }],
  ] as const)("reads %s from the end of an ssh check", (cause, patch) => {
    expect(classifyEnvironmentCheckResult("ssh", result(patch))).toBe(cause);
  });

  it("does not read ssh causes from a sandbox", () => {
    expect(classifyEnvironmentCheckResult("sandbox", result({ stderr: "Permission denied (publickey)." }))).toBe("check_failed");
  });

  it("tells a missing ssh client from a failed start", () => {
    expect(classifyEnvironmentCheckError(new Error('Command not found in PATH: "ssh"'))).toBe("ssh_client_missing");
    expect(classifyEnvironmentCheckError(new Error("spawn failed"))).toBe("ssh_failed");
  });

  it.each(["203.0.113.9", "worker.example.com", "worker@host", "203-0-113-9", "2001:db8::1", "/srv/work",
    "0123456789abcdef0123", "", "x".repeat(81), "two\nlines"])("does not publish %j as an environment name", name => {
    expect(publishableEnvironmentName(name)).toBeNull();
  });

  it.each(["Worker 01", "* Worker 01", "Atelier été", "GPU-Linux (EU)"])("publishes %j", name => {
    expect(publishableEnvironmentName(name)).toBe(name);
  });

  it("keeps the first cause and the first name, and leaves the error itself unchanged", () => {
    const error = new Error("private detail");
    recordEnvironmentAccessFailure(error, "key_refused");
    recordEnvironmentAccessFailure(error, "ssh_failed");
    nameEnvironmentAccessFailure(error, "Worker 01");
    nameEnvironmentAccessFailure(error, "Worker 02");
    expect(readEnvironmentAccessFailure(error)).toEqual({ cause: "key_refused", environmentName: "Worker 01" });
    expect(Object.keys(error)).toEqual([]);
    const text = environmentAccessFailureText(readEnvironmentAccessFailure(error)!);
    expect(text).toContain('the environment "Worker 01"');
    expect(text).toContain("retry automatically");
    expect(text).not.toContain("private detail");
  });

  it.each([
    ["Worker 01", "worker", null],
    ["gpu-01 studio", "runner", null],
    ["Atelier", "runner", "Atelier"],
    ["Runners", "runner", "Runners"],
  ])("does not repeat the host or the account of the machine: %j", (name, username, published) => {
    const error = recordEnvironmentAccessFailure(new Error("x"), "timed_out");
    nameEnvironmentAccessFailure(error, name, { kind: "remote", transport: "ssh", remoteCwd: "/work",
      spec: { host: "gpu-01", username } } as never);
    expect(readEnvironmentAccessFailure(error)).toEqual({ cause: "timed_out", environmentName: published });
  });

  it("does not blame the agent's own setting when the machine's name is withheld", () => {
    const error = recordEnvironmentAccessFailure(new Error("x"), "unreachable");
    nameEnvironmentAccessFailure(error, "gpu-01 studio", { kind: "remote", transport: "ssh", remoteCwd: "/work",
      spec: { host: "gpu-01", username: "runner" } } as never);
    expect(environmentAccessFailureText(readEnvironmentAccessFailure(error)!))
      .toMatch(/^The machine of the environment where this agent works could not be reached\./);
  });

  it("names the environment of an unavailable target, and nothing else", () => {
    const unavailable = Object.assign(new Error("x"), { code: "test_environment_unavailable" });
    nameEnvironmentAccessFailure(unavailable, "Worker 01");
    expect(environmentAccessFailureText(readEnvironmentAccessFailure(unavailable)!)).toMatch(/^The test environment is unavailable\. .*"Worker 01"/);
    const other = Object.assign(new Error("x"), { code: "harness_auth_failed" });
    nameEnvironmentAccessFailure(other, "Worker 01");
    expect(readEnvironmentAccessFailure(other)).toBeNull();
  });
});
