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
import { dispatch, type DispatchDuplicate, type DispatchOutput } from "./dispatch.ts";
import { extractAgentSessionId, readCaptureHead, readCaptureTail } from "./agent-output.ts";
import { existsSync } from "node:fs";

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
  worktree_path: string | null;
  worktree_branch: string | null;
  worktree_base: string | null;
  worktree_repo: string | null;
  worktree_removed_at: number | null;
}

export async function continueTask(db: DB, cfg: AppConfig, input: ContinueTaskInput): Promise<Result<ContinueTaskOutput>> {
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
            worktree_path, worktree_branch, worktree_base, worktree_repo, worktree_removed_at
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
  let sessionId = parent.agent_session_id;
  if (!sessionId && parent.output_file) {
    sessionId = extractAgentSessionId(agent, readCaptureHead(parent.output_file))
      ?? extractAgentSessionId(agent, readCaptureTail(parent.output_file));
    if (sessionId) db.run(`UPDATE tasks SET agent_session_id = ? WHERE id = ?`, [sessionId, parent.id]);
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

  // Never looser than the original. Its network and read-only state are
  // read from what was recorded when it ran.
  const parentAllowedNetwork = parent.network_enforcement === "allowed";
  const parentReadOnly = parent.read_only_enforcement !== null;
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
  // An isolated task is continued in its own worktree — never silently
  // somewhere else. Once that worktree is gone, so is the place the session
  // worked in.
  const wt = parent.worktree_path && parent.worktree_branch && parent.worktree_base && parent.worktree_repo
    ? { path: parent.worktree_path, branch: parent.worktree_branch, base: parent.worktree_base, repo: parent.worktree_repo, runCwd: parent.cwd }
    : null;
  if (wt && (parent.worktree_removed_at !== null || !existsSync(wt.path))) {
    return {
      ok: false,
      error: `task ${parent.id} ran in worktree ${wt.path}, which has been removed; its branch ${wt.branch} keeps the work — start a new task for a follow-up`,
      code: "worktree_removed",
    };
  }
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
    allowed_tools: input.allowed_tools,
  }, { resumeSessionId: sessionId, parentTaskId: parent.id, ...(wt ? { worktree: wt } : {}) });
  if (!r.ok) return r;
  return { ok: true, data: { ...r.data, parent_task_id: parent.id } };
}
