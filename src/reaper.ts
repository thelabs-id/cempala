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

import { collectUsage, recordUsage, USAGE_READ_BYTES } from "./tools/usage.ts";
import { lstatSync, rmSync, statSync } from "node:fs";
import type { DB } from "./db/client.ts";
import { isInside } from "./security/paths.ts";
import { pidOrGroupExists } from "./platform/spawn.ts";
import { assessTask, ACTIVITY_GRACE_MS } from "./tools/task-liveness.ts";
import { reconcileOutcome, readCaptureTail, STDERR_READ_LIMIT_BYTES } from "./tools/agent-output.ts";
import { removeWorktree, claimWorktreeRemoval, releaseWorktreeClaim, finishWorktreeRemoval, worktreeLiveProcess } from "./tools/worktree.ts";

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
  // Usage read while sweeping shares a byte budget per call; whatever is
  // left over is collected later (check_task, or retention).
  let usageBudget = USAGE_READ_BUDGET;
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
    if (swept.changes > 0) {
      details.push({ task_id: r.id, old_status: r.status });
      // Swept because nothing is running any more: its capture is final.
      let size = 0;
      try { size = r.output_file ? Math.min(lstatSync(r.output_file).size, USAGE_READ_BYTES) : 0; } catch { /* gone */ }
      if (size <= usageBudget) {
        usageBudget -= size;
        try { recordUsage(db, r.id); } catch { /* housekeeping never fails a call */ }
      }
    }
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
  // A window of candidates, resumed where the last pass stopped: rows
  // skipped below (still being written, a process still there, a file that
  // would not delete) must never hold the scan in front of the rest, however
  // many of them there are. At most SWEEP_BATCH are pruned per call; at the
  // end of the table the cursor starts over.
  const after = outputCursors.get(db) ?? { at: -1, id: "" };
  const rows = db.all<{ id: string; output_file: string; pid: number | null; completed_at: number }>(
    `SELECT id, output_file, pid, completed_at FROM tasks
      WHERE status IN ('completed', 'failed', 'rejected')
        AND completed_at IS NOT NULL AND completed_at < ?
        AND output_file IS NOT NULL
        AND (completed_at > ? OR (completed_at = ? AND id > ?))
      ORDER BY completed_at, id
      LIMIT ?`,
    [cutoff, after.at, after.at, after.id, OUTPUT_WINDOW],
  );
  setCursor(outputCursors, db, rows.length < OUTPUT_WINDOW ? null : { at: rows[rows.length - 1]!.completed_at, id: rows[rows.length - 1]!.id });
  let pruned = 0;
  let readBudget = USAGE_READ_BUDGET;
  for (const r of rows) {
    if (pruned >= SWEEP_BATCH) {
      // Not looked at this time: resume from here, not after the window.
      setCursor(outputCursors, db, previousOf(rows, r));
      break;
    }
    // A capture still being written belongs to a run that is not over — an
    // agent that outlived its launcher, or settled early and kept going —
    // and is the evidence liveness checks read. Left for a later pass.
    if (writtenRecently([r.output_file, `${r.output_file}.err`], now)) continue;
    // Quiet is not over: a settled task whose process (or POSIX group) still
    // exists can resume writing into a capture that was unlinked under it.
    // Coarse on purpose — a reused pid only delays the prune.
    if (r.pid !== null && pidOrGroupExists(r.pid)) continue;
    if (isInside(r.output_file, opts.outputDir)) {
      // Last chance to read what the run cost: the capture goes now. Only a
      // capture inside the output directory is read (one recorded under an
      // earlier output_dir is not ours), within this pass's byte budget, and
      // it is deleted only once its usage is final — kept for a later pass
      // when the read failed or the run may still be writing.
      let size = 0;
      try { size = Math.min(lstatSync(r.output_file).size, USAGE_READ_BYTES); } catch { /* gone: nothing to read */ }
      // Over budget: resume from this row next pass (the first read of a
      // pass always goes ahead, so a pass is never empty).
      if (size > readBudget && readBudget < USAGE_READ_BUDGET) {
        setCursor(outputCursors, db, previousOf(rows, r));
        break;
      }
      readBudget -= size;
      let usage: ReturnType<typeof collectUsage>;
      try { usage = collectUsage(db, r.id, now); } catch { continue; }
      if (usage.state === "provisional" || usage.state === "unreadable") continue;
      let allGone = true;
      for (const f of [r.output_file, `${r.output_file}.err`, `${r.output_file}.in`]) {
        try { rmSync(f, { force: true }); } catch { allGone = false; }
      }
      // Still open on Windows: keep the pointer, so a later pass retries.
      if (!allGone) continue;
    }
    // Cleared once gone — or at once for a path outside the directory,
    // which is not ours to delete.
    db.run(`UPDATE tasks SET output_file = NULL WHERE id = ? AND output_file = ?`, [r.id, r.output_file]);
    pruned++;
  }
  return pruned;
}

/**
 * Bytes of captures one retention pass may read for usage before stopping
 * (it resumes there next time). At least one capture is always read.
 */
const USAGE_READ_BUDGET = 64 * 1024 * 1024;

/** Candidates read per output-retention pass (see pruneOutputs). */
const OUTPUT_WINDOW = SWEEP_BATCH * 40;
/**
 * Where the next retention pass resumes, per database (a server has one;
 * tests open many, and a cursor from one must not skip rows in another).
 * Absent = from the start.
 */
const outputCursors = new WeakMap<DB, { at: number; id: string }>();
const worktreeCursors = new WeakMap<DB, string>();
function setCursor<T>(m: WeakMap<DB, T>, db: DB, v: T | null): void { if (v === null) m.delete(db); else m.set(db, v); }

/** The cursor just before `r` in `rows`, so the next pass starts AT it. */
function previousOf(rows: { id: string; completed_at: number }[], r: { id: string; completed_at: number }): { at: number; id: string } | null {
  const i = rows.indexOf(r as (typeof rows)[number]);
  return i <= 0 ? null : { at: rows[i - 1]!.completed_at, id: rows[i - 1]!.id };
}

function writtenRecently(files: string[], now: number): boolean {
  return files.some((f) => {
    try { return statSync(f).mtimeMs >= now - ACTIVITY_GRACE_MS; } catch { return false; }
  });
}

/** Candidates read per worktree-retention pass. */
const WORKTREE_WINDOW = 500;

/** Most worktrees one pass touches with git; the rest wait for the next. */
const WORKTREE_BATCH = 5;
/**
 * Worktrees this process found it could not remove (dirty, unreferenced
 * commits, git refused), and when to look again. Re-asked after a while
 * rather than never: a worktree gets committed and becomes clean.
 */
const skippedWorktrees = new Map<string, number>();
const SKIP_RETRY_MS = 6 * 60 * 60 * 1000;

/**
 * Opt-in worktree retention (`[server].worktree_retention_days`): remove the
 * git worktree of an isolated task once every task recorded in it finished
 * more than that many days ago. Never loses work: a worktree with
 * uncommitted changes is skipped (left for remove_worktree), the branch is
 * always kept, and only paths inside cempala's own worktrees directory are
 * touched — `worktree_path` comes from the database and is not trusted to
 * point anywhere else. Returns the number of worktrees marked removed.
 */
export async function pruneWorktrees(
  db: DB,
  opts: { worktreesDir: string; retentionDays: number | undefined },
  now: number = Date.now(),
): Promise<number> {
  const days = opts.retentionDays ?? 0;
  if (days <= 0) return 0;
  const cutoff = now - days * 24 * 60 * 60 * 1000;
  // One row per worktree: a continuation works in its parent's worktree, so
  // the worktree is idle only when ALL its tasks are finished, and old only
  // when the LAST of them is. "Active" is the same list remove_worktree uses
  // (ACTIVE in tools/worktree.ts): a needs_approval row never runs later —
  // approval leads to a new dispatch — so counting it kept the worktree
  // forever.
  // Resumed where the last pass stopped (by path), like output retention:
  // worktrees it keeps skipping can never hold back the ones after them.
  const rows = db.all<{ path: string; branch: string; repo: string | null; gitdir: string | null }>(
    `SELECT worktree_path AS path, max(worktree_branch) AS branch, max(worktree_repo) AS repo, max(worktree_gitdir) AS gitdir
       FROM tasks
      WHERE worktree_path IS NOT NULL AND worktree_removed_at IS NULL AND worktree_path > ?
      GROUP BY worktree_path
     HAVING sum(CASE WHEN status IN ('pending', 'claimed', 'running') THEN 1 ELSE 0 END) = 0
        AND max(coalesce(completed_at, created_at)) < ?
      ORDER BY worktree_path
      LIMIT ?`,
    [worktreeCursors.get(db) ?? "", cutoff, WORKTREE_WINDOW],
  );
  setCursor(worktreeCursors, db, rows.length < WORKTREE_WINDOW ? null : rows[rows.length - 1]!.path);
  let removed = 0;
  let touched = 0;
  for (const [i, w] of rows.entries()) {
    if (touched >= WORKTREE_BATCH) {
      // Not looked at this time: the next pass starts AT this one.
      setCursor(worktreeCursors, db, i > 0 ? rows[i - 1]!.path : null);
      break;
    }
    if ((skippedWorktrees.get(w.path) ?? 0) > now) continue;
    if (!isInside(w.path, opts.worktreesDir)) {
      // Not ours to delete: never touched, and not asked about again by
      // this process. (Not marked removed — it is not.)
      skippedWorktrees.set(w.path, Number.MAX_SAFE_INTEGER);
      continue;
    }
    // Claimed in the database first: a continuation that started on another
    // server since the query above makes the claim fail, and is left alone.
    const at = Date.now();
    if (claimWorktreeRemoval(db, w.path, at, { idleBefore: cutoff }) !== "claimed") continue;
    touched++;
    // A settled task's agent can still be running there (it called
    // complete_task and kept going). Never remove under a live process.
    if (await worktreeLiveProcess(db, w.path, now)) {
      releaseWorktreeClaim(db, w.path, at);
      skippedWorktrees.set(w.path, now + SKIP_RETRY_MS);
      continue;
    }
    const out = await removeWorktree(w.path, w.branch, w.repo, { deleteBranch: false, force: false, gitDir: w.gitdir });
    if (!out.ok) {
      // Dirty, unreferenced commits, or git refused: someone's work, or
      // something to look at by hand. Released, and asked again later.
      releaseWorktreeClaim(db, w.path, at);
      skippedWorktrees.set(w.path, now + SKIP_RETRY_MS);
      continue;
    }
    if (!finishWorktreeRemoval(db, w.path, Date.now())) {
      // Still on disk after git said it removed it: release, look again later.
      releaseWorktreeClaim(db, w.path, at);
      skippedWorktrees.set(w.path, now + SKIP_RETRY_MS);
      continue;
    }
    skippedWorktrees.delete(w.path);
    removed++;
  }
  return removed;
}
