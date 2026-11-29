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

import { existsSync, mkdirSync } from "node:fs";
import type { DB } from "../db/client.ts";
import { basename, join } from "node:path";
import { resolveExecutable } from "../platform/spawn.ts";

export interface Worktree {
  /** The worktree's root directory. */
  path: string;
  /** The branch created for it. */
  branch: string;
  /** The commit it started from. */
  base: string;
  /** The repository root it belongs to. */
  repo: string;
  /** Where the agent runs: the caller's cwd, mapped into the worktree. */
  runCwd: string;
}

interface Git { code: number; out: string; err: string }

function git(args: string[]): Git {
  const exe = resolveExecutable("git");
  if (!exe) return { code: -1, out: "", err: "git is not on PATH" };
  const r = Bun.spawnSync({ cmd: [exe, ...args], stdout: "pipe", stderr: "pipe", timeout: 60_000 });
  return { code: r.exitCode ?? -1, out: r.stdout.toString().trim(), err: r.stderr.toString().trim() };
}

/**
 * Create a worktree for a task whose cwd is inside a git repository.
 * `baseDir` holds the worktrees: next to the database (`~/.cempala/worktrees`
 * in a real install), so it is inside the home trust boundary and a test
 * never writes into the real one.
 */
export function createWorktree(cwd: string, taskId: string, baseDir: string): { ok: true; worktree: Worktree } | { ok: false; error: string } {
  const top = git(["-C", cwd, "rev-parse", "--show-toplevel"]);
  if (top.code !== 0) return { ok: false, error: `${cwd} is not inside a git repository (${top.err || "rev-parse failed"})` };
  const root = top.out;
  const head = git(["-C", root, "rev-parse", "--verify", "HEAD"]);
  if (head.code !== 0) return { ok: false, error: "the repository has no commits yet, so there is nothing to start a worktree from" };

  const short = taskId.slice(0, 8);
  const branch = `cempala/${short}`;
  const path = join(baseDir, `${basename(root)}-${short}`);
  if (!existsSync(baseDir)) mkdirSync(baseDir, { recursive: true });
  const add = git(["-C", root, "worktree", "add", "-b", branch, path, head.out]);
  if (add.code !== 0) return { ok: false, error: `git worktree add failed: ${add.err || add.out}` };

  // The caller's position inside the repository, carried over, so a task
  // that was asked to work in <repo>/src works in <worktree>/src. Asked of
  // git, not computed by comparing path strings: on Windows the caller's
  // path can arrive in 8.3 short form (C:\Users\RUNNER~1\…) while git
  // reports the repository root in long form, and the two then look
  // unrelated — the agent landed in the worktree root (caught in CI).
  const prefix = git(["-C", cwd, "rev-parse", "--show-prefix"]);
  const rel = prefix.code === 0 ? prefix.out.replace(/[\\/]+$/, "") : "";
  return { ok: true, worktree: { path, branch, base: head.out, repo: root, runCwd: rel ? join(path, rel) : path } };
}

/**
 * Remove a worktree cempala made moments ago and never ran anything in,
 * branch included. Only for that case: it forces, so it must never be
 * pointed at a worktree an agent has worked in.
 */
export function discardWorktree(wt: Worktree): void {
  git(["-C", wt.repo, "worktree", "remove", "--force", wt.path]);
  git(["-C", wt.repo, "branch", "-D", wt.branch]);
}

export type RemoveOutcome =
  | { ok: true; removed: true; branch_deleted: boolean; detail: string }
  | { ok: false; error: string; code: "dirty_worktree" | "unreferenced_commits" | "unmerged_branch" | "git_failed" };

/**
 * Why removing this worktree would lose commits, or null. A worktree can be
 * clean while its HEAD is DETACHED on commits no branch or tag contains —
 * reachable only from the worktree's own HEAD, which removal deletes, so
 * they would become garbage. A clean status is not enough.
 */
function unreferencedHead(path: string): string | null {
  const head = git(["-C", path, "rev-parse", "--verify", "HEAD"]);
  if (head.code !== 0) return null; // no commit checked out: nothing to lose
  const refs = git(["-C", path, "for-each-ref", "--count=1", "--contains", head.out, "refs/heads/", "refs/tags/"]);
  if (refs.code !== 0) return `could not check whether HEAD ${head.out.slice(0, 12)} is on a branch (${refs.err})`;
  return refs.out === ""
    ? `the worktree's HEAD (${head.out.slice(0, 12)}) is on no branch or tag, so removing the worktree would leave those commits unreferenced; create a branch for them, or pass force: true`
    : null;
}

const ACTIVE = "'pending', 'claimed', 'running'";

/**
 * Claim a worktree for removal, in the shared database, before touching it:
 * marks every task in it removed — only if none of them is active, in one
 * statement, so two servers sharing the database cannot interleave a
 * removal with a continuation starting there. A continuation inserts its
 * own (active) row first and then checks worktreeRemovalClaimed, so one of
 * the two always sees the other. False when the worktree is in use, or
 * every row was already marked.
 */
export function claimWorktreeRemoval(db: DB, path: string, at: number): boolean {
  const r = db.run(
    `UPDATE tasks SET worktree_removed_at = ?
      WHERE worktree_path = ? AND worktree_removed_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM tasks a WHERE a.worktree_path = ? AND a.status IN (${ACTIVE}))`,
    [at, path, path]);
  return r.changes > 0;
}

/** Undo a claim whose removal did not happen (dirty, refused, git failed). */
export function releaseWorktreeClaim(db: DB, path: string, at: number): void {
  db.run(`UPDATE tasks SET worktree_removed_at = NULL WHERE worktree_path = ? AND worktree_removed_at = ?`, [path, at]);
}

/** Whether any task in this worktree has it marked removed (or claimed for removal). */
export function worktreeRemovalClaimed(db: DB, path: string): boolean {
  return db.get(`SELECT 1 AS x FROM tasks WHERE worktree_path = ? AND worktree_removed_at IS NOT NULL LIMIT 1`, [path]) != null; // bun:sqlite answers null, not undefined, for no row
}

/** Whether any task in this worktree is still active. */
export function worktreeActiveTask(db: DB, path: string): { id: string; status: string } | undefined {
  return db.get<{ id: string; status: string }>(
    `SELECT id, status FROM tasks WHERE worktree_path = ? AND status IN (${ACTIVE}) LIMIT 1`, [path]) ?? undefined;
}

/**
 * Remove a task's worktree. Never discards work silently: a worktree with
 * uncommitted changes is refused unless `force`, and the branch is deleted
 * only when asked — with git's safe delete, which refuses an unmerged
 * branch, unless `force`.
 */
export function removeWorktree(path: string, branch: string, repo: string | null, opts: { deleteBranch: boolean; force: boolean }): RemoveOutcome {
  // The repository was recorded when the worktree was made, because once the
  // worktree is gone it can no longer be asked — and "remove the worktree
  // now, delete the merged branch later" is the ordinary flow.

  if (existsSync(path)) {
    if (!opts.force) {
      const status = git(["-C", path, "status", "--porcelain"]);
      if (status.code === 0 && status.out.length > 0) {
        return { ok: false, error: `the worktree at ${path} has uncommitted changes; commit them, or pass force: true to discard them`, code: "dirty_worktree" };
      }
      const lost = unreferencedHead(path);
      if (lost) return { ok: false, error: lost, code: "unreferenced_commits" };
    }
    const rm = git(["-C", repo ?? path, "worktree", "remove", ...(opts.force ? ["--force"] : []), path]);
    if (rm.code !== 0) return { ok: false, error: `git worktree remove failed: ${rm.err || rm.out}`, code: "git_failed" };
  }

  let branchDeleted = false;
  if (opts.deleteBranch && repo) {
    const del = git(["-C", repo, "branch", opts.force ? "-D" : "-d", branch]);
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
