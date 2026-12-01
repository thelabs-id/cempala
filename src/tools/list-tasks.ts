// src/tools/list-tasks.ts
//
// Task discovery: find tasks without already knowing their ids.
//
// Every other task tool takes a `task_id`, and the inbox only shows pending
// work assigned to the caller. So a caller whose MCP request timed out
// before the reply arrived — exactly the case a long dispatch produces —
// had lost the only handle to work that was still running, and no way to
// find it again through cempala. This is that way back: filter by who asked,
// who it's for, status and time, newest first, paged by keyset cursor.
//
// Read-only. Rows are listed as stored; reconciling a `running` row whose
// process has died is check_task's job (and the reaper's), and repeating it
// here for every row on a page would make a listing do writes.

import { publicUsage, storedUsage, type TaskUsage } from "./usage.ts";
import type { DB } from "../db/client.ts";
import type { Result } from "./send-message.ts";
import { MAX_DESCRIPTION_CHARS } from "./inbox.ts";

const STATUSES = ["pending", "needs_approval", "claimed", "running", "completed", "failed", "rejected"] as const;
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;

export interface ListTasksInput {
  /** One status, or several. Omit for all. */
  status?: string | string[] | null;
  assigned_to?: string | null;
  created_by?: string | null;
  /** Unix ms: only tasks created at or after this. */
  since?: number | null;
  limit?: number | null;
  /** `next_cursor` from a previous page. */
  cursor?: string | null;
  /** Optional caller id; only used to address the `inbox` back. */
  agent_id?: string | null;
}

export interface ListedTask {
  task_id: string;
  status: string;
  /** Clipped preview; `check_task` returns the full text. */
  description: string;
  truncated: boolean;
  created_by: string | null;
  assigned_to: string | null;
  cwd: string;
  via: string;
  created_at: number;
  started_at: number | null;
  completed_at: number | null;
  /**
   * As recorded (tools/usage.ts) when the run finished under cempala's
   * watch, or when it was first collected; null when not recorded (yet).
   */
  usage: TaskUsage | null;
}

export interface ListTasksOutput {
  tasks: ListedTask[];
  /** Present when more rows match; pass it back as `cursor`. */
  next_cursor?: string;
}

interface Row extends Omit<ListedTask, "truncated" | "usage"> { usage: string | null }

export function listTasks(db: DB, input: ListTasksInput): Result<ListTasksOutput> {
  const where: string[] = [];
  const params: (string | number)[] = [];

  if (input.status !== undefined && input.status !== null) {
    const wanted = Array.isArray(input.status) ? input.status : [input.status];
    const unknown = wanted.filter((s) => !(STATUSES as readonly string[]).includes(s));
    if (wanted.length === 0 || unknown.length > 0) {
      return {
        ok: false,
        error: `status must be one or more of: ${STATUSES.join(", ")} (got ${JSON.stringify(input.status)})`,
        code: "invalid_input",
      };
    }
    where.push(`status IN (${wanted.map(() => "?").join(", ")})`);
    params.push(...wanted);
  }
  for (const key of ["assigned_to", "created_by"] as const) {
    const v = input[key];
    if (v === undefined || v === null) continue;
    if (typeof v !== "string" || v.length === 0) {
      return { ok: false, error: `${key} must be a non-empty string`, code: "invalid_input" };
    }
    where.push(`${key} = ?`);
    params.push(v);
  }
  if (input.since !== undefined && input.since !== null) {
    if (typeof input.since !== "number" || !Number.isFinite(input.since)) {
      return { ok: false, error: "since must be a finite number (unix ms)", code: "invalid_input" };
    }
    where.push("created_at >= ?");
    params.push(input.since);
  }

  let limit = DEFAULT_LIMIT;
  if (input.limit !== undefined && input.limit !== null) {
    if (typeof input.limit !== "number" || !Number.isInteger(input.limit) || input.limit < 1) {
      return { ok: false, error: "limit must be a positive integer", code: "invalid_input" };
    }
    limit = Math.min(input.limit, MAX_LIMIT);
  }

  // Keyset, not OFFSET: rows arrive while a caller pages, and an offset
  // would shift under it, repeating or skipping tasks. (created_at, id)
  // is a total order, so a page boundary is exact.
  if (input.cursor !== undefined && input.cursor !== null) {
    const parsed = decodeCursor(input.cursor);
    if (!parsed) return { ok: false, error: "cursor is not one this tool issued", code: "invalid_input" };
    where.push("(created_at < ? OR (created_at = ? AND id < ?))");
    params.push(parsed.createdAt, parsed.createdAt, parsed.id);
  }

  const sql =
    `SELECT id AS task_id, status, description, created_by, assigned_to, cwd, via,
            created_at, started_at, completed_at, usage
       FROM tasks
      ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
      ORDER BY created_at DESC, id DESC
      LIMIT ?`;
  // One extra row says whether another page exists without a COUNT.
  const rows = db.all<Row>(sql, [...params, limit + 1]);
  const page = rows.slice(0, limit);

  const tasks = page.map((r): ListedTask => {
    const clipped = r.description.length > MAX_DESCRIPTION_CHARS;
    return { ...r, description: clipped ? r.description.slice(0, MAX_DESCRIPTION_CHARS) : r.description, truncated: clipped, usage: publicUsage(storedUsage(r.usage)) };
  });
  const last = page[page.length - 1];
  return {
    ok: true,
    data: rows.length > limit && last
      ? { tasks, next_cursor: encodeCursor(last.created_at, last.task_id) }
      : { tasks },
  };
}

function encodeCursor(createdAt: number, id: string): string {
  return Buffer.from(JSON.stringify([createdAt, id])).toString("base64url");
}

function decodeCursor(cursor: string): { createdAt: number; id: string } | null {
  try {
    const v: unknown = JSON.parse(Buffer.from(cursor, "base64url").toString("utf-8"));
    if (Array.isArray(v) && v.length === 2 && Number.isFinite(v[0]) && typeof v[1] === "string") {
      return { createdAt: v[0] as number, id: v[1] };
    }
  } catch { /* fall through */ }
  return null;
}
