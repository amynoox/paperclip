import { mkdtemp, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    execFile: vi.fn((file: string, args: string[], options: object, callback: Parameters<typeof actual.execFile>[3]) => {
      if (file !== "ssh") throw new Error(`Unexpected subprocess ${file}`);
      return actual.execFile("sh", ["-c", args.at(-1)!], options, callback);
    }),
    spawn: vi.fn((file: string, args: string[], options: Parameters<typeof actual.spawn>[2]) => {
      if (file !== "ssh") throw new Error(`Unexpected subprocess ${file}`);
      return actual.spawn("sh", ["-c", args.at(-1)!], options);
    }),
  };
});

import * as childProcess from "node:child_process";
import { buildSshSpawnTarget, createSshCommandManagedRuntimeRunner, runSshCommand } from "./ssh.js";

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function runner() {
  const cwd = await mkdtemp(path.join(os.tmpdir(), "ssh-managed-argv-"));
  roots.push(cwd);
  return createSshCommandManagedRuntimeRunner({
    spec: {
      host: "fixture.invalid", username: "fixture", port: 22,
      remoteCwd: cwd, remoteWorkspacePath: cwd,
      privateKey: null, knownHosts: null, strictHostKeyChecking: true,
    },
  });
}

describe("SSH command-managed argv", () => {
  it.each([false, true])("leaves the caller's locale to the remote command (stdin=%s)", async (withStdin) => {
    // STUDIO-0052: ssh receives the server's environment unchanged, so what the
    // client config forwards (SendEnv LANG LC_*) is what it forwarded before.
    const saved = { LC_ALL: process.env.LC_ALL, LANG: process.env.LANG };
    process.env.LC_ALL = "fr_FR.UTF-8";
    process.env.LANG = "fr_FR.UTF-8";
    try {
      const cwd = await mkdtemp(path.join(os.tmpdir(), "ssh-locale-"));
      roots.push(cwd);
      const result = await runSshCommand({ host: "fixture.invalid", username: "fixture", port: 22,
        remoteWorkspacePath: cwd, privateKey: null, knownHosts: null, strictHostKeyChecking: true },
        "printf done", { ...(withStdin ? { stdin: "" } : {}), timeoutMs: 5000 });
      expect(result.stdout).toBe("done");
      const launcher = vi.mocked(withStdin ? childProcess.spawn : childProcess.execFile);
      const options = launcher.mock.calls.at(-1)![2] as { env?: NodeJS.ProcessEnv };
      const env = options.env ?? process.env;
      expect([env.LC_ALL, env.LANG]).toEqual(["fr_FR.UTF-8", "fr_FR.UTF-8"]);
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  it("rejects environment keys that could be interpreted as env options", async () => {
    await expect((await runner()).execute({ command: "true", env: { "-u": "PATH" } }))
      .rejects.toThrow("Invalid SSH environment variable key");
  });

  it.each([[false, false], [true, false], [false, true], [true, true]])(
    "preserves shell positional arguments with environment=%s and stdin=%s",
    async (withEnvironment, withStdin) => {
      const value = "literal 'quote' $(printf unsafe) `printf unsafe`";
      const result = await (await runner()).execute({
        command: "sh",
        args: ["-c", 'set -eu; printf "%s\\n" "$0" "$1" "$2" "${SENTINEL_TEXT-unset}"', "named-probe", "two words", value],
        ...(withEnvironment ? { env: { SENTINEL_TEXT: value } } : {}),
        ...(withStdin ? { stdin: "" } : {}),
        timeoutMs: 5000,
      });
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe(["named-probe", "two words", value, withEnvironment ? value : "unset"].join("\n") + "\n");
    },
  );

  it("applies environment to a non-shell command", async () => {
    const result = await (await runner()).execute({
      command: "printenv", args: ["SENTINEL_TEXT"],
      env: { SENTINEL_TEXT: "two words" }, timeoutMs: 5000,
    });
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe("two words\n");
  });

  describe("STUDIO-0143: environment values never ride the ssh command line", () => {
    const secret = "sk-ant-oat01-sentinel 'quoted' $(printf x)\nsecond line";
    let savedTmp: string | undefined;
    let envDir = "";

    async function useEnvDir() {
      envDir = await mkdtemp(path.join(os.tmpdir(), "ssh-env-file-"));
      roots.push(envDir);
      savedTmp = process.env.TMPDIR;
      process.env.TMPDIR = envDir;
      vi.mocked(childProcess.spawn).mockClear();
      vi.mocked(childProcess.execFile).mockClear();
    }
    afterEach(() => {
      if (savedTmp === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = savedTmp;
      savedTmp = undefined;
    });

    function sshArgv() {
      return [
        ...vi.mocked(childProcess.spawn).mock.calls,
        ...vi.mocked(childProcess.execFile).mock.calls,
      ].map((call) => [call[0], ...(call[1] as string[])].join(" "));
    }
    function expectNoValueOnArgv() {
      const argv = sshArgv();
      expect(argv.length).toBeGreaterThan(0);
      for (const line of argv) {
        expect(line).not.toContain("sentinel");
        expect(line).not.toContain("second line");
      }
    }
    const spec = (cwd: string) => ({
      host: "fixture.invalid", username: "fixture", port: 22,
      remoteCwd: cwd, remoteWorkspacePath: cwd,
      privateKey: null, knownHosts: null, strictHostKeyChecking: true,
    });

    it.each([false, true])("runner (stdin=%s): the command sees the value, the argv does not, no file is left", async (withStdin) => {
      const run = await runner();
      await useEnvDir();
      const result = await run.execute({
        command: "printenv", args: ["CLAUDE_CODE_OAUTH_TOKEN"],
        env: { CLAUDE_CODE_OAUTH_TOKEN: secret },
        ...(withStdin ? { stdin: "ignored" } : {}),
        timeoutMs: 5000,
      });
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe(secret + "\n");
      expectNoValueOnArgv();
      expect(await readdir(envDir)).toEqual([]);
    });

    it("runSshCommand: an environment without stdin goes inline on stdin", async () => {
      const cwd = await mkdtemp(path.join(os.tmpdir(), "ssh-env-inline-"));
      roots.push(cwd);
      await useEnvDir();
      const result = await runSshCommand(spec(cwd), "printenv CLAUDE_CODE_OAUTH_TOKEN",
        { env: { CLAUDE_CODE_OAUTH_TOKEN: secret }, timeoutMs: 5000 });
      expect(result.stdout).toBe(secret + "\n");
      expectNoValueOnArgv();
      // One connection, no file.
      expect(sshArgv()).toHaveLength(1);
      expect(await readdir(envDir)).toEqual([]);
    });

    it("runSshCommand: a failed command with stdin leaves no file", async () => {
      const cwd = await mkdtemp(path.join(os.tmpdir(), "ssh-env-fail-"));
      roots.push(cwd);
      await useEnvDir();
      await expect(runSshCommand(spec(cwd), "exit 3",
        { env: { CLAUDE_CODE_OAUTH_TOKEN: secret }, stdin: "", timeoutMs: 5000 })).rejects.toBeTruthy();
      expectNoValueOnArgv();
      expect(await readdir(envDir)).toEqual([]);
    });

    it("spawn target: the value reaches the command through a removed 0600 file", async () => {
      const cwd = await mkdtemp(path.join(os.tmpdir(), "ssh-env-spawn-"));
      roots.push(cwd);
      await useEnvDir();
      const target = await buildSshSpawnTarget({
        spec: spec(cwd), command: "printenv", args: ["CLAUDE_CODE_OAUTH_TOKEN"],
        env: { CLAUDE_CODE_OAUTH_TOKEN: secret, PAPERCLIP_RUN_ID: "run-1" },
      });
      expect([target.command, ...target.args].join(" ")).not.toContain("sentinel");
      // The uploaded file exists until the command starts, readable by its owner only.
      const files = await readdir(envDir);
      expect(files).toHaveLength(1);
      const { stat } = await import("node:fs/promises");
      expect((await stat(path.join(envDir, files[0]!))).mode & 0o777).toBe(0o600);

      const output = await new Promise<string>((resolve, reject) => {
        const child = childProcess.spawn("ssh", target.args, { stdio: ["ignore", "pipe", "pipe"] });
        let stdout = "";
        child.stdout!.on("data", (chunk) => { stdout += String(chunk); });
        child.on("error", reject);
        child.on("close", (code) => (code === 0 ? resolve(stdout) : reject(new Error(`exit ${code}`))));
      });
      expect(output).toBe(secret + "\n");
      expect(await readdir(envDir)).toEqual([]);
      await target.cleanup();
      expectNoValueOnArgv();
    });

    it("spawn target: cleanup removes the file when the command never started", async () => {
      const cwd = await mkdtemp(path.join(os.tmpdir(), "ssh-env-unused-"));
      roots.push(cwd);
      await useEnvDir();
      const target = await buildSshSpawnTarget({
        spec: spec(cwd), command: "true", args: [], env: { CLAUDE_CODE_OAUTH_TOKEN: secret },
      });
      expect(await readdir(envDir)).toHaveLength(1);
      await target.cleanup();
      expect(await readdir(envDir)).toEqual([]);
      expectNoValueOnArgv();
    });
  });
});
