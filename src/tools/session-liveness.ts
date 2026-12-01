// src/tools/session-liveness.ts
//
// Whether an earlier run of an agent session still has its agent process
// alive, after its row was settled.
//
// A row can be settled before its agent exits. check_task and the reaper
// settle a run from the final event in its output — deliberately, since that
// verdict is the most reliable signal there is, and it is what lets a caller
// get its answer on Windows, where the recorded pid may be a launcher the
// agent outlives. An agent can also call complete_task and keep going. Either
// way the row says finished while the agent still holds its session, and a
// continuation resumed then would run beside it: two histories that never
// see each other's turns, and in a worktree two agents editing one tree.
//
// The database rule (one active ROW per session, schema.ts) cannot see this:
// the row is no longer active. So continue_task asks this module too.
//
// Only the agent process itself counts, never the rest of its process
// group: a background job the agent started (a dev server, say) does not
// use the session, and counting it would block a session for as long as
// that job lives. remove_worktree, which cares about the directory rather
// than the session, does count those (worktree.ts).
//
// Only CERTAIN evidence blocks: a process alive now that started at the
// very moment recorded for it at launch (its start token). A run with no
// recorded token, or a process whose start time cannot be read, is unknown
// and does not block — guessing would refuse sessions over reused pids. The
// token's resolution is the platform's start-time resolution, so a pid
// reused by a process started in the same instant would be mistaken for the
// agent; that is the residual error, and it errs toward refusing.
//
// Both recorded processes of a run are asked. The launcher: while an npm
// .cmd shim on Windows is alive its agent is running (the shim waits for
// it), and the agent behind it is identified only asynchronously after
// launch — so a live launcher covers that window. The agent itself, once
// identified (agent_pid), covers the agent outliving its launcher.
//
// It reads OS state, so on its own the answer can go stale: a row can gain
// a run, or a launcher can publish its agent's pid and exit, while the
// processes are being asked. dispatch therefore takes a snapshot of the
// session's rows with the answer, and inserts the new run's row only inside
// an immediate transaction that finds the snapshot unchanged — asking again
// if it changed (reserveSession in dispatch.ts). No row is visible until the
// decision is made, so nothing provisional can be claimed, retried into or
// stranded. continue_task asks first as well, only to refuse early. An older
// cempala sharing the database does not run this check at all.

import type { DB } from "../db/client.ts";
import { processStartTime, runMayBeGoing } from "../platform/spawn.ts";

interface RunRow {
  id: string;
  status: string;
  pid: number | null;
  token: string | null;
  agentPid: number | null;
  agentToken: string | null;
}

/**
 * Runs this server launched and still holds a handle to. The start token
 * that identifies a run is recorded in the background after launch (on
 * Windows it costs a PowerShell start, seconds on a loaded machine), and a
 * row can be settled from its final event before it lands. In that window
 * the token check alone found nothing and let a continuation run beside the
 * live agent. A handle this server holds, while it reports the child
 * running, is certain evidence of its own. A run launched by another server
 * in that same window is still unknown here: the residual case.
 */
const held = new Map<string, { pid: number; running: () => boolean }>();

/** Record a launched run until its child exits. */
export function holdRun(taskId: string, pid: number, running: () => boolean, exited: Promise<unknown>): void {
  held.set(taskId, { pid, running });
  const release = () => { if (held.get(taskId)?.pid === pid) held.delete(taskId); };
  exited.then(release, release);
}

/**
 * Every row of the session (and the parent, by id, for one recorded before
 * its session id was), with exactly the fields the answer depends on.
 */
function sessionRows(db: DB, sessionId: string, parentId: string): RunRow[] {
  return db.all<RunRow>(
    `SELECT id, status, pid, pid_start_token AS token, agent_pid AS agentPid, agent_pid_token AS agentToken
       FROM tasks WHERE agent_session_id = ? OR id = ? ORDER BY id`,
    [sessionId, parentId]);
}

/**
 * The session's rows as a comparable string. Equal snapshots mean no run was
 * added, settled, launched or identified in between.
 */
export function sessionSnapshot(db: DB, sessionId: string, parentId: string): string {
  return JSON.stringify(sessionRows(db, sessionId, parentId));
}

/**
 * The first run of this session whose agent (or its launcher) is certainly
 * still running, and the snapshot of the rows that answer was taken from.
 */
export async function sessionLiveRun(
  db: DB, sessionId: string, parentId: string,
): Promise<{ live: { id: string; pid: number } | undefined; snapshot: string }> {
  const rows = sessionRows(db, sessionId, parentId);
  const snapshot = JSON.stringify(rows);
  for (const r of rows) {
    const h = held.get(r.id);
    if (h && r.pid === h.pid && h.running()) return { live: { id: r.id, pid: h.pid }, snapshot };
    for (const [pid, token] of [[r.agentPid, r.agentToken], [r.pid, r.token]] as const) {
      if (pid !== null && token && await sameProcess(pid, token)) return { live: { id: r.id, pid }, snapshot };
    }
  }
  return { live: undefined, snapshot };
}

/** The session_busy message for a run found by sessionLiveRun. */
export function sessionLiveMessage(live: { id: string; pid: number }): string {
  return `task ${live.id} in this agent session still has a live process (pid ${live.pid}), so the session is still in use; ` +
    `wait for it to exit or stop that process, then continue (cancel_task on that task stops it, ` +
    `except a Windows agent whose launcher has already exited, which has to be stopped by hand)`;
}

/**
 * Running now (zombies excluded where the platform can tell; a process
 * group with only other members left is not this process), and started at
 * the recorded moment.
 */
async function sameProcess(pid: number, token: string): Promise<boolean> {
  if (await runMayBeGoing(pid) !== "process") return false;
  const started = await processStartTime(pid);
  return started !== null && started.token === token;
}
