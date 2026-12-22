import { execFile, spawn, type ChildProcess } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SSH_ENGINE_RECORD_DIR, readSshEngineProbeAnswer, sshEngineProbeScript, sshEngineRecordStep } from "./ssh-engine-record.js";

const run = promisify(execFile);
const RUN = "0b6f3c4e-1111-4222-8333-444455556666";
const OTHER = "0b6f3c4e-1111-4222-8333-444455557777";
const answer = (...lines: string[]) => [...lines, "end"].map(line => `paperclip-engine:${line}`).join("\n");
const goneOf = (stdout: string, runIds = [RUN]) => {
  const read = readSshEngineProbeAnswer(stdout, runIds);
  return read && [...read.gone];
};

describe("reading a machine's answer about the programs of its runs", () => {
  it("needs a complete answer: a cut one proves nothing", () => {
    expect(goneOf("")).toBeNull();
    expect(goneOf(`paperclip-engine:${RUN}|41|b|100|b||gone`)).toBeNull();
    expect(goneOf("motd\nend")).toBeNull();
  });

  it("holds a run while one of its programs lives, and tells a run without a record from one whose program ended", () => {
    const read = (stdout: string, runIds: string[]) => readSshEngineProbeAnswer(stdout, runIds);
    expect(goneOf(answer(`${RUN}|41|b|100|b|100|S`))).toEqual([]);
    expect(goneOf(answer(`${RUN}|40|b|90|b||gone`, `${RUN}|41|b|100|b|100|S`))).toEqual([]);
    expect(read(answer(`${RUN}|41|b|100|b|100|S`), [RUN, OTHER])).toEqual({ gone: new Set(), unrecorded: new Set([OTHER]) });
    expect(read(answer(`${RUN}|41|b|100|b||gone`), [RUN, OTHER])).toEqual({ gone: new Set([RUN]), unrecorded: new Set([OTHER]) });
    expect(read(answer(), [RUN])).toEqual({ gone: new Set(), unrecorded: new Set([RUN]) });
    // The login profile of the machine can print before the answer.
    expect(goneOf(`Welcome\r\n${answer(`${RUN}|41|b|100|b||gone`).replaceAll("\n", "\r\n")}\r\n`)).toEqual([RUN]);
  });

  it.each([
    ["the program has ended", "|41|b|100|b||gone", true],
    ["it is a zombie", "|41|b|100|b|100|Z", true],
    ["its pid was given to a later process", "|41|b|100|b|999|S", true],
    ["the machine rebooted", "|41|b|100|c|100|S", true],
    ["a macOS process keeps its start date", "|41||Tue Dec 22 10:00:00 2026||Tue Dec 22  10:00:00 2026|Ss", false],
    ["a macOS pid was given to a later process", "|41||Tue Dec 22 10:00:00 2026||Tue Dec 22 11:00:00 2026|Ss", true],
    ["the boot time of Git Bash moved with the clock", "|41|w1000000||w1000120||S", false],
    ["the Windows machine rebooted", "|41|w1000000||w1009999||S", true],
    ["nothing can say", "|41|b|100|b||unknown", false],
  ])("%s", (_name, line, gone) => {
    expect(goneOf(answer(`${RUN}${line}`))).toEqual(gone ? [RUN] : []);
  });

  it("takes run ids only: nothing else reaches the scripts", () => {
    expect(() => sshEngineRecordStep("x; rm -rf ~")).toThrow("Invalid run id");
    expect(() => sshEngineProbeScript([RUN, "$(id)"])).toThrow("Invalid run id");
  });
});

// The two scripts in a real `sh`, with a home of their own.
describe.skipIf(process.platform === "win32")("the record of a program and its probe, run by a shell", () => {
  let home: string;
  const programs = new Set<ChildProcess>();
  beforeEach(async () => { home = await mkdtemp(path.join(os.tmpdir(), "paperclip-ssh-record-")); });
  afterEach(async () => {
    for (const program of programs) program.kill("SIGKILL");
    programs.clear();
    await rm(home, { recursive: true, force: true });
  });
  const file = () => path.join(home, SSH_ENGINE_RECORD_DIR, RUN);
  const env = () => ({ ...process.env, HOME: home });
  const probe = async (extra: Record<string, string> = {}) =>
    (await run("sh", ["-c", sshEngineProbeScript([RUN])], { env: { ...env(), ...extra } })).stdout;
  async function launch() {
    const program = spawn("sh", ["-c", `${sshEngineRecordStep(RUN)} && exec sleep 60`], { env: env(), stdio: "ignore" });
    programs.add(program);
    const ended = new Promise<void>(resolve => program.once("exit", () => resolve()));
    await expect.poll(() => readFile(file(), "utf8").catch(() => ""), { timeout: 5_000 }).toContain("\n");
    return { program, end: async () => { program.kill("SIGKILL"); await ended; } };
  }

  it("records the pid the program keeps, sees it alive, then gone", async () => {
    const { program, end } = await launch();
    expect((await readFile(file(), "utf8")).split("|")[0]).toBe(String(program.pid));
    expect((await stat(file())).mode & 0o077).toBe(0);
    expect(goneOf(await probe())).toEqual([]);
    expect(program.exitCode).toBeNull();
    await end();
    expect(goneOf(await probe())).toEqual([RUN]);
  });

  it("does not take a later process with the same pid for the program", async () => {
    const { program } = await launch();
    const [pid, boot, start] = (await readFile(file(), "utf8")).trim().split("|");
    expect(pid).toBe(String(program.pid));
    await writeFile(file(), `${pid}|${boot}|${start}1\n`);
    expect(goneOf(await probe())).toEqual([RUN]);
    await writeFile(file(), `${pid}|another-boot|${start}\n`);
    expect(goneOf(await probe())).toEqual(process.platform === "linux" ? [RUN] : []);
  });

  it("never stops the launch, leaves the program its input, and removes old records", async () => {
    const step = sshEngineRecordStep(RUN);
    const feed = async (homeDir: string) => {
      const child = spawn("sh", ["-c", `${step} && exec cat`], { env: { ...env(), HOME: homeDir }, stdio: ["pipe", "pipe", "pipe"] });
      let out = ""; let err = "";
      child.stdout.on("data", chunk => { out += String(chunk); }); child.stderr.on("data", chunk => { err += String(chunk); });
      child.stdin.end("prompt");
      const code = await new Promise(resolve => child.once("close", resolve));
      return { code, out, err };
    };
    await writeFile(path.join(home, "a-file"), "");
    expect(await feed(path.join(home, "a-file"))).toEqual({ code: 0, out: "prompt", err: "" });
    const dir = path.join(home, SSH_ENGINE_RECORD_DIR);
    await mkdir(dir);
    await writeFile(path.join(dir, OTHER), "1|b|1\n");
    const old = new Date(Date.now() - 30 * 24 * 60 * 60_000);
    await utimes(path.join(dir, OTHER), old, old);
    expect(await feed(home)).toEqual({ code: 0, out: "prompt", err: "" });
    expect(await readdir(dir)).toEqual([RUN]);
  });
});
