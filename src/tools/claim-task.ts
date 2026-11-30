// src/tools/claim-task.ts
//
// FR-4: claim a task. Sets status=claimed, assigned_to=agent_id, claimed_at=now
// — only when the task's current status is `pending`. Fails with a
// structured error if it's already claimed, or if it's in any terminal
// state. (Those are outcomes, not something a second call should overwrite.)

import type { DB } from "../db/client.ts";
import type { Result } from "./send-message.ts";
import { ensureAgent } from "./send-message.ts";
import { worktreeUnusable } from "./worktree.ts";

export interface ClaimTaskInput {
  task_id: string;
  agent_id: string;
}

export interface ClaimTaskOutput {
  task_id: string;
  status: "claimed";
  assigned_to: string;
  claimed_at: number;
  /**
   * The full instructions. Claiming takes the task out of the inbox, whose
   * preview is clipped, so this is where the claimant reads the work.
   */
  description: string;
  cwd: string;
  created_by: string | null;
}

export function claimTask(db: DB, input: ClaimTaskInput): Result<ClaimTaskOutput> {
  if (!input.task_id || !input.agent_id) {
    return { ok: false, error: "task_id and agent_id are required", code: "invalid_input" };
  }
  const row = db.get<{ id: string; status: string; description: string; cwd: string; created_by: string | null; assigned_to: string | null;
                       worktree_path: string | null; worktree_gitdir: string | null }>(
    `SELECT id, status, description, cwd, created_by, assigned_to, worktree_path, worktree_gitdir FROM tasks WHERE id = ?`, [input.task_id],
  );
  if (!row) {
    return { ok: false, error: `task ${input.task_id} not found`, code: "not_found" };
  }
  if (row.status !== "pending") {
    return {
      ok: false,
      error: `task ${input.task_id} is in status '${row.status}' and cannot be claimed`,
      code: "invalid_state",
    };
  }
  // A task addressed to someone is theirs to claim. Claiming used to
  // overwrite assigned_to with whoever asked, so any agent could take — and
  // silently reassign — work meant for another. An unassigned task is
  // open: whoever claims it becomes its assignee. (Agent ids are
  // self-declared, so this stops accidents between cooperating agents, not
  // an agent that lies about who it is.)
  if (row.assigned_to !== null && row.assigned_to !== input.agent_id) {
    return {
      ok: false,
      error: `task ${input.task_id} is assigned to '${row.assigned_to}'; only that agent can claim it`,
      code: "not_assignee",
    };
  }
  // An isolated task is worked in its worktree, so a claimant must not be
  // handed a directory that is gone or no longer that worktree.
  if (row.worktree_path) {
    const bad = worktreeUnusable(db, { worktree_path: row.worktree_path, worktree_gitdir: row.worktree_gitdir, cwd: row.cwd });
    if (bad) return { ok: false, error: `task ${input.task_id} cannot be claimed: ${bad.error}`, code: bad.code };
  }
  const now = Date.now();
  // Pre-seed the agent so the FK is always valid.
  ensureAgent(db, input.agent_id);
  // State AND assignee checked in the one write, so a reassignment or a
  // competing claim between the read above and here cannot slip through.
  const r = db.run(
    `UPDATE tasks SET status = 'claimed', assigned_to = ?, claimed_at = ?
      WHERE id = ? AND status = 'pending' AND (assigned_to IS NULL OR assigned_to = ?)`,
    [input.agent_id, now, input.task_id, input.agent_id],
  );
  if (r.changes === 0) {
    // Lost a race: report the row as it now stands.
    const fresh = db.get<{ status: string; assigned_to: string | null }>(
      `SELECT status, assigned_to FROM tasks WHERE id = ?`, [input.task_id]);
    if (fresh?.status === "pending" && fresh.assigned_to !== null && fresh.assigned_to !== input.agent_id) {
      return { ok: false, error: `task ${input.task_id} is assigned to '${fresh.assigned_to}'; only that agent can claim it`, code: "not_assignee" };
    }
    return {
      ok: false,
      error: `task ${input.task_id} is in status '${fresh?.status ?? "unknown"}' and cannot be claimed`,
      code: "invalid_state",
    };
  }
  return { ok: true, data: {
    task_id: input.task_id, status: "claimed", assigned_to: input.agent_id, claimed_at: now,
    description: row.description, cwd: row.cwd, created_by: row.created_by,
  } };
}

// ensureAgent is imported from send-message.ts.
