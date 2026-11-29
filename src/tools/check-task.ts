// src/tools/check-task.ts
//
// FR-7: read current task row. For tasks still `running`, checks whether
// the backing process is alive via platform/spawn.ts; if the process has
// exited but the row wasn't updated (edge case — e.g. server restarted),
// reconcile from `output_file` and update the row.

import { existsSync } from "node:fs";
import type { DB } from "../db/client.ts";
import { parseAgentOutput, reconcileOutcome, readCaptureTail, STDERR_READ_LIMIT_BYTES } from "./agent-output.ts";
import { assessTask } from "./task-liveness.ts";
import type { Result } from "./send-message.ts";

export interface CheckTaskInput {
  task_id: string;
}

export interface CheckTaskOutput {
  task_id: string;
  /**
   * The full instructions, never clipped. The inbox only carries a preview
   * (MAX_DESCRIPTION_CHARS in inbox.ts), and claiming a task removes it from
   * the inbox, so without this a recipient could accept work whose
   * instructions it had no way to read.
   */
  description: string;
  created_by: string | null;
  assigned_to: string | null;
  cwd: string;
  status: string;
  result: string | null;
  exit_code: number | null;
  started_at: number | null;
  completed_at: number | null;
  pid: number | null;
  output_file: string | null;
  via: string;
  /** True when the task was cancelled (it is then stored as `failed`). */
  cancelled: boolean;
  /** For a read-only run: how writes were blocked. Null for an ordinary run. */
  read_only_enforcement: string | null;
  /** For a worktree-isolated task: where it ran, and the branch to review. */
  worktree_path: string | null;
  worktree_branch: string | null;
  /** True only when cancel_task CONFIRMED the process tree stopped — distinct from `cancelled`. */
  terminated: boolean;
  /** Set when a cancel was requested, confirmed or not. */
  cancel_requested_at: number | null;
}

/** How long a running row may lack a pid before it is judged as dead. */
const LAUNCH_GRACE_MS = 30_000;

/** One projection for every read, so a caller gets the same shape whichever branch answered. */
const TASK_COLUMNS =
  "id AS task_id, description, created_by, assigned_to, cwd, status, result, exit_code, " +
  "started_at, completed_at, pid, output_file, via, cancelled_at, cancel_requested_at, terminated_at, read_only_enforcement, worktree_path, worktree_branch";

/** The row as read: `cancelled_at` becomes the `cancelled` flag; `pid_is_agent` is internal. */
type TaskRow = Omit<CheckTaskOutput, "cancelled" | "terminated"> & {
  cancelled_at: number | null; terminated_at: number | null; pid_is_agent?: number | null;
};

export function checkTask(db: DB, input: CheckTaskInput): Result<CheckTaskOutput> {
  if (!input.task_id) {
    return { ok: false, error: "task_id is required", code: "invalid_input" };
  }
  const row = db.get<TaskRow>(
    `SELECT ${TASK_COLUMNS}, pid_is_agent FROM tasks WHERE id = ?`, [input.task_id],
  );
  if (!row) {
    return { ok: false, error: `task ${input.task_id} not found`, code: "not_found" };
  }

  // Only running tasks can be reconciled. Terminal statuses stay terminal.
  // Launch in progress: `running` is written just BEFORE the spawn, and
  // the pid just after it. A row caught in between has no process to judge
  // yet — reconciling it would settle a task that is about to start as
  // "exited without a result", and the launcher would then run the agent
  // against a row already closed. Within the grace window it is simply
  // still starting.
  const launching = row.status === "running" && row.pid === null &&
    row.started_at !== null && Date.now() - row.started_at < LAUNCH_GRACE_MS;
  if (row.status === "running" && !launching) {
    // Liveness is NOT just `isAlive(pid)` — see tools/task-liveness.ts for
    // why a dead pid does not imply a failed task on Windows.
    const liveness = assessTask({
      pid: row.pid,
      pidIsAgent: row.pid_is_agent === 1,
      outputFile: row.output_file,
    });
    if (liveness.state !== "running") {
      const { exitCode, resultText } =
        liveness.state === "finished"
          ? { exitCode: liveness.exitCode, resultText: liveness.resultText }
          : reconcileFromOutput(row.output_file);
      // Pull in the stderr sibling (`<output_file>.err`, by convention)
      // when the run failed OR came back with nothing to say. Many CLIs
      // print auth and usage errors to stderr only, and agy reports a
      // headless permission auto-denial there while still exiting 0 —
      // both leave a result the caller cannot act on unless stderr is
      // read, and the second also means the run did not really succeed.
      // The rule itself lives in agent-output.ts so this path, dispatch's
      // three and the reaper cannot drift apart again.
      const settled = reconcileOutcome({
        resultText,
        exitCode,
        readStderr: () => row.output_file ? readCaptureTail(`${row.output_file}.err`, STDERR_READ_LIMIT_BYTES) : "",
      });
      const finalStatus = settled.ok ? "completed" : "failed";
      const finalResult = settled.resultText;
      // `settled.exitCode`, not the code we started with. When stderr
      // overturns an apparent success the two differ, and persisting the
      // original would store `failed` beside `exit_code: 0` — a row that
      // contradicts itself and a caller that cannot tell which half to
      // believe.
      const finalExitCode = settled.exitCode;
      const now = Date.now();
      const settledRow = db.run(
        // `pid IS ?` pins the judgement to the pid it was made on: if a
        // stalled launcher published a pid after we read the row, this
        // verdict is about a process state that no longer exists.
        `UPDATE tasks SET status = ?, exit_code = ?, result = ?, completed_at = ? WHERE id = ? AND status = 'running' AND pid IS ?`,
        [finalStatus, finalExitCode, finalResult, now, input.task_id, row.pid],
      );
      // The guard was already here; acting on it was not. Losing this CAS
      // means somebody else — the agent's own `complete_task`, dispatch's
      // in-wait branch, the reaper — reached a terminal state first, and
      // returning our inference anyway would report a verdict the row does
      // not hold. Re-read and answer with what is actually stored.
      //
      // Re-read even when OUR write won: a cancel requested earlier turns
      // this settle into a cancellation (POST_MIGRATION_SQL), so what we
      // wrote is not necessarily what the row now holds. Same projection as
      // the read above, so the shape never depends on which branch answered.
      const stored = db.get<TaskRow>(`SELECT ${TASK_COLUMNS} FROM tasks WHERE id = ?`, [input.task_id]);
      if (stored) return { ok: true, data: toOutput(stored) };
      if (settledRow.changes > 0) {
        return {
          ok: true,
          data: { ...toOutput(row), status: finalStatus, exit_code: finalExitCode, result: finalResult, completed_at: now },
        };
      }
      return { ok: false, error: `task ${input.task_id} disappeared while being settled`, code: "not_found" };
    }
  }
  return { ok: true, data: toOutput(row) };
}

function toOutput(row: TaskRow): CheckTaskOutput {
  const { pid_is_agent: _internal, cancelled_at, terminated_at, ...data } = row;
  return { ...data, cancelled: cancelled_at !== null, terminated: terminated_at !== null };
}

/**
 * Reconcile a task whose backing process is gone, using only the captured
 * output — by this point the child was spawned by a previous server process
 * and its OS exit status is unavailable to us.
 *
 * Parsing lives in `tools/agent-output.ts`, shared with dispatch and the
 * reaper, so the three paths cannot drift apart again. Output that carries
 * no verdict at all means the process died without ever finishing a turn,
 * which is a genuine failure (`-1`).
 */
function reconcileFromOutput(outputFile: string | null): { exitCode: number; resultText: string } {
  const NO_RESULT = "process exited without a recorded result — check output_file";
  if (!outputFile || !existsSync(outputFile)) {
    return { exitCode: -1, resultText: NO_RESULT };
  }
  const text = readCaptureTail(outputFile);
  if (!text.trim()) return { exitCode: -1, resultText: "" };

  const { resultText, inferredExitCode } = parseAgentOutput(text);
  return {
    exitCode: inferredExitCode ?? -1,
    resultText: resultText || NO_RESULT,
  };
}
