// src/tools/check-task.ts
//
// FR-7: read current task row. For tasks still `running`, checks whether
// the backing process is alive via platform/spawn.ts; if the process has
// exited but the row wasn't updated (edge case — e.g. server restarted),
// reconcile from `output_file` and update the row.

import { closeSync, existsSync, fstatSync, readSync, statSync } from "node:fs";
import type { DB } from "../db/client.ts";
import { openCapture, parseAgentOutput, reconcileOutcome, readCaptureTail, STDERR_READ_LIMIT_BYTES } from "./agent-output.ts";
import { assessTask } from "./task-liveness.ts";
import type { Result } from "./send-message.ts";
import { reviewFromResult, type ParsedReview } from "./review-parse.ts";
import { recordUsage, type TaskUsage } from "./usage.ts";

export interface CheckTaskInput {
  task_id: string;
  /**
   * Opt-in: also return the last N lines the agent wrote to stdout and to
   * stderr, so a caller can see what a long run is doing. Capped at
   * MAX_TAIL_LINES lines and MAX_TAIL_CHARS characters per stream.
   */
  tail_lines?: number | null;
}

/** Most lines `tail_lines` returns per stream. */
export const MAX_TAIL_LINES = 50;
/** Most characters `tail_lines` returns per stream; agent event lines can be long. */
export const MAX_TAIL_CHARS = 4_000;
/** How much of each capture file is read to find those lines. */
const TAIL_READ_BYTES = 64 * 1024;

export interface OutputTail {
  stdout: string;
  stderr: string;
  /** True when either stream had more than was returned. */
  truncated: boolean;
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
  /** For a continuation: the task whose agent session it resumed. */
  parent_task_id: string | null;
  /** What network restriction the run was actually started under. Null when it never started. */
  network_enforcement: string | null;
  /**
   * Milliseconds since the run started — until it finished, for a finished
   * one. Null when it never started.
   */
  elapsed_ms: number | null;
  /**
   * Unix ms of the newest modification time of the agent's non-empty
   * captured stdout or stderr. Best-effort: on Windows it can lag while the
   * agent still holds the file open. On a running task, how long ago this
   * was is evidence of whether it is still doing something — though a quiet
   * agent can still be thinking. Null when nothing was captured.
   */
  last_output_at: number | null;
  /** Only when `tail_lines` was asked for and the output is still on disk. */
  output_tail?: OutputTail;
  /** "review" for a task the review tool started; null for a plain task. */
  task_kind: string | null;
  /** For a finished review: its parsed findings and verdict, or null when the reply could not be read. */
  review?: ParsedReview | null;
  /** Why `review` is null. */
  review_error?: string;
  /**
   * For a finished run: tokens (and cost and turns, where the agent reports
   * them), as the agent reported them (see tools/usage.ts). Null while
   * running, and when nothing was reported or the capture is gone.
   */
  usage: TaskUsage | null;
}

/** How long a running row may lack a pid before it is judged as dead. */
const LAUNCH_GRACE_MS = 30_000;

/** One projection for every read, so a caller gets the same shape whichever branch answered. */
const TASK_COLUMNS =
  "id AS task_id, description, created_by, assigned_to, cwd, status, result, exit_code, " +
  "started_at, completed_at, pid, output_file, via, cancelled_at, cancel_requested_at, terminated_at, read_only_enforcement, worktree_path, worktree_branch, " +
  "parent_task_id, network_enforcement, task_kind";

/** The row as read: `cancelled_at` becomes the `cancelled` flag; `pid_is_agent` is internal. */
type TaskRow = Omit<CheckTaskOutput, "cancelled" | "terminated" | "elapsed_ms" | "last_output_at" | "output_tail" | "review" | "review_error" | "usage"> & {
  cancelled_at: number | null; terminated_at: number | null; pid_is_agent?: number | null;
};

export function checkTask(db: DB, input: CheckTaskInput): Result<CheckTaskOutput> {
  if (!input.task_id) {
    return { ok: false, error: "task_id is required", code: "invalid_input" };
  }
  const tl = input.tail_lines;
  if (tl !== undefined && tl !== null && (typeof tl !== "number" || !Number.isInteger(tl) || tl < 0)) {
    return { ok: false, error: `tail_lines must be a non-negative integer (got ${JSON.stringify(tl)})`, code: "invalid_input" };
  }
  const tailLines = Math.min(tl ?? 0, MAX_TAIL_LINES);
  const row = checkTaskRow(db, input.task_id);
  // Recorded (once) when the run has finished; see tools/usage.ts.
  const result: Result<CheckTaskOutput> = row.ok ? { ok: true, data: { ...row.data, usage: recordUsage(db, input.task_id) } } : row;
  if (!result.ok || tailLines === 0) return result;
  const tail = outputTail(result.data.output_file, tailLines);
  return tail ? { ok: true, data: { ...result.data, output_tail: tail } } : result;
}

function checkTaskRow(db: DB, taskId: string): Result<Omit<CheckTaskOutput, "usage">> {
  const input = { task_id: taskId };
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

function toOutput(row: TaskRow): Omit<CheckTaskOutput, "usage"> {
  const { pid_is_agent: _internal, cancelled_at, terminated_at, ...data } = row;
  const touched = lastWrite(row.output_file);
  return {
    ...data,
    cancelled: cancelled_at !== null,
    terminated: terminated_at !== null,
    elapsed_ms: row.started_at === null ? null : Math.max(0, (row.completed_at ?? Date.now()) - row.started_at),
    last_output_at: touched === null ? null : Math.round(touched),
    ...(row.task_kind === "review" && row.status === "completed" ? reviewFromResult(row.result, row.description) : {}),
  };
}

/**
 * When the agent last wrote to either capture stream, from file mtimes.
 *
 * Empty files are skipped: launch creates both before the agent has written
 * anything, so their mtime is the launch, not output. Best-effort beyond
 * that — on Windows a file's write time may lag while a process still holds
 * it open — which is why this is reported as evidence, never as a verdict.
 * (Task liveness uses its own reading, lastActivity, and is not changed.)
 */
function lastWrite(outputFile: string | null): number | null {
  if (!outputFile) return null;
  let latest: number | null = null;
  for (const f of [outputFile, `${outputFile}.err`]) {
    try {
      const st = statSync(f);
      if (st.size > 0 && (latest === null || st.mtimeMs > latest)) latest = st.mtimeMs;
    } catch { /* not there */ }
  }
  return latest;
}

/**
 * The last `lines` lines of each capture stream, bounded. Null when there is
 * no capture to read (never captured, or pruned by retention). Raw agent
 * output: for most agents that is their JSON event stream, as written —
 * whitespace and blank lines kept; only the line breaks themselves (LF or
 * CRLF) are normalised to LF.
 */
function outputTail(outputFile: string | null, lines: number): OutputTail | null {
  if (!outputFile || (!existsSync(outputFile) && !existsSync(`${outputFile}.err`))) return null;
  const out = tailOf(outputFile, lines);
  const err = tailOf(`${outputFile}.err`, lines);
  return { stdout: out.text, stderr: err.text, truncated: out.cut || err.cut };
}

/**
 * The last `lines` lines of one file, read from a bounded window at its end.
 * Its own reader rather than readCaptureTail: that one drops everything up
 * to the window's first line break (right for a parser, which needs whole
 * lines), so one line longer than the window came back as nothing at all,
 * and it cannot say whether it clipped. Here a partial first line is kept,
 * and `cut` is decided from the same file descriptor the bytes came from.
 */
function tailOf(file: string, lines: number): { text: string; cut: boolean } {
  let fd: number | null = null;
  try {
    fd = openCapture(file);
    const size = fstatSync(fd).size;
    const len = Math.min(size, TAIL_READ_BYTES);
    const buf = Buffer.alloc(len);
    const n = len > 0 ? readSync(fd, buf, 0, len, size - len) : 0;
    let text = buf.subarray(0, n).toString("utf-8");
    let cut = size > n;
    // One line terminator at the very end ends the last line; it is not
    // another, empty line. Anything before it is kept as written.
    text = text.replace(/\r?\n$/, "");
    if (!text) return { text: "", cut };
    const all = text.split(/\r?\n/);
    if (all.length > lines) cut = true;
    let kept = all.slice(-lines).join("\n");
    if (kept.length > MAX_TAIL_CHARS) {
      kept = kept.slice(-MAX_TAIL_CHARS);
      // Never start on the second half of a surrogate pair.
      const first = kept.charCodeAt(0);
      if (first >= 0xdc00 && first <= 0xdfff) kept = kept.slice(1);
      cut = true;
    }
    return { text: kept, cut };
  } catch {
    return { text: "", cut: false };
  } finally {
    if (fd !== null) { try { closeSync(fd); } catch { /* ignore */ } }
  }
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
