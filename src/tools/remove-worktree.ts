// src/tools/remove-worktree.ts
//
// remove_worktree: clean up the git worktree a worktree-isolated task ran in.
// Never discards work silently — see removeWorktree in tools/worktree.ts.

import type { DB } from "../db/client.ts";
import type { Result } from "./send-message.ts";
import { removeWorktree } from "./worktree.ts";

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

export function removeTaskWorktree(db: DB, input: RemoveWorktreeInput): Result<RemoveWorktreeOutput> {
  if (!input.task_id || typeof input.task_id !== "string") {
    return { ok: false, error: "task_id is required", code: "invalid_input" };
  }
  for (const k of ["delete_branch", "force"] as const) {
    const v = input[k];
    if (v !== undefined && v !== null && typeof v !== "boolean") {
      return { ok: false, error: `${k} must be a boolean (got ${typeof v})`, code: "invalid_input" };
    }
  }
  const row = db.get<{ status: string; worktree_path: string | null; worktree_branch: string | null; worktree_repo: string | null }>(
    `SELECT status, worktree_path, worktree_branch, worktree_repo FROM tasks WHERE id = ?`, [input.task_id]);
  if (!row) return { ok: false, error: `task ${input.task_id} not found`, code: "not_found" };
  if (!row.worktree_path || !row.worktree_branch) {
    return { ok: false, error: `task ${input.task_id} did not run in a worktree`, code: "no_worktree" };
  }
  // Removing a worktree an agent is still working in would pull the floor
  // out from under it — and a continuation works in its parent's worktree,
  // so every task recorded in it counts, not only this one.
  const active = db.get<{ id: string; status: string }>(
    `SELECT id, status FROM tasks WHERE worktree_path = ? AND status IN ('pending', 'claimed', 'running') LIMIT 1`,
    [row.worktree_path]);
  if (active) {
    const who = active.id === input.task_id ? `task ${input.task_id} is` : `task ${active.id}, in the same worktree, is`;
    return { ok: false, error: `${who} ${active.status}; cancel it or let it finish first`, code: "invalid_state" };
  }
  const r = removeWorktree(row.worktree_path, row.worktree_branch, row.worktree_repo, {
    deleteBranch: input.delete_branch === true,
    force: input.force === true,
  });
  // The worktree is gone even when the branch was kept (unmerged_branch):
  // record that on every task that ran in it.
  if (r.ok || r.code === "unmerged_branch") {
    db.run(`UPDATE tasks SET worktree_removed_at = ? WHERE worktree_path = ? AND worktree_removed_at IS NULL`, [Date.now(), row.worktree_path]);
  }
  if (!r.ok) return { ok: false, error: r.error, code: r.code };
  return {
    ok: true,
    data: { task_id: input.task_id, removed: true, branch: row.worktree_branch, branch_deleted: r.branch_deleted, detail: r.detail },
  };
}
