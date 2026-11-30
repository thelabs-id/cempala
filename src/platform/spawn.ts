// src/platform/spawn.ts
//
// Cross-platform detached subprocess spawn + PID liveness wrapper.
// All process-platform branching lives here; nothing else in the codebase
// should reach into `process.platform` directly. The two responsibilities
// are intentionally fused in one file because they share the same OS-level
// primitives (the child's pid is what liveness has to be re-derivable from
// after a server restart: liveness has to be restart-safe).

import { spawn, type Subprocess } from "bun";
import { realpathSync, existsSync, openSync, closeSync, mkdirSync, writeFileSync, readFileSync, readdirSync, statSync, accessSync, constants as fsConstants } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, basename, isAbsolute } from "node:path";
import { randomUUID } from "node:crypto";

export interface SpawnOptions {
  /** Argv to pass to Bun.spawn. NEVER a shell string. */
  argv: string[];
  /** Working directory; set on every platform via Bun.spawn({ cwd }). */
  cwd: string;
  /** File to redirect stdout into. Created if missing. */
  outputFile: string;
  /** File to redirect stderr into. Defaults to outputFile + ".err". */
  stderrFile?: string;
  /** Environment overrides; the child inherits by default. */
  env?: Record<string, string>;
  /**
   * Text to feed the child on stdin — the prompt, for CLIs that read it
   * there. Written to `<outputFile>.in` and handed over as a real file
   * descriptor, for the same reason stdout is: the child reads it directly,
   * so delivery does not depend on this process staying alive to pump a
   * pipe. Absent means stdin is closed (`ignore`), as before.
   */
  stdin?: string;
}

export interface SpawnHandle {
  /** OS-level PID. Persist this — liveness is re-derivable from it alone. */
  pid: number;
  /**
   * Whether `pid` is the agent itself rather than a launcher standing in
   * front of it.
   *
   * True in every case except a Windows .cmd shim, where the pid belongs to
   * the shim. That distinction decides whether the process's exit status can
   * be taken as the task's outcome: a shim exiting non-zero (because it was
   * killed) says nothing about the agent it launched, which may still be
   * working. See shouldDetach().
   */
  pidIsAgent: boolean;
  /** File where stdout is being captured (the JSON result, etc). */
  outputFile: string;
  /** File where stderr is being captured (diagnostics). */
  stderrFile: string;
  /**
   * Resolves when the child exits. Fast-path liveness signal — useful while
   * the spawning server process is still alive, but NEVER the only path
   * (after a server restart the promise is gone, so `isAlive(pid)` is what
   * the reaper and check_task have to fall back on).
   */
  exited: Promise<number>;
  /** Whether this handle's process is still running (it vouches for the pid only then). */
  running: () => boolean;
  /** The exit code once the runtime has delivered one; null before that (or when ended by a signal). */
  exitCode: () => number | null;
}

/**
 * Detach a child process from the current one.
 *
 * - POSIX: own session/process group via setsid(), stdio redirected to a
 *   file, no TTY.
 * - Windows: no POSIX process groups; whether UV_PROCESS_DETACHED is used
 *   depends on whether we're launching a real .exe or a .cmd shim, because
 *   it breaks output capture for the latter — see shouldDetach() below. In
 *   the shim case the recorded pid can die while the agent lives on, which
 *   is exactly why liveness is not allowed to equate a dead pid with a
 *   failed task (tools/task-liveness.ts).
 *
 * Critically: we do NOT call `await proc.exited` here. The handle exposes
 * the promise but doesn't block. `dispatch`'s bounded wait is what decides
 * when to stop blocking the caller, and after that point the child keeps
 * running until it finishes on its own.
 */
export function spawnDetached(opts: SpawnOptions): SpawnHandle {
  // Refuse, never deliver a fragment. Callers are expected to have checked
  // already (dispatch rejects before the row is started); this is the
  // backstop that keeps the guarantee true for any future caller too.
  //
  // argv[0] is resolved ONCE, against the child's own cwd, and that one
  // answer drives the transport check, the detach decision and the launch.
  // Resolving it separately against different directories is how a relative
  // `.\codex` could be judged "not a shim" and then launched as codex.cmd.
  const exe = resolveExecutable(opts.argv[0], opts.cwd);
  const argv = exe ? [exe, ...opts.argv.slice(1)] : opts.argv;
  const transport = argvTransportProblem(argv, opts.cwd);
  if (transport) throw new Error(transport);

  const outFile = opts.outputFile;
  const errFile = opts.stderrFile ?? `${outFile}.err`;

  // Ensure the output dir exists before opening the capture files. Callers
  // are expected to have created it already; this is belt-and-braces, and it
  // has to actually run now that we open the files ourselves — `openSync`
  // throws on a missing directory, where the old path silently deferred the
  // failure to Bun.
  const parent = dirname(outFile);
  if (!existsSync(parent)) mkdirSync(parent, { recursive: true });

  // Two SEPARATE handles for stdout and stderr (P2 fix). Sharing one for
  // both can corrupt the capture: a process that writes partial JSON to
  // stdout + a warning to stderr can have stderr overwrite stdout (or the
  // writes interleave on disk), losing the JSON result the dispatch wrapper
  // needs to parse. Stderr is kept in a sibling file for diagnostics; the
  // dispatch result only reads stdout.
  //
  // Raw OS file descriptors rather than `Bun.file(path)`: the child inherits
  // these as real handles it writes to directly, so capture does not depend
  // on this process being around to pump anything. Verified on Windows 11 /
  // Bun 1.3.14 that output keeps landing in the file after the spawning
  // process exits cleanly AND after a hard `taskkill /F`.
  const outFd = openSync(outFile, "w");
  const errFd = openSync(errFile, "w");
  let inFd: number | null = null;
  if (opts.stdin !== undefined) {
    const inFile = `${outFile}.in`;
    try {
      writeFileSync(inFile, opts.stdin, "utf-8");
      inFd = openSync(inFile, "r");
    } catch (err) {
      closeQuietly(outFd);
      closeQuietly(errFd);
      throw err;
    }
  }

  // Bun treats an explicit `env` object as the child process's complete
  // environment rather than a patch. Runtime overrides therefore must be
  // layered over process.env; passing only OPENCODE_CONFIG_CONTENT made the
  // OpenCode dispatch lose PATH and fail before it could start. Keeping the
  // default `undefined` path preserves Bun's ordinary inheritance for all
  // other dispatches, while an override retains PATH/PATHEXT (needed by
  // Windows npm shims) as well as every credential the target CLI normally
  // inherits. The PATH behavior is covered by spawn-detached.test.ts;
  // Windows shim behavior remains covered by the platform-gated suite.
  //
  // PWD is set to the child's real working directory, always. Bun.spawn
  // changes the directory but not the inherited PWD variable, which still
  // names THIS process's directory — and some agents trust PWD over their
  // actual cwd. Measured with OpenCode 2.4.2: it treated the cempala
  // server's directory as the project, looked for the task's files there,
  // and was refused the real cwd as an "external directory". A shell keeps
  // PWD in step with cd; a launcher that changes directory must too.
  //
  // The variables that tell git WHICH repository to use are dropped for the
  // same reason: the child runs in the task's cwd, and an inherited GIT_DIR
  // (a server started from inside a git hook has one) would point every git
  // command the agent runs at another repository — an isolated run would
  // commit to the user's real one. Identity and transport settings
  // (GIT_AUTHOR_*, GIT_SSH_COMMAND, ...) are left alone.
  const env: Record<string, string | undefined> = { ...process.env, ...(opts.env ?? {}), PWD: opts.cwd };
  for (const k of Object.keys(env)) {
    if (REPO_LOCATING_GIT_VARS.has(k.toUpperCase())) delete env[k];
  }

  // See shouldDetach() — on Windows this depends on what we're actually
  // launching, and the difference is measured, not assumed. It doubles as
  // "is the pid we're about to record the agent's own?", since the only case
  // we don't detach is the one where a shim sits in front of the agent.
  const detached = shouldDetach(argv[0], opts.cwd);

  let proc: Subprocess;
  try {
    proc = spawn({
      cmd: argv,
      cwd: opts.cwd,
      env,
      stdio: [inFd ?? "ignore", outFd, errFd],
      detached,
    });
  } finally {
    // The child holds its own inherited copies of these descriptors, so our
    // originals are dead weight the moment spawn() returns — and leaking one
    // per dispatch would eventually exhaust the fd table of a long-lived
    // server. Closing in `finally` covers the spawn-throws path too.
    closeQuietly(outFd);
    closeQuietly(errFd);
    if (inFd !== null) closeQuietly(inFd);
  }

  return {
    pid: proc.pid,
    pidIsAgent: detached,
    outputFile: outFile,
    stderrFile: errFile,
    exited: proc.exited,
    running: () => proc.exitCode === null && proc.signalCode === null,
    exitCode: () => proc.exitCode,
  };
}

/** Git variables that select a repository, work tree or index rather than configure git. */
export const REPO_LOCATING_GIT_VARS = new Set([
  "GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_NAMESPACE", "GIT_PREFIX", "GIT_CEILING_DIRECTORIES",
  "GIT_DISCOVERY_ACROSS_FILESYSTEM",
]);

/**
 * Whether to pass `detached` for a given executable.
 *
 * POSIX: always. setsid() gives the child its own session, it genuinely
 * outlives us, and nothing about output capture changes.
 *
 * Windows: only when we are launching a real executable, NOT a command-script
 * shim (`.cmd` / `.bat`). Both halves of that are measured on Windows 11 /
 * Bun 1.3.14, and the asymmetry is the whole reason this function exists:
 *
 *   - Direct .exe (how `claude` installs here) — `detached` works properly:
 *     the child survives this process exiting AND its output is captured in
 *     full. So we detach, and as a bonus the pid we record IS the agent's,
 *     which makes liveness exact.
 *
 *   - .cmd shim (how npm installs `codex`) — `detached` silently destroys
 *     output capture: a run that does its work perfectly writes a 0-byte
 *     log, losing the agent's answer entirely and leaving check_task nothing
 *     to reconcile from. So we do NOT detach there, which means Bun kills
 *     the shim when this process exits, and the pid we recorded dies with it.
 *
 * Whether the agent BEHIND a shim survives that kill is a property of the
 * shim, not something this code can promise. Measured both ways: the real
 * codex CLI (npm's shim idiom) is orphaned and runs to completion, still
 * writing to the inherited fd above; a plain .cmd whose child is an ordinary
 * executable is killed along with it.
 *
 * So on Windows a dead recorded pid means "the shim is gone" and nothing
 * more — the task may have finished, may still be running, or may have been
 * killed. Liveness must therefore never read "recorded pid is dead" as "the
 * task failed"; tools/task-liveness.ts is what decides between those cases,
 * and is where the false-failure bug this comment exists to prevent was
 * actually fixed.
 *
 * `Bun.which` resolves through PATH/PATHEXT the way the OS would, so this
 * classifies the file that will really be launched rather than guessing from
 * the bare name in argv. An unresolvable name falls through to detaching:
 * the spawn is about to fail anyway, and the alternative would silently opt
 * real executables out of detachment whenever `which` came up empty.
 */
export function shouldDetach(argv0: string | undefined, cwd?: string): boolean {
  if (process.platform !== "win32") return true;
  return !isCommandScript(argv0, cwd);
}

/**
 * The file the OS will actually launch for argv0, run from `cwd`, or null.
 *
 * A name with no directory part is looked up on PATH. One WITH a directory
 * part (`./codex`, `bin\codex`) is relative to the CHILD's cwd, not this
 * process's, so it is resolved there — trying PATHEXT on Windows, the way
 * the OS does for an extensionless name.
 */
export function resolveExecutable(argv0: string | undefined, cwd?: string): string | null {
  if (!argv0) return null;
  if (!/[\\/]/.test(argv0)) return Bun.which(argv0);
  const base = isAbsolute(argv0) ? argv0 : join(cwd ?? process.cwd(), argv0);
  const exts = (process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean).map((e) => e.toLowerCase());
  const hasExt = /\.[^\\/.]+$/.test(base);
  const candidates = process.platform === "win32" && !hasExt ? exts.map((e) => base + e) : [base];
  return candidates.find((c) => isExecutableFile(c, exts)) ?? null;
}

/**
 * Whether `p` is something the OS would actually launch — the same standard
 * `Bun.which` applies to PATH lookups, so an explicit path is not held to a
 * looser one. A regular file, and: on Windows, an extension listed in
 * PATHEXT (a README.md exists but is not a program); on POSIX, the execute
 * permission.
 */
function isExecutableFile(p: string, winExts: string[]): boolean {
  try {
    if (!statSync(p).isFile()) return false;
    if (process.platform === "win32") return winExts.some((e) => p.toLowerCase().endsWith(e));
    accessSync(p, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Whether argv0, run from `cwd`, resolves to a Windows command script (`.cmd` / `.bat`). */
export function isCommandScript(argv0: string | undefined, cwd?: string): boolean {
  if (process.platform !== "win32" || !argv0) return false;
  const resolved = resolveExecutable(argv0, cwd) ?? argv0;
  return /\.(cmd|bat)$/i.test(resolved);
}

/**
 * Why this argv cannot be delivered faithfully, or null when it can.
 *
 * A Windows command script receives its arguments through cmd.exe, which
 * re-parses them — and two kinds of text do not survive that, whatever
 * quoting Bun applies (measured on Windows 11 / Bun 1.3.14 against a shim):
 *
 *   - a line break ends the command line, so everything after the first
 *     one is silently dropped. The run still starts, does the fragment it
 *     was given, and reports success;
 *   - `%NAME%` is expanded from the environment, so `%PATH%` arrives as the
 *     whole PATH, and a variable holding a secret arrives as the secret.
 *
 * (`&`, `|`, `^`, `<`, `>` and `"` came through intact — Bun quotes them.)
 *
 * Prompts normally travel on stdin and never meet this. It exists for what
 * is left on argv — Antigravity's prompt, a cwd, a configured model — when
 * argv0 is a shim, so that the failure is a refusal that names its cause
 * instead of a different request quietly reaching the agent. Every other
 * platform, and a real .exe, passes argv through intact: null.
 */
export function argvTransportProblem(argv: readonly string[], cwd?: string): string | null {
  if (!isCommandScript(argv[0], cwd)) return null;
  for (const arg of argv.slice(1)) {
    if (/[\r\n]/.test(arg)) {
      return `cannot pass a multi-line argument to ${argv[0]}: it is a Windows command script, ` +
        `and cmd.exe would silently drop everything after the first line break`;
    }
    // Any `%…%` span, spaces included: cmd.exe variable names may contain
    // spaces, and over-refusing on this rare path (argv into a shim) is the
    // safe direction.
    if (/%[^%\r\n]+%/.test(arg)) {
      return `cannot pass an argument containing %…% to ${argv[0]}: it is a Windows command script, ` +
        `and cmd.exe would expand it as an environment variable`;
    }
  }
  return null;
}

function closeQuietly(fd: number): void {
  try {
    closeSync(fd);
  } catch {
    // Already closed, or never validly opened — nothing useful to do here.
  }
}

/**
 * Test whether a pid is still alive, using only the pid alone (no in-memory
 * handle). This is the only path liveness is allowed to take on POSIX
 * (`process.kill(pid, 0)` throws ESRCH when the process is gone).
 *
 * On Windows, `process.kill(pid, 0)` is also implemented by Bun and returns
 * the same way; we route through it unconditionally so call sites do not
 * have to branch.
 */
export function isAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // Only ESRCH means "no such process". EPERM means it exists under
    // credentials we may not signal — alive, and must not be judged dead.
    return (err as { code?: string }).code === "EPERM";
  }
}

/** What `terminateTree` established. */
export interface TerminateOutcome {
  /** True only when the process tree is known to be gone. */
  confirmed: boolean;
  /** Why it is (or is not) confirmed, for the caller to pass on. */
  detail: string;
}

/**
 * The environment variable every cempala-launched agent carries: the id of the
 * task it was started for. Descendants inherit it, which makes it the one
 * piece of evidence that survives the leader — so an orphaned process group
 * can be shown to be THIS task's rather than an unrelated group that happens
 * to have been given the same id after ours disappeared.
 */
export const TASK_ID_ENV = "CEMPALA_TASK_ID";

/**
 * A process's OS start time. `exact` when the source reports the very value
 * the kernel keeps (Windows' StartTime, Linux /proc ticks), so two readings of
 * one process are identical and anything else is a different process; not
 * exact when it is rounded (`ps lstart`, whole seconds), which on its own can
 * never tell two processes born in the same second apart.
 */
export interface StartTime {
  /** Unix ms, for display and logs. Rounded — never compared for identity. */
  at: number;
  /** The source's own lossless value, as text; equal tokens = same start. */
  token: string;
  exact: boolean;
}

/** How the caller knows the pid is the task's own process. */
export type PidIdentity =
  /**
   * Recorded at launch: the OS start time, and the task id its environment
   * carries (TASK_ID_ENV). Both are checked against the live process.
   */
  | { kind: "recorded"; startToken: string | null; taskId: string }
  /**
   * This server spawned it and still holds the handle. `running` says whether
   * the handle's process is alive: once it has exited the handle no longer
   * vouches for the pid, and only the marker can show that what remains
   * (a POSIX group the leader left behind) is still ours.
   */
  | { kind: "just_spawned"; running: () => boolean; taskId?: string };

/**
 * Stop a task's process tree, and say whether that is known to have worked.
 *
 * Never signals a process it cannot show to be the task's own. A pid in the
 * database can be reused by an unrelated process once the original exits,
 * and "cancel this task" must never mean "kill whatever now holds that
 * number". The evidence, strongest first:
 *
 *   - the task marker (TASK_ID_ENV) in the process's environment, where the
 *     platform lets us read it — Linux /proc, macOS `ps -E`. Present means
 *     ours; readable but absent means NOT ours, whatever else matches;
 *   - an EXACT start-time match against the value recorded at launch
 *     (Windows, Linux) — two readings of one process are identical;
 *   - a live handle this server still holds.
 *
 * A rounded start time (macOS `ps`) is never enough by itself, and with no
 * evidence at all the answer is "unconfirmed", not a signal. Every check is
 * re-run immediately before every signal, escalation included.
 *
 * `confirmed` means the tree is KNOWN to be gone, never merely "the root
 * exited": a root can exit while something it started keeps working.
 *
 *   - POSIX: the child was started with setsid(), so its pid is also its
 *     process-group id; the GROUP is signalled (SIGTERM, a short wait, then
 *     SIGKILL) and confirmed only when no member remains. A group that
 *     outlived its leader needs a member carrying the task marker.
 *   - Windows: `taskkill /T /F` on a live root, which walks the live tree.
 *     Once the root has exited its descendants can no longer be enumerated,
 *     so that is unconfirmed — for a shim and a native agent alike.
 */
export async function terminateTree(
  pid: number | null,
  pidIsAgent: boolean,
  identity: PidIdentity,
): Promise<TerminateOutcome> {
  if (pid === null || !Number.isInteger(pid) || pid <= 0) {
    return { confirmed: false, detail: "no process was recorded for this task" };
  }
  const taskId = identity.taskId;

  /** Null when the LIVE root `pid` is this task's process; otherwise why not. */
  const rootProblem = async (): Promise<string | null> => {
    const marker = taskId ? await processCarriesTask(pid, taskId) : null;
    if (marker === false) return `pid ${pid} does not carry this task's marker; it is another process; not signalled`;
    if (identity.kind === "just_spawned") {
      if (identity.running() || marker === true) return null;
      return `pid ${pid} has exited, so the handle no longer identifies it; not signalled`;
    }
    if (identity.startToken === null) {
      return marker === true ? null
        : `no OS start time was recorded for pid ${pid} at launch and its environment cannot be read, so it cannot be told apart from a reused pid; not signalled`;
    }
    const now = await processStartTime(pid);
    if (now === null) return `could not read the start time of pid ${pid} to verify it; not signalled`;
    if (now.token !== identity.startToken) {
      return `pid ${pid} now belongs to a process started at ${new Date(now.at).toISOString()}, not this task's; not signalled`;
    }
    if (!now.exact && marker !== true) {
      return `pid ${pid}'s start time is only known to the second and its environment cannot be read, so it is not shown to be this task's; not signalled`;
    }
    return null;
  };

  if (process.platform === "win32") {
    if (!isAlive(pid)) {
      return {
        confirmed: false,
        detail: pidIsAgent
          ? `pid ${pid} had already exited; anything it started can no longer be enumerated on Windows`
          : "the launcher shim had already exited, so the agent behind it cannot be reached",
      };
    }
    const problem = await rootProblem();
    if (problem) return { confirmed: false, detail: problem };
    const p = spawn({ cmd: ["taskkill", "/PID", String(pid), "/T", "/F"], stdout: "pipe", stderr: "pipe" });
    const code = await p.exited;
    // taskkill returns once termination has STARTED: TerminateProcess is
    // asynchronous, and on a loaded machine the process can still answer for
    // a moment. Checking at once reported a successful kill as unconfirmed
    // (seen on a Windows CI runner), so give it a bounded moment to go.
    if (code === 0) for (let i = 0; i < 30 && isAlive(pid); i++) await Bun.sleep(100);
    if (code !== 0 || isAlive(pid)) {
      const err = (await new Response(p.stderr).text()).trim();
      return { confirmed: false, detail: `taskkill could not stop pid ${pid}${err ? `: ${err}` : ""}` };
    }
    return { confirmed: true, detail: `stopped pid ${pid} and the live tree beneath it` };
  }

  // A group "survives" only while it has a member that is still RUNNING.
  // kill(-pgid, 0) also answers for zombies — exited processes an init that
  // does not reap (common as PID 1 in containers) leaves behind — so on its
  // own it would report a fully killed group as surviving.
  const groupAlive = async (): Promise<boolean> => {
    // Only ESRCH proves the group is gone. EPERM means it exists but a
    // member changed credentials — still running, and not ours to declare
    // dead.
    try { process.kill(-pid, 0); } catch (err) { if ((err as { code?: string }).code === "ESRCH") return false; return true; }
    return groupHasRunningMember(pid);
  };
  /** The leader counts as alive only if it is running — a zombie has exited. */
  const leaderLive = async (): Promise<boolean> => isAlive(pid) && !(await isZombie(pid));
  if (!(await groupAlive()) && !(await leaderLive())) {
    return { confirmed: true, detail: `process group ${pid} had already exited` };
  }
  /** Signal the group, but only while it is still shown to be ours. */
  const signalGroup = async (sig: NodeJS.Signals): Promise<string | null> => {
    if (await leaderLive()) {
      const problem = await rootProblem();
      if (problem) return problem;
    } else if (!(taskId && await groupCarriesTask(pid, taskId))) {
      return `the leader of process group ${pid} has exited and no remaining member can be shown to belong to this task; not signalled`;
    }
    try { process.kill(-pid, sig); } catch { /* group already gone */ }
    return null;
  };
  const first = await signalGroup("SIGTERM");
  if (first) return { confirmed: false, detail: first };
  for (let waited = 0; waited < 3_000 && await groupAlive(); waited += 100) await Bun.sleep(100);
  if (await groupAlive()) {
    const second = await signalGroup("SIGKILL");
    if (second) return { confirmed: false, detail: second };
    for (let waited = 0; waited < 2_000 && await groupAlive(); waited += 100) await Bun.sleep(100);
  }
  return (await groupAlive())
    ? { confirmed: false, detail: `process group ${pid} survived SIGKILL` }
    : { confirmed: true, detail: `stopped process group ${pid} (every member, not only the leader)` };
}

/**
 * Whether `pid`'s environment carries this task's marker: true / false, or
 * null when this platform gives no way to read it (Windows). Linux reads
 * /proc/<pid>/environ; macOS `ps -E`, which prints the environment the
 * process was started with — exactly what the marker is.
 */
async function processCarriesTask(pid: number, taskId: string): Promise<boolean | null> {
  const marker = `${TASK_ID_ENV}=${taskId}`;
  if (process.platform === "linux") return linuxEnvironCarries(pid, marker);
  if (process.platform === "darwin") {
    const env = await macEnvironments(String(pid));
    if (env === null) return null;
    const mine = env.get(pid);
    return mine === undefined ? null : mine.includes(marker);
  }
  return null;
}

/**
 * Whether a Linux process's environment holds `marker`: true / false, or
 * null when it cannot be read. A process whose main thread has exited (a
 * zombie leader with live workers) refuses /proc/<pid>/environ, but each
 * thread exposes the same environment under /proc/<pid>/task/<tid>/, so
 * those are consulted before giving up.
 */
export function linuxEnvironCarries(
  pid: number,
  marker: string,
  // Injectable for tests: the zombie-main-thread shapes cannot be produced
  // on demand from Bun, but their /proc readings can be.
  fs: { read: (path: string) => string; list: (path: string) => string[] } = {
    read: (p) => readFileSync(p, "utf-8"),
    list: (p) => readdirSync(p),
  },
): boolean | null {
  /**
   * One environ reading: true / false, or null when it says nothing. An
   * EMPTY read is "nothing", not "no marker": since Linux 6.12 an exited
   * main thread can return a successful zero-byte read, and taking that as
   * a definite "absent" would skip the workers that still carry it.
   */
  const reading = (path: string): boolean | null => {
    try {
      const text = fs.read(path);
      return text.length === 0 ? null : text.split("\0").includes(marker);
    } catch {
      return null;
    }
  };
  const main = reading(`/proc/${pid}/environ`);
  if (main !== null) return main;
  // The main thread gave no answer: every thread shares the process's
  // environment, so ask each one. Any marker wins; a definite absence only
  // counts when no thread carries it; nothing readable stays inconclusive.
  let tids: string[];
  try { tids = fs.list(`/proc/${pid}/task`); } catch { return null; }
  let sawAbsent = false;
  for (const tid of tids) {
    const r = reading(`/proc/${pid}/task/${tid}/environ`);
    if (r === true) return true;
    if (r === false) sawAbsent = true;
  }
  return sawAbsent ? false : null;
}

/**
 * The environment part of macOS `ps -E` output, per pid.
 *
 * `ps -E` appends the environment to the command line in one column, so a
 * marker typed into a process's ARGUMENTS would look like one in its
 * environment. Asking a second time without -E gives the command line
 * alone; the environment is what -E added after it. A row whose two
 * readings do not line up (the process changed in between) is left out
 * rather than guessed at.
 */
async function macEnvironments(pidArg: string | null): Promise<Map<number, string[]> | null> {
  const sel = pidArg === null ? ["-A"] : ["-p", pidArg];
  const [withEnv, plain] = await Promise.all([
    psOutput(["ps", ...sel, "-E", "-ww", "-o", "pid=,command="]),
    psOutput(["ps", ...sel, "-ww", "-o", "pid=,command="]),
  ]);
  if (withEnv === null || plain === null) return null;
  const rows = (text: string) => {
    const m = new Map<number, string>();
    for (const line of text.split("\n")) {
      const r = /^\s*(\d+) (.*)$/.exec(line);
      if (r) m.set(Number(r[1]), r[2]!);
    }
    return m;
  };
  const bare = rows(plain);
  const out = new Map<number, string[]>();
  for (const [pid, full] of rows(withEnv)) {
    const cmd = bare.get(pid);
    if (cmd === undefined || !full.startsWith(cmd)) continue;
    out.set(pid, full.slice(cmd.length).trim().split(/\s+/).filter(Boolean));
  }
  return out;
}

/**
 * Windows: the real agent behind a launcher shim, and its start token, or
 * null (also on every other platform, where the recorded pid is the agent).
 *
 * An npm .cmd shim is cmd.exe running the agent; the agent can outlive it,
 * and once it has, nothing recorded at launch identified it. This walks the
 * launcher's children (through nested cmd.exe, past conhost.exe), polling
 * briefly since the shim starts the agent a moment after it starts itself,
 * and reads the agent's start time in the same PowerShell call — one
 * launch, not one per poll. Callers persist the answer only if the launcher
 * still runs afterwards, so the parent link it was read through still held.
 */
export async function agentBehindLauncher(launcherPid: number, timeoutMs = 8000): Promise<{ pid: number; token: string } | null> {
  if (process.platform !== "win32" || !Number.isInteger(launcherPid) || launcherPid <= 0) return null;
  const tries = Math.max(1, Math.ceil(timeoutMs / 300));
  const script = [
    `for ($i = 0; $i -lt ${tries}; $i++) {`,
    `  $p = ${launcherPid}; $found = $null`,
    "  for ($d = 0; $d -lt 4; $d++) {",
    "    $c = @(Get-CimInstance Win32_Process -Filter \"ParentProcessId=$p\" | Where-Object { $_.Name -ne 'conhost.exe' }) | Select-Object -First 1",
    "    if (-not $c) { break }",
    "    if ($c.Name -ieq 'cmd.exe') { $p = $c.ProcessId; continue }",
    "    $found = $c; break",
    "  }",
    "  if ($found) { $t = (Get-Process -Id $found.ProcessId -ErrorAction SilentlyContinue).StartTime; if ($t) { \"$($found.ProcessId) $($t.ToUniversalTime().Ticks)\"; exit 0 } }",
    `  if (-not (Get-Process -Id ${launcherPid} -ErrorAction SilentlyContinue)) { exit 1 }`,
    "  Start-Sleep -Milliseconds 300",
    "}",
    "exit 1",
  ].join("\n");
  try {
    const p = spawn({ cmd: ["powershell", "-NoProfile", "-NonInteractive", "-Command", script], stdout: "pipe", stderr: "ignore" });
    const out = (await new Response(p.stdout).text()).trim();
    if ((await p.exited) !== 0) return null;
    const m = /^(\d+) (\d+)$/.exec(out);
    return m ? { pid: Number(m[1]), token: `win:${m[2]}` } : null;
  } catch { return null; }
}

/**
 * Synchronous and coarse: whether `pid`, or (POSIX) a process group it led,
 * still exists at all — zombies and reused pids included. For callers that
 * only need to hold off when in doubt, such as output retention.
 */
export function pidOrGroupExists(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (isAlive(pid)) return true;
  if (process.platform === "win32") return false;
  try { process.kill(-pid, 0); return true; } catch (err) { return (err as { code?: string }).code !== "ESRCH"; }
}

/**
 * Whether the run started as `pid` may still be going — WITHOUT signalling
 * anything. On POSIX the child was the leader of its own process group, and
 * a leader that exited can leave a background child working in the group:
 * that counts. On Windows it is the process itself (a live tree under a dead
 * root cannot be enumerated there; callers add their own evidence).
 * Unreadable membership counts as running — the conservative answer.
 */
export async function runMayBeGoing(pid: number): Promise<"process" | "group" | null> {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  if (process.platform === "win32") return isAlive(pid) ? "process" : null;
  if (isAlive(pid) && !(await isZombie(pid))) return "process";
  // The leader is gone; its group may not be. Only ESRCH proves it is.
  try { process.kill(-pid, 0); } catch (err) { if ((err as { code?: string }).code === "ESRCH") return null; }
  return (await groupHasRunningMember(pid)) ? "group" : null;
}

/**
 * Whether process group `pgid` has a member that has not exited (zombies
 * excluded). When membership cannot be read at all, assume it does — the
 * conservative answer, which reports a tree as not yet confirmed gone.
 */
async function groupHasRunningMember(pgid: number): Promise<boolean> {
  // Called only after the kernel said the group EXISTS. "Gone" is claimed
  // only on positive evidence: members were seen, all of them zombies, on
  // two consecutive scans (one scan can miss a process forked after the
  // listing). Seeing no member at all contradicts the kernel — procfs can
  // hide processes — and is inconclusive, so it counts as running.
  for (let scan = 0; scan < 2; scan++) {
    const seen = await groupMemberStates(pgid);
    if (seen === null || seen.running > 0 || seen.zombies === 0) return true;
  }
  return false;
}

/** Count a group's running and zombie members; null when they cannot be read. */
async function groupMemberStates(pgid: number): Promise<{ running: number; zombies: number } | null> {
  let running = 0;
  let zombies = 0;
  if (process.platform === "linux") {
    // With hidepid, other users' processes are invisible here while the
    // kernel still counts them in the group: a scan that sees only zombies
    // proves nothing, so membership is treated as unreadable.
    if (procHidesPids()) return null;
    let entries: string[];
    try { entries = readdirSync("/proc"); } catch { return null; }
    for (const name of entries) {
      if (!/^\d+$/.test(name)) continue;
      try {
        const fields = procStatFields(Number(name));
        if (!fields || Number(fields[5 - 3]) !== pgid) continue;
        if (linuxExited(fields)) zombies++; else running++;
      } catch { /* exited meanwhile */ }
    }
    return { running, zombies };
  }
  const out = await psOutput(["ps", "-A", "-o", "pgid=,state="]);
  if (out === null) return null;
  for (const line of out.split("\n")) {
    const r = /^\s*(\d+)\s+(\S+)/.exec(line);
    if (!r || Number(r[1]) !== pgid) continue;
    if (r[2]!.startsWith("Z")) zombies++; else running++;
  }
  return { running, zombies };
}

/** Process-group id of each pid (macOS), for matching members to a group. */
async function macGroups(): Promise<Map<number, number> | null> {
  const out = await psOutput(["ps", "-A", "-o", "pid=,pgid="]);
  if (out === null) return null;
  const m = new Map<number, number>();
  for (const line of out.split("\n")) {
    const r = /^\s*(\d+)\s+(\d+)\s*$/.exec(line);
    if (r) m.set(Number(r[1]), Number(r[2]));
  }
  return m;
}

/**
 * Whether `pid` is a zombie: exited, not yet reaped. It still answers
 * `kill(pid, 0)`, so without this a dead leader looks alive and its group's
 * surviving members are never examined.
 */
async function isZombie(pid: number): Promise<boolean> {
  if (process.platform === "linux") {
    const fields = procStatFields(pid);
    return fields !== null && linuxExited(fields);
  }
  const out = await psOutput(["ps", "-o", "state=", "-p", String(pid)]);
  return out !== null && out.trim().startsWith("Z");
}

/** /proc/<pid>/stat fields from field 3 (state) on, or null. */
function procStatFields(pid: number): string[] | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf-8");
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  } catch {
    return null;
  }
}

/**
 * Whether a Linux process has really exited: state Z AND a single thread.
 * A main thread that called pthread_exit leaves the process shown as Z
 * while its worker threads (field 20, num_threads) are still running.
 */
function linuxExited(fields: string[]): boolean {
  return fields[0] === "Z" && Number(fields[20 - 3]) <= 1;
}

/** Whether /proc is mounted with hidepid, hiding other users' processes. */
function procHidesPids(): boolean {
  try {
    for (const line of readFileSync("/proc/self/mountinfo", "utf-8").split("\n")) {
      if (!/ \/proc /.test(line)) continue;
      const m = /hidepid=([^,\s]+)/.exec(line);
      // Every mode except 0/off hides something (1, 2, 4 = invisible,
      // noaccess, ptraceable, and whatever a future kernel adds).
      if (m && m[1] !== "0" && m[1] !== "off") return true;
    }
    return false;
  } catch {
    return true; // cannot tell: assume the cautious answer
  }
}

/** Whether some member of process group `pgid` carries this task's marker. */
async function groupCarriesTask(pgid: number, taskId: string): Promise<boolean> {
  const marker = `${TASK_ID_ENV}=${taskId}`;
  if (process.platform === "linux") {
    let entries: string[];
    try { entries = readdirSync("/proc"); } catch { return false; }
    for (const name of entries) {
      if (!/^\d+$/.test(name)) continue;
      try {
        const stat = readFileSync(`/proc/${name}/stat`, "utf-8");
        const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
        if (Number(fields[5 - 3]) !== pgid) continue; // field 5 = pgrp
        if (linuxEnvironCarries(Number(name), marker) === true) return true;
      } catch { /* exited meanwhile, or not ours to read */ }
    }
    return false;
  }
  if (process.platform === "darwin") {
    const [envs, groups] = await Promise.all([macEnvironments(null), macGroups()]);
    if (envs === null || groups === null) return false;
    for (const [member, env] of envs) {
      if (groups.get(member) === pgid && env.includes(marker)) return true;
    }
    return false;
  }
  return false;
}

/** Run a `ps` query; its stdout, or null when it failed. */
async function psOutput(cmd: string[]): Promise<string | null> {
  try {
    const p = spawn({ cmd, stdout: "pipe", stderr: "ignore", env: { ...process.env, LC_ALL: "C" } });
    const out = await new Response(p.stdout).text();
    return (await p.exited) === 0 ? out : null;
  } catch {
    return null;
  }
}

/**
 * When `pid` started, and whether that value is exact; null when it cannot
 * be determined. Recorded right after launch (`tasks.pid_started_at`) as the
 * process's identity, and re-read by terminateTree before it signals.
 */
export async function processStartTime(pid: number): Promise<StartTime | null> {
  try {
    if (process.platform === "win32") {
      // Ticks (100ns units since 0001-01-01 UTC), printed as an integer:
      // the full-precision value. A formatted timestamp parsed into a JS
      // Date keeps only milliseconds, and two processes started within one
      // millisecond would then compare equal.
      const p = spawn({
        cmd: ["powershell", "-NoProfile", "-NonInteractive", "-Command",
          `(Get-Process -Id ${pid}).StartTime.ToUniversalTime().Ticks`],
        stdout: "pipe", stderr: "ignore",
      });
      const out = (await new Response(p.stdout).text()).trim();
      if ((await p.exited) !== 0 || !/^\d+$/.test(out)) return null;
      const UNIX_EPOCH_TICKS = 621_355_968_000_000_000n;
      return { at: Number((BigInt(out) - UNIX_EPOCH_TICKS) / 10_000n), token: `win:${out}`, exact: true };
    }
    // Linux: read /proc directly. Minimal images (Debian slim, distroless,
    // most CI containers) ship no `ps` at all, and without a start time a
    // cancel must refuse to signal — so depending on procps would make
    // cancellation silently unconfirmable exactly where agents often run.
    if (process.platform === "linux") {
      const fromProc = linuxStartTime(pid);
      if (fromProc !== null) return fromProc;
    }
    // `lstart` is an absolute timestamp, in whole seconds, that both procps
    // and BSD ps (macOS) support — unlike an elapsed time it reads the same
    // on every call, but it is rounded, so it is never sufficient alone.
    const out = await psOutput(["ps", "-o", "lstart=", "-p", String(pid)]);
    const at = out === null ? null : parseLstart(out);
    return at === null ? null : { at, token: `lstart:${out!.trim()}`, exact: false };
  } catch {
    return null;
  }
}

/**
 * Process start time from /proc, in unix ms. Field 22 of /proc/<pid>/stat is
 * the start time in clock ticks since boot, and /proc/stat's `btime` is the
 * boot time in seconds. Ticks are USER_HZ, which the kernel fixes at 100 for
 * the userspace ABI on every mainstream architecture. The comm field (2) may
 * contain spaces and parentheses, so fields are counted after the LAST ')'.
 */
function linuxStartTime(pid: number): StartTime | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf-8");
    const after = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    const raw = after[22 - 3]; // fields 3.. follow the comm
    const btime = /^btime\s+(\d+)$/m.exec(readFileSync("/proc/stat", "utf-8"))?.[1];
    if (!raw || !/^\d+$/.test(raw) || !btime) return null;
    // Identity = this boot + start ticks since boot. NOT btime: the kernel
    // recomputes it when the wall clock is corrected, which would make a
    // task launched before an NTP step look like a different process.
    // btime only feeds the human-readable `at`.
    let boot = "";
    try { boot = readFileSync("/proc/sys/kernel/random/boot_id", "utf-8").trim(); } catch { /* older kernels */ }
    // Without a boot id, start ticks only identify a process within one
    // boot — across a reboot a reused pid can have the same tick — so the
    // token is then not exact, and the task marker is required as well.
    return { at: Number(btime) * 1000 + Number(raw) * 10, token: `linux:${boot || "unknown-boot"}:${raw}`, exact: boot !== "" };
  } catch {
    return null;
  }
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** Parse ps `lstart` ("Sun Nov 29 19:22:15 2026", local time, C locale) to unix ms. Exported for tests. */
export function parseLstart(s: string): number | null {
  const m = /^\w{3}\s+(\w{3})\s+(\d{1,2})\s+(\d{1,2}):(\d{2}):(\d{2})\s+(\d{4})$/.exec(s.trim());
  if (!m) return null;
  const month = MONTHS.indexOf(m[1]!);
  if (month < 0) return null;
  return new Date(Number(m[6]), month, Number(m[2]), Number(m[3]), Number(m[4]), Number(m[5])).getTime();
}

/**
 * Generate a unique output file path under the given output dir.
 * Pattern: `<outputDir>/<taskId>-<random>.log`.
 */
export function makeOutputFile(outputDir: string, taskId: string): string {
  return join(outputDir, `${taskId}-${randomUUID().slice(0, 8)}.log`);
}

/**
 * Convert a possibly-relative path to absolute, resolving symlinks if they
 * exist. Used only for canonicalization — see security/paths.ts for the
 * authoritative version. This is a small helper exposed for platform/spawn
 * callers that need a realpath for safety.
 */
export function safeRealpath(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}

/**
 * Re-export tmpdir so callers don't have to import from `node:os` just for
 * the few places we need a temp path.
 */
export function tmpDir(): string {
  return tmpdir();
}

/**
 * Re-export basename for symmetry with dirname usage above.
 */
export { basename };
