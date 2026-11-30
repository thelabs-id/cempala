// src/tools/remove-worktree.ts
//
// remove_worktree: clean up the git worktree a worktree-isolated task ran in.
// Never discards work silently — see removeWorktree in tools/worktree.ts.

import type { DB } from "../db/client.ts";
import type { Result } from "./send-message.ts";
import { deliveryDepth } from "./delivery-depth.ts";
import { TASK_ID_ENV } from "../platform/spawn.ts";
import { removeWorktree, claimWorktreeRemoval, releaseWorktreeClaim, finishWorktreeRemoval, worktreeActiveTask, worktreeLiveProcess } from "./worktree.ts";

export interface RemoveWorktreeInput {
  task_id: string;
  /** Also delete the task's branch (only if merged, unless force). */
  delete_branch?: boolean | null;
  /** Discard uncommitted changes / delete an unmerged branch. */
  force?: boolean | null;
}

export interface RemoveWorktreeOutput {
  task_id: string;
  removed: true;
  branch: string;
  branch_deleted: boolean;
  detail: string;
}

export async function removeTaskWorktree(db: DB, input: RemoveWorktreeInput): Promise<Result<RemoveWorktreeOutput>> {
  if (!input.task_id || typeof input.task_id !== "string") {
    return { ok: false, error: "task_id is required", code: "invalid_input" };
  }
  for (const k of ["delete_branch", "force"] as const) {
    const v = input[k];
    if (v !== undefined && v !== null && typeof v !== "boolean") {
      return { ok: false, error: `${k} must be a boolean (got ${typeof v})`, code: "invalid_input" };
    }
  }
  const row = db.get<{ status: string; worktree_path: string | null; worktree_branch: string | null; worktree_repo: string | null; worktree_gitdir: string | null }>(
    `SELECT status, worktree_path, worktree_branch, worktree_repo, worktree_gitdir FROM tasks WHERE id = ?`, [input.task_id]);
  if (!row) return { ok: false, error: `task ${input.task_id} not found`, code: "not_found" };
  if (!row.worktree_path || !row.worktree_branch) {
    return { ok: false, error: `task ${input.task_id} did not run in a worktree`, code: "no_worktree" };
  }
  // The destructive options are the human's (or the top-level agent's), not
  // a delegated agent's. A server running under an agent cempala started is
  // that agent — possibly one steered by text it read — and force discards
  // uncommitted work and unmerged branches. So below the top level, force
  // and delete_branch apply only to the worktree the agent itself works in;
  // a plain removal, which refuses anything that would lose work, is still
  // open to it.
  if (deliveryDepth() > 0 && (input.force === true || input.delete_branch === true)) {
    const self = process.env[TASK_ID_ENV];
    const own = self ? db.get<{ x: number }>(`SELECT 1 AS x FROM tasks WHERE id = ? AND worktree_path = ?`, [self, row.worktree_path]) : null;
    if (!own) {
      return {
        ok: false,
        error: "force and delete_branch are refused for an agent cempala started, except on its own worktree; ask the person who started it, or remove it without them",
        code: "nested_destructive",
      };
    }
  }
  // Removing a worktree an agent is still working in would pull the floor
  // out from under it — and a continuation works in its parent's worktree,
  // so every task recorded in it counts, not only this one.
  const busy = () => {
    const active = worktreeActiveTask(db, row.worktree_path!);
    if (!active) return null;
    const who = active.id === input.task_id ? `task ${input.task_id} is` : `task ${active.id}, in the same worktree, is`;
    return { ok: false as const, error: `${who} ${active.status}; cancel it or let it finish first`, code: "invalid_state" };
  };
  // Claimed in the shared database before git touches anything, so a
  // continuation starting on another server cannot slip in between — see
  // claimWorktreeRemoval. The directory is touched ONLY under a claim; with
  // everything already marked removed, only the branch is left to delete.
  const at = Date.now();
  const claim = claimWorktreeRemoval(db, row.worktree_path, at);
  if (claim === "busy") return busy() ?? { ok: false, error: `a task in worktree ${row.worktree_path} is active; let it finish first`, code: "invalid_state" };
  if (claim === "in_progress") {
    return { ok: false, error: `worktree ${row.worktree_path} is already being removed; check again shortly`, code: "removal_in_progress" };
  }
  // Settled is not stopped: a row can be completed while its agent (or
  // something it started) still runs there. Checked under the claim, so no
  // continuation can start in between. force discards changes; it does
  // not kill.
  if (claim === "claimed") {
    const live = await worktreeLiveProcess(db, row.worktree_path);
    // Known to be running: never, force or not. Unconfirmed (a launcher
    // gone, its agent never reported finishing): only with force.
    if (live && (live.certain || input.force !== true)) {
      releaseWorktreeClaim(db, row.worktree_path, at);
      return {
        ok: false,
        error: live.certain
          ? `task ${live.id}'s process (pid ${live.pid}) may still be running in the worktree; cancel_task stops it, then remove the worktree`
          : `task ${live.id}'s launcher (pid ${live.pid}) has exited, but its agent never reported finishing, so it may still be working in the worktree; pass force: true if you know it has stopped`,
        code: "process_running",
      };
    }
  }
  const r = await removeWorktree(row.worktree_path, row.worktree_branch, row.worktree_repo, {
    deleteBranch: input.delete_branch === true,
    force: input.force === true,
    // Without a claim the directory is never touched.
    touchDirectory: claim === "claimed",
    gitDir: row.worktree_gitdir,
  });
  if (claim === "claimed") {
    // Gone (or gone with its unmerged branch kept): record it. Still there
    // (refused, or git failed): release the claim.
    const confirmed = (r.ok || r.code === "unmerged_branch") && finishWorktreeRemoval(db, row.worktree_path, Date.now());
    if (!confirmed) releaseWorktreeClaim(db, row.worktree_path, at);
    if ((r.ok || r.code === "unmerged_branch") && !confirmed) {
      return { ok: false, error: `git reported ${row.worktree_path} removed, but it is still on disk; nothing was recorded — try again`, code: "git_failed" };
    }
  }
  if (!r.ok) return { ok: false, error: r.error, code: r.code };
  return {
    ok: true,
    data: { task_id: input.task_id, removed: true, branch: row.worktree_branch, branch_deleted: r.branch_deleted, detail: r.detail },
  };
}
