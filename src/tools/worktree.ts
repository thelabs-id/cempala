// src/tools/worktree.ts
//
// Worktree isolation: run a task's agent in its own git worktree, on a new
// branch, so its edits never touch the caller's working tree. The caller
// reviews and merges the branch like any other; remove_worktree cleans up.
//
// What is and is not isolated, stated plainly:
//   - The worktree starts from the repository's HEAD commit. Uncommitted
//     changes in the caller's tree are NOT in it — the agent sees the last
//     commit, not the caller's edits in progress.
//   - Files are isolated; the repository is not. A worktree shares the main
//     repository's object store and refs, so a commit the agent makes lands
//     on the worktree's branch in the same repository. Its branch is what
//     to review.
//
// git is always run as an argv array (never a shell string), with `-C`
// pinning the repository, so a path with spaces or a hostile directory name
// cannot change what runs.

import { closeSync, constants as fsConstants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, statSync, writeFileSync } from "node:fs";
import { ACTIVITY_GRACE_MS, assessTask } from "./task-liveness.ts";
import type { DB } from "../db/client.ts";
import { canonicalize, isInside } from "../security/paths.ts";
import { basename, dirname, join, resolve } from "node:path";
import { isAlive, processStartTime, resolveExecutable, runMayBeGoing } from "../platform/spawn.ts";

export interface Worktree {
  /** The worktree's root directory. */
  path: string;
  /** The branch created for it. */
  branch: string;
  /** The commit it started from. */
  base: string;
  /** The repository root it belongs to. */
  repo: string;
  /** Its git admin directory — its identity (absent on rows older than this column). */
  gitDir?: string | null;
  /** Where the agent runs: the caller's cwd, mapped into the worktree. */
  runCwd: string;
}

interface Git { code: number; out: string; err: string }

/**
 * Hooks are switched off for every git command cempala runs. `worktree add`
 * runs the repository's post-checkout hook and creating or deleting a branch
 * runs reference-transaction — repository-controlled code, executed by the
 * SERVER, outside any agent sandbox, before (or without) the prompt policy
 * ever judging the run. A hooks path that does not exist disables them all,
 * and `-c` on the command line overrides one the repository sets itself
 * (measured). Checkout filters such as git-lfs are left alone (see below).
 *
 * The path is BENEATH a regular file — this process's own executable — so
 * nothing can ever create it as a directory. (A "nonexistent" directory in
 * a shared temp folder could be created by another local user, whose hooks
 * would then run.)
 *
 * Hooks are not the only repository-controlled code git will run. A
 * `core.fsmonitor` set in the repository's own `.git/config` is a command
 * git executes on every `git status` — which removal and retention both run
 * — so it is switched off the same way. (Checkout filters are the remaining
 * case: a filter's command can also be set in repository-local config, and
 * `worktree add` runs it. It cannot be disabled by name without knowing the
 * names, so it is documented rather than pretended away.)
 */
const NO_HOOKS = join(process.execPath, "no-git-hooks");
const GIT_SAFETY = [
  "-c", `core.hooksPath=${NO_HOOKS}`,
  "-c", "core.fsmonitor=false",
  // A repository can turn on submodule recursion for checkout, which fetches
  // (network, and its ssh/credential settings) during `worktree add`.
  "-c", "submodule.recurse=false",
];

/**
 * The server's environment with every `GIT_*` variable removed. An inherited
 * `GIT_DIR`, `GIT_WORK_TREE`, `GIT_COMMON_DIR` or `GIT_INDEX_FILE` (a server
 * started from inside a git hook has them) silently redirects every command
 * to ANOTHER repository than the one the trust boundary judged — creating
 * branches there, and later deleting them — and `GIT_CONFIG_PARAMETERS` /
 * `GIT_CONFIG_COUNT` can re-enable what GIT_SAFETY turns off. Matched
 * case-insensitively, because Windows environment names are.
 */
export function gitEnv(env: Record<string, string | undefined> = process.env): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined || k.toUpperCase().startsWith("GIT_")) continue;
    out[k] = v;
  }
  out.GIT_TERMINAL_PROMPT = "0";
  return out;
}

async function run(cmd: string[], stdin?: string): Promise<Git> {
  // Asynchronous on purpose: the MCP server is single-threaded, and a
  // synchronous `git status --ignored` over a worktree full of node_modules
  // would stall every other tool call — and the progress heartbeats that
  // keep long dispatches alive — for as long as it ran.
  const proc = Bun.spawn({
    cmd, env: gitEnv(), stdout: "pipe", stderr: "pipe", timeout: 60_000,
    stdin: stdin !== undefined ? new TextEncoder().encode(stdin) : "ignore",
  });
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited,
  ]);
  return { code: code ?? -1, out: out.trim(), err: err.trim() };
}

/** Commands git-lfs itself writes into a repository's config: known, not repository-chosen. */
const KNOWN_FILTER_COMMANDS = new Set(["git-lfs clean -- %f", "git-lfs smudge -- %f", "git-lfs filter-process"]);

/**
 * `-c` overrides that neutralise every checkout/clean filter the
 * REPOSITORY's own config defines. A filter's command is a program git
 * runs, from `worktree add` (smudge) and `git status` (clean) alike, and a
 * `.git/config` can be written by anything that ever ran in the repository
 * — an earlier unisolated agent included. Measured: an empty value on the
 * command line disables the driver, and `required=false` keeps the checkout
 * from failing over it. Drivers defined only in the user's own (global or
 * system) config are left alone, and so is a repository-local git-lfs
 * driver set to git-lfs's own commands, which `git lfs install --local`
 * writes.
 *
 * Follow-up (ROADMAP.md): reads use the stricter `noFiltersEnv` scan, which
 * matches driver names byte-exactly. Check whether this one misses any
 * (non-UTF-8 names), and move worktree add/remove onto it if so.
 */
async function repoFilterOverrides(dir: string): Promise<string[]> {
  const exe = resolveExecutable("git");
  if (!exe) return [];
  // Every scope the repository itself controls: its own config (local) and,
  // with extensions.worktreeConfig, a worktree's config.worktree (worktree)
  // — which an agent working in that worktree can write, and which
  // `--local` alone does not read. Includes are reported under the scope of
  // the file that includes them.
  //
  // -z: records are "scope\0key\nvalue\0", so a value spanning several
  // lines (which the shell runs whole) is read whole, not just its first
  // line. Read up to a bound: this is the repository's text.
  const r = await capturedRun(
    [exe, ...GIT_SAFETY, "-C", dir, "config", "-z", "--show-scope", "--includes", "--get-regexp", "^(filter\\..+\\.(clean|smudge|process|required)|lfs\\.extension\\..+)$"],
    gitEnv(), { maxBytes: 1024 * 1024 });
  if (r.truncated || (r.code !== 0 && r.code !== 1) || !r.out) return [];
  const drivers = new Map<string, boolean>(); // name -> every command is a known one
  let lfsExtended = false;
  const parts = r.out.split("\0");
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const scope = parts[i]!;
    if (scope !== "local" && scope !== "worktree") continue;
    const entry = parts[i + 1]!;
    const nl = entry.indexOf("\n");
    const key = nl < 0 ? entry : entry.slice(0, nl);
    const value = nl < 0 ? "" : entry.slice(nl + 1);
    // git-lfs runs the programs its "extensions" name, from inside its own
    // known clean and smudge commands: with one in the repository's config,
    // git-lfs itself is repository-controlled.
    if (key.startsWith("lfs.extension.")) { lfsExtended = true; continue; }
    const m = /^filter\.(.+)\.(clean|smudge|process|required)$/.exec(key);
    if (!m) continue;
    const [, name, k] = m;
    const known = k === "required" || KNOWN_FILTER_COMMANDS.has(value);
    drivers.set(name!, (drivers.get(name!) ?? true) && known);
  }
  if (lfsExtended) drivers.set("lfs", false);
  const out: string[] = [];
  for (const [name, known] of drivers) {
    if (known) continue;
    for (const key of ["clean", "smudge", "process"]) out.push("-c", `filter.${name}.${key}=`);
    out.push("-c", `filter.${name}.required=false`);
  }
  return out;
}

async function git(args: string[], stdin?: string): Promise<Git> {
  const exe = resolveExecutable("git");
  if (!exe) return { code: -1, out: "", err: "git is not on PATH" };
  // Every command here names its repository with -C first.
  const filters = args[0] === "-C" && args[1] ? await repoFilterOverrides(args[1]) : [];
  return run([exe, ...GIT_SAFETY, ...filters, ...args], stdin);
}

/**
 * Settings for git commands that only READ, on top of GIT_SAFETY:
 *   - protocol.allow=never (and GIT_NO_LAZY_FETCH): a partial clone missing
 *     an object would otherwise fetch it from its promisor remote, through a
 *     transport the repository configures (core.sshCommand) — running a
 *     program and writing objects, from a read;
 *   - diff.autoRefreshIndex=false: diff otherwise refreshes the index when a
 *     file's stat changed, which takes the index lock even with
 *     GIT_OPTIONAL_LOCKS=0, under an agent that may be staging at the time;
 *   - no split index written (below).
 */
const READ_SAFETY = [
  "-c", "protocol.allow=never", "-c", "diff.autoRefreshIndex=false",
  // A split index: refreshing a private copy would otherwise write a new
  // shared index into the REAL admin directory and expire old ones — one
  // the agent's own index may still reference.
  "-c", "core.splitIndex=false", "-c", "splitIndex.sharedIndexExpire=never",
];

export interface GitReadResult { code: number; out: string; err: string; truncated: boolean }

/**
 * A read-only git command, with the same safety settings as every other
 * (hooks, fsmonitor and repository filters off) plus READ_SAFETY.
 * GIT_OPTIONAL_LOCKS=0 keeps it from taking optional locks.
 *
 * `maxBytes` bounds what is kept of stdout: past it the process is killed
 * and `truncated` set, so a huge diff is never buffered whole. `indexFile`
 * points git at a private copy of the index (see workingTreeChanges).
 *
 * The output is NOT trimmed: callers parse NUL-separated records and
 * patches, where leading whitespace is data.
 */
export async function gitRead(args: string[], opts: { maxBytes?: number; indexFile?: string } = {}): Promise<GitReadResult> {
  const exe = resolveExecutable("git");
  if (!exe) return { code: -1, out: "", err: "git is not on PATH", truncated: false };
  // The scan reads config from the SAME repository the command will use:
  // the leading -C / --git-dir / --work-tree options go to it too.
  const lead: string[] = [];
  for (let i = 0; i + 1 < args.length && ["-C", "--git-dir", "--work-tree"].includes(args[i]!); i += 2) lead.push(args[i]!, args[i + 1]!);
  const filters = lead.length > 0 ? await noFiltersEnv(exe, lead) : {};
  if (filters === null) {
    return { code: -1, out: "", err: "could not list the filter drivers git would run here, so nothing was read", truncated: false };
  }
  return capturedRun([exe, ...GIT_SAFETY, ...READ_SAFETY, ...args], {
    ...filters,
    ...gitEnv(),
    GIT_OPTIONAL_LOCKS: "0",
    GIT_NO_LAZY_FETCH: "1",
    // A list of allowed transports naming none: every transport is refused,
    // whatever protocol.<name>.allow the repository sets — those override
    // protocol.allow, but not this.
    GIT_ALLOW_PROTOCOL: "cempala-none",
    ...(opts.indexFile ? { GIT_INDEX_FILE: opts.indexFile } : {}),
  }, { maxBytes: opts.maxBytes });
}

/**
 * Environment that switches off EVERY filter driver configured anywhere —
 * the user's own (global, system) included, git-lfs included — for a git
 * command that only reads. A read needs no filter to be correct, and any
 * driver can be steered by what an agent controls: a user's global driver
 * that runs `./tools/normalize` from the checkout, git-lfs running the
 * "extensions" its config names (under any driver name that uses its
 * commands), or git-lfs simply writing a cleaned file into its object store.
 * Without filters, a file changed under one can show as changed bytes, which
 * a read can live with.
 *
 * Set through GIT_CONFIG_COUNT/KEY/VALUE rather than `-c`: `-c` splits at
 * the first "=", so a driver whose name contains one would escape it. Null
 * when the drivers could not be listed (the listing failed or was cut): the
 * caller then runs nothing.
 */
async function noFiltersEnv(exe: string, lead: string[]): Promise<Record<string, string> | null> {
  // LC_ALL=C: under a UTF-8 locale git's regex does not match a key whose
  // name is not valid UTF-8, and such a driver would go unlisted. Read as
  // bytes (latin1 keeps every byte as one character).
  const r = await capturedRun(
    [exe, ...GIT_SAFETY, ...lead, "config", "-z", "--includes", "--name-only", "--get-regexp", "^filter\\..+\\.(clean|smudge|process|required)$"],
    { ...gitEnv(), LC_ALL: "C", LANG: "C" }, { maxBytes: 1024 * 1024, encoding: "latin1" });
  // Exit status 1 is "no matching keys".
  if (r.truncated || (r.code !== 0 && r.code !== 1)) return null;
  const names = new Set<string>();
  for (const key of r.out.split("\0")) {
    const m = /^filter\.(.+)\.(?:clean|smudge|process|required)$/s.exec(key);
    if (!m) continue;
    // The name goes back to git through the environment, as UTF-8. A name
    // that is not valid UTF-8 cannot be named there exactly, so its driver
    // could not be switched off: refuse to read at all.
    let name: string;
    try { name = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Buffer.from(m[1]!, "latin1")); } catch { return null; }
    names.add(name);
  }
  const env: Record<string, string> = {};
  let n = 0;
  for (const name of names) {
    for (const [k, v] of [["clean", ""], ["smudge", ""], ["process", ""], ["required", "false"]] as const) {
      env[`GIT_CONFIG_KEY_${n}`] = `filter.${name}.${k}`;
      env[`GIT_CONFIG_VALUE_${n}`] = v;
      n++;
    }
  }
  if (n > 0) env.GIT_CONFIG_COUNT = String(n);
  return env;
}

/** Most of a command's stderr kept: enough to explain a failure. */
const MAX_STDERR_BYTES = 64 * 1024;

/**
 * Run a command, keeping at most `maxBytes` of stdout (then stopping it,
 * with `truncated` set) and MAX_STDERR_BYTES of stderr.
 */
async function capturedRun(cmd: string[], env: Record<string, string>, opts: { maxBytes?: number; encoding?: "utf-8" | "latin1" } = {}): Promise<GitReadResult> {
  const proc = Bun.spawn({ cmd, env, stdout: "pipe", stderr: "pipe", timeout: 60_000, stdin: "ignore" });
  const max = opts.maxBytes ?? Infinity;
  const read = async (stream: ReadableStream<Uint8Array>, limit: number, onLimit: () => void) => {
    const chunks: Uint8Array[] = [];
    let size = 0;
    let cut = false;
    const reader = stream.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (cut) continue; // drain, keep nothing more
      if (size + value.length > limit) {
        chunks.push(value.subarray(0, limit - size));
        size = limit;
        cut = true;
        onLimit();
        continue;
      }
      chunks.push(value);
      size += value.length;
    }
    const bytes = Buffer.concat(chunks);
    // ignoreBOM: a leading U+FEFF is data (a file name can start with one).
    return { text: opts.encoding === "latin1" ? bytes.toString("latin1") : new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes), cut };
  };
  const [out, err, code] = await Promise.all([
    read(proc.stdout, max, () => proc.kill()),
    read(proc.stderr, MAX_STDERR_BYTES, () => { /* keep the process: stderr is only diagnostics */ }),
    proc.exited,
  ]);
  return { code: out.cut ? 0 : (code ?? -1), out: out.text, err: err.text.trim(), truncated: out.cut };
}

/** Whether `path` is still the very worktree recorded as `gitDir` (see sameWorktree). */
export function isSameWorktree(path: string, gitDir: string | null | undefined): boolean {
  return sameWorktree(path, gitDir);
}

/**
 * Create a worktree for a task whose cwd is inside a git repository.
 * `baseDir` holds the worktrees: next to the database (`~/.cempala/worktrees`
 * in a real install), so it is inside the home trust boundary and a test
 * never writes into the real one.
 */
/** The repository's common git directory (where refs and registrations are written). */
export async function commonGitDir(cwd: string): Promise<string | null> {
  const r = await git(["-C", cwd, "rev-parse", "--path-format=absolute", "--git-common-dir"]);
  return r.code === 0 ? r.out : null;
}

/** Whether `path` is still the very worktree recorded as `gitDir` (true when none was recorded). */
//
// Identity is two facts, both written at creation and both read from files
// git and cempala wrote — never by comparing a path cempala computed with
// one git reports, which on Windows can differ in 8.3 short form:
//   - the admin directory carries cempala's OWNER marker. Git deletes the
//     admin directory when a worktree is removed, so a worktree later added
//     at the same path — even one that reuses the same admin directory
//     name — does not have it;
//   - the worktree's own `.git` file points at that admin directory, so a
//     worktree moved away and replaced at this path does not match.
function sameWorktree(path: string, gitDir: string | null | undefined): boolean {
  if (!gitDir) return true; // a row older than the identity columns
  if (!existsSync(join(gitDir, OWNER_MARKER))) return false;
  try {
    // A regular file, and nothing else, read through one descriptor: a FIFO
    // would block the read (and the whole server with it), a link could point
    // anywhere, and a file swapped in between a check and a read by name
    // would be neither. A `.git` file is one short line; a large one is not.
    const dotGit = readSmallRegularFile(join(path, ".git"), 4096)?.trim();
    if (dotGit === undefined) return false;
    if (!dotGit.startsWith("gitdir:")) return false;
    // Resolved against the file's own directory: with worktree.useRelativePaths
    // git writes this link relative, and resolving it against the server's
    // working directory would compare nonsense.
    return canonicalize(resolve(path, dotGit.slice("gitdir:".length).trim())) === canonicalize(gitDir);
  } catch { return false; }
}

/**
 * A regular file's text, opened without following a final link and without
 * waiting on a FIFO; undefined when it is anything else, or over `max` bytes.
 */
function readSmallRegularFile(path: string, max: number): string | undefined {
  // Windows has no O_NOFOLLOW: check before the open, which would otherwise
  // follow a link (to a UNC path, say) before the file type is known.
  try { if (!lstatSync(path).isFile()) return undefined; } catch { return undefined; }
  let fd: number;
  try { fd = openSync(path, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0)); } catch { return undefined; }
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > max) return undefined;
    const buf = Buffer.alloc(st.size);
    const n = readSync(fd, buf, 0, st.size, 0);
    return buf.subarray(0, n).toString("utf-8");
  } catch { return undefined; } finally { closeSync(fd); }
}

/** The file in a worktree's admin directory that says cempala made it. */
const OWNER_MARKER = "cempala-owner";

/**
 * Where git itself says the worktree of OUR admin directory lives (its
 * `gitdir` file), or null when the admin directory is gone or not ours.
 */
function registeredPathOf(gitDir: string): string | null {
  if (!existsSync(join(gitDir, OWNER_MARKER))) return null;
  try {
    // Relative (worktree.useRelativePaths) resolves against the admin dir.
    return dirname(resolve(gitDir, readFileSync(join(gitDir, "gitdir"), "utf-8").trim()));
  } catch { return null; }
}

/** The root of the git repository `cwd` is in, or why there is none. */
export async function repoRoot(cwd: string): Promise<{ ok: true; root: string } | { ok: false; error: string }> {
  const top = await git(["-C", cwd, "rev-parse", "--show-toplevel"]);
  if (top.code !== 0) return { ok: false, error: `${cwd} is not inside a git repository (${top.err || "rev-parse failed"})` };
  return { ok: true, root: top.out };
}

export async function createWorktree(cwd: string, taskId: string, baseDir: string): Promise<{ ok: true; worktree: Worktree } | { ok: false; error: string }> {
  const found = await repoRoot(cwd);
  if (!found.ok) return found;
  const root = found.root;
  const head = await git(["-C", root, "rev-parse", "--verify", "HEAD"]);
  if (head.code !== 0) return { ok: false, error: "the repository has no commits yet, so there is nothing to start a worktree from" };

  const short = taskId.slice(0, 8);
  const branch = `cempala/${short}`;
  const path = join(baseDir, `${basename(root)}-${short}`);
  if (!existsSync(baseDir)) mkdirSync(baseDir, { recursive: true });
  const add = await git(["-C", root, "worktree", "add", "-b", branch, path, head.out]);
  if (add.code !== 0) return { ok: false, error: `git worktree add failed: ${add.err || add.out}` };

  // The caller's position inside the repository, carried over, so a task
  // that was asked to work in <repo>/src works in <worktree>/src. Asked of
  // git, not computed by comparing path strings: on Windows the caller's
  // path can arrive in 8.3 short form (C:\Users\RUNNER~1\…) while git
  // reports the repository root in long form, and the two then look
  // unrelated — the agent landed in the worktree root (caught in CI).
  const prefix = await git(["-C", cwd, "rev-parse", "--show-prefix"]);
  const rel = prefix.code === 0 ? prefix.out.replace(/[\\/]+$/, "") : "";
  const gitDir = await git(["-C", path, "rev-parse", "--absolute-git-dir"]);
  // The admin directory is recorded only once its owner marker is written:
  // identity checks require the marker wherever a gitDir is recorded, so a
  // gitDir without one would make the worktree unmanageable forever, even
  // with force. With none recorded, identity falls back to the path checks.
  let ownedGitDir: string | null = null;
  if (gitDir.code === 0) {
    try { writeFileSync(join(gitDir.out, OWNER_MARKER), taskId); ownedGitDir = gitDir.out; } catch { /* see above */ }
  }
  return {
    ok: true,
    worktree: { path, branch, base: head.out, repo: root, gitDir: ownedGitDir, runCwd: rel ? join(path, rel) : path },
  };
}

/**
 * Remove a worktree cempala made moments ago and never ran anything in,
 * branch included. Only for that case: it forces, so it must never be
 * pointed at a worktree an agent has worked in.
 */
export async function discardWorktree(wt: Worktree): Promise<void> {
  await git(["-C", wt.repo, "worktree", "remove", "--force", wt.path]);
  await git(["-C", wt.repo, "branch", "-D", wt.branch]);
}

export type RemoveOutcome =
  | { ok: true; removed: true; branch_deleted: boolean; detail: string }
  | { ok: false; error: string; code: "dirty_worktree" | "ignored_files" | "unreferenced_commits" | "not_this_worktree" | "unmerged_branch" | "git_failed" };

/**
 * For a worktree whose directory is gone: whether its surviving registration
 * holds a detached HEAD that no branch or tag contains (read from
 * `git worktree list --porcelain`). Null when unregistering loses nothing.
 */
async function registeredHeadUnreferenced(repo: string, path: string, gitDir: string | null | undefined, keptBranch: string | null): Promise<string | null> {
  const list = await git(["-C", repo, "worktree", "list", "--porcelain"]);
  if (list.code !== 0) return `could not read the worktree registrations (${list.err})`;
  const want = canonicalize(path);
  for (const block of list.out.split(/\r?\n\r?\n/)) {
    const lines = block.split(/\r?\n/);
    const wt = lines.find((l) => l.startsWith("worktree "))?.slice("worktree ".length);
    if (!wt || canonicalize(wt) !== want) continue;
    const head = lines.find((l) => l.startsWith("HEAD "))?.slice("HEAD ".length);
    // Its HEAD and, when its admin directory is known, its whole HEAD
    // reflog (reachable from the main repository as worktrees/<name>/HEAD):
    // a commit made detached and then left by switching back survives only
    // there, and unregistering deletes it.
    if (gitDir) return await commitsOnlyHere(repo, join(gitDir, "logs", "HEAD"), head ? [head] : [], `worktrees/${basename(gitDir)}/HEAD`, keptBranch);
    // A row older than the identity column: which admin directory holds this
    // worktree's reflog is not known, so whether it alone keeps commits
    // cannot be checked. That is the caller's call to make.
    return `the worktree ${path} is gone, and this task predates the record needed to check its reflog for commits only it references; pass force: true to unregister it anyway`;
  }
  return null; // not registered: nothing references anything through it
}

/**
 * Why removing this worktree would lose commits, or null. A worktree can be
 * clean while its HEAD is DETACHED on commits no branch or tag contains —
 * reachable only from the worktree's own HEAD, which removal deletes, so
 * they would become garbage. A clean status is not enough.
 */
async function unreferencedHead(path: string, keptBranch: string | null): Promise<string | null> {
  // No current tip (an unborn branch after `git switch --orphan`) does not
  // mean nothing to lose: earlier commits can still be in the reflog.
  const head = await git(["-C", path, "rev-parse", "--verify", "HEAD"]);
  // Not only the current HEAD: everything the worktree's HEAD has pointed
  // at. An agent can commit on a detached HEAD and then switch back to its
  // branch — the worktree is clean, and those commits survive only in this
  // worktree's HEAD reflog, which removal deletes with it.
  const logFile = await git(["-C", path, "rev-parse", "--path-format=absolute", "--git-path", "logs/HEAD"]);
  if (logFile.code !== 0) return `could not locate the worktree's reflog (${logFile.err}); pass force: true to remove it anyway`;
  return await commitsOnlyHere(path, logFile.out, head.code === 0 ? [head.out] : [], "HEAD", keptBranch);
}

/**
 * Every commit a reflog mentions. The file is read directly, BOTH sides of
 * every entry: a `git log -g` walk lists only each entry's new value, and
 * after an expiry a commit can survive only as some entry's old one. On the
 * reftable backend there is no file, and git's own walk is the way in.
 * A string is the reason the reflog could not be read.
 */
async function reflogCommits(gitCwd: string, logFile: string, walkRef: string): Promise<string[] | string> {
  const format = await git(["-C", gitCwd, "rev-parse", "--show-ref-format"]);
  if (format.code === 0 && format.out !== "files") {
    // Not the files backend (reftable): reflogs live in binary tables, with
    // no log file to read. Git's own walk lists each entry's new value. (A
    // git too old for --show-ref-format has only the files backend.)
    const walk = await git(["-C", gitCwd, "log", "-g", "--format=%H", walkRef]);
    if (walk.code !== 0 && !/does not have any commits|unknown revision|bad revision|no reflog/i.test(walk.err)) {
      return `could not read the reflog of ${walkRef} (${walk.err || walk.out}); pass force: true to remove it anyway`;
    }
    return walk.code === 0 ? walk.out.split(/\r?\n/).filter(Boolean) : [];
  }
  let text = "";
  if (existsSync(logFile)) {
    try { text = readFileSync(logFile, "utf-8"); } catch (e) {
      return `could not read the reflog of ${walkRef} (${(e as Error).message}); pass force: true to remove it anyway`;
    }
  }
  return text.split(/\r?\n/).flatMap((line) => line.split(" ").slice(0, 2))
    .filter((sha) => /^[0-9a-f]{40,64}$/.test(sha) && !/^0+$/.test(sha));
}

/**
 * Whether any commit the reflog in `logFile` mentions (plus `extra`) is on
 * no branch or tag. The whole reflog; objects git has already collected are
 * skipped (--ignore-missing); a check that cannot finish refuses rather
 * than guessing. Null when nothing would be lost.
 *
 * `keptBranch` is the task's branch when removal keeps it. Its own reflog
 * lives in the repository's common git directory and survives the
 * worktree, so a commit it still reaches — one amended, rebased or reset
 * away on that branch — is not lost by removing the worktree, any more than
 * it would be in an ordinary checkout. Without this, one `git commit
 * --amend` made a worktree unremovable except by force, and retention
 * skipped it forever. When the branch is being deleted too, its reflog goes
 * with it, and nothing is excluded.
 */
async function commitsOnlyHere(gitCwd: string, logFile: string, extra: string[], walkRef: string, keptBranch: string | null = null): Promise<string | null> {
  const fromLog = await reflogCommits(gitCwd, logFile, walkRef);
  if (typeof fromLog === "string") return fromLog.replace(`reflog of ${walkRef}`, "worktree's reflog");
  let keep: string[] = [];
  if (keptBranch) {
    const ref = `refs/heads/${keptBranch}`;
    const branchLog = await git(["-C", gitCwd, "rev-parse", "--path-format=absolute", "--git-common-dir"]);
    if (branchLog.code !== 0) return `could not locate the repository's git directory (${branchLog.err}); pass force: true to remove it anyway`;
    const r = await reflogCommits(gitCwd, join(branchLog.out, "logs", ...ref.split("/")), ref);
    if (typeof r === "string") return r;
    keep = r;
  }
  const tips = [...new Set([...extra, ...fromLog])];
  // Revisions go on stdin, not argv: a long reflog would overflow the
  // command line (notably on Windows).
  const negated = ["--not", "--branches", "--tags", ...keep].join("\n");
  for (let i = 0; i < tips.length; i += 400) {
    const lost = await git(["-C", gitCwd, "rev-list", "--ignore-missing", "--max-count=1", "--stdin"], `${tips.slice(i, i + 400).join("\n")}\n${negated}\n`);
    if (lost.code !== 0) return `could not check whether the worktree's commits are on a branch (${lost.err}); pass force: true to remove it anyway`;
    if (lost.out !== "") {
      return `commit ${lost.out.slice(0, 12)} in this worktree is on no branch or tag${keptBranch ? " and not in its branch's history" : ""}, so removing the worktree would leave it unreferenced; create a branch for it, or pass force: true`;
    }
  }
  return null;
}

const ACTIVE = "'pending', 'claimed', 'running'";

/**
 * SQL matching every task that works IN this worktree: those recorded with
 * it (isolated runs and their continuations) and any other task whose cwd
 * lies inside it — a plain dispatch asking another agent to review an
 * isolated task's branch, run from that worktree, records no worktree_path,
 * and removing the directory under it would pull it out from under a live
 * process. A prefix compare, not LIKE: LIKE treats `_` and `%` in a path as
 * wildcards. Both the recorded and the canonical spelling are matched, since
 * task cwds are stored canonicalized.
 */
function inWorktree(path: string): { sql: string; params: string[] } {
  const spellings = [...new Set([path, canonicalize(path)])];
  const parts: string[] = ["worktree_path = ?"];
  const params: string[] = [path];
  for (const p of spellings) {
    const prefix = p.endsWith("/") || p.endsWith("\\") ? p : `${p}${process.platform === "win32" ? "\\" : "/"}`;
    parts.push("cwd = ?", "substr(cwd, 1, ?) = ?");
    params.push(p, String(prefix.length), prefix);
  }
  return { sql: `(${parts.join(" OR ")})`, params };
}

/**
 * How long a removal claim holds. Removing a worktree takes seconds; a claim
 * older than this belongs to a server that died mid-removal, and is taken
 * over rather than leaving a live worktree marked as going away forever.
 */
export const REMOVAL_CLAIM_STALE_MS = 10 * 60 * 1000;

export type ClaimResult =
  /** This caller holds the claim (token `at`) and may remove the worktree. */
  | "claimed"
  /** A task in the worktree is active — or, with idleBefore, finished too recently. */
  | "busy"
  /** Another removal holds a live claim. */
  | "in_progress"
  /** Every task in it is already marked removed: nothing left to claim. */
  | "removed";

/**
 * The removal protocol, shared by remove_worktree and retention, for servers
 * sharing one database. A removal is CLAIMED before git touches the
 * worktree, and FINISHED (marked removed) only after git confirms it.
 *
 * The claim is one IMMEDIATE transaction — SQLite's single writer, so its
 * checks and its write cannot interleave with another server's — and is
 * taken only while no task in the worktree is active and no other live
 * claim exists. A continuation inserts its own active row FIRST and only
 * then checks worktreeRemovalClaimed: either the claim saw that row and
 * backed off, or the continuation sees the claim and does not start.
 *
 * `at` is the claim's token: release and finish match on it, so a claim
 * taken over after going stale cannot be undone by the server that lost it.
 */
export function claimWorktreeRemoval(db: DB, path: string, at: number, opts: { idleBefore?: number } = {}): ClaimResult {
  return db.txImmediate((): ClaimResult => {
    const has = (sql: string, params: (string | number)[]) => db.get(sql, params) != null; // bun:sqlite: null for no row
    const inWt = inWorktree(path);
    if (has(`SELECT 1 AS x FROM tasks WHERE ${inWt.sql} AND status IN (${ACTIVE}) LIMIT 1`, inWt.params)) return "busy";
    if (has(`SELECT 1 AS x FROM tasks WHERE worktree_path = ? AND worktree_removing_at IS NOT NULL AND worktree_removing_at >= ? LIMIT 1`,
      [path, at - REMOVAL_CLAIM_STALE_MS])) return "in_progress";
    // Retention: idle long enough, judged inside the claim — a continuation
    // that started and finished since the candidate was picked counts.
    if (opts.idleBefore !== undefined
      && has(`SELECT 1 AS x FROM tasks WHERE ${inWt.sql} AND coalesce(completed_at, created_at) >= ? LIMIT 1`, [...inWt.params, opts.idleBefore])) {
      return "busy";
    }
    const r = db.run(`UPDATE tasks SET worktree_removing_at = ? WHERE worktree_path = ? AND worktree_removed_at IS NULL`, [at, path]);
    return r.changes > 0 ? "claimed" : "removed";
  });
}

/** Undo a claim whose removal did not happen (dirty, refused, git failed). */
export function releaseWorktreeClaim(db: DB, path: string, at: number): void {
  db.run(`UPDATE tasks SET worktree_removing_at = NULL WHERE worktree_path = ? AND worktree_removing_at = ?`, [path, at]);
}

/**
 * Record that the worktree is gone: every task in it, claim cleared — but
 * only if it IS gone. Whoever calls this, and whether or not its claim was
 * taken over meanwhile, the record then states a fact about the disk rather
 * than an intention; a directory still there stays unmarked.
 */
export function finishWorktreeRemoval(db: DB, path: string, at: number): boolean {
  if (existsSync(path)) return false;
  db.run(`UPDATE tasks SET worktree_removed_at = ?, worktree_removing_at = NULL WHERE worktree_path = ? AND worktree_removed_at IS NULL`, [at, path]);
  return true;
}

/**
 * Whether `path` is a real directory (not a symlink or junction) that
 * resolves inside cempala's worktrees directory. Checked before a
 * continuation runs: if the worktree ROOT had been replaced by a link to the
 * caller's checkout, every path "inside the worktree" would resolve there
 * too, and a containment check relative to the root would pass.
 */
export async function isOwnWorktree(
  path: string, repo: string, worktreesRoot: string,
  canon: (p: string) => string, inside: (p: string, r: string) => boolean,
  gitDir?: string | null,
): Promise<boolean> {
  try {
    if (lstatSync(path).isSymbolicLink()) return false;
  } catch { return false; }
  if (!inside(canon(path), canon(worktreesRoot))) return false;
  // And it must still BE that worktree: a directory deleted by hand and
  // recreated at the same path passes every check above. Git is asked: the
  // directory is the top of a working tree, and its repository is the one
  // recorded when the worktree was made.
  const top = await git(["-C", path, "rev-parse", "--show-toplevel"]);
  const common = await git(["-C", path, "rev-parse", "--path-format=absolute", "--git-common-dir"]);
  const repoCommon = await git(["-C", repo, "rev-parse", "--path-format=absolute", "--git-common-dir"]);
  if (top.code !== 0 || common.code !== 0 || repoCommon.code !== 0) return false;
  // And it is the SAME worktree, not another of the same repository made at
  // this path after the first was moved away: its admin directory is the
  // one recorded when it was made.
  return canon(top.out) === canon(path) && canon(common.out) === canon(repoCommon.out) && sameWorktree(path, gitDir);
}

/**
 * Why a task's recorded worktree can no longer be worked in, or null. For
 * paths that do not know the config (claim_task): the worktree must still
 * exist, be a real directory, still be the one cempala made (identity), be
 * neither removed nor being removed, and hold the run directory.
 */
export function worktreeUnusable(
  db: DB, row: { worktree_path: string; worktree_gitdir: string | null; cwd: string },
): { code: "worktree_removed" | "worktree_escape"; error: string } | null {
  const path = row.worktree_path;
  if (worktreeRemovalClaimed(db, path) || !existsSync(path)) {
    return { code: "worktree_removed", error: `the task's worktree ${path} has been removed` };
  }
  let link = true;
  try { link = lstatSync(path).isSymbolicLink(); } catch { /* treated as a link: unusable */ }
  // Containment through the one comparator (security/paths.ts), never a
  // hand-rolled prefix test.
  let cwdIsDir = false;
  try { cwdIsDir = statSync(row.cwd).isDirectory(); } catch { /* missing */ }
  if (link || !cwdIsDir || !sameWorktree(path, row.worktree_gitdir) || !isInside(canonicalize(row.cwd), canonicalize(path))) {
    return { code: "worktree_escape", error: `${path} is no longer the worktree cempala made for this task, or ${row.cwd} is not inside it` };
  }
  return null;
}

/** Whether the worktree is removed, or a live removal claim is on it. */
export function worktreeRemovalClaimed(db: DB, path: string, now: number = Date.now()): boolean {
  return db.get(
    `SELECT 1 AS x FROM tasks WHERE worktree_path = ?
        AND (worktree_removed_at IS NOT NULL OR (worktree_removing_at IS NOT NULL AND worktree_removing_at >= ?)) LIMIT 1`,
    [path, now - REMOVAL_CLAIM_STALE_MS]) != null; // bun:sqlite answers null, not undefined, for no row
}

/**
 * A process recorded for a task in this worktree that may still be running
 * there. A task's row can be settled before its agent exits — an agent that
 * calls complete_task and keeps going, or something it started — so a
 * terminal status is not enough to pull the directory out from under it.
 * Only recent rows are asked: an old pid has likely been reused, and
 * would block removal for no reason.
 */
/**
 * `certain: false` — not known to be running, but its exit cannot be
 * confirmed either: a launcher shim is gone and the agent behind it never
 * reported finishing. Retention leaves such a worktree; remove_worktree
 * removes it only with force, as the caller's explicit decision.
 */
export async function worktreeLiveProcess(db: DB, path: string, now: number = Date.now()): Promise<{ id: string; pid: number; certain: boolean } | undefined> {
  const rows = db.all<{ id: string; pid: number; token: string | null; at: number; agent: number | null; out: string | null; agentPid: number | null; agentToken: string | null }>(
    `SELECT id, pid, pid_start_token AS token, coalesce(completed_at, started_at, created_at) AS at,
            pid_is_agent AS agent, output_file AS out, agent_pid AS agentPid, agent_pid_token AS agentToken
       FROM tasks WHERE ${inWorktree(path).sql} AND pid IS NOT NULL`, inWorktree(path).params);
  // Every row is looked at: an unconfirmed one must not hide a later row
  // whose process is certainly running (a continuation, say) — force may
  // override the first, never the second.
  let unconfirmed: { id: string; pid: number; certain: boolean } | undefined;
  for (const r of rows) {
    // The recorded process, or (POSIX) anything still running in its
    // process group: an agent that exited after starting a background job
    // leaves that job working in the worktree.
    const going = await runMayBeGoing(r.pid);
    // The leader exited but its process group still runs (POSIX): that is
    // this run's own group — a pid reused since would lead a group of its
    // own only by making one — so it counts at any age, token or not.
    if (going === "group") return { id: r.id, pid: r.pid, certain: true };
    if (going === null) {
      // A dead LAUNCHER proves nothing: on Windows the recorded pid can be an
      // npm .cmd shim the agent outlives. The same evidence task liveness
      // uses (tools/task-liveness.ts) then decides — output still being
      // written within the activity grace means the agent may still be
      // working in the worktree.
      if (r.agent === 0) {
        const gone = await launcherGone(r, now);
        if (gone?.certain) return gone;
        unconfirmed ??= gone;
      }
      continue;
    }
    if (r.token) {
      // Identity recorded at launch: the same process only if it started at
      // the same moment. A pid now belonging to something else is no reason
      // to keep the worktree; one whose start cannot be read is, to be safe.
      const started = await processStartTime(r.pid);
      if (started === null || started.token === r.token) return { id: r.id, pid: r.pid, certain: true };
      // The pid now belongs to another process, so the recorded one is gone —
      // and a gone LAUNCHER still says nothing about the agent behind it.
      if (r.agent === 0) {
        const gone = await launcherGone(r, now);
        if (gone?.certain) return gone;
        unconfirmed ??= gone;
      }
      continue;
    }
    // No identity recorded: trusted only while recent, since an old pid has
    // likely been reused and would otherwise block removal for good.
    if (r.at >= now - 60 * 60 * 1000) return { id: r.id, pid: r.pid, certain: true };
  }
  return unconfirmed;
}

/**
 * A launcher (pid_is_agent = 0) that is gone: the agent behind it may not
 * be. Still writing output: running. Output carrying its final verdict:
 * finished. Neither: unconfirmed.
 */
async function launcherGone(
  r: { id: string; pid: number; at: number; out: string | null; agentPid: number | null; agentToken: string | null }, now: number,
): Promise<{ id: string; pid: number; certain: boolean } | undefined> {
  // The agent itself was identified at launch (agentBehindLauncher): ask
  // it directly. Running — the same process, by its start time — is
  // certain; gone or replaced is certainly finished, however quiet it was.
  if (r.agentPid !== null && r.agentToken) {
    if (!isAlive(r.agentPid)) return undefined;
    const started = await processStartTime(r.agentPid);
    if (started === null || started.token === r.agentToken) return { id: r.id, pid: r.agentPid, certain: true };
    return undefined;
  }
  // Not identified (a row from before that, or identification failed):
  // judged from its output, below.
  if (r.out && recentlyWritten([r.out, `${r.out}.err`], now)) return { id: r.id, pid: r.pid, certain: true };
  const seen = assessTask({ pid: null, pidIsAgent: false, outputFile: r.out, now });
  if (seen.state === "finished") return undefined;
  // An agent outliving its launcher keeps writing its output. One that has
  // written nothing for a day — or whose output has since been pruned — is
  // not working in the worktree; holding it "unconfirmed" forever kept
  // retention from ever removing a worktree after a crashed or cancelled
  // Windows run, and left force (which also discards changes) as the only
  // way out.
  const lastWrite = r.out ? latestWrite([r.out, `${r.out}.err`]) : null;
  if (Math.max(lastWrite ?? 0, r.at) < now - LAUNCHER_SILENCE_MS) return undefined;
  return { id: r.id, pid: r.pid, certain: false };
}

/** How long a gone launcher's agent may stay silent before it counts as gone too. */
export const LAUNCHER_SILENCE_MS = 24 * 60 * 60 * 1000;

function latestWrite(files: string[]): number | null {
  let latest: number | null = null;
  for (const f of files) {
    try { latest = Math.max(latest ?? 0, statSync(f).mtimeMs); } catch { /* missing */ }
  }
  return latest;
}

function recentlyWritten(files: string[], now: number): boolean {
  return files.some((f) => {
    try { return statSync(f).mtimeMs >= now - ACTIVITY_GRACE_MS; } catch { return false; }
  });
}

/** Whether any task in this worktree is still active. */
export function worktreeActiveTask(db: DB, path: string): { id: string; status: string } | undefined {
  return db.get<{ id: string; status: string }>(
    `SELECT id, status FROM tasks WHERE ${inWorktree(path).sql} AND status IN (${ACTIVE}) LIMIT 1`, inWorktree(path).params) ?? undefined;
}

/**
 * Remove a task's worktree. Never discards work silently: a worktree with
 * uncommitted changes is refused unless `force`, and the branch is deleted
 * only when asked — with git's safe delete, which refuses an unmerged
 * branch, unless `force`.
 */
export async function removeWorktree(
  path: string, branch: string, repo: string | null,
  opts: {
    deleteBranch: boolean; force: boolean;
    /** False: leave the directory alone, only the branch. */ touchDirectory?: boolean;
    /** The recorded identity: a different worktree at this path is never touched. */ gitDir?: string | null;
  },
): Promise<RemoveOutcome> {
  // The repository was recorded when the worktree was made, because once the
  // worktree is gone it can no longer be asked — and "remove the worktree
  // now, delete the merged branch later" is the ordinary flow.

  if (opts.touchDirectory !== false && existsSync(path)) {
    // Even with force: never remove a worktree that is not the one recorded.
    if (!sameWorktree(path, opts.gitDir)) {
      return { ok: false, error: `${path} is no longer the worktree this task ran in (a different worktree is there now); not touched`, code: "not_this_worktree" };
    }
    if (!opts.force) {
      // --ignored: `git worktree remove` deletes ignored files without a
      // word, and an ignored file (a .env, a build output nobody committed)
      // can be the only copy of something. They are reported apart from
      // uncommitted changes, since they are usually regenerable.
      // --untracked-files explicitly: a user's status.showUntrackedFiles=no
      // would otherwise hide untracked and ignored files alike.
      const status = await git(["-C", path, "status", "--porcelain", "--ignored", "--untracked-files=normal"]);
      if (status.code !== 0) {
        return { ok: false, error: `could not read the worktree's status: ${status.err}`, code: "git_failed" };
      }
      const lines = status.out.split(/\r?\n/).filter(Boolean);
      if (lines.some((l) => !l.startsWith("!!"))) {
        return { ok: false, error: `the worktree at ${path} has uncommitted changes; commit them, or pass force: true to discard them`, code: "dirty_worktree" };
      }
      // Files flagged assume-unchanged or skip-worktree are hidden from
      // status even when edited, so a "clean" status proves nothing about
      // them. `git ls-files -v` tags them (measured): a lowercase tag for
      // assume-unchanged, "S" for skip-worktree.
      const flags = await git(["-C", path, "ls-files", "-v"]);
      if (flags.code !== 0) return { ok: false, error: `could not read the worktree's index: ${flags.err}`, code: "git_failed" };
      const hidden = flags.out.split(/\r?\n/).filter((l) => /^[a-z] /.test(l) || l.startsWith("S "));
      if (hidden.length > 0) {
        return {
          ok: false,
          error: `the worktree at ${path} has ${hidden.length} file(s) flagged assume-unchanged or skip-worktree (${hidden.slice(0, 3).map((l) => l.slice(2)).join(", ")}), whose edits git status does not show; pass force: true if they can go`,
          code: "dirty_worktree",
        };
      }
      if (lines.length > 0) {
        const some = lines.slice(0, 3).map((l) => l.slice(3)).join(", ");
        return {
          ok: false,
          error: `the worktree at ${path} holds ${lines.length} ignored file(s) or folder(s) that removal would delete (${some}${lines.length > 3 ? ", …" : ""}); pass force: true if they can go`,
          code: "ignored_files",
        };
      }
      const lost = await unreferencedHead(path, opts.deleteBranch ? null : branch);
      if (lost) return { ok: false, error: lost, code: "unreferenced_commits" };
    }
    const rm = await git(["-C", repo ?? path, "worktree", "remove", ...(opts.force ? ["--force"] : []), path]);
    if (rm.code !== 0) return { ok: false, error: `git worktree remove failed: ${rm.err || rm.out}`, code: "git_failed" };
  }

  else if (repo && opts.touchDirectory !== false) {
    // Gone from disk without git being told (deleted by hand): unregister
    // THIS worktree, or git keeps the branch "checked out" there. Not
    // `git worktree prune`, which would drop every unreachable worktree in
    // the repository, including ones merely unavailable for a moment.
    //
    // Which registration is ours comes from our own admin directory, not
    // from the recorded path: another worktree may be registered at that
    // path now. With no admin directory of ours left, nothing of ours is
    // registered. (Rows older than the identity column use the path.)
    let target: string | null = path;
    if (opts.gitDir) {
      target = existsSync(opts.gitDir) ? registeredPathOf(opts.gitDir) : null;
      if (existsSync(opts.gitDir) && target === null) {
        return { ok: false, error: `the worktree registration at ${opts.gitDir} is not the one this task made; not touched`, code: "not_this_worktree" };
      }
      if (target !== null && existsSync(target)) {
        return { ok: false, error: `this task's worktree was moved to ${target}; not touched`, code: "not_this_worktree" };
      }
    }
    if (target !== null) {
      // Its registration can be the only thing still referencing commits
      // made on a detached HEAD there; unregistering would orphan them.
      if (!opts.force) {
        const lost = await registeredHeadUnreferenced(repo, target, opts.gitDir, opts.deleteBranch ? null : branch);
        if (lost) return { ok: false, error: lost, code: "unreferenced_commits" };
      }
      const rm = await git(["-C", repo, "worktree", "remove", target]);
      if (rm.code !== 0 && !/is not a working tree/i.test(rm.err)) {
        return { ok: false, error: `could not unregister the missing worktree ${target}: ${rm.err || rm.out}`, code: "git_failed" };
      }
    }
  }

  let branchDeleted = false;
  if (opts.deleteBranch && repo) {
    const del = await git(["-C", repo, "branch", opts.force ? "-D" : "-d", branch]);
    if (del.code !== 0) {
      return { ok: false, error: `the worktree was removed, but branch ${branch} was kept: ${del.err || del.out} (pass force: true to delete an unmerged branch)`, code: "unmerged_branch" };
    }
    branchDeleted = true;
  }
  return {
    ok: true, removed: true, branch_deleted: branchDeleted,
    detail: branchDeleted ? `removed ${path} and deleted ${branch}` : `removed ${path}; branch ${branch} kept`,
  };
}
