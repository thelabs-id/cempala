// src/tools/dispatch.ts
//
// FR-6: the synchronous "do this now and tell me the result" path.
//
// Flow:
//   1. Judge the request FIRST (`classifyForExecution`) — the prompt against the
//      denylist, then `cwd` against the trust boundary — and record a
//      `tasks` row (`via = "dispatch"`) already carrying the verdict:
//        - denylist hit (path or prompt) → row inserted `rejected`,
//          return ok:false. Nothing spawns.
//        - cwd outside the home directory and not covered by an
//          approved_paths root → row inserted `needs_approval`, return
//          ok:true {status: "needs_approval", path, task_id}. Nothing
//          spawns.
//        - otherwise → row inserted `pending`, then moved to `running`
//          by a guarded update, and step 2 follows.
//      Judging before recording is what keeps an unchecked row from ever
//      being visible: a `pending` row is claimable the instant it exists.
//   2. Spawn the target CLI **detached**, stdout+stderr redirected to
//      `output_file`. Set the child's cwd via Bun.spawn({ cwd }) (not via
//      a CLI flag — there is deliberately one mechanism).
//   3. Wait up to `wait_seconds` (default 120, hard ceiling 600) for the
//      process to exit.
//        - exits in time → parse, set status, return result.
//        - still running at timeout → return {status: "running",
//          task_id, network_enforcement}. The process keeps running; only
//          `check_task` can retrieve its eventual result.

import { recordUsage, type TaskUsage } from "./usage.ts";
import { existsSync, mkdirSync, statSync } from "node:fs";
import { randomUUID } from "node:crypto";
import type { DB } from "../db/client.ts";
import type { AppConfig } from "../config.ts";
import { evaluateTrustBoundary } from "../security/trust-boundary.ts";
import { effectivePathDenylist, findPromptDenylistHit, matchAbsolutePathDenylist, PROMPT_DENYLIST_GUIDANCE } from "../security/denylist.ts";
import { canonicalize, isInside } from "../security/paths.ts";
import { ensureAbsolute, expandHome } from "../platform/paths.ts";
import { resolveAgentArgv, readOnlyProblem, type AgentId, type NetworkEnforcement, type ReadOnlyEnforcement } from "./agent-args.ts";
import { AGENT_IDS } from "../config.ts";
import { parseAgentOutput, reconcileOutcome, readCaptureTail, OUTPUT_READ_LIMIT_BYTES, STDERR_READ_LIMIT_BYTES } from "./agent-output.ts";
import { assessTask, ACTIVITY_GRACE_MS } from "./task-liveness.ts";
import { spawnDetached, isAlive, makeOutputFile, argvTransportProblem, processStartTime, terminateTree, TASK_ID_ENV, agentBehindLauncher } from "../platform/spawn.ts";
import type { Result } from "./send-message.ts";
import { ensureAgent } from "./send-message.ts";
import { MAX_DELIVERY_DEPTH, deliveryDepth, childDepthEnv } from "./delivery-depth.ts";
import { holdRun, sessionLiveRun, sessionLiveMessage, sessionSnapshot } from "./session-liveness.ts";
import { requestKeyProblem, findByRequestKey, keyMismatch, isRequestKeyCollision, isActiveSessionCollision, requestFingerprint, keyedWorktree } from "./request-key.ts";
import { commonGitDir, createWorktree, discardWorktree, isOwnWorktree, repoRoot, worktreeRemovalClaimed, type Worktree } from "./worktree.ts";
import { dirname, join } from "node:path";

export interface DispatchInput {
  target_agent: AgentId;
  prompt: string;
  cwd: string;
  // Optional fields can be `null` from the MCP wire format (the schema
  // advertises `["X", "null"]` for these). The runtime treats
  // `undefined` ("field omitted") and `null` ("field present, but
  // unset") the same way, so we accept both here. Mismatching the
  // schema would either let nulls slip through untyped (a TS escape
  // hatch) or block the valid null form.
  wait_seconds?: number | null;
  allowed_tools?: string[] | null;
  allow_network?: boolean | null;
  created_by?: string | null;
  /**
   * Idempotency key, unique per created_by. A retry carrying a key already
   * used returns that task (`deduplicated: true`) and starts nothing.
   */
  request_key?: string | null;
  /**
   * Run without the ability to write. Enforced, or refused before launch
   * (`read_only_unsupported`) for an agent that cannot enforce it; the
   * result's `read_only_enforcement` says how writes were blocked.
   */
  read_only?: boolean | null;
  /**
   * "worktree": run the agent in a new git worktree, on a new branch made
   * from the repository's HEAD, so its edits never touch the caller's
   * working tree. Requires a cwd inside a git repository.
   */
  isolation?: "worktree" | null;
}

/**
 * The answer to a retry: the task originally recorded under its
 * `request_key`, as it stands now. Poll check_task with `task_id` if it is
 * still running.
 */
export interface DispatchDuplicate {
  /** Distinct on purpose, so a duplicate is never mistaken for a fresh run. */
  status: "duplicate";
  /** The original task's own status. */
  task_status: string;
  task_id: string;
  deduplicated: true;
  result: string | null;
  exit_code: number | null;
  /** As recorded when the run started; null when it never started. */
  network_enforcement: NetworkEnforcement | null;
  /** Guidance, when the original outcome needs a different next step now. */
  detail?: string;
  /** The original's worktree, for an isolated task. */
  worktree?: WorktreeInfo;
}

/** Where a worktree-isolated run did its work. */
export interface WorktreeInfo { path: string; branch: string; base: string }

export type DispatchOutput =
  // `exit_code` is nullable on a COMPLETED task, not only a failed one: a
  // row settled by the agent's own `complete_task` carries a verdict and
  // no process status, because that tool records what the agent concluded
  // rather than what its process did. Reporting 0 there would state an
  // observation nobody made — and the process may still exit non-zero
  // afterwards.
  // `network_enforcement` is null on a completed or failed run only when no
  // agent ever started for this row — the launch threw, or another path
  // settled the row before the launch finished — since there was no process
  // for any restriction to apply to. Reporting the planned value there
  // claimed a sandbox around something that never ran.
  // `usage`: what the run cost as its agent reported it (tools/usage.ts);
  // null when it reported nothing.
  | { status: "completed"; result: string; exit_code: number | null; task_id: string; network_enforcement: NetworkEnforcement | null; read_only_enforcement?: ReadOnlyEnforcement; worktree?: WorktreeInfo; usage?: TaskUsage | null }
  | { status: "failed"; result: string; exit_code: number | null; task_id: string; network_enforcement: NetworkEnforcement | null; read_only_enforcement?: ReadOnlyEnforcement; worktree?: WorktreeInfo; usage?: TaskUsage | null }
  | { status: "running"; task_id: string; network_enforcement: NetworkEnforcement; read_only_enforcement?: ReadOnlyEnforcement; worktree?: WorktreeInfo }
  // `reason` distinguishes the two needs_approval cases so the calling
  // agent can present a useful message and a useful next step:
  //   - "outside_home": the cwd is outside the home directory and not
  //     covered by an approved root. The user can `approve_path` to
  //     allow this specific location.
  //   - "ancestor_of_denylist": the cwd contains a denylist root
  //     (e.g. `cwd: ~` contains `~/.ssh`) as a subpath. Approval is
  //     not possible; the user must NARROW the cwd to a subdirectory
  //     that is not a denylist ancestor.
  | { status: "needs_approval"; path: string; task_id: string; reason: "outside_home" | "ancestor_of_denylist"; deduplicated?: true };

/**
 * Internal-only options for a dispatch, never exposed on the MCP schema:
 * continue_task uses them to resume an agent's own session. Everything a
 * fresh dispatch is judged by applies to a continuation unchanged.
 */
export interface DispatchContinuation {
  /** The agent's session to resume. */
  resumeSessionId: string;
  /** The task being continued, recorded as this one's parent. */
  parentTaskId: string;
  /**
   * The worktree the parent ran in, if it was isolated. The continuation
   * runs there too and records it, so it shows on the new row and
   * remove_worktree knows the worktree is still in use.
   */
  worktree?: Worktree;
  /**
   * How many times this request has started over because its session
   * changed between the liveness probe and the reservation. Set only by
   * dispatch itself; bounded so a busy session cannot loop forever.
   */
  reserveAttempt?: number;
}

/**
 * Internal-only: what kind of task this is, when it is not a plain one.
 * "review" marks a task started by the review tool, so check_task can parse
 * its verdict. Never on the MCP schema of dispatch itself.
 */
export interface DispatchKind {
  kind?: "review";
}

/** How many times a continuation starts over on a changed session before answering session_busy. */
const MAX_RESERVE_ATTEMPTS = 5;

/** Where worktree-isolated tasks get their worktrees: beside the database. */
export function worktreesDir(cfg: AppConfig): string {
  return join(dirname(cfg.server.db_path), "worktrees");
}

export type WorktreePrep =
  | { kind: "made"; worktree: Worktree }
  /** The ORIGINAL location is not allowed: no worktree was made. */
  | { kind: "refused"; verdict: Exclude<RecordVerdict, { kind: "allowed" }> }
  | { kind: "failed"; error: string };

/**
 * Judge the original location, and only if it is allowed make a worktree
 * of it. Creating a worktree must never be a way around the trust boundary
 * — a repository on a denylisted or unapproved path does not get a fresh
 * copy under ~/.cempala to run in. Shared by dispatch and create_task.
 */
export async function prepareWorktree(db: DB, cfg: AppConfig, originCwd: string, taskId: string): Promise<WorktreePrep> {
  const origin = classifyForRecord(db, cfg, originCwd);
  if (origin.kind !== "allowed") return { kind: "refused", verdict: origin };
  // Where the worktree would go must itself be allowed: with a db_path
  // outside the trust boundary, the run would otherwise only be refused
  // (needs_approval) after the worktree exists, naming a path that is not
  // the one needing approval.
  const dest = classifyForRecord(db, cfg, canonicalize(worktreesDir(cfg)));
  if (dest.kind !== "allowed") {
    return {
      kind: "failed",
      error: `worktrees are made in ${worktreesDir(cfg)}, which is not allowed by the trust boundary (${dest.kind === "rejected" ? dest.error : dest.reason}); approve it with approve_path, or keep [server].db_path inside the home directory`,
    };
  }
  // A worktree is a checkout of the WHOLE repository, not of the requested
  // folder — so the repository root must pass the trust boundary too. A
  // repository rooted at the home directory (a dotfiles repo) would
  // otherwise copy tracked files from denylisted directories into a
  // worktree that is not denylisted, and an approval of one subdirectory
  // outside the home would copy its unapproved siblings.
  const found = await repoRoot(originCwd);
  if (!found.ok) return { kind: "failed", error: found.error };
  const rootVerdict = classifyForRecord(db, cfg, canonicalize(found.root));
  if (rootVerdict.kind !== "allowed") {
    const why = rootVerdict.kind === "rejected" ? rootVerdict.error
      : rootVerdict.reason === "ancestor_of_denylist"
        ? "it contains a denylisted directory"
        : "it is outside the home directory and not approved (approve it with approve_path to use isolation)";
    return {
      kind: "failed",
      error: `isolation checks out the whole repository, and its root ${found.root} is not allowed: ${why}`,
    };
  }
  // And so must the repository's git directory, which `git worktree add`
  // writes to (the new branch, the registration) — for a linked checkout it
  // is somewhere else entirely.
  const common = await commonGitDir(originCwd);
  if (!common) return { kind: "failed", error: `could not find the git directory of ${found.root}` };
  const commonVerdict = classifyForRecord(db, cfg, canonicalize(common));
  if (commonVerdict.kind !== "allowed") {
    return { kind: "failed", error: `isolation writes to the repository's git directory ${common}, which is not allowed by the trust boundary` };
  }
  const made = await createWorktree(originCwd, taskId, worktreesDir(cfg));
  if (!made.ok) return { kind: "failed", error: made.error };
  // The run directory, resolved, must still be INSIDE the worktree. The
  // caller's subdirectory is mapped by name, and in the committed tree that
  // name can be a symlink (a real directory in the caller's checkout, a link
  // in HEAD): following it would run the agent outside its worktree —
  // possibly in the very tree isolation exists to protect. The trust
  // boundary alone cannot catch that, because the target can be allowed.
  const runCwd = canonicalize(made.worktree.runCwd);
  if (!isInside(runCwd, canonicalize(made.worktree.path))) {
    await discardWorktree(made.worktree);
    return {
      kind: "failed",
      error: `${made.worktree.runCwd} resolves to ${runCwd}, outside the worktree (a symlink in the committed tree); run from the repository root or a directory that is real in HEAD`,
    };
  }
  // And it must exist there: a directory that is untracked in the caller's
  // checkout is simply absent from a checkout of HEAD.
  if (!isDirectory(runCwd)) {
    await discardWorktree(made.worktree);
    return {
      kind: "failed",
      error: `${originCwd} is not in the repository's last commit (untracked or uncommitted?), so the worktree has no such directory; commit it, or run from a directory that is in HEAD`,
    };
  }
  return { kind: "made", worktree: { ...made.worktree, runCwd } };
}

function isDirectory(p: string): boolean {
  try { return statSync(p).isDirectory(); } catch { return false; }
}

export async function dispatch(
  db: DB,
  cfg: AppConfig,
  input: DispatchInput,
  continuation?: DispatchContinuation,
  extras?: DispatchKind,
): Promise<Result<DispatchOutput | DispatchDuplicate>> {
  if (!input.target_agent || !input.prompt || !input.cwd) {
    return { ok: false, error: "target_agent, prompt, and cwd are required", code: "invalid_input" };
  }
  // Validate against the shared AGENT_IDS list rather than a chain of !==
  // comparisons. The chain was one more place that had to be edited in
  // lockstep with the tool schema's enum, and a target the schema
  // advertised but this check rejected would fail with a confusing error
  // at the very end of a caller's turn.
  if (!(AGENT_IDS as readonly string[]).includes(input.target_agent)) {
    return {
      ok: false,
      error: `unsupported target_agent '${input.target_agent}' (expected one of: ${AGENT_IDS.join(", ")})`,
      code: "invalid_input",
    };
  }

  // Runtime type check for `wait_seconds` (P1 fix). The schema
  // advertises `["number", "null"]` but the MCP wire format doesn't
  // enforce that, so a caller could send `"5"` (string) or `NaN`. The
  // schema-side type narrowing would silently let `clampWait` produce
  // a `NaN` deadline, which means "wait forever" — and the child
  // never times out, so the dispatch hangs at the FR-15 hard ceiling.
  if (input.wait_seconds !== undefined && input.wait_seconds !== null) {
    if (typeof input.wait_seconds !== "number" || !Number.isFinite(input.wait_seconds)) {
      return {
        ok: false,
        error: `wait_seconds must be a finite number (got ${typeof input.wait_seconds})`,
        code: "invalid_input",
      };
    }
  }

  // created_by tracks the caller's identity for the audit row (G2) and
  // for the FK. We don't accept a hard-coded fallback to "claude" —
  // the reverse handoff path (Codex → Claude) is a documented v1
  // scenario ("From Codex: Have Claude refactor
  // this file."), and silently misattributing those rows to Claude
  // would break the ownership trail. If the caller doesn't supply
  // created_by, we leave it null in the row and skip the FK seed.
  //
  // Empty string is rejected (P1 fix): the type check above accepts
  // it as a valid string, but `ensureAgent("")` would no-op (the
  // truthy check below) and the FK insert would then fail with
  // FOREIGN KEY constraint. The user gets a clearer error here than
  // a raw SQL exception bubbled out of the tool boundary.
  if (input.created_by !== undefined && input.created_by !== null) {
    if (typeof input.created_by !== "string" || input.created_by.length === 0) {
      return {
        ok: false,
        error: `created_by must be a non-empty string (got ${JSON.stringify(input.created_by)})`,
        code: "invalid_input",
      };
    }
  }
  const createdBy = input.created_by;
  if (createdBy) ensureAgent(db, createdBy);

  // Same reasoning as allow_network below: a truthy "false" must not
  // silently mean "may write".
  if (input.read_only !== undefined && input.read_only !== null && typeof input.read_only !== "boolean") {
    return { ok: false, error: `read_only must be a boolean (got ${typeof input.read_only})`, code: "invalid_input" };
  }
  const readOnly = input.read_only === true;

  // Validate `allow_network`'s type BEFORE inserting the task row.
  // The MCP wire format doesn't enforce the schema's `boolean` typing
  // — a caller can pass `"false"` (string) and a truthy value would
  // slip through `??` to the resolver, enabling network access the
  // user didn't ask for. Validate first; only then insert the row.
  if (input.allow_network !== undefined && input.allow_network !== null && typeof input.allow_network !== "boolean") {
    return {
      ok: false,
      error: `allow_network must be a boolean (got ${typeof input.allow_network})`,
      code: "invalid_input",
    };
  }
  const allowNetwork = input.allow_network ?? cfg.dispatch.allow_network_default;

  // Same runtime check for `allowed_tools` (P2 fix). The schema says
  // "array of strings" but a caller could send `"Read"` (single string)
  // and our resolver would silently fall through to "no restriction",
  // granting Claude the full baseline tool set. The semantics of
  // `allowed_tools` are "narrow by intersection"; a wrong type
  // shouldn't silently mean the opposite.
  if (input.allowed_tools !== undefined && input.allowed_tools !== null && !Array.isArray(input.allowed_tools)) {
    return {
      ok: false,
      error: `allowed_tools must be an array of strings (got ${typeof input.allowed_tools})`,
      code: "invalid_input",
    };
  }

  const id = randomUUID();
  const createdAt = Date.now();

  // Step 1: insert row immediately. We persist the CANONICAL cwd
  // (post-tilde-expansion, post-symlink-resolution) rather than the
  // raw input, so any audit query that reads tasks.cwd gets the
  // validated location — never whatever the server's process cwd or
  // the caller's relative path happened to be. started_at is
  // deliberately NULL here; we set it ONLY when actually transitioning
  // to 'running' (FR-15 timing is derived from started_at, so a row
  // that never spawned must not look like a started execution).
  // `let`: with worktree isolation the run (and its row) moves into the
  // worktree once the original location has been judged.
  let validatedCwd = canonicalize(input.cwd);
  if (input.isolation !== undefined && input.isolation !== null && input.isolation !== "worktree") {
    return { ok: false, error: `isolation must be "worktree" when given (got ${JSON.stringify(input.isolation)})`, code: "invalid_input" };
  }
  if (input.isolation === "worktree" && continuation) {
    return { ok: false, error: "a continuation runs where its parent ran; isolation cannot be set on it", code: "invalid_input" };
  }
  // A continuation of an isolated task runs in the same worktree — and
  // only there. Its directory is re-resolved now, so a path inside the
  // worktree replaced by a symlink since the first run cannot take the
  // agent somewhere else.
  // (Checked below, after a keyed retry has had its answer.)
  let worktree: Worktree | null = continuation?.worktree ?? null;
  // Judge FIRST, then record the row already carrying its verdict.
  //
  // The row is never visible in an unjudged state, because it does not
  // exist in one — which is stronger than guarding the window, and avoids
  // holding SQLite's single writer lock across the filesystem work policy
  // does. See `classifyForExecution`. Every outcome is still a recorded
  // row (G2): a rejection is inserted as `rejected`, not dropped.
  // Idempotency: a retry carrying a key already recorded answers with that
  // task and starts nothing. Checked before any verdict is written, so a
  // retry has no side effects at all.
  const requestKey = input.request_key ?? null;
  const keyProblem = requestKeyProblem(requestKey);
  if (keyProblem) return { ok: false, error: keyProblem, code: "invalid_input" };
  // Everything that defines this request, execution options included —
  // a retry that changes any of them is different work, not a duplicate.
  const fingerprintParts = {
    // The cwd as REQUESTED (absolutized, symlinks not followed): what the
    // path resolves to can change between attempts — that is a fact about
    // the filesystem to re-judge, not a different request.
    via: "dispatch", target_agent: input.target_agent, prompt: input.prompt, cwd: requestedPath(input.cwd),
    allow_network: allowNetwork,
    allowed_tools: Array.isArray(input.allowed_tools) ? [...input.allowed_tools].sort() : null,
    read_only: readOnly,
    // Only when set, both of these: a fingerprint hashes every key, a null
    // one included, so adding `resume: null` / `isolation: null` to every
    // request would make a retry of a row recorded by an older cempala
    // (v0.7.0 had neither key) a request_key_conflict.
    ...(continuation ? { resume: { session: continuation.resumeSessionId, parent: continuation.parentTaskId } } : {}),
    ...(input.isolation ? { isolation: input.isolation } : {}),
    ...(extras?.kind ? { kind: extras.kind } : {}),
  };
  const fingerprint = requestFingerprint(fingerprintParts);
  // The same request as written by builds that hashed the unset keys as
  // null — v0.8.0 (`resume: null`) and a development build before it
  // (`resume: null, isolation: null`): still this request. A continuation
  // or an isolated request has no such twin — it is always different work.
  const legacyFingerprints = continuation || input.isolation ? [] : [
    requestFingerprint({ ...fingerprintParts, resume: null }),
    requestFingerprint({ ...fingerprintParts, resume: null, isolation: null }),
  ];
  const answerDuplicate = (): Result<DispatchOutput | DispatchDuplicate> | null => {
    if (requestKey === null) return null;
    const existing = findByRequestKey(db, createdBy, requestKey);
    if (!existing) return null;
    const mismatch = keyMismatch(existing, fingerprint, legacyFingerprints);
    if (mismatch) return { ok: false, error: mismatch, code: "request_key_conflict" };
    if (existing.status === "rejected") {
      return {
        ok: false,
        error: `request_key matches task ${existing.task_id}, which was rejected: ${existing.result ?? ""}`,
        code: "rejected_duplicate",
      };
    }
    // The caller whose first reply was lost needs the ACTIONABLE answer, not
    // just "duplicate": approve the path, or narrow the cwd? The reason is
    // re-derived from the path as it stands now.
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
      return {
        ok: true,
        data: {
          status: "duplicate", task_status: existing.status, task_id: existing.task_id, deduplicated: true,
          result: existing.result, exit_code: existing.exit_code, network_enforcement: existing.network_enforcement,
          detail: "the path has been approved since; submit the work again with a NEW request_key to run it",
        },
      };
    }
    return {
      ok: true,
      data: {
        status: "duplicate", task_status: existing.status, task_id: existing.task_id, deduplicated: true,
        result: existing.result, exit_code: existing.exit_code, network_enforcement: existing.network_enforcement,
        // The caller whose first reply was lost needs the branch to review.
        ...keyedWorktree(existing),
      },
    };
  };
  const duplicate = answerDuplicate();
  if (duplicate) return duplicate;

  // A continuation asks whether an earlier run's agent outlived its settled
  // row (session-liveness.ts) BEFORE anything else it decides — the
  // worktree checks and the trust-boundary verdict below are then made
  // after this await, never carried across it. The answer reads OS state,
  // so it comes with a snapshot of the session's rows; the row is inserted
  // only in an immediate transaction that finds that snapshot unchanged,
  // and if it changed the whole request starts over. Until then nothing is
  // recorded — no provisional row that could be claimed, matched by a
  // retry's key, or left pending by a server that exits mid-probe — and a
  // refusal records no row, like continue_task's early session_busy.
  let sessionProbe: string | null = null;
  // Nothing has been recorded when this is called, so starting over is the
  // same request again — every check, the trust boundary included, made
  // afresh. Bounded, so a session that keeps changing gets an answer.
  const restartContinuation = (): Promise<Result<DispatchOutput | DispatchDuplicate>> | Result<DispatchOutput | DispatchDuplicate> => {
    const attempt = (continuation?.reserveAttempt ?? 0) + 1;
    if (!continuation || attempt >= MAX_RESERVE_ATTEMPTS) {
      return answerDuplicate() ?? {
        ok: false,
        error: "this agent session or its directory kept changing while cempala checked whether an earlier run is still going; wait for it (list_tasks, check_task) and continue",
        code: "session_busy",
      };
    }
    return dispatch(db, cfg, input, { ...continuation, reserveAttempt: attempt }, extras);
  };
  if (continuation) {
    const { live, snapshot } = await sessionLiveRun(db, continuation.resumeSessionId, continuation.parentTaskId);
    // The live agent may be this very request's original attempt, started
    // while this retry was probing: then the answer is its recorded one.
    if (live) return answerDuplicate() ?? { ok: false, error: sessionLiveMessage(live), code: "session_busy" };
    sessionProbe = snapshot;
    // The requested directory was resolved before the await. If it resolves
    // somewhere else now (a symlink retargeted meanwhile), start over, so
    // the checks below and the launch all use where it points now.
    if (canonicalize(input.cwd) !== validatedCwd) return restartContinuation();
  }

  // A continuation into an existing worktree. After the duplicate lookup, so
  // a keyed retry of a continuation that already ran still gets its
  // recorded answer once the worktree has been cleaned up.
  if (worktree) {
    if (worktreeRemovalClaimed(db, worktree.path) || !existsSync(worktree.path)) {
      return {
        ok: false,
        error: `worktree ${worktree.path} has been removed; its branch ${worktree.branch} keeps the work — start a new task for a follow-up`,
        code: "worktree_removed",
      };
    }
    // The root itself must still be cempala's own worktree directory, not a
    // link to somewhere else; then the run directory must resolve inside it.
    if (!await isOwnWorktree(worktree.path, worktree.repo, worktreesDir(cfg), canonicalize, isInside, worktree.gitDir)
      || !isInside(validatedCwd, canonicalize(worktree.path))) {
      return {
        ok: false,
        error: `${input.cwd} now resolves to ${validatedCwd}, which is not inside worktree ${worktree.path} as cempala made it; a continuation runs only inside its own worktree`,
        code: "worktree_escape",
      };
    }
    // The agent's commits land in the ORIGINAL repository's git directory,
    // not under ~/.cempala — so the repository is judged again, as the first
    // run judged it. Without this, denylisting or un-approving a repository
    // after an isolated run left continuations free to keep writing to it.
    const common = await commonGitDir(worktree.path);
    for (const [what, p] of [["root", worktree.repo], ["git directory", common]] as const) {
      const v = p ? classifyForRecord(db, cfg, canonicalize(p)) : null;
      if (!v || v.kind !== "allowed") {
        const why = !v ? "could not be found"
          : v.kind === "rejected" ? v.error
          : `is not allowed (${v.reason}); approve it with approve_path to continue`;
        return {
          ok: false,
          error: `this continuation would write to the repository ${what} ${p ?? worktree.repo}, which ${why}`,
          code: "worktree_repo_not_allowed",
        };
      }
    }
  }

  /**
   * Set when an insert was refused because another run of the same agent
   * session is already active (ACTIVE_SESSION_INDEX_SQL). Only a `pending`
   * row can hit that — the index covers active statuses only.
   */
  let sessionTaken = false;
  /** Insert the judged row. False when a concurrent retry with this key got there first, or the session is in use. */
  const record = (status: string, result: string | null, completed: boolean): boolean => {
    try {
      db.run(
        // A runnable row (`pending`) carries its grant from the start: it
        // can be settled before the runner gets to write it (capture_failed),
        // and it still carries its session id then — so without the grant a
        // continuation of it would read "no limits". A row recorded with any
        // other verdict was granted nothing.
        `INSERT INTO tasks(id, description, created_by, assigned_to, cwd, status, via, created_at, result, completed_at, request_key, request_fingerprint, agent_session_id, parent_task_id, worktree_path, worktree_branch, worktree_base, worktree_repo, worktree_gitdir, allowed_tools, policy_allow_network, policy_read_only, task_kind)
         VALUES (?, ?, ?, ?, ?, ?, 'dispatch', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [id, input.prompt, createdBy, input.target_agent, validatedCwd, status, createdAt, result,
         completed ? Date.now() : null, requestKey, requestKey === null ? null : fingerprint,
         continuation?.resumeSessionId ?? null, continuation?.parentTaskId ?? null,
         worktree?.path ?? null, worktree?.branch ?? null, worktree?.base ?? null, worktree?.repo ?? null, worktree?.gitDir ?? null,
         Array.isArray(input.allowed_tools) ? JSON.stringify([...input.allowed_tools].sort()) : null,
         status === "pending" ? (allowNetwork ? 1 : 0) : null, status === "pending" ? (readOnly ? 1 : 0) : null,
         extras?.kind ?? null],
      );
      return true;
    } catch (err) {
      if (isRequestKeyCollision(err)) return false;
      if (continuation && isActiveSessionCollision(err)) { sessionTaken = true; return false; }
      throw err;
    }
  };
  // Another continuation of this session got its row in first — the read in
  // continue_task cannot see a row inserted after it ran. A keyed retry
  // racing its own first attempt can trip this index before the key's, so
  // the key is consulted first: that retry is a duplicate, not a busy session.
  const sessionBusy = (): Result<DispatchOutput | DispatchDuplicate> => {
    const dup = answerDuplicate();
    if (dup) return dup;
    const busy = db.get<{ id: string; status: string }>(
      `SELECT id, status FROM tasks WHERE agent_session_id = ? AND status IN ('pending', 'claimed', 'running') LIMIT 1`,
      [continuation!.resumeSessionId]);
    return {
      ok: false,
      error: busy
        ? `task ${busy.id} is already ${busy.status} in this agent session; wait for it (check_task) and continue that one`
        : "another run of this agent session started at the same moment; wait for it (check_task) and continue that one",
      code: "session_busy",
    };
  };
  // Lost the insert race to another server handling the same retry: the
  // index refused ours, so the other row is the task — answer with it.
  const lostRace = (): Result<DispatchOutput | DispatchDuplicate> =>
    answerDuplicate() ?? { ok: false, error: "request_key collided but no task holds it", code: "invalid_state" };

  // One hop, on this route as on the mailbox's. This server is running
  // underneath an agent cempala itself started, and that agent asking for
  // yet another agent is how A→B→A→… chains run up provider bills with
  // nothing obviously wrong at any single step. The mailbox can degrade to
  // "recorded, not started"; a synchronous dispatch has nothing to degrade
  // to, so it is refused — and still recorded, like every other verdict.
  if (deliveryDepth() >= MAX_DELIVERY_DEPTH) {
    const why = `nested dispatch refused: this server is already ${deliveryDepth()} hop(s) deep ` +
      `under a cempala-started agent (limit ${MAX_DELIVERY_DEPTH}); use create_task to record the work instead`;
    if (!record("rejected", why, true)) return lostRace();
    return { ok: false, error: why, code: "nested_dispatch" };
  }

  // Worktree isolation: the original location is judged first (see
  // prepareWorktree); then the run is judged and executed in the worktree
  // like any other.
  let freshWorktree = false;
  const originCwd = validatedCwd;
  if (input.isolation === "worktree") {
    const prep = await prepareWorktree(db, cfg, validatedCwd, id);
    if (prep.kind === "refused") {
      if (prep.verdict.kind === "rejected") {
        if (!record("rejected", prep.verdict.record, true)) return lostRace();
        return { ok: false, error: prep.verdict.error, code: prep.verdict.code };
      }
      if (!record("needs_approval", null, false)) return lostRace();
      return { ok: true, data: { status: "needs_approval", path: validatedCwd, task_id: id, reason: prep.verdict.reason } };
    }
    if (prep.kind === "failed") {
      if (!record("rejected", `worktree isolation failed: ${prep.error}`, true)) return lostRace();
      return { ok: false, error: `worktree isolation failed: ${prep.error}`, code: "worktree_failed" };
    }
    worktree = prep.worktree;
    freshWorktree = true;
    validatedCwd = canonicalize(worktree.runCwd);
  }
  // A worktree made for this call that will never be run in is removed
  // again, branch and all: it holds nothing but the base commit, and left
  // behind it would only be clutter that looks like someone's work.
  // The row then records the original location, as if no worktree was made.
  const discardFresh = async () => {
    if (!freshWorktree || !worktree) return;
    await discardWorktree(worktree);
    worktree = null;
    validatedCwd = originCwd;
  };

  const verdict = classifyForExecution(db, cfg, {
    taskId: id,
    target_agent: input.target_agent,
    prompt: input.prompt,
    validatedCwd,
    allowNetwork,
    allowedTools: input.allowed_tools,
    readOnly,
    resumeSessionId: continuation?.resumeSessionId,
    // Mark the child one hop deep, so the cempala it starts for itself
    // refuses further dispatches and only records further tasks.
    extraEnv: childDepthEnv(),
    requireNoNetwork: extras?.kind === "review",
  });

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
      data: { status: "needs_approval", path: validatedCwd, task_id: id, reason: verdict.reason },
    };
  }
  // A continuation's reservation: only if the session is as it was probed
  // (see the probe above).
  if (continuation && sessionProbe !== null) {
    const probed = sessionProbe;
    const outcome = db.txImmediate(() =>
      sessionSnapshot(db, continuation.resumeSessionId, continuation.parentTaskId) !== probed ? "changed"
        : record("pending", null, false) ? "reserved" : "lost");
    if (outcome === "lost") { await discardFresh(); return sessionTaken ? sessionBusy() : lostRace(); }
    if (outcome === "changed") { await discardFresh(); return restartContinuation(); }
  } else if (!record("pending", null, false)) { await discardFresh(); return sessionTaken ? sessionBusy() : lostRace(); }
  // A continuation into an existing worktree: now that this row exists (and
  // so counts as the worktree being in use), make sure no removal claimed
  // the worktree before it did — see claimWorktreeRemoval. Either the claim
  // saw this row and backed off, or it got there first and this run must
  // not start in a directory that is being deleted.
  if (worktree && !freshWorktree && worktreeRemovalClaimed(db, worktree.path)) {
    const why = `worktree ${worktree.path} was removed before this continuation could start; its branch ${worktree.branch} keeps the work`;
    db.run(`UPDATE tasks SET status = 'rejected', result = ?, completed_at = ? WHERE id = ? AND status = 'pending'`, [why, Date.now(), id]);
    return { ok: false, error: why, code: "worktree_removed" };
  }
  const ran = await verdict.run(
    clampWait(input.wait_seconds, cfg.dispatch.default_wait_seconds, cfg.dispatch.max_wait_seconds),
  );
  // Say where the work is: the caller reviews and merges this branch.
  if (worktree && ran.ok && ran.data.status !== "needs_approval") {
    return { ok: true, data: { ...ran.data, worktree: { path: worktree.path, branch: worktree.branch, base: worktree.base } } };
  }
  return ran;
}


/** A requested cwd made absolute, without following symlinks — the stable half of a request's identity. */
export function requestedPath(cwd: string): string {
  return ensureAbsolute(expandHome(cwd));
}

/**
 * The row as it actually stands, for a caller that just lost a race.
 *
 * There is one rule here and it is the whole point: after a guarded update
 * reports zero changes, the answer is READ, never inferred. A path that
 * loses the CAS and then reports what it would have written describes a
 * task that does not exist — two callers give two accounts of one row, and
 * the account that never touched the database wins the argument. Nullable
 * columns are passed through as they are found, because substituting a
 * local guess for a stored NULL is that same invention in miniature.
 *
 * Shared by every settle path so they cannot disagree about what losing
 * means — the same reason `reconcileOutcome` is shared.
 */
export function readSettledRow(
  db: DB,
  taskId: string,
  /**
   * What this call's spawned agent runs under, for a row that lacks it —
   * or null when this call started no agent, so nothing is claimed.
   */
  spawnedEnforcement: NetworkEnforcement | null,
  /** False when a child of this call may still be writing the capture (see the lost publish). */
  opts: { collectUsage?: boolean } = {},
): Result<DispatchOutput> {
  const row = db.get<{ status: string; result: string | null; exit_code: number | null; read_only_enforcement: ReadOnlyEnforcement | null; network_enforcement: NetworkEnforcement | null }>(
    `SELECT status, result, exit_code, read_only_enforcement, network_enforcement FROM tasks WHERE id = ?`, [taskId],
  );
  if (!row) {
    return { ok: false, error: `task ${taskId} disappeared while it was being settled`, code: "not_found" };
  }
  // Still open (claimed, needs_approval, pending): the row is somebody
  // else's business now, and reporting it as a finished dispatch would be
  // the invention this function exists to prevent.
  if (row.status !== "completed" && row.status !== "failed") {
    return {
      ok: false,
      error: `task ${taskId} is in status '${row.status}' and was not settled by this run`,
      code: "invalid_state",
    };
  }
  const common = {
    result: row.result ?? "",
    // As stored, NULL included. See the note on DispatchOutput.
    exit_code: row.exit_code,
    task_id: taskId,
    ...(row.read_only_enforcement ? { read_only_enforcement: row.read_only_enforcement } : {}),
  };
  // Enforcement as stored, too — written only with a pid, so null when no
  // agent started for this row. The caller's own value fills in only when
  // it did spawn one (its publish may have lost to another settle).
  const network_enforcement = row.network_enforcement ?? spawnedEnforcement;
  const usage = opts.collectUsage === false ? null : recordUsage(db, taskId);
  return row.status === "completed"
    ? { ok: true, data: { status: "completed", ...common, network_enforcement, usage } }
    : { ok: true, data: { status: "failed", ...common, network_enforcement, usage } };
}

/**
 * The prompt half of the policy, as a standalone check.
 *
 * Exported because ORDER is part of the guarantee, not just the checks.
 * `executeTaskRow` runs the prompt rules before the trust boundary so an
 * unsafe request is refused outright instead of first asking the user to
 * approve a path for it — an approval that would then sit in the database
 * grounded in nothing. `create_task` evaluates the trust boundary itself,
 * earlier, so without this it would ask for that approval before the
 * prompt was ever examined: the same misleading escalation, reachable
 * through the mailbox instead of through dispatch.
 *
 * Returns the offending pattern (or a description of it), or null.
 */
export function checkPromptPolicy(
  cfg: AppConfig,
  prompt: string,
  validatedCwd: string,
): string | null {
  const hit = findPromptDenylistHit(prompt, cfg.dispatch.denylist.patterns);
  if (hit) return `denied by prompt denylist: ${hit.pattern} (matched "${hit.excerpt}")`;
  const absEnvHit = matchAbsolutePathDenylist(prompt, validatedCwd);
  if (absEnvHit) return `denied by prompt denylist: absolute .env* outside cwd: ${absEnvHit}`;
  return null;
}

/** Policy verdict for work that will only ever be recorded. */
export type RecordVerdict =
  | { kind: "allowed" }
  | { kind: "rejected"; error: string; code: string; /** Text for the row's `result`. */ record: string }
  | { kind: "needs_approval"; reason: "outside_home" | "ancestor_of_denylist" };

/**
 * Policy verdict for work that will be RUN — and, when allowed, the only
 * way to run it.
 *
 * There is no general-purpose "spawn this row" function to call instead,
 * and that is the point. A caller holding one can classify a safe prompt
 * and start a different one; nothing in the database would notice, because
 * a `pending` row carries no record of what was approved. Handing back a
 * closure over the exact judged work makes that unexpressible rather than
 * merely discouraged.
 *
 * `run` takes no task id either. It is bound to the ONE row the
 * classification named, so a closure cannot be pointed at another task —
 * which would run approved work while recording its lifecycle, output and
 * exit status against a row whose description, target and cwd say
 * something else entirely. That is an audit-trail forgery (G2), reachable
 * without ever defeating a policy check.
 */
export type ExecutableVerdict =
  | {
      kind: "allowed";
      run: (waitSeconds: number) => Promise<Result<DispatchOutput>>;
      /**
       * What network restriction the judged argv actually imposes (FR-13).
       * Exposed on the verdict so a caller that spawns without waiting —
       * the mailbox — can still report it. A handoff that starts an agent
       * without saying what was enforced is the same silence
       * `not_enforceable` exists to break: for Antigravity, `false` cannot
       * be enforced at all, and the caller has to be told so.
       */
      network_enforcement: NetworkEnforcement;
    }
  | { kind: "rejected"; error: string; code: string; record: string }
  | { kind: "needs_approval"; reason: "outside_home" | "ancestor_of_denylist" };

/**
 * Everything needed to START the judged work, fixed at the moment it was
 * judged. Nothing here is read from live config again, so a capability
 * cannot be handed out against one command line and invoked against
 * another.
 */
interface ExecutionPlan {
  /** Present only for a read-only run. */
  read_only_enforcement?: ReadOnlyEnforcement;
  /**
   * What this run is granted, recorded on the row when it starts
   * (policy_allow_network / policy_read_only) — the ceiling a continuation
   * of it may not loosen. Written by the runner rather than at insert, so a
   * task recorded under one grant and started under another (a queued task
   * claimed and run later) keeps the grant it actually ran with.
   */
  grantAllowNetwork: boolean;
  grantReadOnly: boolean;
  taskId: string;
  validatedCwd: string;
  argv: string[];
  /** The prompt, when it travels on stdin rather than in `argv`. */
  stdin?: string;
  env: Record<string, string>;
  network_enforcement: NetworkEnforcement;
  outputDir: string;
  maxWaitSeconds: number;
  defaultWaitSeconds: number;
}

/** What policy needs to judge runnable work, and what running it needs. */
export interface ExecutableTaskParams {
  /** The row this work is bound to. Must already have an id. */
  taskId: string;
  target_agent: AgentId;
  prompt: string;
  /** The CANONICAL cwd — judged, recorded, and spawned in. */
  validatedCwd: string;
  allowNetwork: boolean;
  allowedTools?: string[] | null;
  extraEnv?: Record<string, string>;
  /** Run without the ability to write (enforced or refused, never assumed). */
  readOnly?: boolean;
  /** Resume the agent's own session (continue_task). */
  resumeSessionId?: string;
  /**
   * The run must not reach the network: refused before launch when the
   * resolved command cannot enforce that (network_enforcement
   * "not_enforceable"). Set for reviews (tools/review.ts).
   */
  requireNoNetwork?: boolean;
}

/**
 * The path half of the policy. Shared so the two entry points below cannot
 * drift about what a cwd is allowed to be.
 *
 * Reads `approved_paths` and canonicalizes paths (`realpath`/`stat`), so it
 * must run OUTSIDE a transaction: SQLite has one writer, and holding that
 * lock across a filesystem call on a slow network or FUSE mount outlasts
 * the busy timeout and fails other agents' servers with "database is
 * locked".
 */
function evaluatePath(db: DB, cfg: AppConfig, validatedCwd: string): RecordVerdict {
  const pathDenylist = effectivePathDenylist(cfg.trust.denylist);
  const approvedRoots = db.all<{ path: string }>(`SELECT path FROM approved_paths`).map((r) => r.path);
  const verdict = evaluateTrustBoundary({
    cwd: validatedCwd,
    pathDenylist,
    approvedRoots,
    homeRoot: cfg.trust.home_root,
  });
  if (verdict.kind === "denied") {
    // FR-9: denylist hits are real rejections, not successes. The row is
    // still recorded (G2 audit trail) but the outer result is ok:false so
    // the calling agent treats it as an error.
    return {
      kind: "rejected",
      error: `cwd is on the denylist (${verdict.root}); rejected`,
      code: "denylist",
      record: `denied by denylist: ${verdict.root}`,
    };
  }
  if (verdict.kind === "needs_approval") return { kind: "needs_approval", reason: verdict.reason };
  return { kind: "allowed" };
}

/**
 * Judge work that will only be RECORDED — a task filed for an agent
 * cempala cannot spawn, or one the caller asked not to deliver.
 *
 * Deliberately returns a verdict with no `run`: "may be recorded" and "may
 * be executed" are different questions, and a single function answering
 * both with a flag hands an executable capability to the branch that
 * skipped the prompt rules. Separating them means the type system, not a
 * reviewer, is what stops that.
 *
 * The prompt rules are not applied here because they govern what cempala
 * RUNS, and nothing here runs.
 */
export function classifyForRecord(db: DB, cfg: AppConfig, validatedCwd: string): RecordVerdict {
  return evaluatePath(db, cfg, validatedCwd);
}

/**
 * Judge work that WILL be run, and hand back the bound means of running it.
 *
 * Called BEFORE the row's INSERT (see `dispatch`), so no unjudged row is
 * ever visible: a `pending` row is claimable the instant it exists.
 */
export function classifyForExecution(
  db: DB,
  cfg: AppConfig,
  p: ExecutableTaskParams,
): ExecutableVerdict {
  // Validation order matters. Prompt rules FIRST — if the prompt is
  // obviously unsafe, there is no point asking the user to approve a path
  // for it. Asking would also create a misleading approval for an unsafe
  // request (the user approves the path, the prompt is then denied, and
  // the approval sits in the DB grounded in nothing). Unconditional here:
  // everything this function judges can be spawned.
  const denied = checkPromptPolicy(cfg, p.prompt, p.validatedCwd);
  if (denied) {
    // The record stays concise; the caller also gets what to do about it.
    return { kind: "rejected", error: `${denied}; rejected. ${PROMPT_DENYLIST_GUIDANCE}`, code: "denylist_prompt", record: denied };
  }

  const path = evaluatePath(db, cfg, p.validatedCwd);
  if (path.kind !== "allowed") return path;

  // Snapshot, not a reference. `p` belongs to the caller and stays
  // mutable after this returns; closing over it would let a caller be
  // judged on one prompt, tool list or environment and then run another
  // by assigning to the object it already handed us. Strings and booleans
  // copy by value; the array and the record are copied explicitly.
  //
  // The ARGV is resolved here too, not at run time. `cfg` is a live object
  // as well, and `cfg.agents[target].exec_command` is what actually
  // becomes the command line — so resolving later would leave the judged
  // work and the executed work one assignment apart, which is the same
  // hole as an aliased prompt wearing different clothes. Resolving now
  // fixes the flags, the environment and the network label at the moment
  // the decision is made.
  // A read-only run the agent cannot enforce is refused here, before
  // launch, and recorded — never started on the hope it will not write.
  if (p.readOnly) {
    const problem = readOnlyProblem(p.target_agent, p.allowNetwork, cfg);
    if (problem) {
      return { kind: "rejected", error: `${problem}; rejected before launch`, code: "read_only_unsupported", record: `rejected before launch: ${problem}` };
    }
  }
  const resolved = resolveAgentArgv(
    cfg, p.target_agent, p.prompt, p.validatedCwd, p.allowNetwork,
    Array.isArray(p.allowedTools) ? [...p.allowedTools] : p.allowedTools,
    p.readOnly === true,
    p.resumeSessionId,
  );

  if (p.requireNoNetwork && (p.allowNetwork || resolved.network_enforcement === "not_enforceable" || resolved.network_enforcement === "allowed")) {
    const why = `${p.target_agent} cannot be run without network access here (network_enforcement would be ${p.allowNetwork ? "allowed" : resolved.network_enforcement}), and this run requires it`;
    return { kind: "rejected", error: `${why}; rejected before launch`, code: "network_unenforceable", record: `rejected before launch: ${why}` };
  }

  // Fail closed BEFORE launch when the command line cannot carry what it
  // holds. Prompts normally travel on stdin, so this only fires for what is
  // left on argv when argv0 is a Windows command script — and the
  // alternative is not an error but a different, truncated request reaching
  // the agent while the row reports success.
  const transport = argvTransportProblem(resolved.argv, p.validatedCwd);
  if (transport) {
    return {
      kind: "rejected",
      error: `${transport}; rejected before launch`,
      code: "prompt_transport",
      record: `rejected before launch: ${transport}`,
    };
  }

  const plan: ExecutionPlan = {
    grantAllowNetwork: p.allowNetwork,
    grantReadOnly: p.readOnly === true,
    taskId: p.taskId,
    validatedCwd: p.validatedCwd,
    argv: [...resolved.argv],
    stdin: resolved.stdin,
    // EXTRAS FIRST, resolver last — later keys win, so the resolver's env
    // survives a collision. The extras are cempala's own bookkeeping (the
    // delivery-depth marker); letting them land on top would let a
    // caller-influenced value displace an agent's resolved runtime policy,
    // which for OpenCode is the permission set itself
    // (OPENCODE_CONFIG_CONTENT).
    //
    // TASK_ID_ENV rides with the extras: it is what lets cancel_task prove
    // that a process group which outlived its leader is this task's
    // (platform/spawn.ts, groupCarriesTask).
    env: { ...(p.extraEnv ?? {}), [TASK_ID_ENV]: p.taskId, ...(resolved.env ?? {}) },
    network_enforcement: resolved.network_enforcement,
    read_only_enforcement: resolved.read_only_enforcement,
    outputDir: cfg.server.output_dir,
    maxWaitSeconds: cfg.dispatch.max_wait_seconds,
    defaultWaitSeconds: cfg.dispatch.default_wait_seconds,
  };

  return {
    kind: "allowed",
    network_enforcement: plan.network_enforcement,
    run: (waitSeconds) => runTaskRow(db, { ...plan, waitSeconds }),
  };
}

/**
 * Classify and run a task row that already exists and is still `pending`.
 *
 * The convenience form, for a recorded row being started later — delivery
 * of a queued task, or a test. Callers that are CREATING the row should
 * classify first and insert the verdict with it (see `dispatch`), so no
 * unjudged row is ever visible.
 */
export async function executeTaskRow(
  db: DB,
  cfg: AppConfig,
  p: ExecuteTaskRowParams,
): Promise<Result<DispatchOutput>> {
  // The row must exist and still be claimable BEFORE we judge it. Without
  // this, the branches below report a verdict onto nothing: their guarded
  // updates match no row, and the caller is told "rejected" while the
  // database holds a claimed, running or already-finished task.
  const row = db.get<{ status: string; cwd: string; assigned_to: string | null }>(
    `SELECT status, cwd, assigned_to FROM tasks WHERE id = ?`, [p.taskId],
  );
  if (!row) return { ok: false, error: `task ${p.taskId} not found`, code: "not_found" };
  if (row.status !== "pending") {
    return {
      ok: false,
      error: `task ${p.taskId} is in status '${row.status}' and cannot be started`,
      code: "invalid_state",
    };
  }
  // The judged cwd has to be the row's own. Otherwise this runs work
  // approved for one location while the audit row says another.
  if (row.cwd !== p.validatedCwd) {
    return {
      ok: false,
      error: `cwd ${JSON.stringify(p.validatedCwd)} does not match task ${p.taskId} (${JSON.stringify(row.cwd)})`,
      code: "invalid_input",
    };
  }
  // And the agent has to be the one the row was assigned to. A row that
  // says "codex, description A" must not be run as Claude with prompt B:
  // the work would be genuinely policy-checked and the audit trail would
  // still describe something that never happened. (`assigned_to` null
  // means the row named nobody, so there is nothing to contradict.)
  if (row.assigned_to !== null && row.assigned_to !== p.target_agent) {
    return {
      ok: false,
      error: `task ${p.taskId} is assigned to '${row.assigned_to}', not '${p.target_agent}'`,
      code: "invalid_input",
    };
  }

  const verdict = classifyForExecution(db, cfg, p);

  /** Write a verdict onto the row, or report who took it from us. */
  const settle = (sql: string, params: unknown[]): Result<DispatchOutput> | null => {
    const r = db.run(sql, params as never);
    if (r.changes > 0) return null;
    const now = db.get<{ status: string }>(`SELECT status FROM tasks WHERE id = ?`, [p.taskId]);
    return {
      ok: false,
      error: `task ${p.taskId} is in status '${now?.status ?? "unknown"}' and was not classified by this call`,
      code: "invalid_state",
    };
  };

  if (verdict.kind === "rejected") {
    const lost = settle(
      `UPDATE tasks SET status = 'rejected', result = ?, completed_at = ?
        WHERE id = ? AND status = 'pending'`,
      [verdict.record, Date.now(), p.taskId],
    );
    return lost ?? { ok: false, error: verdict.error, code: verdict.code };
  }
  if (verdict.kind === "needs_approval") {
    const lost = settle(
      `UPDATE tasks SET status = 'needs_approval' WHERE id = ? AND status = 'pending'`,
      [p.taskId],
    );
    return lost ?? {
      ok: true,
      data: { status: "needs_approval", path: p.validatedCwd, task_id: p.taskId, reason: verdict.reason },
    };
  }
  return verdict.run(p.waitSeconds);
}

/** What `executeTaskRow` needs to run an already-recorded task row. */
export interface ExecuteTaskRowParams {
  /** An existing `tasks` row, already inserted by the caller. */
  taskId: string;
  target_agent: AgentId;
  prompt: string;
  /** The CANONICAL cwd — validated and spawned in, never the raw input. */
  validatedCwd: string;
  allowNetwork: boolean;
  allowedTools?: string[] | null;
  /** Clamped again inside, so no caller can widen the FR-15 ceiling. */
  waitSeconds: number;
  /**
   * Extra environment for the child, layered over what the agent resolver
   * already sets. Used to carry the mailbox's delivery-depth marker down
   * to the cempala the spawned agent will itself start.
   */
  extraEnv?: Record<string, string>;
}


/**
 * Spawn and follow a row whose policy verdict is already `allowed`.
 *
 * Separate from classification because the two have different atomicity
 * needs: the verdict must be written in the same transaction as the row it
 * judges, while the spawn must NOT hold a write lock for the length of an
 * agent run.
 */
async function runTaskRow(
  db: DB,
  p: ExecutionPlan & { waitSeconds: number },
): Promise<Result<DispatchOutput>> {
  const id = p.taskId;
  const validatedCwd = p.validatedCwd;
  // No `cfg` here on purpose: everything this function acts on was fixed
  // when the work was judged. Reading live config again is what let a
  // judged capability execute a different command line.
  const resolved = { argv: p.argv, stdin: p.stdin, env: p.env, network_enforcement: p.network_enforcement };
  const readOnlyEnforcement = p.read_only_enforcement ?? null;

  // Make sure the output dir exists, then make the output file path.
  //
  // A synchronous dispatch's row must be settled if this fails. It is still
  // `pending`, nothing sweeps a pending row (the reaper looks at `running`
  // ones), and nobody else can see it to pick it up — so it would stay open
  // indefinitely, and for a continuation hold its agent session busy until
  // someone cancelled it by hand. Nothing started, so no enforcement is
  // recorded and the caller gets an error, not a run result.
  //
  // A mailbox task is different: it was announced to its assignee, and
  // left pending it can still be claimed and done by hand. Its delivery
  // reports it queued, as before — so the error is rethrown for it.
  const outDir = p.outputDir;
  let outFile: string;
  try {
    if (!existsSync(outDir)) mkdirSync(outDir, { recursive: true });
    outFile = makeOutputFile(outDir, id);
  } catch (err) {
    const via = db.get<{ via: string }>(`SELECT via FROM tasks WHERE id = ?`, [id])?.via;
    if (via !== "dispatch") throw err;
    const msg = err instanceof Error ? err.message : String(err);
    const why = `could not prepare the output capture in ${outDir}: ${msg}`;
    // agent_session_id cleared too: no agent ran, so this row used no
    // session, and it must not be a way to resume one. An older cempala
    // continuing it would read the cleared enforcement as "not read-only".
    const settled = db.run(
      `UPDATE tasks SET status = 'failed', result = ?, exit_code = ?, completed_at = ?, agent_session_id = NULL WHERE id = ? AND status = 'pending'`,
      [why, -1, Date.now(), id],
    );
    // Either way the agent never started, so the answer is the same error
    // and never a run result: readSettledRow would report the PLANNED
    // enforcement for a process that never existed. If something else (a
    // cancel, say) settled the row first, say what it holds.
    if (settled.changes === 0) {
      const stored = db.get<{ status: string }>(`SELECT status FROM tasks WHERE id = ?`, [id]);
      return {
        ok: false,
        error: `${why}; the agent was not started, and the task was already ${stored?.status ?? "gone"}`,
        code: "capture_failed",
      };
    }
    return { ok: false, error: `${why}; the agent was not started`, code: "capture_failed" };
  }

  // Update row to 'running' BEFORE spawning, so an immediate check_task
  // can find it in the right state even if the spawn throws.
  //
  // Guarded on 'pending', because a mailbox row is VISIBLE before it runs.
  // A dispatch row goes from insert to here with nobody able to see it in
  // between, but a delivered task was assigned first and announced to its
  // assignee — so `claim_task` can legitimately land in that window. Taking
  // the row anyway would run work somebody else had already picked up, and
  // leave them holding a claim on a task that was never theirs.
  const startedAt = Date.now();
  // `cwd` is pinned as well as the status. The row's location was checked
  // against policy before this point, and between that check and this
  // write another connection could have changed it — starting anyway
  // would run in the approved directory while the audit row named a
  // different one.
  // Enforcement is NOT written here. It describes a process, and none
  // exists yet: written now, it was visible to check_task and to keyed
  // retries during the launch, and it outlived a launch that never
  // happened (a spawn that threw, a launcher that died before its pid was
  // published, another path settling the row first). It is published with
  // the pid, once the spawn has succeeded.
  //
  // The grant is, though: it is not a claim about a process but the limit
  // this run — and any continuation of it — is held to, and it must be on
  // the row even if the launch then throws.
  const started = db.run(
    // usage_pending: a process is about to exist that no pid on the row
    // speaks for yet. Until the pid is published (or the launch is known to
    // have failed, or its process to be stopped), a usage collector must not
    // take this row's capture as final — another path can settle the row in
    // between (tools/usage.ts).
    `UPDATE tasks SET status = 'running', started_at = ?, output_file = ?, policy_allow_network = ?, policy_read_only = ?, usage_pending = 1
      WHERE id = ? AND status = 'pending' AND cwd = ?`,
    [startedAt, outFile, p.grantAllowNetwork ? 1 : 0, p.grantReadOnly ? 1 : 0, id, validatedCwd],
  );
  if (started.changes === 0) {
    const claimed = db.get<{ status: string }>(`SELECT status FROM tasks WHERE id = ?`, [id]);
    return {
      ok: false,
      error: `task ${id} is in status '${claimed?.status ?? "unknown"}' and cannot be started`,
      code: "invalid_state",
    };
  }

  let handle;
  try {
    handle = spawnDetached({
      argv: resolved.argv,
      stdin: resolved.stdin,
      cwd: validatedCwd, // use the same path we validated, not the raw input
      outputFile: outFile,
      // Merged when the plan was built, resolver policy last — see
      // `classifyForExecution`.
      env: resolved.env,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const failed = db.run(
      // 'running' guard for the same reason as the branches below: this row
      // has been publicly visible since it was assigned, so it must not be
      // stamped over a terminal state somebody else already wrote.
      //
      // No enforcement is recorded: it is published only with a pid, and
      // there is none. `started_at` stays — it records that this call
      // attempted the launch, which is how create_task tells a failed
      // delivery from one settled elsewhere.
      // agent_session_id cleared: no agent ran, so no session was used (see
      // the capture failure above).
      `UPDATE tasks SET status = 'failed', result = ?, exit_code = ?, completed_at = ?, agent_session_id = NULL
        WHERE id = ? AND status = 'running'`,
      [`spawn failed: ${msg}`, -1, Date.now(), id],
    );
    // No process exists: nothing can write the capture.
    db.run(`UPDATE tasks SET usage_pending = NULL WHERE id = ?`, [id]);
    // Report what the row holds, whoever wrote it — including a cancel
    // requested meanwhile, which the trigger folds into this write.
    void failed;
    return readSettledRow(db, id, null);
  }
  // Until its start token is recorded, this handle is the session's
  // evidence that the run is live (session-liveness.ts).
  holdRun(id, handle.pid, handle.running, handle.exited);
  // Guarded on `running`: if this launch stalled long enough for another
  // server to judge the pid-less row dead and settle it, the row is no
  // longer ours to run — stop the agent we just started rather than let it
  // work against a closed task, and report the row as it stands.
  // The enforcement goes with the pid: from here on there is a process it
  // describes.
  const published = db.run(
    `UPDATE tasks SET pid = ?, pid_is_agent = ?, network_enforcement = ?, read_only_enforcement = ?, usage_pending = NULL
      WHERE id = ? AND status = 'running'`,
    [handle.pid, handle.pidIsAgent ? 1 : 0, resolved.network_enforcement, readOnlyEnforcement, id],
  );
  if (published.changes === 0) {
    // Its usage is collected once it has been stopped, not now: the row has
    // no pid of ours on it, so a collection while this child still writes
    // its capture would look final and be stored too early.
    // usage_pending stays set on the row meanwhile, so no other collector
    // (check_task, the sweep) can finalise it either. Cleared only when the
    // stop is confirmed; an unconfirmed one (a Windows launcher gone, its
    // agent unreachable) leaves it set, and the capture then counts as final
    // only after a day of quiet, as for any run known only by its launcher.
    void terminateTree(handle.pid, handle.pidIsAgent, { kind: "just_spawned", running: handle.running, taskId: id })
      .catch(() => ({ confirmed: false, detail: "" }))
      .then(async (outcome) => {
        if (!outcome.confirmed) return;
        await handle.exited.catch(() => -1);
        db.run(`UPDATE tasks SET usage_pending = NULL WHERE id = ?`, [id]);
        recordUsage(db, id);
      })
      .catch(() => { /* housekeeping */ });
    // The row was settled by someone else, but this launch did start an
    // agent, and it ran under these restrictions until it was stopped.
    // Recorded without touching the verdict — status and result stand —
    // and only where no enforcement was recorded, so a reader of the row
    // sees what this call's reply says.
    db.run(
      `UPDATE tasks SET network_enforcement = ?, read_only_enforcement = ?
        WHERE id = ? AND pid IS NULL AND network_enforcement IS NULL AND read_only_enforcement IS NULL`,
      [resolved.network_enforcement, readOnlyEnforcement, id]);
    return readSettledRow(db, id, resolved.network_enforcement, { collectUsage: false });
  }

  // FR-15: the caller's wait budget starts NOW, at launch. The identity
  // lookup and any cancel handling below spend from it rather than being
  // added on top, so no path can stretch a dispatch past its ceiling.
  // Clamped again, not trusted from the caller: `dispatch` already
  // clamped, but delivery is a second entry point and the ceiling must
  // not depend on which one you came through.
  const waitSeconds = clampWait(p.waitSeconds, p.defaultWaitSeconds, p.maxWaitSeconds);
  const deadline = Date.now() + waitSeconds * 1000;

  // The process's identity for cancel_task: its OS start time, read while
  // we still hold the child. In the BACKGROUND, decoupled from the wait:
  // on Windows it costs a PowerShell launch, which on a slow machine can
  // outlast a short wait budget — and a lookup capped by that budget meant
  // the identity was simply never recorded, so every later cancel was
  // (correctly) refused. A cancel that arrives before it lands is reported
  // unconfirmed rather than signal an unverified pid.
  void processStartTime(handle.pid).then((pidStartedAt) => {
    // Persisted only if the handle STILL holds the child after the lookup:
    // had it exited meanwhile, the pid could already belong to a
    // replacement, and its start time would become this task's "identity".
    if (pidStartedAt !== null && handle.running()) {
      db.run(`UPDATE tasks SET pid_started_at = ?, pid_start_token = ? WHERE id = ? AND pid = ?`,
        [pidStartedAt.at, pidStartedAt.token, id, handle.pid]);
    }
  }).catch(() => { /* identity stays unrecorded; cancel reports unconfirmed */ });
  // Windows launcher shim: identify the agent behind it too, the same way
  // and on the same condition (the launcher still holds it afterwards), so
  // that after the launcher exits a quiet agent can still be told apart
  // from a finished one (worktree removal, tools/worktree.ts).
  if (!handle.pidIsAgent) {
    void agentBehindLauncher(handle.pid).then((agent) => {
      if (agent !== null && handle.running()) {
        db.run(`UPDATE tasks SET agent_pid = ?, agent_pid_token = ? WHERE id = ? AND pid = ?`, [agent.pid, agent.token, id, handle.pid]);
      }
    }).catch(() => { /* unrecorded: removal falls back to output evidence */ });
  }

  // A cancel can land between the row turning `running` and the pid being
  // recorded just above: it finds no pid, records the request and returns.
  // Without this check the agent would start anyway and run to completion.
  // We spawned it a moment ago and still hold it, so its identity is not in
  // question here.
  const cancelPending = db.get<{ cancel_requested_at: number | null }>(
    `SELECT cancel_requested_at FROM tasks WHERE id = ?`, [id],
  );
  // Not awaited: stopping a tree can take seconds (SIGTERM, a grace
  // period, SIGKILL), and that must not come out of the caller's wait
  // budget. The wait below observes the exit like any other.
  if (cancelPending?.cancel_requested_at) {
    void terminateTree(handle.pid, handle.pidIsAgent, { kind: "just_spawned", running: handle.running, taskId: id })
      .then((stopped) => { if (stopped.confirmed) db.run(`UPDATE tasks SET terminated_at = ? WHERE id = ?`, [Date.now(), id]); })
      .catch(() => { /* reported unconfirmed via check_task's terminated: false */ });
  }

  // Step 3: bounded wait, to the deadline fixed at launch. We do NOT kill
  // on timeout — the child keeps running and `check_task` is the only path
  // to its eventual result.

  const outcome = await waitForExit(handle, deadline);
  if (outcome.kind === "exited" && exitIsAuthoritative(handle, outFile)) {
    // Parse the result from the output file. We keep this tolerant:
    // if the output isn't parseable as JSON, surface the raw stdout.
    // For failed runs we ALSO read the stderr sibling (P2 fix):
    // many CLIs print auth/usage errors to stderr only, and we
    // don't want the caller to see an empty result for those.
    const out = readOutputFile(outFile);
    const parsed = parseAgentOutput(out);
    const judged = judgeOutcome(outcome.exitCode, parsed.inferredExitCode, handle.pidIsAgent);
    // reconcileOutcome can still overturn a zero exit — an agent that says
    // on stderr that it deliberately produced no output did not succeed,
    // whatever its exit status claimed.
    const { resultText: finalResult, exitCode, ok } = reconcileOutcome({
      resultText: parsed.resultText,
      exitCode: judged.exitCode,
      readStderr: () => readOutputFile(handle.stderrFile),
    });
    const finalStatus = ok ? "completed" : "failed";
    // Guarded on 'running', exactly as the background and orphan paths
    // already are. Without it this branch is the one place that overwrites
    // an agent's OWN verdict: a delivered agent that calls `complete_task`
    // and then exits inside the wait would have its result replaced by
    // whatever we inferred from its stdout, moments later. The three
    // reconciliation paths must lose to a deliberate `complete_task` for
    // the same reason they lose to each other — the first writer to reach
    // a terminal state owns the row.
    db.run(
      `UPDATE tasks SET status = ?, result = ?, exit_code = ?, completed_at = ?
        WHERE id = ? AND status = 'running'`,
      [finalStatus, finalResult, exitCode, Date.now(), id],
    );
    // Report the row exactly as stored, whoever wrote it. If someone else
    // settled it first that is THEIR verdict; and even when our write won,
    // a cancel requested earlier turned it into a cancellation
    // (POST_MIGRATION_SQL) — so what we wrote is not necessarily what the
    // row now holds, and the caller must not be told otherwise.
    return readSettledRow(db, id, resolved.network_enforcement);
  }
  // Either still running at the timeout boundary, or the process we spawned
  // is gone but was only a launcher and the agent behind it is still working
  // (see exitIsAuthoritative). Both mean the same thing to the caller: the
  // task continues. Do NOT kill, just report.
  // But: schedule a background reconciliation so that when the child
  // eventually exits, the task row is updated with the real exit code
  // and result. Without this, a child that completes successfully
  // minutes later stays "running" in the DB until the reaper sweeps
  // it as a generic failure, even though it actually completed.
  scheduleBackgroundReconcile(db, id, handle, outFile);

  // The process outliving the wait does not prove the TASK is unfinished.
  // An agent can call `complete_task` with its verdict and then keep its
  // process alive — tidying up, or simply slow to exit — and this branch
  // reaches no CAS on its way out, so it would report `running` over a row
  // that already said `completed`. Every other settle path defers to a
  // terminal state; this one has to as well.
  const current = db.get<{ status: string }>(`SELECT status FROM tasks WHERE id = ?`, [id]);
  if (current && current.status !== "running") {
    return readSettledRow(db, id, resolved.network_enforcement);
  }

  return {
    ok: true,
    data: {
      status: "running",
      task_id: id,
      network_enforcement: resolved.network_enforcement,
      ...(readOnlyEnforcement ? { read_only_enforcement: readOnlyEnforcement } : {}),
    },
  };
}

/**
 * When dispatch returns "running" because the wait timed out, the
 * child process keeps running. We attach a fire-and-forget callback to
 * its `exited` promise so the DB row gets updated when (eventually)
 * the child finishes. We don't await this — it's a background update,
 * the caller has already returned.
 */
function scheduleBackgroundReconcile(
  db: DB,
  taskId: string,
  handle: ReturnType<typeof spawnDetached>,
  outFile: string,
): void {
  // Use the handle's `exited` promise as the trigger. We don't unref
  // because the child itself keeps the runtime alive; this callback
  // resolves alongside the child and the runtime exits naturally.
  handle.exited.then((rawExitCode) => {
    try {
      // The process we spawned is gone, but that is only the task's ending if
      // it was the agent itself — see exitIsAuthoritative. Recording a killed
      // shim's exit status here would be the same false failure by a
      // different route. Hand off to the watcher instead: `exited` has
      // already fired and will never fire again, so without it nothing would
      // be left following the run.
      if (!exitIsAuthoritative(handle, outFile)) {
        watchOrphanedRun(db, taskId, handle, outFile, rawExitCode);
        return;
      }
      const out = readOutputFile(outFile);
      const parsed = parseAgentOutput(out);
      const judged = judgeOutcome(rawExitCode, parsed.inferredExitCode, handle.pidIsAgent);
      const { resultText, exitCode, ok } = reconcileOutcome({
        resultText: parsed.resultText,
        exitCode: judged.exitCode,
        readStderr: () => readOutputFile(handle.stderrFile),
      });
      const finalStatus = ok ? "completed" : "failed";
      // Only update if the row is still "running" — the reaper may have
      // swept it as a stale task in the meantime, in which case we
      // leave the sweep's "failed" verdict alone.
      db.run(
        `UPDATE tasks SET status = ?, result = ?, exit_code = ?, completed_at = ?
          WHERE id = ? AND status = 'running'`,
        [finalStatus, resultText, exitCode, Date.now(), taskId],
      );
      // Recorded now, while the capture is certainly on disk, so a run
      // nobody collects still shows its cost in list_tasks.
      recordUsage(db, taskId);
    } catch {
      // Swallow — a background update that fails shouldn't bubble up.
    }
  }).catch(() => { /* ignore */ });
}

/** How often the orphan watcher re-reads the output file. */
const ORPHAN_POLL_MS = 5_000;

/**
 * Keep following a run whose launcher has exited but whose agent is still
 * working (the `exitIsAuthoritative` false case).
 *
 * This exists because `exited` is a one-shot: it has already fired by the
 * time we know to defer, and it will never fire again for the orphan behind
 * the shim. Without something watching, a task that finishes seconds later
 * would sit at `running` until a caller happened to poll `check_task` or the
 * reaper's sweep came round half an hour later — abandoning dispatch's
 * promise that a timed-out task settles its own row when the work finishes.
 *
 * The watcher reads the output on exactly the terms task-liveness uses, and
 * stops at the reaper's window: past that point the sweep is the backstop and
 * a lingering timer would add nothing. The timer is unref'd, so it can never
 * hold the server process open.
 */
function watchOrphanedRun(
  db: DB,
  taskId: string,
  handle: ReturnType<typeof spawnDetached>,
  outFile: string,
  /**
   * The launcher's own exit status, kept so it is not thrown away by
   * deferring. If the run ends up abandoned — nothing behind the launcher
   * ever produced a verdict — this was the most specific thing we ever
   * learned about why, and reporting a bare -1 instead would discard, say,
   * the exit 9 of a shim that died on a bad argument.
   */
  launcherExitCode: number,
): void {
  const giveUpAt = Date.now() + ACTIVITY_GRACE_MS;

  const schedule = () => {
    const timer = setTimeout(tick, ORPHAN_POLL_MS);
    // Bun/Node timers expose unref(); guard anyway so a runtime without it
    // degrades to "server waits for the timer" rather than crashing.
    (timer as { unref?: () => void }).unref?.();
  };

  function tick(): void {
    try {
      // Someone else may have settled the row (check_task, or the reaper).
      const row = db.get<{ status: string }>(`SELECT status FROM tasks WHERE id = ?`, [taskId]);
      if (!row || row.status !== "running") return;

      // `pid: null` — the recorded process is gone; only the output can speak.
      const liveness = assessTask({ pid: null, outputFile: outFile });
      if (liveness.state !== "running") {
        const rawCode =
          liveness.state === "finished"
            ? liveness.exitCode
            : launcherExitCode !== 0
              ? launcherExitCode
              : -1;
        const { resultText, exitCode, ok } = reconcileOutcome({
          resultText:
            liveness.state === "finished"
              ? liveness.resultText
              : parseAgentOutput(readOutputFile(outFile)).resultText,
          exitCode: rawCode,
          readStderr: () => readOutputFile(handle.stderrFile),
        });
        db.run(
          `UPDATE tasks SET status = ?, result = ?, exit_code = ?, completed_at = ?
            WHERE id = ? AND status = 'running'`,
          [ok ? "completed" : "failed", resultText, exitCode, Date.now(), taskId],
        );
        recordUsage(db, taskId);
        return;
      }

      if (Date.now() >= giveUpAt) return; // the reaper owns it from here.
      schedule();
    } catch {
      // Background work must never throw past this point.
    }
  }

  schedule();
}

/**
 * Whether the spawned process exiting actually means the TASK ended.
 *
 * Usually yes — the process we spawned is the agent. The exception is a
 * Windows .cmd shim (platform/spawn.ts), where the pid belongs to a launcher
 * standing in front of the agent. Killing that shim — which is what happens
 * when this server exits, and what an external `taskkill` does — makes
 * `exited` resolve with the SHIM's status while the agent it launched carries
 * on working. Treating that as the task's outcome reports `failed` for work
 * that then completes successfully: the same false failure task-liveness.ts
 * exists to prevent, arriving by a different route.
 *
 * So for a shim, whether the exit is the ending is precisely the liveness
 * question — and it is asked of the one module that answers it, rather than
 * re-derived here. An earlier version did re-derive it, from stdout alone,
 * and that was wrong in a way worth recording: a shim dying while its agent
 * had so far written only to stderr looked "not an agent stream" and was
 * taken as authoritative, so the still-running dispatch process failed a task
 * that check_task — which does read stderr — would have kept running. Two
 * code paths disagreeing about identical output is the bug generator this
 * whole area keeps producing; there is one policy, in task-liveness.ts.
 */
function exitIsAuthoritative(handle: ReturnType<typeof spawnDetached>, outFile: string): boolean {
  if (handle.pidIsAgent) return true;
  // `pid: null` on purpose — the recorded process is already gone, so the
  // question is only whether anything is still producing output.
  return assessTask({ pid: null, outputFile: outFile }).state !== "running";
}

/**
 * Combine the OS exit status with the verdict the agent wrote into its own
 * output, and decide the task's outcome.
 *
 * A process exit code of 0 is not by itself proof of success: `claude -p
 * --output-format json` reports API-level failures (an expired OAuth token,
 * for instance) as `is_error: true` in its result envelope, and a CLI that
 * paired that with a 0 exit would otherwise be recorded as `completed` with
 * an error message sitting in the result field.
 *
 * This also keeps the two reconciliation paths honest with each other. The
 * restart path (check_task / the reaper) has only the output to go on and
 * would call such a run `failed`; if this path called the very same output
 * `completed`, the status a caller saw would depend on nothing more than
 * whether the server happened to stay up.
 *
 * Which signal outranks which depends on whose exit status we actually have:
 *
 *   - `osExitIsAgents` true (the normal case) — a non-zero OS exit wins and
 *     is reported verbatim; it is the more specific signal. Inference only
 *     decides cases the exit code calls success.
 *
 *   - `osExitIsAgents` false — the exit status belongs to a Windows .cmd
 *     launcher, not the agent (see platform/spawn.ts). A shim killed after
 *     its agent already finished successfully exits non-zero, and letting
 *     that win would report `failed` for a completed run: the same false
 *     failure, one layer down. So when the agent has written its own verdict,
 *     that verdict is the outcome and the launcher's status is discarded.
 */
function judgeOutcome(
  osExitCode: number,
  inferredExitCode: number | null,
  osExitIsAgents: boolean,
): { exitCode: number; ok: boolean } {
  if (!osExitIsAgents && inferredExitCode !== null) {
    return { exitCode: inferredExitCode, ok: inferredExitCode === 0 };
  }
  if (osExitCode !== 0) return { exitCode: osExitCode, ok: false };
  if (inferredExitCode !== null && inferredExitCode !== 0) {
    return { exitCode: inferredExitCode, ok: false };
  }
  return { exitCode: 0, ok: true };
}

/** FR-15 hard ceiling, independent of any config override. */
const HARD_MAX_WAIT_SECONDS = 600;

function clampWait(requested: number | null | undefined, def: number, cap: number): number {
  // FR-15: 600 is a hard ceiling, not a default — it is enforced
  // regardless of what the user has set in config. The config's
  // max_wait_seconds caps the *requested* value, and the hard ceiling
  // then caps the *config* value, so no input can ever let a dispatch
  // block beyond 10 minutes.
  const effectiveCap = Math.min(cap, HARD_MAX_WAIT_SECONDS);
  if (requested === undefined || requested === null) return Math.min(def, effectiveCap);
  if (requested < 1) return 1;
  if (requested > effectiveCap) return effectiveCap;
  return Math.floor(requested);
}

export function waitForExit(handle: ReturnType<typeof spawnDetached>, deadline: number): Promise<
  | { kind: "exited"; exitCode: number }
  | { kind: "still-running" }
> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (v: { kind: "exited"; exitCode: number } | { kind: "still-running" }) => {
      if (settled) return;
      settled = true;
      resolve(v);
    };
    // Race: child exits vs deadline.
    handle.exited.then((code) => finish({ kind: "exited", exitCode: code }));
    // At the deadline, ask the HANDLE, never the pid. A dead pid whose exit
    // the runtime has not delivered yet used to be reported as exit -1 — a
    // run that exited 0 recorded as a failure — whenever the budget was
    // already spent by the time we got here. The handle knows the real code
    // the moment there is one; until then the run is still running, and the
    // background reconciliation settles it with the real result.
    const atDeadline = () => {
      const code = handle.exitCode();
      if (code !== null) finish({ kind: "exited", exitCode: code });
      else if (!handle.running()) finish({ kind: "exited", exitCode: -1 }); // ended by a signal
      else finish({ kind: "still-running" });
    };
    const remain = deadline - Date.now();
    if (remain <= 0) {
      // Deadline already passed before we started waiting — but let an exit
      // that has already happened be delivered first.
      queueMicrotask(atDeadline);
      return;
    }
    setTimeout(atDeadline, remain);
  });
}

/** Bounded: stdout by its tail, stderr by a much smaller one (see agent-output.ts). */
function readOutputFile(path: string): string {
  return readCaptureTail(path, path.endsWith(".err") ? STDERR_READ_LIMIT_BYTES : OUTPUT_READ_LIMIT_BYTES);
}

// ensureAgent is imported from send-message.ts.
