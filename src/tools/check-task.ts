// src/tools/check-task.ts
//
// FR-7: read current task row. For tasks still `running`, checks whether
// the backing process is alive via platform/spawn.ts; if the process has
// exited but the row wasn't updated (edge case — e.g. server restarted),
// reconcile from `output_file` and update the row.

import { existsSync, readFileSync } from "node:fs";
import type { DB } from "../db/client.ts";
import { parseAgentOutput, reconcileOutcome } from "./agent-output.ts";
import { assessTask } from "./task-liveness.ts";
import type { Result } from "./send-message.ts";

export interface CheckTaskInput {
  task_id: string;
}

export interface CheckTaskOutput {
  task_id: string;
  status: string;
  result: string | null;
  exit_code: number | null;
  started_at: number | null;
  completed_at: number | null;
  pid: number | null;
  output_file: string | null;
  via: string;
}

export function checkTask(db: DB, input: CheckTaskInput): Result<CheckTaskOutput> {
  if (!input.task_id) {
    return { ok: false, error: "task_id is required", code: "invalid_input" };
  }
  const row = db.get<CheckTaskOutput & { pid_is_agent: number | null }>(`SELECT id AS task_id, status, result, exit_code, started_at, completed_at, pid, pid_is_agent, output_file, via FROM tasks WHERE id = ?`, [input.task_id]);
  if (!row) {
    return { ok: false, error: `task ${input.task_id} not found`, code: "not_found" };
  }

  // Only running tasks can be reconciled. Terminal statuses stay terminal.
  if (row.status === "running") {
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
        readStderr: () => {
          if (!row.output_file) return "";
          try {
            return readFileSync(`${row.output_file}.err`, "utf-8");
          } catch {
            return ""; // No stderr file; stdout is the source of truth.
          }
        },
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
        `UPDATE tasks SET status = ?, exit_code = ?, result = ?, completed_at = ? WHERE id = ? AND status = 'running'`,
        [finalStatus, finalExitCode, finalResult, now, input.task_id],
      );
      // The guard was already here; acting on it was not. Losing this CAS
      // means somebody else — the agent's own `complete_task`, dispatch's
      // in-wait branch, the reaper — reached a terminal state first, and
      // returning our inference anyway would report a verdict the row does
      // not hold. Re-read and answer with what is actually stored.
      if (settledRow.changes === 0) {
        // Selected with the same projection as the read above, so the
        // shape a caller gets does not depend on which branch answered.
        const winner = db.get<CheckTaskOutput>(
          `SELECT id AS task_id, status, result, exit_code, started_at, completed_at, pid, output_file, via
             FROM tasks WHERE id = ?`,
          [input.task_id],
        );
        if (winner) return { ok: true, data: winner };
      }
      return {
        ok: true,
        data: { ...row, status: finalStatus, exit_code: finalExitCode, result: finalResult, completed_at: now },
      };
    }
  }
  return { ok: true, data: row };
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
  let text = "";
  try {
    text = readFileSync(outputFile, "utf-8");
  } catch {
    return { exitCode: -1, resultText: NO_RESULT };
  }
  if (!text.trim()) return { exitCode: -1, resultText: "" };

  const { resultText, inferredExitCode } = parseAgentOutput(text);
  return {
    exitCode: inferredExitCode ?? -1,
    resultText: resultText || NO_RESULT,
  };
}
