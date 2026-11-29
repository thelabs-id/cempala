// src/tools/cancel-task.ts
//
// Stop a task. Before this there was no way to: a runaway dispatch could only
// be ended by finding its pid by hand.
//
// Two facts are reported separately, because they can genuinely differ:
//
//   - `cancelled`  — the TASK is cancelled: its row is closed as cancelled
//                    (stored as `failed` with `cancelled_at`; see the schema
//                    note on why it is not a status of its own).
//   - `terminated` — the PROCESS TREE is known to be gone.
//
// A clean cancel is both. When termination cannot be established — a Windows
// shim whose pid already died orphaned its agent beyond reach; a pid whose
// identity cannot be verified — the request is recorded and the task reported
// still `running`, with `cancel_requested: true` and the reason. Whatever
// settles the row later records it as cancelled, late output attached
// (POST_MIGRATION_SQL), but `terminated` stays false: nobody saw it stop.
// Claiming otherwise while the agent may still be editing files is the
// comfortable lie this project keeps refusing to tell.

import type { DB } from "../db/client.ts";
import type { Result } from "./send-message.ts";
import { checkTask } from "./check-task.ts";
import { terminateTree, type TerminateOutcome } from "../platform/spawn.ts";

export interface CancelTaskInput {
  task_id: string;
  /** Who is cancelling; recorded in the result. Optional. */
  agent_id?: string | null;
}

export interface CancelTaskOutput {
  task_id: string;
  /** The row's status after this call: `failed` once cancelled. */
  status: string;
  /** The task is cancelled (its row is closed as cancelled). */
  cancelled: boolean;
  /** The process tree is known to be gone (true too when nothing ever ran). */
  terminated: boolean;
  /** Cancellation was requested but could not be confirmed yet. */
  cancel_requested?: boolean;
  /** What happened, in words: why it is or is not confirmed. */
  detail: string;
  result: string | null;
}

const NOT_STARTED = ["pending", "claimed", "needs_approval"];

interface Proc { pid: number | null; pid_is_agent: number | null; pid_start_token: string | null }

export async function cancelTask(db: DB, input: CancelTaskInput): Promise<Result<CancelTaskOutput>> {
  if (!input.task_id || typeof input.task_id !== "string") {
    return { ok: false, error: "task_id is required", code: "invalid_input" };
  }
  const who = typeof input.agent_id === "string" && input.agent_id ? input.agent_id : "a caller";

  for (let attempt = 0; attempt < 3; attempt++) {
    const row = db.get<{ status: string; cancelled_at: number | null }>(
      `SELECT status, cancelled_at FROM tasks WHERE id = ?`, [input.task_id],
    );
    if (!row) return { ok: false, error: `task ${input.task_id} not found`, code: "not_found" };
    if (row.status === "completed" || row.status === "failed") {
      // Settled — its result stands. But a settled row is not a stopped
      // tree: an agent can report and leave something it started running.
      // Clean that up when it can be verified as this task's.
      return cleanUpSettled(db, input.task_id, row.status);
    }
    if (row.status !== "running" && !NOT_STARTED.includes(row.status)) {
      return {
        ok: false,
        error: `task ${input.task_id} is ${row.status}; it never ran, so there is nothing to cancel`,
        code: "invalid_state",
      };
    }
    if (row.status === "running") return cancelRunning(db, input.task_id, who);

    // Nothing has started, so there is nothing to stop — only a row to
    // close. Guarded on the status just read; if a delivery starts the row
    // in between, loop and cancel it through the running path instead.
    const now = Date.now();
    const detail = `cancelled by ${who} before it started`;
    const r = db.run(
      `UPDATE tasks SET status = 'failed', result = ?, completed_at = ?, cancelled_at = ?, terminated_at = ?
        WHERE id = ? AND status = ?`,
      [detail, now, now, now, input.task_id, row.status],
    );
    if (r.changes > 0) {
      return { ok: true, data: { task_id: input.task_id, status: "failed", cancelled: true, terminated: true, detail, result: detail } };
    }
  }
  return { ok: false, error: `task ${input.task_id} kept changing state; try again`, code: "invalid_state" };
}

async function cancelRunning(db: DB, id: string, who: string): Promise<Result<CancelTaskOutput>> {
  // Launch in progress: the row is running but its pid is not recorded yet.
  // Record the request FIRST — reconciling now would find no process and
  // settle the row as a failure, after which the launcher, unaware of any
  // cancel, would start the agent anyway. The launcher re-reads this flag
  // right after it records the pid and stops the agent itself.
  const launching = db.get<{ pid: number | null }>(`SELECT pid FROM tasks WHERE id = ? AND status = 'running'`, [id]);
  if (launching && launching.pid === null) {
    const claimed = db.run(
      `UPDATE tasks SET cancel_requested_at = COALESCE(cancel_requested_at, ?) WHERE id = ? AND status = 'running' AND pid IS NULL`,
      [Date.now(), id],
    );
    if (claimed.changes > 0) {
      return {
        ok: true,
        data: {
          task_id: id, status: "running", cancelled: false, terminated: false, cancel_requested: true,
          detail: "the agent was still being launched; the launcher stops it as soon as it starts, and the task is then recorded as cancelled",
          result: null,
        },
      };
    }
  }

  // Reconcile first: a run that already FINISHED keeps its own verdict —
  // cancelling done work would overwrite a real result. But a settled row is
  // not a stopped tree: the agent can have written its answer while
  // something it started is still running, so the tree is still stopped.
  const current = checkTask(db, { task_id: id });
  if (!current.ok) return current;
  const proc = () => db.get<Proc>(`SELECT pid, pid_is_agent, pid_start_token FROM tasks WHERE id = ?`, [id]);
  const stop = (p: Proc | undefined) => stopRecorded(id, p);

  if (current.data.status !== "running") {
    const outcome = await stop(proc());
    if (outcome.confirmed) db.run(`UPDATE tasks SET terminated_at = COALESCE(terminated_at, ?) WHERE id = ?`, [Date.now(), id]);
    return {
      ok: true,
      data: {
        task_id: id, status: current.data.status, cancelled: current.data.cancelled, terminated: outcome.confirmed,
        detail: `the task had already finished (${current.data.status}); its result stands. Process: ${outcome.detail}`,
        result: current.data.result,
      },
    };
  }

  // Claim the cancellation atomically BEFORE signalling anything: only while
  // the row is still running. If a settle won the race, signalling would
  // kill a process whose task already has a real result.
  const claimed = db.run(
    `UPDATE tasks SET cancel_requested_at = COALESCE(cancel_requested_at, ?) WHERE id = ? AND status = 'running'`,
    [Date.now(), id],
  );
  if (claimed.changes === 0) return answerFromRow(db, id, "the task settled before it could be cancelled; its result stands", false);

  // No pid yet means the launcher has not recorded it; it checks for this
  // request right after it does, and stops the agent itself.
  const outcome = await stop(proc());
  if (!outcome.confirmed) {
    const now = readState(db, id);
    if (now && now.status !== "running") return answerFromRow(db, id, outcome.detail, false);
    return {
      ok: true,
      data: {
        task_id: id, status: "running", cancelled: false, terminated: false, cancel_requested: true,
        detail: `cancellation requested but not confirmed: ${outcome.detail}. ` +
          "The task will be recorded as cancelled when it next settles; check_task reports it.",
        result: null,
      },
    };
  }

  const now = Date.now();
  db.run(`UPDATE tasks SET terminated_at = COALESCE(terminated_at, ?) WHERE id = ?`, [now, id]);
  const detail = `cancelled by ${who}: ${outcome.detail}`;
  db.run(
    `UPDATE tasks SET status = 'failed', result = ?, exit_code = -1, completed_at = ?, cancelled_at = ?
      WHERE id = ? AND status = 'running'`,
    [detail, now, now, id],
  );
  // Whether our write or a concurrent settle won, the row is the answer —
  // and the trigger made a settle after our request a cancellation too.
  return answerFromRow(db, id, outcome.detail, true);
}

/** Stop a row's recorded process tree, identified by what was recorded at launch. */
function stopRecorded(id: string, p: Proc | undefined): Promise<TerminateOutcome> {
  return terminateTree(p?.pid ?? null, p?.pid_is_agent === 1, { kind: "recorded", startToken: p?.pid_start_token ?? null, taskId: id });
}

/** A settled task: its result stands; only a verified leftover tree is stopped. */
async function cleanUpSettled(db: DB, id: string, status: string): Promise<Result<CancelTaskOutput>> {
  const p = db.get<Proc>(`SELECT pid, pid_is_agent, pid_start_token FROM tasks WHERE id = ?`, [id]);
  const outcome = await stopRecorded(id, p);
  if (outcome.confirmed) db.run(`UPDATE tasks SET terminated_at = COALESCE(terminated_at, ?) WHERE id = ?`, [Date.now(), id]);
  return answerFromRow(db, id, `the task had already finished (${status}); its result stands. Process: ${outcome.detail}`, outcome.confirmed);
}

interface State { status: string; result: string | null; cancelled_at: number | null; terminated_at: number | null }

function readState(db: DB, id: string): State | undefined {
  return db.get<State>(`SELECT status, result, cancelled_at, terminated_at FROM tasks WHERE id = ?`, [id]);
}

function answerFromRow(db: DB, id: string, detail: string, terminated: boolean): Result<CancelTaskOutput> {
  const s = readState(db, id);
  if (!s) return { ok: false, error: `task ${id} disappeared while being cancelled`, code: "not_found" };
  return {
    ok: true,
    data: {
      task_id: id, status: s.status, cancelled: s.cancelled_at !== null,
      terminated: terminated || s.terminated_at !== null, detail, result: s.result,
    },
  };
}
