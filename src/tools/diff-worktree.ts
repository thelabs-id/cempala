// src/tools/diff-worktree.ts
//
// diff_worktree: what a worktree-isolated task changed, without the caller
// needing a shell in the worktree. The answer is the net change from the
// commit the worktree started from (worktree_base) to what is there now:
// the agent's commits AND its uncommitted edits AND new files it has not
// added, each file marked with whether any of its change is still
// uncommitted. Optionally a unified patch, bounded in size.
//
// Read-only, and meant to be safe to call while the agent is still running.
// The answer is assembled from several git commands, so for a tree that is
// changing it is close to a snapshot but not an atomic one; task_status says
// whether the task was still running.
//
// What a repository could make a read do, and how each is shut off:
//   - run a program: hooks and fsmonitor are off for every cempala git
//     command (worktree.ts), and for these reads EVERY filter driver is off,
//     the user's own and git-lfs included (noFiltersEnv); every diff passes
//     --no-ext-diff and --no-textconv (diff.external, textconv drivers), log
//     passes --no-show-signature (gpg), submodules are never looked inside
//     (--ignore-submodules=dirty), and no object is ever fetched
//     (protocol.allow=never, GIT_NO_LAZY_FETCH — a partial clone would
//     otherwise fetch through a transport the repository configures);
//   - take a lock under the agent: GIT_OPTIONAL_LOCKS=0 and
//     diff.autoRefreshIndex=false;
//   - read outside the worktree: the work tree is pinned on the command line
//     (a core.worktree in config.worktree cannot redirect it), and untracked
//     files are never handed to git — cempala reads them itself, regular
//     files only, opened without following a link and checked to be the file
//     inside the worktree that was listed;
//   - exhaust memory: every git output is read up to a byte cap, then the
//     command is stopped.
//
// The threat model, stated so its edges are clear. What is defended is an
// agent that can write INSIDE its worktree — which is what a sandboxed agent
// (Codex's workspace-write) can do: its files, .gitattributes, untracked
// links and FIFOs, odd names. An agent that can also write OUTSIDE it — to
// the repository's admin directory or config, the worktrees folder, or the
// repository's parent directories — is not contained by any of this: it can
// already change what git runs in every later command, and an unsandboxed
// agent can run code as the user directly. Some races are only reachable
// from there and are accepted: replacing the worktree root or an ancestor of
// the repository with a link between the identity check and a read, and a
// filter driver added between the configuration scan and the command. (A
// split index's shared file still has its time stamp freshened by a read.)
//
// What matters most is code execution: the server runs outside every agent
// sandbox, so a program it runs on an agent's behalf is an escape. Reading
// a file outside the worktree is not an escalation for any agent cempala
// runs — each can already read what the user can (Codex's sandboxes allow
// reads everywhere) — so the read-side defences above are defence in depth,
// and two gaps in them are accepted: git itself can be raced into reading a
// tracked file swapped for a link between its lstat and its open, and git's
// own memory use while diffing is bounded only by the 60-second timeout,
// not by the output caps.
//
// Once the worktree is gone (remove_worktree, retention) or is no longer the
// one cempala made, the task's branch can still be read from the
// repository — the same repository, checked against the worktree's recorded
// admin directory, and exactly that branch: committed work only, said so by
// `source: "branch"`.

import { closeSync, constants, copyFileSync, existsSync, fstatSync, lstatSync, mkdtempSync, openSync, readSync, realpathSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import type { DB } from "../db/client.ts";
import { canonicalize, isInside } from "../security/paths.ts";
import type { Result } from "./send-message.ts";
import { gitRead, isSameWorktree, worktreeRemovalClaimed } from "./worktree.ts";

export interface DiffWorktreeInput {
  task_id: string;
  /** Also return a unified patch (bounded by max_patch_chars). */
  include_patch?: boolean | null;
  /** Upper bound on the patch, in characters. */
  max_patch_chars?: number | null;
}

export type FileStatus = "added" | "modified" | "deleted" | "renamed" | "copied" | "type_changed" | "unmerged" | "untracked" | "unknown";

export interface ChangedFile {
  path: string;
  /** The path it was renamed or copied from. */
  old_path?: string;
  status: FileStatus;
  /**
   * Lines added and removed; null for binary files, and for untracked files
   * unless a patch was asked for (they are only read then).
   */
  additions: number | null;
  deletions: number | null;
  /** Known binary. An untracked file is only examined when a patch is asked for. */
  binary: boolean;
  /** Some of this file's change is not committed yet (always true for untracked). */
  uncommitted: boolean;
}

export interface DiffWorktreeOutput {
  task_id: string;
  task_status: string;
  branch: string;
  /** The commit the worktree started from: the diff is from here. */
  base: string;
  /** The commit checked out in the worktree (or the branch tip, from the branch). */
  head: string | null;
  /** Whether the worktree is still on the task's branch; null when read from the branch. */
  on_branch: boolean | null;
  /**
   * "worktree": read from the worktree, uncommitted work included.
   * "branch": the worktree is gone (or is no longer the one cempala made),
   * so only what was committed on the branch is shown.
   */
  source: "worktree" | "branch";
  worktree_path: string;
  commits: { sha: string; subject: string }[];
  commits_truncated: boolean;
  files: ChangedFile[];
  /** More files changed than are listed; `totals` then counts only those read. */
  files_truncated: boolean;
  totals: { files: number; additions: number; deletions: number };
  /** Whether anything is uncommitted (compared with HEAD); null when read from the branch. */
  has_uncommitted: boolean | null;
  patch?: string;
  patch_truncated?: boolean;
}

export const MAX_FILES = 500;
export const MAX_COMMITS = 50;
export const DEFAULT_PATCH_CHARS = 20_000;
export const MAX_PATCH_CHARS = 200_000;
/** An untracked file larger than this is listed, but left out of the patch. */
export const MAX_UNTRACKED_PATCH_BYTES = 1024 * 1024;
/** Cap on each list git produces (file names, counts, commits), in bytes. */
const LIST_BYTES = 4 * 1024 * 1024;

// --relative: paths relative to the directory read, and only what is under
// it (stated explicitly, so a repository's diff.relative cannot change it).
// --ignore-submodules=dirty: compare a submodule's recorded commit only,
// never run git inside it (its own config is outside every scan here).
const DIFF_SAFETY = ["--no-ext-diff", "--no-textconv", "--no-color", "--relative", "--submodule=short", "--ignore-submodules=dirty"];

const STATUS: Record<string, FileStatus> = {
  A: "added", M: "modified", D: "deleted", R: "renamed", C: "copied", T: "type_changed", U: "unmerged",
};

type GitFail = { ok: false; error: string; code: string };

export async function diffWorktree(
  db: DB, input: DiffWorktreeInput,
  /**
   * Internal (review): read only this source. A caller that judged one
   * source must not have the change collected from another chosen later —
   * a removal claim released in between would switch a branch read back to
   * the live worktree, which was never judged.
   */
  opts: { only?: "worktree" | "branch" } = {},
): Promise<Result<DiffWorktreeOutput>> {
  if (!input || typeof input.task_id !== "string" || !input.task_id) {
    return { ok: false, error: "task_id is required", code: "invalid_input" };
  }
  if (input.include_patch !== undefined && input.include_patch !== null && typeof input.include_patch !== "boolean") {
    return { ok: false, error: "include_patch must be a boolean", code: "invalid_input" };
  }
  const max = input.max_patch_chars;
  if (max !== undefined && max !== null && (typeof max !== "number" || !Number.isInteger(max) || max < 1)) {
    return { ok: false, error: "max_patch_chars must be a positive integer", code: "invalid_input" };
  }
  const patchCap = Math.min(max ?? DEFAULT_PATCH_CHARS, MAX_PATCH_CHARS);
  const withPatch = input.include_patch === true;

  const row = db.get<{
    status: string; worktree_path: string | null; worktree_branch: string | null; worktree_base: string | null;
    worktree_repo: string | null; worktree_gitdir: string | null;
  }>(`SELECT status, worktree_path, worktree_branch, worktree_base, worktree_repo, worktree_gitdir FROM tasks WHERE id = ?`, [input.task_id]);
  if (!row) return { ok: false, error: `task ${input.task_id} not found`, code: "not_found" };
  if (!row.worktree_path || !row.worktree_branch || !row.worktree_base) {
    return { ok: false, error: `task ${input.task_id} did not run in a worktree`, code: "no_worktree" };
  }
  const path = row.worktree_path;
  const common = {
    task_id: input.task_id, task_status: row.status, branch: row.worktree_branch, base: row.worktree_base, worktree_path: path,
  };

  if (opts.only !== "branch" && worktreePresent(db, path, row.worktree_gitdir)) {
    const r = await fromWorktree(path, row.worktree_gitdir!, row.worktree_base, row.worktree_branch, withPatch, patchCap);
    if (r.ok) return { ok: true, data: { ...common, ...r.data } };
    // Removed (or claimed for removal) while being read: the branch is what
    // is left. Any other failure is the answer.
    if (worktreePresent(db, path, row.worktree_gitdir) || opts.only === "worktree") return r;
  }
  if (opts.only === "worktree") {
    return { ok: false, error: `the worktree ${path} changed while it was being checked; try again`, code: "worktree_changed" };
  }
  return fromBranchOf({ ...row, worktree_path: path, worktree_branch: row.worktree_branch, worktree_base: row.worktree_base }, common, withPatch, patchCap);
}

async function fromBranchOf(
  row: { worktree_path: string; worktree_branch: string; worktree_base: string; worktree_repo: string | null; worktree_gitdir: string | null },
  common: Pick<DiffWorktreeOutput, "task_id" | "task_status" | "branch" | "base" | "worktree_path">,
  withPatch: boolean, patchCap: number,
): Promise<Result<DiffWorktreeOutput>> {
  const gone = (why: string): Result<DiffWorktreeOutput> => ({ ok: false, error: `the worktree ${row.worktree_path} is gone, and ${why}`, code: "worktree_gone" });
  if (!row.worktree_repo) return gone("no repository was recorded to read its branch from");
  // The SAME repository: the worktree's admin directory was
  // <common git dir>/worktrees/<name>, so the recorded repository must still
  // have that common git dir. A path replaced by a link to some other clone
  // holding the same commits does not. A row older than the identity record
  // cannot be checked, so it is not read.
  if (!row.worktree_gitdir) return gone("this task predates the record needed to check its repository, so its branch is not read");
  // Both recorded as real paths (git reports them resolved), so a link at
  // either is a replacement: comparing resolved paths alone would follow it.
  const commonDir = dirname(dirname(row.worktree_gitdir));
  for (const p of [row.worktree_repo, commonDir]) {
    try { if (lstatSync(p).isSymbolicLink()) return gone(`${p} has been replaced by a link`); } catch { return gone(`${p} is gone`); }
  }
  // Exact output (no trimming: a trailing space is part of a name, and a
  // lossy decoding names a different path), one line, the same directory.
  const repoCommon = await gitRead(["-C", row.worktree_repo, "rev-parse", "--path-format=absolute", "--git-common-dir"]);
  const reported = repoCommon.code === 0 && repoCommon.out.endsWith("\n") && !repoCommon.out.includes("\uFFFD")
    ? repoCommon.out.slice(0, -1) : null;
  if (reported === null || reported.includes("\n") || canonicalize(reported) !== canonicalize(commonDir)) {
    return gone(`${row.worktree_repo} is no longer the repository it was made from`);
  }
  // A real common directory has no "commondir" file of its own; one that
  // does is a linked worktree's admin directory, and git would follow it on
  // to another store. Not read.
  if (existsSync(join(commonDir, "commondir"))) return gone(`${commonDir} is not a repository's own git directory`);
  // From here on git is pinned to that common directory: it never
  // rediscovers its repository from the checkout, whose .git could change.
  const pin = ["-C", row.worktree_repo, "--git-dir", commonDir];
  // Exactly refs/heads/<branch>: a revision lookup would fall back to a tag
  // or another ref of the same name once the branch is deleted.
  const ref = await gitRead([...pin, "show-ref", "--verify", "--hash", `refs/heads/${row.worktree_branch}`]);
  const refSha = ref.out.trim();
  if (ref.code !== 0 || !/^[0-9a-f]{40,64}$/.test(refSha)) return gone(`its branch ${row.worktree_branch} is gone too`);
  const tip = await gitRead([...pin, "rev-parse", "--verify", "--quiet", `${refSha}^{commit}`]);
  if (tip.code !== 0) return gone(`its branch ${row.worktree_branch} does not point at a commit`);
  const r = await fromBranch(pin, row.worktree_base, tip.out.trim(), withPatch, patchCap);
  if (!r.ok) return r;
  return { ok: true, data: { ...common, ...r.data } };
}

/**
 * The worktree can be read: on disk, a real directory (not a link, which
 * could point anywhere), still the worktree cempala made (which needs the
 * identity recorded when it was made), and not removed or being removed.
 */
function worktreePresent(db: DB, path: string, gitDir: string | null): boolean {
  if (!gitDir) return false;
  if (worktreeRemovalClaimed(db, path) || !existsSync(path)) return false;
  try { if (!lstatSync(path).isDirectory()) return false; } catch { return false; }
  return isSameWorktree(path, gitDir);
}

type Partial_ = Omit<DiffWorktreeOutput, "task_id" | "task_status" | "branch" | "base" | "worktree_path">;

async function fromWorktree(path: string, gitDir: string, base: string, branch: string, withPatch: boolean, patchCap: number): Promise<Result<Partial_>> {
  // Both pinned: the work tree, and the repository — the worktree's own
  // admin directory, recorded when it was made. Git is never left to find
  // its repository through the worktree's .git file, which an agent still
  // running there could rewrite between the identity check and a read.
  const ref = await gitRead(["-C", path, "--git-dir", gitDir, "--work-tree", path, "symbolic-ref", "--quiet", "HEAD"]);
  const onBranch = ref.code === 0 && ref.out.trim() === `refs/heads/${branch}`;
  const r = await workingTreeChanges(path, base, withPatch, patchCap, { workTree: path, gitDir });
  if (!r.ok) return r;
  return { ok: true, data: { ...r.data, on_branch: onBranch, source: "worktree" } };
}

/** What workingTreeChanges reports: everything but where it was read from. */
export type WorkingTreeChanges = Omit<Partial_, "on_branch" | "source">;

/**
 * The net change in `dir` from commit `base` to the working tree: commits,
 * uncommitted edits and untracked files. Scoped to `dir`: paths are
 * relative to it and nothing outside it is listed, read or patched, so a
 * caller that judged only `dir` (not the whole repository) gets only `dir`.
 * `base` must already be a commit id the caller resolved, never raw input.
 * `workTree` and `gitDir`, when the caller knows them, pin git's work tree
 * and repository to them.
 */
export async function workingTreeChanges(
  dir: string, base: string, withPatch: boolean, patchCap: number, opts: { workTree?: string; gitDir?: string } = {},
): Promise<Result<WorkingTreeChanges>> {
  const pin = [...(opts.gitDir ? ["--git-dir", opts.gitDir] : []), ...(opts.workTree ? ["--work-tree", opts.workTree] : [])];
  // A private copy of the index, refreshed: git compares the working tree
  // through the index's stat data, and a stale entry (a file touched but
  // not changed) would otherwise be reported as modified. Refreshing the
  // REAL index would take its lock under an agent that may be staging;
  // the copy is ours alone. Only a regular file is copied.
  const idx = await gitRead(["-C", dir, ...pin, "rev-parse", "--path-format=absolute", "--git-path", "index"]);
  if (idx.code !== 0) return gitFailed("locate the index", idx.err);
  const tmp = mkdtempSync(join(tmpdir(), "cempala-index-"));
  try {
    const indexFile = join(tmp, "index");
    const real = idx.out.trim();
    let st: ReturnType<typeof lstatSync> | null = null;
    try { st = lstatSync(real); } catch (e) {
      // No index yet: everything is untracked, which is the truth. Any
      // other failure is not that.
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") return { ok: false, error: `could not read the index: ${(e as Error).message}`, code: "git_failed" };
    }
    if (st && !st.isFile()) return { ok: false, error: `the index ${real} is not a regular file`, code: "git_failed" };
    if (st) {
      // A copy that failed (a full disk) must not be read as "no index",
      // which would report every tracked file as deleted and untracked.
      try {
        copyFileSync(real, indexFile);
        // The copy keeps the index's own modification time: git treats an
        // entry modified in the same instant as the index as "racily clean"
        // and re-reads it, and a fresh mtime on the copy would turn that
        // check off — a same-size edit made just after the index was
        // written would then read as unchanged.
        utimesSync(indexFile, st.atime, st.mtime);
      } catch (e) {
        return { ok: false, error: `could not copy the index: ${(e as Error).message}`, code: "git_failed" };
      }
    }
    const g: G = (args, max) => gitRead(["-C", dir, ...pin, ...args], { maxBytes: max, indexFile });
    const linkSeen = new Set<string>();
    const unhidden = await unhideFlaggedEntries(g, dir, linkSeen);
    if (!unhidden.ok) return unhidden;
    // Exit status 1 just means some files differ; anything else is a failure.
    const refreshed = await g(["update-index", "-q", "--refresh", "--ignore-submodules"]);
    if (refreshed.code !== 0 && refreshed.code !== 1) return gitFailed("refresh the index copy", refreshed.err);
    // At the top of the repository, nothing is outside the read, so commits
    // are listed without a path filter — which would drop empty commits and
    // simplify merges away.
    const prefix = await g(["rev-parse", "--show-prefix"]);
    if (prefix.code !== 0) return gitFailed("locate the directory in its repository", prefix.err);
    return await changesWith(g, dir, base, withPatch, patchCap, prefix.out.trim() === "", linkSeen);
  } finally {
    try { rmSync(tmp, { recursive: true, force: true }); } catch { /* temp */ }
  }
}

async function changesWith(g: G, dir: string, base: string, withPatch: boolean, patchCap: number, atTop: boolean, linkSeen: Set<string>): Promise<Result<WorkingTreeChanges>> {
  const head = await g(["rev-parse", "--verify", "--quiet", "HEAD"]);
  const headSha = head.code === 0 ? head.out.trim() : null;

  // Net change from base to the working tree: commits and uncommitted edits.
  const tracked = await changedFiles(g, [base]);
  if (!tracked.ok) return tracked;

  // What differs from HEAD now: uncommitted. Renames are split into their
  // two sides, so a file deleted by an uncommitted rename is marked too.
  // With no HEAD (an orphan branch with nothing committed) all of it is.
  const dirty = new Set<string>();
  if (headSha) {
    const d = await g(["diff", ...DIFF_SAFETY, "--no-renames", "--name-only", "-z", "HEAD", "--", "."], LIST_BYTES);
    if (d.code !== 0) return gitFailed("list uncommitted changes", d.err);
    for (const p of records(d)) dirty.add(p);
  }
  for (const f of tracked.files) f.uncommitted = !headSha || dirty.has(f.path) || (f.old_path !== undefined && dirty.has(f.old_path));

  // Relative to dir, and only under it.
  const others = await g(["ls-files", "--others", "--exclude-standard", "-z", "--", "."], LIST_BYTES);
  if (others.code !== 0) return gitFailed("list untracked files", others.err);
  const untracked = records(others);
  // Untracked names from beyond a junction are another folder's (see linkAbove).
  const untrackedLink = linkAbove(dir, untracked, linkSeen);
  if (untrackedLink) return linkRefusal(untrackedLink);
  const untrackedFiles = untracked.map((p): ChangedFile => ({ path: p, status: "untracked", additions: null, deletions: null, binary: false, uncommitted: true }));
  const files: ChangedFile[] = [...tracked.files, ...untrackedFiles];

  const commits = headSha ? await commitList(g, `${base}..${headSha}`, !atTop) : { ok: true as const, list: [], truncated: false };
  if (!commits.ok) return commits;

  let patch: string | undefined;
  let patchTruncated: boolean | undefined;
  if (withPatch) {
    // Bytes are at least characters, so reading patchCap bytes (plus one, to
    // know there was more) is enough for patchCap characters.
    const p = await g(["diff", ...DIFF_SAFETY, "-M", base, "--", "."], patchCap + 1);
    if (p.code !== 0) return gitFailed("produce the patch", p.err);
    let out = p.out;
    let cut = p.truncated;
    // New files git does not track, read by cempala itself (see untrackedPatch).
    for (const f of untrackedFiles) {
      if (out.length > patchCap) { cut = true; break; }
      const u = untrackedPatch(dir, f.path);
      f.binary = u.binary;
      if (u.lines !== null) { f.additions = u.lines; f.deletions = 0; }
      if (u.skipped) cut = true;
      out += u.text;
    }
    patchTruncated = cut || out.length > patchCap;
    patch = out.length > patchCap ? out.slice(0, patchCap) : out;
  }

  const sum = summarize({
    head: headSha, on_branch: null, source: "worktree", files, files_cut: tracked.truncated || others.truncated,
    commits: commits.list, commits_truncated: commits.truncated,
    // Compared with HEAD, not with base: a commit undone in the working tree
    // leaves no net change from base, and is still uncommitted.
    has_uncommitted: headSha ? dirty.size > 0 || untracked.length > 0 : files.length > 0,
    patch, patch_truncated: patchTruncated,
  });
  const { on_branch: _o, source: _s, ...rest } = sum;
  return { ok: true, data: rest };
}

/**
 * An untracked file as a patch against an empty file, read by cempala
 * rather than git: git would follow a link, block on a FIFO, recurse into a
 * nested repository, or take a file named "-" for stdin. Only a regular
 * file is read: opened without following a final link, then checked to be
 * the very file listed inside `dir` (its directory resolved after the open,
 * so an ancestor swapped for a link in between is caught). Anything else is
 * named, not read.
 */
function untrackedPatch(dir: string, rel: string): { text: string; lines: number | null; binary: boolean; skipped: boolean } {
  const a = quotePath(`a/${rel}`), b = quotePath(`b/${rel}`);
  const note = (why: string) => ({ text: `# untracked ${quotePath(rel)}: ${why}, not shown\n`, lines: null, binary: false, skipped: true });
  if (rel.includes("�")) return note("a file name that is not valid UTF-8");
  const abs = resolve(dir, rel);
  // Windows has neither O_NOFOLLOW nor O_NONBLOCK, so the open below would
  // follow a link before any check: a link to \\host\share makes the server
  // connect out (sending the user's credentials) even though the contents are
  // refused afterwards. Refuse anything but a regular file before opening.
  try {
    if (!lstatSync(abs).isFile()) return note("a link, or not a regular file");
  } catch { return note("a link, or not readable"); }
  let fd: number;
  try {
    // O_NONBLOCK: opening a FIFO must not wait for a writer.
    fd = openSync(abs, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  } catch { return note("a link, or not readable"); }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) return note("not a regular file");
    // A hard link is the same inode as its other names, so the identity
    // check below passes, but its contents may be a file anywhere else.
    if (st.nlink > 1) return note("a hard link");
    let parent: string;
    let here: ReturnType<typeof lstatSync>;
    let root: string;
    try {
      parent = realpathSync(dirname(abs));
      here = lstatSync(join(parent, basename(abs)));
      root = realpathSync(dir);
    } catch { return note("moved while being read"); }
    if (!(parent === root || isInside(parent, root)) || here.ino !== st.ino || here.dev !== st.dev) {
      return note("not inside the directory read");
    }
    if (st.size > MAX_UNTRACKED_PATCH_BYTES) return note(`${st.size} bytes, too large`);
    const header = `diff --git ${a} ${b}\nnew file mode ${st.mode & 0o111 ? "100755" : "100644"}\n`;
    const buf = Buffer.alloc(st.size);
    let got = 0;
    while (got < buf.length) {
      const n = readSync(fd, buf, got, buf.length - got, got);
      if (n === 0) break;
      got += n;
    }
    const data = buf.subarray(0, got);
    if (data.subarray(0, 8000).includes(0)) {
      return { text: `${header}Binary files /dev/null and ${b} differ\n`, lines: null, binary: true, skipped: false };
    }
    if (data.length === 0) return { text: header, lines: 0, binary: false, skipped: false };
    // Text only when it is valid UTF-8: anything else (Latin-1, say) would
    // be changed by decoding, and the patch would no longer be its bytes.
    let decoded: string;
    // ignoreBOM: a byte-order mark is part of the file, and the patch keeps it.
    try { decoded = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data); } catch {
      return { text: `${header}Binary files /dev/null and ${b} differ\n`, lines: null, binary: true, skipped: false };
    }
    const lines = decoded.split("\n");
    const noEol = lines[lines.length - 1] !== "";
    if (!noEol) lines.pop();
    const hunk = lines.map((l) => `+${l}`).join("\n") + "\n" + (noEol ? "\\ No newline at end of file\n" : "");
    const range = lines.length === 1 ? "+1" : `+1,${lines.length}`;
    return { text: `${header}--- /dev/null\n+++ ${b}\n@@ -0,0 ${range} @@\n${hunk}`, lines: lines.length, binary: false, skipped: false };
  } finally { closeSync(fd); }
}

/**
 * A path as git writes it in a patch header: as is, or in double quotes
 * with C escapes when it holds a quote, a backslash or a control character
 * — so a name with a newline in it cannot start a line of its own.
 */
function quotePath(p: string): string {
  if (!/["\\\x00-\x1f\x7f]/.test(p)) return p;
  const esc: Record<string, string> = { '"': '\\"', "\\": "\\\\", "\n": "\\n", "\t": "\\t", "\r": "\\r" };
  return `"${p.replace(/["\\\x00-\x1f\x7f]/g, (c) => esc[c] ?? `\\${c.charCodeAt(0).toString(8).padStart(3, "0")}`)}"`;
}

async function fromBranch(pin: string[], base: string, tip: string, withPatch: boolean, patchCap: number): Promise<Result<Partial_>> {
  const g: G = (args, max) => gitRead([...pin, ...args], { maxBytes: max });
  const range = [base, tip];
  const tracked = await changedFiles(g, range);
  if (!tracked.ok) return tracked;
  for (const f of tracked.files) f.uncommitted = false;
  const commits = await commitList(g, `${base}..${tip}`, false);
  if (!commits.ok) return commits;
  let patch: string | undefined;
  let patchTruncated: boolean | undefined;
  if (withPatch) {
    const p = await g(["diff", ...DIFF_SAFETY, "-M", ...range, "--", "."], patchCap + 1);
    if (p.code !== 0) return gitFailed("produce the patch", p.err);
    patchTruncated = p.truncated || p.out.length > patchCap;
    patch = p.out.length > patchCap ? p.out.slice(0, patchCap) : p.out;
  }
  return { ok: true, data: summarize({
    head: tip, on_branch: null, source: "branch", files: tracked.files, files_cut: tracked.truncated,
    commits: commits.list, commits_truncated: commits.truncated, has_uncommitted: null, patch, patch_truncated: patchTruncated,
  }) };
}

/** Totals over every file read, then the file list capped. */
function summarize(d: {
  head: string | null; on_branch: boolean | null; source: "worktree" | "branch"; files: ChangedFile[]; files_cut: boolean;
  commits: { sha: string; subject: string }[]; commits_truncated: boolean; has_uncommitted: boolean | null;
  patch?: string; patch_truncated?: boolean;
}): Partial_ {
  const totals = { files: d.files.length, additions: 0, deletions: 0 };
  for (const f of d.files) { totals.additions += f.additions ?? 0; totals.deletions += f.deletions ?? 0; }
  const out: Partial_ = {
    head: d.head, on_branch: d.on_branch, source: d.source,
    commits: d.commits, commits_truncated: d.commits_truncated,
    files: d.files.slice(0, MAX_FILES), files_truncated: d.files_cut || d.files.length > MAX_FILES,
    totals, has_uncommitted: d.has_uncommitted,
  };
  if (d.patch !== undefined) { out.patch = d.patch; out.patch_truncated = d.patch_truncated ?? false; }
  return out;
}

/** NUL-terminated records, without a partial last one when the output was cut. */
function records(r: { out: string }): string[] {
  const parts = r.out.split("\0");
  // The last element is "" after a complete final record, or a fragment of
  // a record that was cut: either way, not a record.
  parts.pop();
  return parts.filter(Boolean);
}

type G = (args: string[], max?: number) => ReturnType<typeof gitRead>;

/** The full index listing can be far longer than a list of changes. */
const INDEX_LIST_BYTES = 64 * 1024 * 1024;

/**
 * Windows only: the first directory above any of `paths` (relative to
 * `dir`, "/"-separated) that is a link or junction, or null. Git for
 * Windows treats a directory junction as an ordinary directory, so a
 * tracked file "under" one is read from wherever it points (measured: a
 * junction to another folder put that folder's file into the patch), and
 * making a junction needs no privilege. POSIX git never reads beyond a
 * symbolic link, so there is nothing to check there.
 */
function linkAbove(dir: string, paths: string[], seen: Set<string>): string | null {
  if (process.platform !== "win32") return null;
  for (const p of paths) {
    const parts = p.split("/");
    let acc = "";
    for (let i = 0; i < parts.length - 1; i++) {
      acc = acc ? `${acc}/${parts[i]}` : parts[i]!;
      if (seen.has(acc)) continue;
      seen.add(acc);
      let st: ReturnType<typeof lstatSync>;
      try { st = lstatSync(join(dir, acc)); } catch { break; } // gone: its files read as deleted
      if (st.isSymbolicLink()) return acc;
    }
  }
  return null;
}

function linkRefusal(path: string): GitFail {
  return {
    ok: false,
    error: `${path} in the directory read is a link or junction; git on Windows would read through it to files outside, so nothing was read`,
    code: "link_in_worktree",
  };
}

/**
 * Clear assume-unchanged and skip-worktree in the PRIVATE index copy. Git
 * trusts those flags and never looks at the file, so one `git update-index
 * --assume-unchanged` by the agent (or a repository shipped that way) hid an
 * edit from every comparison here, and so from `review`. Removal already
 * refuses such a worktree; this makes the diff see what removal would lose.
 *
 * In a sparse checkout (core.sparseCheckout), a skip-worktree file that is
 * absent from disk is how the checkout looks, not an edit: it keeps its
 * flag, since clearing it would report the file as deleted. The flags change only the bit, never the recorded object,
 * so nothing is staged, and the agent's own index is never touched.
 */
async function unhideFlaggedEntries(g: G, dir: string, linkSeen: Set<string>): Promise<{ ok: true } | GitFail> {
  const listed = await g(["ls-files", "-v", "-z", "--", "."], INDEX_LIST_BYTES);
  if (listed.code !== 0) return gitFailed("list the index's flags", listed.err);
  if (listed.truncated) return { ok: false, error: "the index is too large to check for hidden entries, so nothing was read", code: "git_failed" };
  const entries = records(listed).map((rec) => ({ tag: rec[0]!, path: rec.slice(2) }));
  // Junctions first (Windows), before any tracked path is probed below or
  // the index copy is refreshed: either would look through one.
  const trackedLink = linkAbove(dir, entries.map((e) => e.path), linkSeen);
  if (trackedLink) return linkRefusal(trackedLink);
  // Only in a sparse checkout is a missing skip-worktree file expected. In
  // an ordinary one, flagging a file and then deleting it would otherwise
  // hide the deletion.
  const sparseCfg = await g(["config", "--bool", "core.sparseCheckout"]);
  const sparse = sparseCfg.code === 0 && sparseCfg.out.trim() === "true";
  const assumed: string[] = [];
  const skipped: string[] = [];
  for (const { tag, path } of entries) {
    // "<tag> <path>": a lower-case tag is assume-unchanged, S/s skip-worktree.
    const skipWorktree = tag === "S" || tag === "s";
    if (skipWorktree && sparse) {
      try { lstatSync(join(dir, path)); } catch { continue; } // sparse: not checked out
    }
    if (tag !== tag.toUpperCase()) assumed.push(path);
    if (skipWorktree) skipped.push(path);
  }
  // One flag per call: given both, git applies only one of them (measured,
  // git 2.47 — the skip-worktree bit stayed set).
  // Batched by length, not count: a Windows command line holds about 32K
  // characters, and long paths fill it well before 200 of them.
  for (const [flag, paths] of [["--no-assume-unchanged", assumed], ["--no-skip-worktree", skipped]] as const) {
    let batch: string[] = [];
    let chars = 0;
    for (let i = 0; i <= paths.length; i++) {
      const p = paths[i];
      if (p === undefined || (batch.length > 0 && chars + p.length + 3 > 8_000)) {
        if (batch.length > 0) {
          const r = await g(["update-index", flag, "--", ...batch]);
          if (r.code !== 0) return gitFailed("clear hidden-entry flags in the index copy", r.err);
        }
        batch = [];
        chars = 0;
      }
      if (p !== undefined) { batch.push(p); chars += p.length + 3; }
    }
  }
  return { ok: true };
}

/** The files `git diff <range>` reports, with status and line counts. */
async function changedFiles(g: G, range: string[]): Promise<{ ok: true; files: ChangedFile[]; truncated: boolean } | GitFail> {
  // --raw rather than --name-status: the same records, plus each side's
  // mode, needed below. ":<mode> <mode> <sha> <sha> <status>\0path\0"
  // (and a second path for a rename or copy).
  const names = await g(["diff", ...DIFF_SAFETY, "-M", "--raw", "-z", ...range, "--", "."], LIST_BYTES);
  if (names.code !== 0) return gitFailed("list changed files", names.err);
  const nums = await g(["diff", ...DIFF_SAFETY, "-M", "--numstat", "-z", ...range, "--", "."], LIST_BYTES);
  if (nums.code !== 0) return gitFailed("count changed lines", nums.err);

  const files: ChangedFile[] = [];
  const byPath = new Map<string, ChangedFile>();
  const sameMode = new Set<ChangedFile>();
  const t = names.out.split("\0");
  // Every complete record ends with a NUL, so the last element is "" or the
  // cut-off fragment of a record: never part of one that is used.
  const end = t.length - 1;
  for (let i = 0; i < end;) {
    const head = t[i];
    if (!head || !head.startsWith(":")) { i++; continue; }
    const fields = head.slice(1).split(" ");
    const code = fields[4] ?? "";
    const letter = code[0] ?? "";
    const twoPaths = letter === "R" || letter === "C";
    const need = twoPaths ? 3 : 2;
    if (i + need > end) break;
    const status = STATUS[letter] ?? "unknown";
    const f: ChangedFile = twoPaths
      ? { path: t[i + 2]!, old_path: t[i + 1]!, status, additions: null, deletions: null, binary: false, uncommitted: false }
      : { path: t[i + 1]!, status, additions: null, deletions: null, binary: false, uncommitted: false };
    i += need;
    files.push(f);
    byPath.set(f.path, f);
    if (fields[0] === fields[1]) sameMode.add(f);
  }

  // numstat -z: "add\tdel\tpath\0", or for a rename "add\tdel\t\0old\0new\0".
  const n = nums.out.split("\0");
  const nEnd = n.length - 1;
  for (let i = 0; i < nEnd;) {
    const rec = n[i];
    if (!rec) { i++; continue; }
    const [a, d, ...rest] = rec.split("\t");
    let p = rest.join("\t");
    if (p === "") {
      if (i + 3 > nEnd) break;
      p = n[i + 2]!; i += 3;
    } else { i += 1; }
    const f = byPath.get(p);
    if (!f) continue;
    if (a === "-" || d === "-") { f.binary = true; continue; }
    const add = Number(a), del = Number(d);
    if (Number.isInteger(add) && Number.isInteger(del)) { f.additions = add; f.deletions = del; }
  }
  // Against the working tree, --raw lists a file whose index entry differs
  // from the file on disk even when its content equals the other side (a
  // change committed and then undone, uncommitted); --numstat, which reads
  // the content, then leaves it out or counts 0/0. Modified, same mode, not
  // binary, and no line changed: nothing changed, so it is not listed.
  // (Only when the counts were read in full: a cut list proves nothing.)
  const unchanged = (f: ChangedFile) => f.status === "modified" && sameMode.has(f) && !f.binary &&
    ((f.additions === 0 && f.deletions === 0) || (f.additions === null && !nums.truncated));
  const changed = files.filter((f) => !unchanged(f));
  return { ok: true, files: changed, truncated: names.truncated };
}

async function commitList(g: G, range: string, scoped: boolean): Promise<{ ok: true; list: { sha: string; subject: string }[]; truncated: boolean } | GitFail> {
  const log = await g(["log", "--no-show-signature", "--no-color", "-z", `--max-count=${MAX_COMMITS + 1}`, "--format=%H%x1f%s", range, ...(scoped ? ["--", "."] : [])], LIST_BYTES);
  if (log.code !== 0) return gitFailed("list commits", log.err);
  const all = log.out.split("\0").filter(Boolean).map((r) => {
    const [sha, subject = ""] = r.replace(/^\n/, "").split("\x1f");
    return { sha: sha!, subject };
  }).filter((c) => /^[0-9a-f]{40,64}$/.test(c.sha));
  return { ok: true, list: all.slice(0, MAX_COMMITS), truncated: all.length > MAX_COMMITS || log.truncated };
}

function gitFailed(what: string, err: string): GitFail {
  return { ok: false, error: `git could not ${what}: ${err || "unknown error"}`, code: "git_failed" };
}
