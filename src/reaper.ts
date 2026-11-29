// src/reaper.ts
//
// FR-17: a background reaper that checks any `running` task older than
// 30 minutes with a dead PID and marks it `failed` with
// result = "process exited without a recorded result — check output_file".
//
// Implementation note: the reaper is piggybacked on
// tool calls rather than timer-driven. Each tool call invokes `maybeSweep()`
// before returning. That bounds the guarantee: a stale row is cleared on
// the next tool call after it goes stale, not at the 30-minute mark itself.
// If the server sits idle for a week, a stale row stays `running` for that
// week. Acceptable — with no tool calls happening, nobody is reading the row.
//
// AC-6 verifies the reaper by issuing an *unrelated* tool call (e.g.
// send_message) and then reading the row directly from SQLite. If the
// sweep only ran inside check_task, AC-6 would pass even with no reaper
// at all (FR-7 reconciles that one task on its own).

import { rmSync } from "node:fs";
import type { DB } from "./db/client.ts";
import { isInside } from "./security/paths.ts";
import { assessTask, ACTIVITY_GRACE_MS } from "./tools/task-liveness.ts";
import { reconcileOutcome, readCaptureTail, STDERR_READ_LIMIT_BYTES } from "./tools/agent-output.ts";

// FR-17's 30-minute window. Derived from the liveness module's activity grace
// rather than restated, so the age cutoff here and the "has it gone quiet"
// judgement there cannot drift apart into disagreeing about the same task.
const STALE_AFTER_MS = ACTIVITY_GRACE_MS;
/** Most rows one sweep (or one prune) handles; the rest wait for the next call. */
export const SWEEP_BATCH = 25;
const STALE_RESULT =
  "process exited without a recorded result — check output_file";

export interface SweepResult {
  swept: number;
  details: Array<{ task_id: string; old_status: string }>;
}

/**
 * Sweep stale running tasks. Returns the number of tasks reconciled.
 * Exported for the unit test in test/unit/reaper.test.ts.
 */
export function sweepStaleTasks(db: DB, now: number = Date.now()): SweepResult {
  const cutoff = now - STALE_AFTER_MS;
  const rows = db.all<{
    id: string;
    status: string;
    pid: number | null;
    pid_is_agent: number | null;
    started_at: number | null;
    output_file: string | null;
  }>(
    `SELECT id, status, pid, pid_is_agent, started_at, output_file
       FROM tasks
      WHERE status = 'running'
        AND (started_at IS NULL OR started_at <= ?)
      ORDER BY started_at
      LIMIT ?`,
    // Bounded per call: the sweep rides on every tool call, so a backlog of
    // stale rows must be worked off a batch at a time, never all at once.
    [cutoff, SWEEP_BATCH],
  );

  const details: SweepResult["details"] = [];
  for (const r of rows) {
    // Same liveness policy as check_task (tools/task-liveness.ts): a dead
    // recorded pid is not on its own evidence that the task failed, because
    // on Windows that pid is a shim the real agent outlives.
    const liveness = assessTask({
      pid: r.pid,
      pidIsAgent: r.pid_is_agent === 1,
      outputFile: r.output_file,
      now,
    });
    if (liveness.state === "running") continue;

    // A finished run keeps its real outcome. The sweep exists to stop rows
    // sitting at `running` forever — not to overwrite a success with a
    // failure, which is what blanket-failing every swept row used to do.
    // Settle on exactly the terms dispatch and check_task use: read stderr
    // on failure AND whenever the run came back with nothing to say, and
    // let an agent's own "I produced no output" statement overturn a zero
    // exit. Without this the sweep was the odd one out — a run whose only
    // explanation went to stderr (an auth error, or agy's headless
    // permission auto-denial, which exits 0 with an empty answer) was
    // swept to the canned STALE_RESULT while the other paths surfaced the
    // real reason. That contradicted the very parity the exit code below
    // is written to preserve.
    //
    // -1 for a run with no verdict is the same "died without saying so"
    // sentinel the other paths use.
    const reconciled = reconcileOutcome({
      resultText: liveness.state === "finished" ? liveness.resultText : "",
      exitCode: liveness.state === "finished" ? liveness.exitCode : -1,
      readStderr: () => readStderrSibling(r.output_file),
    });
    const status = reconciled.ok ? "completed" : "failed";
    // STALE_RESULT is the last resort, for a row where neither stream ever
    // said anything at all.
    const result = reconciled.resultText.trim() ? reconciled.resultText : STALE_RESULT;
    const exitCode = reconciled.exitCode;

    // `pid IS ?` pins the verdict to the pid this sweep judged: a stalled
    // launcher that publishes a live pid after our snapshot has made that
    // judgement obsolete, and sweeping would fail a task that is running.
    // Only rows actually settled here are counted.
    const swept = db.run(
      `UPDATE tasks
          SET status = ?,
              result = ?,
              exit_code = ?,
              completed_at = ?
        WHERE id = ? AND status = 'running' AND pid IS ?`,
      [status, result, exitCode, now, r.id, r.pid],
    );
    if (swept.changes > 0) details.push({ task_id: r.id, old_status: r.status });
  }
  return { swept: details.length, details };
}

/**
 * The stderr capture that sits beside a task's stdout, named
 * `<output_file>.err` by `spawnDetached`. The convention is reproduced here
 * rather than plumbed through, exactly as task-liveness.ts does it.
 */
function readStderrSibling(outputFile: string | null): string {
  return outputFile ? readCaptureTail(`${outputFile}.err`, STDERR_READ_LIMIT_BYTES) : "";
}

/**
 * Opt-in output retention (`[server].output_retention_days`): delete the
 * capture files of tasks that FINISHED more than that many days ago, a batch
 * per call. Only files inside the configured output directory are touched —
 * `output_file` comes from the database, and a value pointing anywhere else
 * is left alone rather than trusted. The row keeps its result and loses only
 * the path; the audit log is never touched.
 */
export function pruneOutputs(
  db: DB,
  opts: { outputDir: string; retentionDays: number | undefined },
  now: number = Date.now(),
): number {
  const days = opts.retentionDays ?? 0;
  if (days <= 0) return 0;
  const cutoff = now - days * 24 * 60 * 60 * 1000;
  const rows = db.all<{ id: string; output_file: string }>(
    `SELECT id, output_file FROM tasks
      WHERE status IN ('completed', 'failed', 'rejected')
        AND completed_at IS NOT NULL AND completed_at < ?
        AND output_file IS NOT NULL
      ORDER BY completed_at
      LIMIT ?`,
    [cutoff, SWEEP_BATCH],
  );
  let pruned = 0;
  for (const r of rows) {
    if (isInside(r.output_file, opts.outputDir)) {
      for (const f of [r.output_file, `${r.output_file}.err`, `${r.output_file}.in`]) {
        try { rmSync(f, { force: true }); } catch { /* still open on Windows: next pass */ }
      }
    }
    // Cleared either way: a path outside the directory is not ours to
    // delete, and a pruned one no longer names anything.
    db.run(`UPDATE tasks SET output_file = NULL WHERE id = ? AND output_file = ?`, [r.id, r.output_file]);
    pruned++;
  }
  return pruned;
}
