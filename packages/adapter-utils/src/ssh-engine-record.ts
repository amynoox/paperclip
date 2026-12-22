// A program started over ssh does not end with the local ssh client: once the client is killed or the machine goes
// silent, nothing on this side says whether the program still runs over there. So each launch leaves a line on the
// machine, in a file named after its run, with the pid of the program and what tells it from a later process that
// received the same pid. The file is read back later, over a connection of its own. Reading only: no signal is ever
// sent to the program, not even an existence probe by signal.

/** Under the account's home directory on the machine. One file per run, one line per launch of that run. */
export const SSH_ENGINE_RECORD_DIR = ".paperclip-ssh-runs";
/** Old records are removed by later launches; no reader asks for a run that ended this long ago. */
const SSH_ENGINE_RECORD_KEEP_DAYS = 7;
const ANSWER_PREFIX = "paperclip-engine:";
const RUN_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** The boot time that Git Bash derives from the Windows clock moves when that clock is set right. */
const DERIVED_BOOT_TOLERANCE_SEC = 300;

/** Only a run id names a file on the machine: any other caller of the launcher leaves no record. */
export function isSshEngineRunId(value: unknown): value is string {
  return typeof value === "string" && RUN_ID_RE.test(value);
}

// What identifies the boot. Linux: its own random id. Git Bash on Windows has none, so the boot time, marked `w`
// because it is compared with a tolerance. macOS: nothing here, the start time of the process (a date) is enough.
const READ_BOOT = [
  "b=",
  "if [ -r /proc/sys/kernel/random/boot_id ]; then read -r b </proc/sys/kernel/random/boot_id",
  "elif [ -r /proc/stat ]; then b=$(sed -n 's/^btime //p' /proc/stat) && b=\"w$b\"; fi",
].join("; ");

// The state and the start time of the process `$p`, or the state `gone`, or `unknown` when nothing can say.
// Linux: the start time is in clock ticks since the boot, exact and unchanged by exec (`ps` rounds it and can move by
// one second). Git Bash: its start time changes at exec, so it is left empty. macOS and the others: `ps`, in UTC.
const READ_PROCESS = [
  "t=; s=unknown",
  "if [ -r /proc/self/stat ]; then "
    + "if l=; read -r l 2>/dev/null </proc/$p/stat; then l=${l##*) }; set -- $l; s=$1; "
    + "case \"$b\" in w*) ;; *) t=${20} ;; esac; "
    + "elif [ -d /proc/$p ]; then s=unknown; else s=gone; fi",
  "elif l=$(LC_ALL=C TZ=UTC0 ps -o state= -o lstart= -p $p 2>/dev/null); [ -n \"$l\" ]; then "
    + "set -- $l; s=$1; shift; t=\"$*\"",
  "elif command -v ps >/dev/null 2>&1 && [ -n \"$(ps -o pid= -p $$ 2>/dev/null)\" ]; then s=gone; fi",
].join("; ");

/**
 * The step placed right before the `exec` that turns the remote shell into the program, so `$$` is the program's pid.
 * It always succeeds and reads nothing from the connection, whose remaining input belongs to the program.
 */
export function sshEngineRecordStep(runId: string): string {
  if (!isSshEngineRunId(runId)) throw new Error("Invalid run id for an SSH engine record.");
  const script = [
    "umask 077",
    `d="$HOME/${SSH_ENGINE_RECORD_DIR}"`,
    "mkdir -p \"$d\" || exit 0",
    "p=$$",
    READ_BOOT,
    READ_PROCESS,
    `printf '%s|%s|%s\\n' "$p" "$b" "$t" >>"$d/${runId.toLowerCase()}"`,
    `find "$d" -type f -mtime +${SSH_ENGINE_RECORD_KEEP_DAYS} -exec rm -f {} \\;`,
  ].join("; ");
  return `{ ( ${script} ) </dev/null >/dev/null 2>&1 || :; }`;
}

/** Asks about several runs of one machine in one connection. */
export function sshEngineProbeScript(runIds: readonly string[]): string {
  if (!runIds.every(isSshEngineRunId)) throw new Error("Invalid run id for an SSH engine probe.");
  return [
    READ_BOOT,
    `for r in ${runIds.map(id => id.toLowerCase()).join(" ")}; do f="$HOME/${SSH_ENGINE_RECORD_DIR}/$r"; `
      + "if [ -f \"$f\" ]; then while IFS='|' read -r p rb rt; do "
      + `case "$p" in ''|*[!0-9]*) continue ;; esac; ${READ_PROCESS}; `
      + `printf '${ANSWER_PREFIX}%s|%s|%s|%s|%s|%s|%s\\n' "$r" "$p" "$rb" "$rt" "$b" "$t" "$s"; `
      + "done <\"$f\"; fi; done",
    `printf '${ANSWER_PREFIX}end\\n'`,
  ].join("; ");
}

const words = (value: string) => value.trim().split(/\s+/).filter(Boolean).join(" ");

function anotherBoot(recorded: string, current: string): boolean {
  if (!recorded || !current) return false;
  if (recorded.startsWith("w") && current.startsWith("w")) {
    const before = Number(recorded.slice(1));
    const now = Number(current.slice(1));
    return before > 0 && now > 0 && Math.abs(now - before) > DERIVED_BOOT_TOLERANCE_SEC;
  }
  return recorded !== current;
}

/** What a machine says about the programs of its runs. A run in neither set still has a program there. */
export interface SshEngineAnswer {
  /** Every program these runs recorded has ended. */
  gone: Set<string>;
  /** These runs left no record there: nothing says whether a program ran or still runs. This proves no stop. */
  unrecorded: Set<string>;
}

/**
 * What a complete answer says of these runs; null when the answer is not complete. A program is gone when no process
 * has its pid, when the one that has it is a zombie, or when it is another process: another boot, or another start time.
 */
export function readSshEngineProbeAnswer(stdout: string, runIds: readonly string[]): SshEngineAnswer | null {
  const lines = stdout.split(/\r?\n/).flatMap(line => (line.startsWith(ANSWER_PREFIX) ? [line.slice(ANSWER_PREFIX.length)] : []));
  if (lines.at(-1) !== "end") return null;
  const recorded = new Set<string>();
  const alive = new Set<string>();
  for (const line of lines.slice(0, -1)) {
    const [runId, , boot = "", start = "", bootNow = "", startNow = "", state = ""] = line.split("|").map(words);
    recorded.add(runId!);
    if (state === "gone" || /^[ZX]/i.test(state)) continue;
    if (anotherBoot(boot, bootNow) || (start && startNow && start !== startNow)) continue;
    alive.add(runId!);
  }
  return {
    gone: new Set(runIds.filter(id => recorded.has(id.toLowerCase()) && !alive.has(id.toLowerCase()))),
    unrecorded: new Set(runIds.filter(id => !recorded.has(id.toLowerCase()))),
  };
}
