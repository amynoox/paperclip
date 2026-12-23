import type { AdapterExecutionTarget } from "@paperclipai/adapter-utils/execution-target";
import { sshConnectFailureCode } from "@paperclipai/adapter-utils/ssh";

// STUDIO-0193: what an unfinished environment check means, for the operator.
// The output of the check (host names, addresses, key paths) never leaves the
// place that classified it: only one of these causes and a checked environment
// name do.
const texts = {
  key_unusable: "The SSH key saved for {environment} could not be used. Save a valid private key without a passphrase for that environment",
  key_refused: "The machine of {environment} did not accept the SSH login of the server. Check that the key saved for that environment is installed on that machine",
  login_refused: "The account that {environment} uses on its machine does not allow a login. Allow a login shell for that account",
  host_key_refused: "The host key of the machine of {environment} was not accepted. Check the known host key of that environment",
  name_unknown: "The machine name of {environment} could not be resolved. Check the host of that environment",
  connection_refused: "The machine of {environment} refused the connection. Check that its SSH service is running",
  connection_lost: "The connection to the machine of {environment} was cut. Check that machine and its network",
  unreachable: "The machine of {environment} could not be reached. Check that it is on and connected to the network",
  timed_out: "The machine of {environment} did not answer in time. Check that it is on and not overloaded",
  ssh_failed: "The SSH connection to the machine of {environment} failed. Run the test of that environment to inspect it",
  ssh_client_missing: "The SSH client of the Paperclip server could not be started, so {environment} was not reached. Check the server's installation",
  directory_unavailable: "The working directory of {environment} is missing or closed to its account. Check the workspace path of that environment",
  project_file_unreadable: "A project configuration file in {environment} could not be read. Check the permissions of the project's files",
  unavailable: "The test environment is unavailable. Check {environment}",
  check_failed: "The check of the project's authentication settings did not finish in {environment}. Run the agent test to inspect it",
} as const;

export type EnvironmentAccessCause = keyof typeof texts;
export type EnvironmentAccessFailure = { cause: EnvironmentAccessCause; environmentName: string | null };

const failures = new WeakMap<Error, EnvironmentAccessFailure>();

const connectCauses = {
  ETIMEDOUT: "unreachable", ENETUNREACH: "unreachable", ECONNREFUSED: "connection_refused",
  ECONNRESET: "connection_lost", EAI_AGAIN: "name_unknown",
} as const;

/** Reads the end of a check that did not finish. Its output is matched here and never kept. */
export function classifyEnvironmentCheckResult(
  transport: "ssh" | "sandbox",
  result: { exitCode: number | null; timedOut: boolean; stdout: string; stderr: string },
): EnvironmentAccessCause {
  if (result.timedOut) return "timed_out";
  if (result.exitCode === 43) return "project_file_unreadable";
  if (transport !== "ssh") return "check_failed";
  const { stderr } = result;
  if (result.exitCode === 255) {
    const code = sshConnectFailureCode({ code: 255, stdout: "", stderr });
    if (code) return connectCauses[code];
    if (/Host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED/.test(stderr)) return "host_key_refused";
    // A key the client could not load is never offered; the machine then only reports a refused login.
    if (/^Load key .*: (invalid format|error in libcrypto|incorrect passphrase supplied)/m.test(stderr)) return "key_unusable";
    if (/Permission denied \(|Too many authentication failures/.test(stderr)) return "key_refused";
    if (/Could not resolve hostname/.test(stderr)) return "name_unknown";
    return "ssh_failed";
  }
  if (/This account is (currently )?not available/i.test(`${result.stdout}\n${stderr}`)) return "login_refused";
  if (/\bcd: .*(No such file or directory|Not a directory|Permission denied|can't cd to)/i.test(stderr)) return "directory_unavailable";
  return "check_failed";
}

/** A check that could not even start, on this side of the connection. */
export function classifyEnvironmentCheckError(error: unknown): EnvironmentAccessCause {
  return error instanceof Error && /^Command not found in PATH: "ssh"$/.test(error.message) ? "ssh_client_missing" : "ssh_failed";
}

/** Evidence of an owned producer. It adds nothing to the error itself, so no other reader changes its mind. */
export function recordEnvironmentAccessFailure<T extends Error>(error: T, cause: EnvironmentAccessCause): T {
  if (!failures.has(error)) failures.set(error, { cause, environmentName: null });
  return error;
}

/** The check knows the target but not its name; the caller that selected the environment adds it. */
export function nameEnvironmentAccessFailure(error: unknown, environmentName: string | null | undefined,
  target?: AdapterExecutionTarget | null): void {
  if (!(error instanceof Error)) return;
  const name = repeatsSshLogin(environmentName, target) ? null : publishableEnvironmentName(environmentName);
  if (!name) return;
  if ((error as { code?: unknown }).code === "test_environment_unavailable") recordEnvironmentAccessFailure(error, "unavailable");
  const failure = failures.get(error);
  if (failure && !failure.environmentName) failures.set(error, { ...failure, environmentName: name });
}

/** A name built from the host or the account of its own machine would publish them. */
function repeatsSshLogin(name: string | null | undefined, target: AdapterExecutionTarget | null | undefined): boolean {
  if (target?.kind !== "remote" || target.transport !== "ssh") return false;
  const words = (value: string) => ` ${value.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean).join(" ")} `;
  const text = words(name ?? "");
  return [target.spec.host, target.spec.username].some(value => words(value).trim() !== "" && text.includes(words(value)));
}

export function readEnvironmentAccessFailure(error: unknown): EnvironmentAccessFailure | null {
  return error instanceof Error ? failures.get(error) ?? null : null;
}

/**
 * An environment name is free text. One that carries an address, a host name, an
 * account or a path is not repeated: the message then speaks of "the environment
 * where this agent works". An adapter can run the agent on another machine than
 * the environment it is set to, so its own environment is not named instead.
 */
export function publishableEnvironmentName(name: string | null | undefined): string | null {
  const value = name?.trim();
  if (!value || value.length > 80) return null;
  if (!/^[\p{L}\p{N}*][\p{L}\p{N} _()#&+'’*-]*$/u.test(value)) return null;
  // Addresses are also written with dashes or as one long hexadecimal word.
  if (/\d{1,3}(?:[-_ ]\d{1,3}){3}/.test(value) || /[0-9a-f]{16,}/i.test(value) || /[A-Za-z0-9_-]{32,}/.test(value)) return null;
  return value;
}

export function environmentAccessFailureText({ cause, environmentName }: EnvironmentAccessFailure): string {
  const text = texts[cause].replace("{environment}", environmentName ? `the environment "${environmentName}"` : "the environment where this agent works");
  return `${text}, or select another environment in Configuration. Paperclip will retry automatically.`;
}
