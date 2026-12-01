// src/tools/create-task.ts
//
// FR-3: hand a task to another agent. Validate against the trust boundary
// (FR-10–FR-11c) and the prompt rules, record the row carrying that
// verdict, then DELIVER it by running the assignee in the background.
//
// Outcomes:
//   - denylist hit    → status = rejected, ok: false
//   - outside home and not approved → status = needs_approval, ok: true
//   - otherwise → status = pending, then `running` if it was delivered.
//     `delivery` reports which: "dispatched" (the assignee was started)
//     or "queued" with a named reason (nothing was started).
//
// Every outcome is a recorded row, not just the successful ones — that's
// what makes G2's audit trail cover denials and escalations, not only
// completed work. The row is written already judged rather than written
// first and judged after: it is claimable the moment it exists, so a
// `pending` row nobody had checked was work another agent could take.

import type { DB } from "../db/client.ts";
import { randomUUID } from "node:crypto";
import type { AppConfig } from "../config.ts";
import { AGENT_IDS } from "../config.ts";
import { canonicalize } from "../security/paths.ts";
import type { Result } from "./send-message.ts";
import { ensureAgent } from "./send-message.ts";
import { classifyForRecord, classifyForExecution, requestedPath, prepareWorktree, type WorktreeInfo } from "./dispatch.ts";
import { discardWorktree, type Worktree } from "./worktree.ts";
import type { RecordVerdict, ExecutableVerdict } from "./dispatch.ts";
import type { AgentId, NetworkEnforcement } from "./agent-args.ts";
import { MAX_DELIVERY_DEPTH, deliveryDepth, childDepthEnv } from "./delivery-depth.ts";
import { resolveExecutable } from "../platform/spawn.ts";
import { requestKeyProblem, findByRequestKey, keyMismatch, isRequestKeyCollision, requestFingerprint, keyedWorktree } from "./request-key.ts";

export interface CreateTaskInput {
  description: string;
  created_by: string;
  assigned_to?: string | null;
  cwd: string;
  /**
   * Whether to DELIVER the task by running the assignee, rather than only
   * recording it. Defaults to true. Set false for a task meant to sit
   * until someone claims it by hand.
   */
  deliver?: boolean | null;
  /**
   * Idempotency key, unique per created_by. A retry carrying a key already
   * used returns that task (`status: "duplicate"`) and records or starts
   * nothing new.
   */
  request_key?: string | null;
  /** Deliver it as a read-only run (enforced, or refused before launch). */
  read_only?: boolean | null;
  /**
   * "worktree": the task is worked in a new git worktree on its own branch,
   * made when the task is created — so a delivered agent and anyone who
   * claims it by hand both work there, never in the caller's tree.
   */
  isolation?: "worktree" | null;
}

/**
 * What actually happened to the assignment, reported alongside the row.
 *
 * Modelled on `network_enforcement`, and for the same reason: the caller
 * must be able to tell what was really done from what was merely asked
 * for. "Recorded" and "recorded and now running" are different promises,
 * and the whole failure this field exists to prevent was a caller assuming
 * the second when only the first had happened.
 */
export type TaskDelivery =
  /**
   * The assignee's launch was attempted. Paired with `running` while it
   * works, and with `failed` or `completed` when the run settled before
   * this call returned — none is a task still waiting to be picked up. A
   * `failed` or `completed` one may never have started an agent at all
   * (the launch threw, or the row was settled first); `network_enforcement`
   * is then null.
   */
  | {
      delivery: "dispatched";
      detail?: string;
      /**
       * What was actually enforced on the spawned agent (FR-13), reported
       * for the same reason `dispatch` reports it: a handoff that starts
       * an agent without saying what restriction it runs under is exactly
       * the silence `not_enforceable` exists to break. Antigravity cannot
       * enforce "no network" at all, and a caller assigning work to it
       * must be able to see that. Null only with `failed` or `completed`
       * when no agent started for the row — the launch threw, or the row
       * was settled first: no process for any restriction to apply to.
       */
      network_enforcement: NetworkEnforcement | null;
    }
  /** Recorded only. `reason` says why nothing was started. */
  | {
      delivery: "queued";
      reason:
        /** No `assigned_to` — there is nobody to deliver to. */
        | "unassigned"
        /** Caller passed `deliver: false`. */
        | "not_requested"
        /** Assignee is not one of the spawnable CLIs (FR-13 mapping). */
        | "agent_not_dispatchable"
        /** Assignee is spawnable in principle, but its CLI is not installed. */
        | "cli_unavailable"
        /** Assignee is the creator: a note to self, not a handoff. */
        | "self_assigned"
        /**
         * Already one delivery deep. A delivered agent may hand work on,
         * but the chain stops before it can spend without bound.
         */
        | "nested_delivery"
        /** Meant to run; the launch itself threw. Still claimable. */
        | "start_failed"
        /** Someone claimed it before delivery could start it. */
        | "claimed_elsewhere"
        /**
         * Settled by someone else (a manual claim and complete, or a
         * cancel) before delivery could start it. Nothing was launched.
         */
        | "settled_elsewhere";
      /** The result whoever settled it recorded, for "settled_elsewhere". */
      detail?: string;
    };

export type CreateTaskOutput =
  | ({ status: "pending" | "running" | "failed" | "claimed" | "completed"; task_id: string; cwd: string; worktree?: WorktreeInfo } & TaskDelivery)
  // `reason` distinguishes "approve this path" from "narrow the cwd"
  // — see the matching comment on DispatchOutput.
  | { status: "needs_approval"; path: string; task_id: string; reason: "outside_home" | "ancestor_of_denylist"; deduplicated?: true }
  // A retry: the task originally recorded under its `request_key`, as it
  // stands now. A distinct status, so it is never mistaken for a fresh task.
  | { status: "duplicate"; task_status: string; task_id: string; cwd: string; deduplicated: true; result: string | null; worktree?: WorktreeInfo };

export async function createTask(
  db: DB,
  cfg: AppConfig,
  input: CreateTaskInput,
): Promise<Result<CreateTaskOutput>> {
  if (!input.description || !input.created_by || !input.cwd) {
    return { ok: false, error: "description, created_by, and cwd are required", code: "invalid_input" };
  }
  // Runtime type checks (P1 fix). The schema advertises
  // `["string", "null"]` for `assigned_to` but the MCP wire format
  // doesn't enforce it. A wrong type passed to `ensureAgent` would
  // either be a no-op (number `0`, boolean `false`) or get coerced
  // into a string in a misleading way (`[object Object]`).
  //
  // Empty string is also rejected (P1 fix): the truthy check on
  // `if (input.assigned_to)` would skip `ensureAgent("")` and the FK
  // insert would then fail with FOREIGN KEY constraint. The user
  // gets a clearer error here than a raw SQL exception.
  if (input.assigned_to !== undefined && input.assigned_to !== null) {
    if (typeof input.assigned_to !== "string" || input.assigned_to.length === 0) {
      return {
        ok: false,
        error: `assigned_to must be a non-empty string or null (got ${JSON.stringify(input.assigned_to)})`,
        code: "invalid_input",
      };
    }
  }
  if (typeof input.description !== "string" || typeof input.created_by !== "string" || typeof input.cwd !== "string") {
    return {
      ok: false,
      error: `description, created_by, and cwd must all be strings`,
      code: "invalid_input",
    };
  }
  if (input.created_by.length === 0) {
    return { ok: false, error: "created_by must be a non-empty string", code: "invalid_input" };
  }
  // Same reasoning as dispatch's `allow_network` check: the schema says
  // boolean, the MCP wire format does not enforce it, and here a truthy
  // `"false"` would SPAWN an agent the caller asked not to spawn. Validate
  // before anything is recorded or run.
  if (input.read_only !== undefined && input.read_only !== null && typeof input.read_only !== "boolean") {
    return { ok: false, error: `read_only must be a boolean (got ${typeof input.read_only})`, code: "invalid_input" };
  }
  if (input.isolation !== undefined && input.isolation !== null && input.isolation !== "worktree") {
    return { ok: false, error: `isolation must be "worktree" when given (got ${JSON.stringify(input.isolation)})`, code: "invalid_input" };
  }
  if (input.deliver !== undefined && input.deliver !== null && typeof input.deliver !== "boolean") {
    return {
      ok: false,
      error: `deliver must be a boolean (got ${typeof input.deliver})`,
      code: "invalid_input",
    };
  }
  // Pre-seed agents so created_by / assigned_to are always FK-valid.
  ensureAgent(db, input.created_by);
  if (input.assigned_to) ensureAgent(db, input.assigned_to);

  const id = randomUUID();
  const createdAt = Date.now();

  // We persist the CANONICAL cwd (post-tilde-expansion, post-symlink
  // resolution) so audit queries read the validated location, not whatever
  // relative path the caller typed — and so the path that is judged, the
  // path that is recorded and the path any spawn runs in are one string.
  // `let`: with worktree isolation the task moves into its worktree.
  let validatedCwd = canonicalize(input.cwd);

  // Idempotency — see request-key.ts. Answered before anything is judged,
  // recorded or started, so a retry has no side effects.
  const requestKey = input.request_key ?? null;
  const keyProblem = requestKeyProblem(requestKey);
  if (keyProblem) return { ok: false, error: keyProblem, code: "invalid_input" };
  // The request as ASKED — fixed now, so a later claim rewriting assigned_to
  // cannot turn an exact retry into a conflict, and a changed `deliver` is
  // recognised as different work rather than answered with the old task.
  const fingerprintParts = {
    via: "mailbox", description: input.description, assigned_to: input.assigned_to ?? null,
    cwd: requestedPath(input.cwd), deliver: input.deliver !== false, read_only: input.read_only === true,
    // Only when set: a fingerprint hashes every key, a null one included,
    // so adding `isolation: null` to every request would make a retry of a
    // row recorded by an older cempala a request_key_conflict.
    ...(input.isolation ? { isolation: input.isolation } : {}),
  };
  const fingerprint = requestFingerprint(fingerprintParts);
  // The same request as written by a development build between releases,
  // which hashed `isolation: null` into every request: still this request.
  // (An isolated request has no such twin — it is always different work.)
  const legacyFingerprint = input.isolation ? null : requestFingerprint({ ...fingerprintParts, isolation: null });
  const answerDuplicate = (): Result<CreateTaskOutput> | null => {
    if (requestKey === null) return null;
    const existing = findByRequestKey(db, input.created_by, requestKey);
    if (!existing) return null;
    const mismatch = keyMismatch(existing, fingerprint, [legacyFingerprint]);
    if (mismatch) return { ok: false, error: mismatch, code: "request_key_conflict" };
    // A rejection stays a rejection on retry (FR-9), as it does in dispatch.
    if (existing.status === "rejected") {
      return {
        ok: false,
        error: `request_key matches task ${existing.task_id}, which was rejected: ${existing.result ?? ""}`,
        code: "rejected_duplicate",
      };
    }
    // Hand back the actionable verdict, as dispatch does: approve, or narrow?
    if (existing.status === "needs_approval") {
      // Judged again as the path stands NOW — each outcome needs a
      // different next step, and only one of them is "it was approved".
      const now = classifyForRecord(db, cfg, validatedCwd);
      if (now.kind === "needs_approval") {
        return {
          ok: true,
          data: { status: "needs_approval", path: validatedCwd, task_id: existing.task_id, reason: now.reason, deduplicated: true },
        };
      }
      if (now.kind === "rejected") {
        return {
          ok: false,
          error: `request_key matches task ${existing.task_id}, which awaited approval; its path is now refused: ${now.error}`,
          code: now.code,
        };
      }
    }
    return {
      ok: true,
      data: {
        status: "duplicate", task_status: existing.status, task_id: existing.task_id, cwd: existing.path,
        deduplicated: true, result: existing.result,
        ...keyedWorktree(existing),
      },
    };
  };
  const duplicate = answerDuplicate();
  if (duplicate) return duplicate;

  // Worktree isolation. The ORIGINAL location is judged first, as in
  // dispatch (prepareWorktree): a refused location gets no worktree and is
  // recorded below on its own verdict, exactly as without isolation.
  let worktree: Worktree | null = null;
  const originCwd = validatedCwd;
  if (input.isolation === "worktree") {
    const prep = await prepareWorktree(db, cfg, validatedCwd, id);
    if (prep.kind === "failed") {
      const why = `worktree isolation failed: ${prep.error}`;
      try {
        db.run(
          `INSERT INTO tasks(id, description, created_by, assigned_to, cwd, status, via, created_at, result, completed_at, request_key, request_fingerprint)
           VALUES (?, ?, ?, ?, ?, 'rejected', 'mailbox', ?, ?, ?, ?, ?)`,
          [id, input.description, input.created_by, input.assigned_to ?? null, validatedCwd, createdAt, why, Date.now(),
           requestKey, requestKey === null ? null : fingerprint]);
      } catch (err) {
        if (!isRequestKeyCollision(err)) throw err;
        return answerDuplicate() ?? { ok: false, error: "request_key collided but no task holds it", code: "invalid_state" };
      }
      return { ok: false, error: why, code: "worktree_failed" };
    }
    if (prep.kind === "made") {
      worktree = prep.worktree;
      validatedCwd = canonicalize(worktree.runCwd);
    }
  }
  const worktreeInfo = worktree ? { path: worktree.path, branch: worktree.branch, base: worktree.base } : undefined;
  // A worktree made for this call that no row will ever point at — refused
  // after all, or beaten by a retry — is removed again; see dispatch.
  const discardFresh = async () => {
    if (!worktree) return;
    await discardWorktree(worktree);
    worktree = null;
    validatedCwd = originCwd;
  };

  // Decided before classification, because whether this task will be run
  // decides whether the prompt rules apply to it at all.
  const why = whyNotDeliver(cfg, input, validatedCwd);

  // Judge first, then record the row already carrying its verdict — see
  // `classifyForExecution`. Nothing can claim a task that has not been
  // judged, because no such row is ever written.
  //
  // Which classifier depends on whether this task can be RUN. A task that
  // will only ever be recorded is judged by path alone and gets back a
  // verdict with no means of execution attached; only the deliverable case
  // is handed a runner, and that one always scans the prompt. Asking one
  // function to do both with a flag is what put an executable capability
  // in the hand of the branch that skipped the prompt rules.
  const executable = why ? null : classifyForExecution(db, cfg, {
        taskId: id,
        target_agent: input.assigned_to as AgentId,
        // The prompt as the agent would receive it, preamble included:
        // that exact text is what reaches the agent, and it carries
        // caller-controlled identity and path material of its own.
        prompt: deliveryPrompt(input, id, validatedCwd),
        validatedCwd,
        allowNetwork: cfg.dispatch.allow_network_default,
        // Mark the child as one delivery deep, so the cempala it starts
        // for itself will record further tasks instead of spawning.
        extraEnv: childDepthEnv(),
        readOnly: input.read_only === true,
      });
  // Same verdict shape either way for the recording below; `executable`
  // is the typed handle that carries the runner, and it exists only when
  // this task is deliverable.
  const verdict: RecordVerdict | ExecutableVerdict = executable ?? classifyForRecord(db, cfg, validatedCwd);

  /** Insert the judged row. False when a concurrent retry with this key got there first. */
  const record = (status: string, result: string | null, completed: boolean): boolean => {
    try {
      db.run(
        `INSERT INTO tasks(id, description, created_by, assigned_to, cwd, status, via, created_at, result, completed_at, request_key, request_fingerprint, worktree_path, worktree_branch, worktree_base, worktree_repo, worktree_gitdir)
         VALUES (?, ?, ?, ?, ?, ?, 'mailbox', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [id, input.description, input.created_by, input.assigned_to ?? null, validatedCwd, status, createdAt,
         result, completed ? Date.now() : null, requestKey, requestKey === null ? null : fingerprint,
         worktree?.path ?? null, worktree?.branch ?? null, worktree?.base ?? null, worktree?.repo ?? null, worktree?.gitDir ?? null],
      );
      return true;
    } catch (err) {
      if (isRequestKeyCollision(err)) return false;
      throw err;
    }
  };
  // Another server inserted under this key first: its row is the task.
  const lostRace = (): Result<CreateTaskOutput> =>
    answerDuplicate() ?? { ok: false, error: "request_key collided but no task holds it", code: "invalid_state" };

  if (verdict.kind === "rejected") {
    await discardFresh();
    if (!record("rejected", verdict.record, true)) return lostRace();
    return { ok: false, error: verdict.error, code: verdict.code };
  }
  if (verdict.kind === "needs_approval") {
    await discardFresh();
    if (!record("needs_approval", null, false)) return lostRace();
    return {
      ok: true,
      // Pass through the verdict's reason so the caller can tell
      // "approve this path" from "narrow the cwd".
      data: { status: "needs_approval", path: validatedCwd, task_id: id, reason: verdict.reason },
    };
  }
  if (!record("pending", null, false)) { await discardFresh(); return lostRace(); }

  // Allowed. The row exists and is claimable; now try to DELIVER it.
  if (why) {
    return { ok: true, data: { status: "pending", task_id: id, cwd: validatedCwd, worktree: worktreeInfo, delivery: "queued", reason: why } };
  }

  // Run the assignee on this row, under dispatch's own policy — see
  // `executeTaskRow`. Deliberately NOT awaited, and that is the whole
  // point of the mailbox: the caller gets its turn back immediately while
  // the work proceeds, and collects the outcome later with `check_task`.
  //
  // Not awaiting still spawns before we return. Everything in that
  // function up to the bounded wait — the denylist checks, the trust
  // boundary, the argv, the row's move to 'running', the spawn itself —
  // is synchronous, so it has all happened by the time control comes back
  // here. That is what lets the status below be READ rather than
  // predicted: we report what the database says happened, not what we
  // intended to happen.
  // The bound runner from the verdict: the ONLY thing it can start is the
  // work that was judged. Deliberately NOT awaited — that is the whole
  // point of the mailbox: the caller gets its turn back immediately while
  // the work proceeds, and collects the outcome later with `check_task`.
  //
  // Not awaiting still spawns before we return. Everything up to the
  // bounded wait — the argv, the row's move to 'running', the spawn
  // itself — is synchronous, so it has all happened by the time control
  // comes back here. That is what lets the status below be READ rather
  // than predicted. The one-second wait belongs to the BACKGROUND
  // observer, not to this call: a CLI that starts cleanly and dies
  // milliseconds later is reported `running` and settles to `failed` on
  // the row, where `check_task` finds it.
  // Only the executable branch carries a runner, and reaching here means
  // `why` was null — the queued return above is the only path a
  // record-only verdict can take. Written out rather than asserted, so
  // the compiler keeps checking it rather than taking our word.
  if (!executable || executable.kind !== "allowed") {
    return { ok: false, error: `task ${id} was recorded but has no runner`, code: "invalid_state" };
  }
  const running = executable.run(1);
  running.catch(() => { /* the task row carries the outcome */ });

  // Report the row, not the intention. Everything above ran synchronously,
  // so the database now holds what actually happened — and the states it
  // can hold are genuinely different outcomes that must not be flattened
  // into one cheerful answer. `Bun.which` proved an executable resolves;
  // it did not prove the spawn succeeds.
  // `started_at` is written only by the launcher, immediately before it
  // spawns — so it is the record of whether THIS call started a worker.
  // The row's status alone cannot say: a task claimed and completed by
  // hand in the window before delivery looks exactly like a delivered run
  // that finished fast, and reporting that as "dispatched", with a
  // network_enforcement for a process that never existed, would be the
  // invention every branch below exists to avoid.
  const row = db.get<{ status: string; result: string | null; started_at: number | null; network_enforcement: NetworkEnforcement | null }>(
    `SELECT status, result, started_at, network_enforcement FROM tasks WHERE id = ?`, [id],
  );
  const launched = row?.started_at !== null && row?.started_at !== undefined;

  // Finished without this call ever launching it: settled elsewhere.
  if ((row?.status === "completed" || row?.status === "failed") && !launched) {
    return {
      ok: true,
      data: {
        status: row.status, task_id: id, cwd: validatedCwd, worktree: worktreeInfo, delivery: "queued",
        reason: "settled_elsewhere", detail: row.result ?? undefined,
      },
    };
  }

  // Rejected: the prompt rules refused it. A real refusal, never a
  // successfully queued task. (Normally caught by the earlier preflight;
  // reachable here if the two ever disagree, and a refusal that only one
  // of them enforces must still surface as one.)
  if (row?.status === "rejected") {
    return { ok: false, error: row.result ?? "task rejected by the prompt denylist", code: "denylist_prompt" };
  }

  // Failed: the spawn was attempted and did not survive. Delivery HAPPENED
  // — calling this "queued" would describe a task nobody will ever pick up
  // as one waiting to be picked up.
  if (row?.status === "failed") {
    return {
      ok: true,
      data: {
        status: "failed", task_id: id, cwd: validatedCwd, worktree: worktreeInfo, delivery: "dispatched",
        // As stored: null when the launch threw and no agent ever ran.
        detail: row.result ?? undefined, network_enforcement: row.network_enforcement,
      },
    };
  }

  // Somebody claimed it in the window between the insert and the start.
  // Reporting `pending` here would describe a row that is no longer
  // waiting, and would invite the caller to expect a second claimer.
  if (row?.status === "claimed") {
    return {
      ok: true,
      data: { status: "claimed", task_id: id, cwd: validatedCwd, worktree: worktreeInfo, delivery: "queued", reason: "claimed_elsewhere" },
    };
  }

  // Still pending: something threw before the row could even start —
  // resolving the argv, or creating the output directory. Nothing is
  // running and the task is still claimable, so it is honestly queued;
  // the reason says it was meant to run and could not.
  if (row?.status === "pending") {
    return {
      ok: true,
      data: { status: "pending", task_id: id, cwd: validatedCwd, worktree: worktreeInfo, delivery: "queued", reason: "start_failed" },
    };
  }

  // Already finished. Reachable because the spawned agent runs in its own
  // process and can call `complete_task` before this read — a fast agent
  // beating its parent to the row is a race, not an error.
  if (row?.status === "completed") {
    return {
      ok: true,
      data: {
        status: "completed", task_id: id, cwd: validatedCwd, worktree: worktreeInfo, delivery: "dispatched",
        // As stored: null when the row was settled before any agent started.
        detail: row.result ?? undefined, network_enforcement: row.network_enforcement,
      },
    };
  }

  if (row?.status === "running") {
    return {
      ok: true,
      data: {
        status: "running", task_id: id, cwd: validatedCwd, worktree: worktreeInfo, delivery: "dispatched",
        network_enforcement: executable.network_enforcement,
      },
    };
  }

  // A row that vanished, or holds a status this function does not model.
  // Erroring beats inventing: every branch above names a state the caller
  // can act on, so anything left is something we do not understand, and
  // dressing it up as `pending` would be the fabrication all of these
  // branches exist to avoid.
  return {
    ok: false,
    error: row
      ? `task ${id} is in unexpected status '${row.status}' after delivery`
      : `task ${id} disappeared during delivery`,
    code: row ? "invalid_state" : "not_found",
  };
}

/**
 * Why this task cannot be delivered, or `null` when it can be.
 *
 * Every branch is a case where spawning would be wrong rather than merely
 * unavailable, so each one is named in the result: a caller that gets back
 * `queued` can tell "nobody to send it to" from "that agent isn't
 * installed", and the second is fixable.
 */
function whyNotDeliver(
  cfg: AppConfig,
  input: CreateTaskInput,
  /** Where the agent would run: a relative exec_command resolves there. */
  validatedCwd: string,
): Extract<TaskDelivery, { delivery: "queued" }>["reason"] | null {
  if (input.deliver === false) return "not_requested";
  if (!input.assigned_to) return "unassigned";
  // Depth cap: A delivers to B, and B — reading a description that asks it
  // to involve A — delivers back. Each hop is a real agent spending real
  // provider quota, and nothing in the loop is obviously wrong from inside
  // any single step, so it has to be stopped from outside.
  //
  // The marker travels in the environment because that is the one channel
  // that survives the hop: cempala spawns the agent, the agent spawns its
  // own cempala as an MCP server, and a child inherits its parent's
  // environment. So a server running underneath a delivered agent can see
  // that it is already one delivery deep, which it could not learn from
  // the database — those rows say who asked, not who was spawned by whom.
  if (deliveryDepth() >= MAX_DELIVERY_DEPTH) return "nested_delivery";
  // A task an agent files for itself is a note, not a handoff. Delivering
  // it would spawn a second copy of the agent that just asked for it —
  // and, since that copy can file tasks too, is the one delegation loop
  // cheap enough to close here.
  if (input.assigned_to === input.created_by) return "self_assigned";
  if (!(AGENT_IDS as readonly string[]).includes(input.assigned_to)) return "agent_not_dispatchable";
  // Spawnable in principle is not the same as installed. Checking now
  // keeps an uninstalled CLI a QUEUED task somebody can still claim,
  // rather than a failed one — the spawn would otherwise throw and settle
  // the row as a failure that says nothing about being recoverable.
  const exe = cfg.agents[input.assigned_to as AgentId]?.exec_command?.[0];
  // Resolved the way the launch will resolve it — against the task's own
  // cwd — so the mailbox and dispatch agree on whether an agent exists.
  if (!exe || !resolveExecutable(exe, validatedCwd)) return "cli_unavailable";
  return null;
}

// The depth helpers live in delivery-depth.ts so `dispatch` enforces the
// same one-hop limit; re-exported here for existing importers.
export { MAX_DELIVERY_DEPTH, DELIVERY_DEPTH_ENV, deliveryDepth } from "./delivery-depth.ts";

/**
 * The prompt a delivered agent receives.
 *
 * The description is the work and is passed through unchanged; the
 * preamble only says where the request came from and where it is being
 * worked. It deliberately does NOT instruct the agent to call
 * `claim_task` / `complete_task`: the row is settled from the agent's own
 * output when the run ends (see `executeTaskRow`), so requiring a callback
 * would add a way to fail at reporting work that was actually done —
 * particularly for a spawned Claude, whose FR-14 argv narrows its tools.
 * An agent that does call `complete_task` still wins; nothing overwrites
 * its verdict.
 */
function deliveryPrompt(input: CreateTaskInput, taskId: string, cwd: string): string {
  return [
    `You have been handed this task by '${input.created_by}' via Cempala (task ${taskId}).`,
    `It is being worked in ${cwd}. Your final response is recorded as the task's result.`,
    "",
    input.description,
  ].join("\n");
}

// ensureAgent is imported from send-message.ts.
