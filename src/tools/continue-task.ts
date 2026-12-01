// src/tools/continue-task.ts
//
// continue_task: a follow-up turn in the SAME agent session a finished task
// ran in, so the agent keeps the context it built instead of being told
// everything again.
//
// A continuation is a new task row (linked by parent_task_id) that goes
// through dispatch, so it is judged exactly like any other run: the prompt
// denylist, the trust boundary for the original task's cwd as it stands
// NOW, the one-hop limit, the sandbox and tool flags — all re-applied. The
// only thing carried over is the agent's own session.
//
// It can never be looser than the task it continues. A follow-up to a run
// without network may not turn network on, and a follow-up to a read-only
// run may not write; it inherits both by default and may only narrow them.
//
// Resume behaviour was measured on every agent (Codex, Claude, Antigravity,
// OpenCode 2.x): each kept its context across the resume, and each,
// resumed under read-only flags, could not write — the restrictions are the
// resumed run's own, not left over from the session's first run.

import type { DB } from "../db/client.ts";
import type { AppConfig } from "../config.ts";
import { AGENT_IDS } from "../config.ts";
import type { Result } from "./send-message.ts";
import type { AgentId } from "./agent-args.ts";
import { dispatch, type DispatchDuplicate, type DispatchKind, type DispatchOutput } from "./dispatch.ts";
import { findByRequestKey } from "./request-key.ts";
import { sessionLiveRun, sessionLiveMessage } from "./session-liveness.ts";
import { extractAgentSessionId, isSafeSessionId, readCaptureHead, readCaptureTail } from "./agent-output.ts";

export interface ContinueTaskInput {
  /** The finished task whose agent session to continue. */
  task_id: string;
  /** The follow-up message. */
  prompt: string;
  created_by?: string | null;
  wait_seconds?: number | null;
  request_key?: string | null;
  /** Default: the original's. May only stay off if it was off. */
  allow_network?: boolean | null;
  /** Default: the original's. May only stay on if it was on. */
  read_only?: boolean | null;
  allowed_tools?: string[] | null;
}

export type ContinueTaskOutput = (DispatchOutput | DispatchDuplicate) & { parent_task_id: string };

interface Parent {
  id: string;
  status: string;
  assigned_to: string | null;
  cwd: string;
  output_file: string | null;
  agent_session_id: string | null;
  network_enforcement: string | null;
  read_only_enforcement: string | null;
  policy_allow_network: number | null;
  policy_read_only: number | null;
  worktree_path: string | null;
  worktree_branch: string | null;
  worktree_base: string | null;
  worktree_repo: string | null;
  worktree_gitdir: string | null;
  worktree_removed_at: number | null;
  allowed_tools: string | null;
}

export async function continueTask(db: DB, cfg: AppConfig, input: ContinueTaskInput, extras?: DispatchKind): Promise<Result<ContinueTaskOutput>> {
  if (!input.task_id || typeof input.task_id !== "string" || !input.prompt || typeof input.prompt !== "string") {
    return { ok: false, error: "task_id and prompt are required", code: "invalid_input" };
  }
  for (const k of ["allow_network", "read_only"] as const) {
    const v = input[k];
    if (v !== undefined && v !== null && typeof v !== "boolean") {
      return { ok: false, error: `${k} must be a boolean (got ${typeof v})`, code: "invalid_input" };
    }
  }

  const parent = db.get<Parent>(
    `SELECT id, status, assigned_to, cwd, output_file, agent_session_id, network_enforcement, read_only_enforcement,
            policy_allow_network, policy_read_only,
            worktree_path, worktree_branch, worktree_base, worktree_repo, worktree_gitdir, worktree_removed_at,
            allowed_tools
       FROM tasks WHERE id = ?`, [input.task_id]);
  if (!parent) return { ok: false, error: `task ${input.task_id} not found`, code: "not_found" };

  // Only a finished run has a session to resume — a running one is still
  // using it, and one that never started has none.
  if (parent.status !== "completed" && parent.status !== "failed") {
    return {
      ok: false,
      error: `task ${parent.id} is ${parent.status}; only a finished task can be continued`,
      code: "invalid_state",
    };
  }
  const agent = parent.assigned_to;
  if (!agent || !(AGENT_IDS as readonly string[]).includes(agent)) {
    return { ok: false, error: `task ${parent.id} was not run by a resumable agent`, code: "not_resumable" };
  }

  // The session id: recorded on the row, or read from the run's output (the
  // head, where Codex prints it; the tail, where the others do).
  let sessionId = parent.agent_session_id ?? launchFailedSession(db, parent.id);
  if (!sessionId && parent.output_file) {
    sessionId = extractAgentSessionId(agent, readCaptureHead(parent.output_file))
      ?? extractAgentSessionId(agent, readCaptureTail(parent.output_file));
    if (sessionId) db.run(`UPDATE tasks SET agent_session_id = ? WHERE id = ?`, [sessionId, parent.id]);
  }
  if (sessionId && !isSafeSessionId(sessionId)) {
    return { ok: false, error: `the session id recorded for task ${parent.id} is not one cempala will pass to an agent; start a new task instead`, code: "not_resumable" };
  }
  if (!sessionId) {
    return {
      ok: false,
      error: `no agent session id was recorded for task ${parent.id}` +
        (parent.output_file ? "" : " (its output was pruned or never captured)") +
        "; start a new task instead",
      code: "not_resumable",
    };
  }

  // One run per session at a time. Two resumes of the same session would
  // each append to it without seeing the other's turn (diverging histories),
  // and in a worktree two agents would edit the same tree. Continuation rows
  // carry the session id from the moment they are recorded, so an active one
  // is visible here before its agent has printed anything.
  //
  // This read is the fast, friendly answer, not the guarantee: dispatch
  // inserts the new row later, after awaited work, so two calls can both
  // pass it. The unique index ACTIVE_SESSION_INDEX_SQL refuses the second
  // insert, and dispatch reports that as session_busy too.
  const busy = db.get<{ id: string; status: string }>(
    `SELECT id, status FROM tasks WHERE agent_session_id = ? AND status IN ('pending', 'claimed', 'running') LIMIT 1`,
    [sessionId]);
  // A keyed retry of a continuation already recorded goes on to dispatch,
  // which answers it from that row (duplicate, or a key conflict).
  const isRetry = typeof input.request_key === "string" && !!findByRequestKey(db, input.created_by, input.request_key);
  if (busy && !isRetry) {
    return {
      ok: false,
      error: `task ${busy.id} is already ${busy.status} in this agent session; wait for it (check_task) and continue that one`,
      code: "session_busy",
    };
  }
  // A settled row is not proof its agent has exited: a run is settled from
  // its final output event, and an agent can call complete_task and carry
  // on. While an earlier run's agent is certainly still alive, it still
  // holds the session (see session-liveness.ts). This early answer records
  // nothing; dispatch asks again and reserves only if the session has not
  // changed since, which is the check that cannot go stale.
  if (!isRetry) {
    const { live } = await sessionLiveRun(db, sessionId, parent.id);
    // Looked up again: the live agent may be this request's own original
    // attempt, recorded while this retry was probing — dispatch then answers
    // it as the duplicate it is.
    const nowRetry = typeof input.request_key === "string" && !!findByRequestKey(db, input.created_by, input.request_key);
    if (live && !nowRetry) return { ok: false, error: sessionLiveMessage(live), code: "session_busy" };
  }

  // Never looser than the original. Its network and read-only state are
  // what it was GRANTED, recorded with its row — not what was enforced on
  // its process, which is null when none started (a launch that threw)
  // and would read as "no restrictions". Rows recorded before the policy
  // columns existed always had enforcement written at launch, so they fall
  // back to that, as before.
  const parentAllowedNetwork = parent.policy_allow_network !== null
    ? parent.policy_allow_network === 1 : parent.network_enforcement === "allowed";
  const parentReadOnly = parent.policy_read_only !== null
    ? parent.policy_read_only === 1 : parent.read_only_enforcement !== null;
  if (input.allow_network === true && !parentAllowedNetwork) {
    return {
      ok: false,
      error: `task ${parent.id} ran without network; a continuation cannot turn it on — start a new task for that`,
      code: "continuation_widens",
    };
  }
  if (input.read_only === false && parentReadOnly) {
    return {
      ok: false,
      error: `task ${parent.id} was read-only; a continuation cannot be allowed to write — start a new task for that`,
      code: "continuation_widens",
    };
  }
  // The tool allowlist, likewise: inherited when omitted, and only ever
  // narrowed. (A row recorded before this column existed has no list, which
  // is read as "no allowlist was given" — what those builds enforced.)
  let parentTools: string[] | null = null;
  if (parent.allowed_tools !== null) {
    try {
      const v = JSON.parse(parent.allowed_tools);
      if (Array.isArray(v) && v.every((t) => typeof t === "string")) parentTools = v;
    } catch { /* fall through to the check below */ }
    if (parentTools === null) {
      return { ok: false, error: `task ${parent.id} has an unreadable allowed_tools record; start a new task instead`, code: "not_resumable" };
    }
  }
  if (input.allowed_tools !== undefined && input.allowed_tools !== null && !Array.isArray(input.allowed_tools)) {
    return { ok: false, error: `allowed_tools must be an array of strings (got ${typeof input.allowed_tools})`, code: "invalid_input" };
  }
  if (parentTools !== null && Array.isArray(input.allowed_tools)) {
    const extra = input.allowed_tools.filter((t) => !parentTools!.includes(t));
    if (extra.length > 0) {
      return {
        ok: false,
        error: `task ${parent.id} ran with allowed_tools [${parentTools.join(", ")}]; a continuation cannot add ${extra.join(", ")} — start a new task for that`,
        code: "continuation_widens",
      };
    }
  }
  const allowedTools = Array.isArray(input.allowed_tools) ? input.allowed_tools : parentTools;
  // An isolated task is continued in its own worktree — never silently
  // somewhere else. Once that worktree is gone, so is the place the session
  // worked in.
  const wt = parent.worktree_path && parent.worktree_branch && parent.worktree_base && parent.worktree_repo
    ? { path: parent.worktree_path, branch: parent.worktree_branch, base: parent.worktree_base, repo: parent.worktree_repo, gitDir: parent.worktree_gitdir, runCwd: parent.cwd }
    : null;
  // Whether it still exists is dispatch's call, AFTER its keyed-retry
  // lookup: a retry of a continuation that already ran must get its
  // recorded answer even once the worktree is gone.
  const allowNetwork = input.allow_network ?? parentAllowedNetwork;
  const readOnly = input.read_only ?? parentReadOnly;

  const r = await dispatch(db, cfg, {
    target_agent: agent as AgentId,
    prompt: input.prompt,
    cwd: parent.cwd,
    created_by: input.created_by,
    wait_seconds: input.wait_seconds,
    request_key: input.request_key,
    allow_network: allowNetwork,
    read_only: readOnly,
    allowed_tools: allowedTools,
  }, { resumeSessionId: sessionId, parentTaskId: parent.id, ...(wt ? { worktree: wt } : {}) }, extras);
  if (!r.ok) return r;
  return { ok: true, data: { ...r.data, parent_task_id: parent.id } };
}

/**
 * The session of a continuation whose launch failed. Such a row ran no
 * agent, so it keeps no session id of its own (cleared, so that an older
 * cempala, which reads read-only from the enforcement a failed launch no
 * longer records, cannot resume the session through it able to write). By
 * construction its session is its parent's: this build follows the parent
 * chain, and the row's policy columns carry its limits.
 */
function launchFailedSession(db: DB, id: string): string | null {
  let at: string | null = id;
  for (let hops = 0; at !== null && hops < 50; hops++) {
    const row: { parent: string | null; session: string | null; failedLaunch: number } | undefined = db.get(
      `SELECT parent_task_id AS parent, agent_session_id AS session,
              (status = 'failed' AND pid IS NULL AND exit_code = -1) AS failedLaunch
         FROM tasks WHERE id = ?`, [at]);
    if (row == null) return null;
    if (hops > 0 && row.session) return row.session;
    // Only a failed launch hands its question up the chain.
    if (!row.failedLaunch) return null;
    at = row.parent;
  }
  return null;
}
