// src/tools/complete-task.ts
//
// FR-5: complete a task. `status` ∈ {completed, failed}. Sets result,
// completed_at.
//
// `result` is REQUIRED per the spec (FR-5: "Sets result,
// completed_at"). A null/empty result is a real audit-trail gap — the
// caller knows what happened, and "I don't know" is itself information
// the row must record. We reject missing/empty results at the boundary
// rather than silently storing null.

import type { DB } from "../db/client.ts";
import type { Result } from "./send-message.ts";

export interface CompleteTaskInput {
  task_id: string;
  result: string;
  status: "completed" | "failed";
  /**
   * Who is completing it. When given, it must be the task's assignee
   * (`not_assignee` otherwise). Optional so existing callers keep working;
   * a caller that names itself gets the check.
   */
  agent_id?: string | null;
}

export interface CompleteTaskOutput {
  task_id: string;
  status: "completed" | "failed";
  completed_at: number;
  /** True when a cancel requested earlier made this a cancellation. */
  cancelled: boolean;
}

export function completeTask(db: DB, input: CompleteTaskInput): Result<CompleteTaskOutput> {
  if (!input.task_id) {
    return { ok: false, error: "task_id is required", code: "invalid_input" };
  }
  if (input.status !== "completed" && input.status !== "failed") {
    return { ok: false, error: "status must be 'completed' or 'failed'", code: "invalid_input" };
  }
  if (typeof input.result !== "string" || input.result.length === 0) {
    // FR-5: result is required, not optional. Callers that don't have
    // anything to say should pass a description of the empty state
    // ("no output", "agent returned no message", etc.).
    return {
      ok: false,
      error: "result is required (use a non-empty string; 'no output' or similar is fine)",
      code: "invalid_input",
    };
  }
  const row = db.get<{ status: string; assigned_to: string | null }>(
    `SELECT status, assigned_to FROM tasks WHERE id = ?`, [input.task_id]);
  if (!row) {
    return { ok: false, error: `task ${input.task_id} not found`, code: "not_found" };
  }
  // Only the assignee may record the verdict, when the caller says who it
  // is. Without this any agent could close another's task with a result of
  // its own. Self-declared ids: this prevents accidents, not lies.
  const caller = typeof input.agent_id === "string" && input.agent_id ? input.agent_id : null;
  if (caller !== null && row.assigned_to !== null && row.assigned_to !== caller) {
    return {
      ok: false,
      error: `task ${input.task_id} is assigned to '${row.assigned_to}'; only that agent can complete it`,
      code: "not_assignee",
    };
  }
  // Only claimed/running tasks are completable. needs_approval, rejected, etc.
  // are terminal already; the call should fail rather than rewrite history.
  if (row.status !== "claimed" && row.status !== "running") {
    return {
      ok: false,
      error: `task ${input.task_id} is in status '${row.status}' and cannot be completed`,
      code: "invalid_state",
    };
  }
  const now = Date.now();
  // Only update when the row is still claimed OR running — this prevents
  // a second concurrent complete_task (or a reaper sweep, or a background
  // reconcile) from overwriting a task that already has a terminal
  // status. The state guard makes the update atomic with respect to
  // SQLite's single-writer-per-connection model; without it two
  // callers that both read "claimed" and then write "completed" would
  // clobber each other's result.
  // The assignee check rides in the same write as the state check, so a
  // reassignment between the read above and here cannot slip through.
  const r = db.run(
    `UPDATE tasks SET status = ?, result = ?, completed_at = ?
       WHERE id = ? AND status IN ('claimed', 'running')
         AND (? IS NULL OR assigned_to IS NULL OR assigned_to = ?)`,
    [input.status, input.result, now, input.task_id, caller, caller],
  );
  if (r.changes === 0) {
    return {
      ok: false,
      error: `task ${input.task_id} is in status '${row.status}' and cannot be completed`,
      code: "invalid_state",
    };
  }
  // Report what the row now HOLDS, not what was asked for: a cancel
  // requested before this call turns it into a cancellation
  // (POST_MIGRATION_SQL), and telling the agent "completed" would contradict
  // every later check_task.
  const stored = db.get<{ status: string; cancelled_at: number | null }>(
    `SELECT status, cancelled_at FROM tasks WHERE id = ?`, [input.task_id],
  );
  return {
    ok: true,
    data: {
      task_id: input.task_id,
      status: (stored?.status ?? input.status) as CompleteTaskOutput["status"],
      completed_at: now,
      cancelled: (stored?.cancelled_at ?? null) !== null,
    },
  };
}
