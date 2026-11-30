// src/tools/request-key.ts
//
// Idempotency for the two tools that START work: `dispatch` and `create_task`.
//
// The failure this closes: an MCP client times a call out on its own clock,
// the caller retries, and the agent runs twice — two real runs, two bills,
// possibly two sets of edits to the same files. With a `request_key`, the
// retry finds the first task and answers with it; nothing new is started.
//
// The unique index on (creator, request_key) is the actual guarantee — two
// servers racing the same retry cannot both insert. The lookup before the
// insert only makes the common case cheap and side-effect free.

import type { DB } from "../db/client.ts";
import type { NetworkEnforcement } from "./agent-args.ts";

const MAX_KEY_LENGTH = 200;

/** A problem with the key's shape, or null when it is usable (or absent). */
export function requestKeyProblem(key: unknown): string | null {
  if (key === undefined || key === null) return null;
  if (typeof key !== "string" || key.length === 0 || key.length > MAX_KEY_LENGTH) {
    return `request_key must be a non-empty string of at most ${MAX_KEY_LENGTH} characters`;
  }
  return null;
}

/**
 * A digest of everything that defines a keyed request, fixed when the row is
 * inserted. Retries are compared against THIS rather than against row
 * columns, because other tools legitimately rewrite those (claim_task sets
 * assigned_to) — and because the options that change what runs (deliver,
 * allow_network, allowed_tools) are not columns at all. A retry that differs
 * in any of them is a different request, not a duplicate.
 */
export function requestFingerprint(parts: Record<string, unknown>): string {
  const canonical = JSON.stringify(Object.keys(parts).sort().map((k) => [k, parts[k] ?? null]));
  return new Bun.CryptoHasher("sha256").update(canonical).digest("hex");
}

export interface KeyedTask {
  task_id: string;
  path: string;
  status: string;
  result: string | null;
  exit_code: number | null;
  network_enforcement: NetworkEnforcement | null;
  request_fingerprint: string | null;
  /** The worktree an isolated task was given, if any. */
  worktree_path: string | null;
  worktree_branch: string | null;
  worktree_base: string | null;
}

/** The `worktree` a reply carries for a keyed task, or nothing for a non-isolated one. */
export function keyedWorktree(t: KeyedTask): { worktree?: { path: string; branch: string; base: string } } {
  return t.worktree_path && t.worktree_branch && t.worktree_base
    ? { worktree: { path: t.worktree_path, branch: t.worktree_branch, base: t.worktree_base } }
    : {};
}

/** The task already recorded under this key, if any. */
export function findByRequestKey(db: DB, createdBy: string | null | undefined, key: string): KeyedTask | undefined {
  return db.get<KeyedTask>(
    `SELECT id AS task_id, cwd AS path, status, result, exit_code, network_enforcement, request_fingerprint,
            worktree_path, worktree_branch, worktree_base
       FROM tasks WHERE COALESCE(created_by, '') = ? AND request_key = ?`,
    [createdBy ?? "", key],
  );
}

/** Whether an INSERT failed on the request-key index specifically. */
export function isRequestKeyCollision(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /UNIQUE constraint failed/i.test(msg) && /request_key/i.test(msg);
}

/**
 * Whether an INSERT failed on the one-active-run-per-session index
 * (ACTIVE_SESSION_INDEX_SQL): another continuation of the same agent session
 * is already pending or running.
 */
export function isActiveSessionCollision(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /UNIQUE constraint failed/i.test(msg) && /agent_session_id|idx_tasks_active_session/i.test(msg);
}

/**
 * Why a retry is not the request originally recorded under its key, or null
 * when it is. A key reused for different work is a caller bug, and answering
 * it with the first task's result would answer a question never asked.
 */
export function keyMismatch(existing: KeyedTask, fingerprint: string, alsoAccept: (string | null)[] = []): string | null {
  return existing.request_fingerprint === fingerprint || alsoAccept.some((f) => f !== null && f === existing.request_fingerprint)
    ? null
    : `request_key is already used by task ${existing.task_id} for a different request`;
}
