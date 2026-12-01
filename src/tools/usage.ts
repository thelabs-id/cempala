// src/tools/usage.ts
//
// What a run cost, as its agent reported it: tokens (and, where the agent
// says, money and turns), read from the agent's own captured output once the
// run has finished, and stored on the task so it outlives the capture.
//
// Every agent reports usage in its own shape, and they disagree on what a
// field covers. The normalised record keeps each count apart rather than
// adding them up, and says only what the agent said:
//   - input_tokens: input NOT served from a cache. Codex reports input with
//     its cached part included; that part is moved to cache_read_tokens.
//   - cache_read_tokens / cache_write_tokens: input read from / written to a
//     prompt cache, where the agent reports it.
//   - output_tokens: as the agent reports it. Whether reasoning ("thinking")
//     tokens are inside it differs by agent and model, so reasoning_tokens is
//     reported beside it, never added to it.
//   - cost_usd: only where the agent reports a cost (Claude, OpenCode). It is
//     the agent's own figure — for Claude on a subscription plan, an estimate
//     at API prices, not a bill. Null otherwise; cempala prices nothing.
//   - turns: where the agent reports one.
// Null means "not reported", never zero.
//
// Where each comes from (measured on real captures):
//   - codex:       every `turn.completed` event's `usage`, summed;
//   - claude:      the final `result` event: `modelUsage` summed across models
//                  when present (it includes helper models), else `usage`;
//                  `total_cost_usd`, `num_turns`;
//   - opencode:    every `step_finish` event's `part.tokens` and `part.cost`, summed;
//   - antigravity: the result object's `usage`, `num_turns`.
//
// Resumed sessions: Codex and Claude report usage for the WHOLE session so
// far, not for the run (measured on real resumes: Codex's turn.completed and
// Claude's modelUsage and total_cost_usd both grow by the earlier turns). So
// a continuation's own usage is its report minus its parent's: each Codex or
// Claude row stores the report as `session_total`, and a continuation
// subtracts its parent's. Where the parent's total is unknown, the usage is
// marked `cumulative: true` rather than passed off as the run's own. Turn
// counts are left as reported.

import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { isAlive } from "../platform/spawn.ts";
import { LAUNCHER_SILENCE_MS } from "./worktree.ts";
import { isInside } from "../security/paths.ts";
import type { DB } from "../db/client.ts";

export interface TaskUsage {
  input_tokens: number | null;
  cache_read_tokens: number | null;
  cache_write_tokens: number | null;
  output_tokens: number | null;
  reasoning_tokens: number | null;
  cost_usd: number | null;
  turns: number | null;
  /** The models the agent named (Claude only). */
  models?: string[];
  /** True when the capture was too large to read whole, so earlier steps may be missing. */
  partial?: boolean;
  /**
   * True when the agent's process may still be running, so it may report
   * more: this answer is not stored, and is read again next time.
   */
  provisional?: boolean;
  /**
   * For an agent that reports a session's running total (Codex, Claude):
   * the total as reported, which a continuation of this session subtracts.
   */
  session_total?: SessionTotal;
  /**
   * True when this run continues a session whose earlier usage could not be
   * subtracted, so the counts include the turns before it.
   */
  cumulative?: boolean;
}

type SessionTotal = Pick<TaskUsage, "input_tokens" | "cache_read_tokens" | "cache_write_tokens" | "output_tokens" | "reasoning_tokens" | "cost_usd">;
const TOTAL_KEYS = ["input_tokens", "cache_read_tokens", "cache_write_tokens", "output_tokens", "reasoning_tokens", "cost_usd"] as const;
/** The agents whose reports are a session's running total. */
const CUMULATIVE_AGENTS = new Set(["codex", "claude"]);

/** Most model names kept, and the longest; the rest is the agent's text. */
const MAX_MODELS = 10;
const MAX_MODEL_NAME = 100;

/** A capture larger than this is read from its end only (where final reports are). */
export const USAGE_READ_BYTES = 32 * 1024 * 1024;
const TAIL_BYTES = 8 * 1024 * 1024;

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null);
/**
 * A running sum. Two huge reports can add up to Infinity, which stays
 * Infinity whatever is added after it (sticky), and is reported as null:
 * an overflowed count must not become a small, plausible one.
 */
const add = (a: number | null, b: number | null): number | null => (a === null ? b : b === null ? a : a + b);
function finite(u: TaskUsage): TaskUsage {
  for (const k of ["input_tokens", "cache_read_tokens", "cache_write_tokens", "output_tokens", "reasoning_tokens", "cost_usd", "turns"] as const) {
    const v = u[k];
    if (v !== null && !Number.isFinite(v)) u[k] = null;
  }
  return u;
}

/** Usage from one agent's captured output, or null when it reported none. */
export function parseUsage(agent: string, text: string, opts: { whole?: boolean } = {}): TaskUsage | null {
  const objects: Record<string, unknown>[] = [];
  // Claude and Antigravity can print one JSON document rather than events,
  // which a wrapper may pretty-print across lines: tried whole first.
  if (opts.whole && (agent === "claude" || agent === "antigravity")) {
    try {
      const doc = JSON.parse(text.trim());
      if (doc && typeof doc === "object" && !Array.isArray(doc)) objects.push(doc as Record<string, unknown>);
    } catch { /* events, then */ }
  }
  for (const line of text.split(/\r?\n/)) {
    // Cheap filter first: these captures can be megabytes of events.
    if (!/usage|step_finish|total_cost_usd/i.test(line)) continue;
    const t = line.trim();
    if (!t.startsWith("{")) continue;
    try {
      const o = JSON.parse(t);
      if (o && typeof o === "object" && !Array.isArray(o)) objects.push(o as Record<string, unknown>);
    } catch { /* not a JSON line */ }
  }
  const u = agent === "codex" ? codex(objects) : agent === "claude" ? claude(objects)
    : agent === "opencode" ? opencode(objects) : agent === "antigravity" ? antigravity(objects) : null;
  return u ? finite(u) : null;
}

function empty(): TaskUsage {
  return { input_tokens: null, cache_read_tokens: null, cache_write_tokens: null, output_tokens: null, reasoning_tokens: null, cost_usd: null, turns: null };
}

function codex(objs: Record<string, unknown>[]): TaskUsage | null {
  const u = empty();
  let seen = 0;
  for (const o of objs) {
    if (o.type !== "turn.completed" || !o.usage || typeof o.usage !== "object") continue;
    const x = o.usage as Record<string, unknown>;
    const input = num(x.input_tokens);
    const cached = num(x.cached_input_tokens);
    // Codex's input count includes its cached part.
    u.input_tokens = add(u.input_tokens, input === null ? null : Math.max(0, input - (cached ?? 0)));
    u.cache_read_tokens = add(u.cache_read_tokens, cached);
    u.cache_write_tokens = add(u.cache_write_tokens, num(x.cache_write_input_tokens));
    u.output_tokens = add(u.output_tokens, num(x.output_tokens));
    u.reasoning_tokens = add(u.reasoning_tokens, num(x.reasoning_output_tokens));
    seen++;
  }
  if (seen === 0) return null;
  u.turns = seen;
  return u;
}

function claude(objs: Record<string, unknown>[]): TaskUsage | null {
  const results = objs.filter((o) => o.type === "result");
  const r = results[results.length - 1];
  if (!r) return null;
  const u = empty();
  const models = r.modelUsage && typeof r.modelUsage === "object" ? r.modelUsage as Record<string, Record<string, unknown>> : null;
  if (models && Object.keys(models).length > 0) {
    for (const m of Object.values(models)) {
      if (!m || typeof m !== "object") continue;
      u.input_tokens = add(u.input_tokens, num(m.inputTokens));
      u.cache_read_tokens = add(u.cache_read_tokens, num(m.cacheReadInputTokens));
      u.cache_write_tokens = add(u.cache_write_tokens, num(m.cacheCreationInputTokens));
      u.output_tokens = add(u.output_tokens, num(m.outputTokens));
    }
    // The agent's own text: kept short and few.
    u.models = Object.keys(models).slice(0, MAX_MODELS).map((m) => m.slice(0, MAX_MODEL_NAME));
  } else if (r.usage && typeof r.usage === "object") {
    const x = r.usage as Record<string, unknown>;
    u.input_tokens = num(x.input_tokens);
    u.cache_read_tokens = num(x.cache_read_input_tokens);
    u.cache_write_tokens = num(x.cache_creation_input_tokens);
    u.output_tokens = num(x.output_tokens);
  }
  const usage = r.usage && typeof r.usage === "object" ? r.usage as Record<string, unknown> : null;
  const details = usage?.output_tokens_details && typeof usage.output_tokens_details === "object" ? usage.output_tokens_details as Record<string, unknown> : null;
  u.reasoning_tokens = num(details?.thinking_tokens);
  u.cost_usd = num(r.total_cost_usd);
  u.turns = num(r.num_turns);
  return isEmpty(u) ? null : u;
}

function opencode(objs: Record<string, unknown>[]): TaskUsage | null {
  const u = empty();
  let seen = 0;
  for (const o of objs) {
    if (o.type !== "step_finish" || !o.part || typeof o.part !== "object") continue;
    const part = o.part as Record<string, unknown>;
    const t = part.tokens && typeof part.tokens === "object" ? part.tokens as Record<string, unknown> : null;
    if (t) {
      const cache = t.cache && typeof t.cache === "object" ? t.cache as Record<string, unknown> : null;
      u.input_tokens = add(u.input_tokens, num(t.input));
      u.cache_read_tokens = add(u.cache_read_tokens, num(cache?.read));
      u.cache_write_tokens = add(u.cache_write_tokens, num(cache?.write));
      u.output_tokens = add(u.output_tokens, num(t.output));
      u.reasoning_tokens = add(u.reasoning_tokens, num(t.reasoning));
    }
    u.cost_usd = add(u.cost_usd, num(part.cost));
    seen++;
  }
  return seen === 0 || isEmpty(u) ? null : u;
}

function antigravity(objs: Record<string, unknown>[]): TaskUsage | null {
  // Its result object: a usage record beside a response and a status.
  const withUsage = objs.filter((o) => o.usage && typeof o.usage === "object" && o.type === undefined && "response" in o);
  const r = withUsage[withUsage.length - 1];
  if (!r) return null;
  const x = r.usage as Record<string, unknown>;
  const u = empty();
  u.input_tokens = num(x.input_tokens);
  u.cache_read_tokens = num(x.cache_read_tokens);
  u.output_tokens = num(x.output_tokens);
  u.reasoning_tokens = num(x.thinking_tokens);
  u.turns = num(r.num_turns);
  return isEmpty(u) ? null : u;
}

function isEmpty(u: TaskUsage): boolean {
  return u.input_tokens === null && u.output_tokens === null && u.cache_read_tokens === null &&
    u.cache_write_tokens === null && u.reasoning_tokens === null && u.cost_usd === null;
}

/**
 * The capture's text, whole up to USAGE_READ_BYTES, else its last
 * TAIL_BYTES. Only a regular file is read: opened without following a final
 * link, and without waiting on a FIFO (which would block the server).
 */
let captureRoot: string | null = null;

/**
 * The directory captures live in (the server's output_dir). Once set, a
 * capture is read only from inside it — whoever asks for usage — with its
 * directory resolved first, so a link in a parent directory cannot point
 * the read elsewhere. Set by the server at start; unset, nothing is
 * contained (as in tests that build rows by hand).
 */
export function setUsageCaptureRoot(dir: string | null): void {
  captureRoot = dir;
}

function readCapture(path: string): { text: string; partial: boolean } | null {
  let target = path;
  if (captureRoot !== null) {
    let parent: string, root: string;
    try { parent = realpathSync(dirname(path)); root = realpathSync(captureRoot); } catch { return null; }
    if (!(parent === root || isInside(parent, root))) return null;
    target = join(parent, basename(path));
  }
  let fd: number;
  try { fd = openSync(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)); } catch { return null; }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) return null;
    const partial = st.size > USAGE_READ_BYTES;
    // From one byte before the tail, to tell whether it starts a line.
    const start = partial ? st.size - TAIL_BYTES - 1 : 0;
    const len = st.size - start;
    const buf = Buffer.alloc(len);
    let got = 0;
    while (got < len) {
      const n = readSync(fd, buf, got, len - got, start + got);
      if (n === 0) break;
      got += n;
    }
    let text = buf.subarray(0, got).toString("utf8");
    // A tail usually starts mid-line: drop that fragment — unless the byte
    // before it ends a line, in which case its first line is whole.
    if (partial) text = text.startsWith("\n") ? text.slice(1) : text.slice(text.indexOf("\n") + 1);
    return { text, partial };
  } catch { return null; } finally { closeSync(fd); }
}

/** Parse a stored usage column. */
export function storedUsage(json: string | null): TaskUsage | null {
  if (!json) return null;
  try { const v = JSON.parse(json); return v && typeof v === "object" ? v as TaskUsage : null; } catch { return null; }
}

/** What collecting a task's usage came to. */
export type UsageCollection =
  /** Stored (a report, or JSON null for "reported nothing"): final. */
  | { state: "final"; usage: TaskUsage | null }
  /** Not stored: the run may still be writing. Read again later. */
  | { state: "provisional"; usage: TaskUsage | null }
  /** Nothing to collect: the task is not finished, or has no capture. */
  | { state: "none" }
  /** The capture is there but could not be read now: retry later. */
  | { state: "unreadable" };

/**
 * How long a capture must have been quiet before a run identified only by
 * its launcher counts as over: the same silence worktree.ts requires before
 * it treats such a launcher's agent as gone. An agent can sit in a quiet
 * tool call for a long time, and a stored usage record is never replaced.
 */
const QUIET_BEFORE_FINAL_MS = LAUNCHER_SILENCE_MS;

/**
 * Collect the task's usage: as stored, or — for a finished task — read from
 * its capture and stored, once, when the capture is final.
 *
 * Final means no process of the run can still write to it. That is decided
 * BEFORE the capture is read, so a report written just before the process
 * exits is never missed by a read that happened earlier. A run may still be
 * going while its launcher or its agent is alive, and also when the
 * launcher alone was recorded (a Windows .cmd shim whose agent was never
 * identified) and the capture was written recently: then the agent behind
 * it may still be working. A pid that is alive may be a reused one; that
 * only keeps the answer provisional, erring toward reading again.
 */
export function collectUsage(db: DB, taskId: string, now: number = Date.now(), depth = 0): UsageCollection {
  const row = db.get<{ status: string; assigned_to: string | null; output_file: string | null; usage: string | null; pid: number | null; pid_is_agent: number | null; agent_pid: number | null; usage_pending: number | null; started_at: number | null; completed_at: number | null; parent_task_id: string | null }>(
    `SELECT status, assigned_to, output_file, usage, pid, pid_is_agent, agent_pid, usage_pending, started_at, completed_at, parent_task_id FROM tasks WHERE id = ?`, [taskId]);
  if (!row) return { state: "none" };
  if (row.usage !== null) return { state: "final", usage: storedUsage(row.usage) };
  if (row.status !== "completed" && row.status !== "failed") return { state: "none" };
  if (!row.output_file || !row.assigned_to) return { state: "none" };
  const alive = [row.pid, row.agent_pid].some((p) => p !== null && isAlive(p));
  // A launcher with its agent never identified — or a row from before
  // pid_is_agent was recorded, which cannot say.
  // Also a process launched with no pid on the row yet (usage_pending: its
  // launch lost the row to another settle, or the server died mid-launch).
  const launcherOnly = (row.pid !== null && row.pid_is_agent !== 1 && row.agent_pid === null) || row.usage_pending === 1;
  // Quiet means both: nothing written for the whole window, and the run
  // started before it — a launch whose capture has not even appeared yet is
  // not quiet, it is just starting.
  const anchor = row.started_at ?? row.completed_at;
  const recentStart = anchor !== null && now - anchor < QUIET_BEFORE_FINAL_MS;
  const mayRun = alive || (launcherOnly && (recentStart || writtenWithin(row.output_file, now, QUIET_BEFORE_FINAL_MS)));
  // While the run may still be going, the answer is read again on every
  // call (check_task polls): an unchanged capture is not read again — up to
  // USAGE_READ_BYTES each time — when its size and time are the same.
  const key = mayRun ? captureKey(row.output_file) : null;
  if (key !== null) {
    const hit = provisionalCache.get(taskId);
    if (hit && hit.key === key) return { state: "provisional", usage: hit.usage };
  } else {
    provisionalCache.delete(taskId);
  }
  const cap = readCapture(row.output_file);
  if (!cap) {
    if (mayRun) return { state: "provisional", usage: null };
    return existsAt(row.output_file) ? { state: "unreadable" } : { state: "none" };
  }
  const reported = parseUsage(row.assigned_to, cap.text, { whole: !cap.partial });
  if (reported && cap.partial) reported.partial = true;
  const u = reported && CUMULATIVE_AGENTS.has(row.assigned_to) ? ownShare(db, reported, predecessorOf(db, taskId, row.parent_task_id), depth) : reported;
  if (mayRun) {
    const usage = u ? { ...u, provisional: true } : null;
    if (key !== null) {
      if (provisionalCache.size >= 256) provisionalCache.clear();
      provisionalCache.set(taskId, { key, usage });
    }
    return { state: "provisional", usage };
  }
  // First writer wins; a concurrent reader computed the same thing.
  db.run(`UPDATE tasks SET usage = ? WHERE id = ? AND usage IS NULL`, [JSON.stringify(u), taskId]);
  return { state: "final", usage: storedUsage(db.get<{ usage: string | null }>(`SELECT usage FROM tasks WHERE id = ?`, [taskId])?.usage ?? null) };
}

/** The task's usage (see collectUsage): stored, provisional, or null. */
export function recordUsage(db: DB, taskId: string): TaskUsage | null {
  const c = collectUsage(db, taskId);
  return c.state === "final" || c.state === "provisional" ? publicUsage(c.usage) : null;
}

/** Usage as reported to a caller: without the bookkeeping total. */
export function publicUsage(u: TaskUsage | null): TaskUsage | null {
  if (!u || u.session_total === undefined) return u;
  const { session_total: _total, ...rest } = u;
  return rest;
}

/**
 * A run's own share of a session's running total: the report minus the
 * parent's total (collected first if it has not been yet). The report is
 * kept as this row's session_total for its own continuations.
 */
function ownShare(db: DB, reported: TaskUsage, parentId: string | null, depth: number): TaskUsage {
  const total: SessionTotal = Object.fromEntries(TOTAL_KEYS.map((k) => [k, reported[k]])) as SessionTotal;
  const u: TaskUsage = { ...reported, session_total: total };
  if (parentId === null) return u; // the session's first run: the total is its own
  const before = parentTotal(db, parentId, depth);
  if (before === null) return { ...u, cumulative: true };
  let unmatched = false;
  for (const k of TOTAL_KEYS) {
    const now = reported[k];
    const prev = before[k];
    if (now === null) continue;
    // A total that went DOWN is not a running total after all, and a counter
    // the earlier run did not report has no baseline: either way the report
    // stands, and is labelled as including earlier turns.
    if (prev === null || now < prev) { unmatched = true; continue; }
    u[k] = k === "cost_usd" ? Math.round((now - prev) * 1e9) / 1e9 : now - prev;
  }
  return unmatched ? { ...u, cumulative: true } : u;
}

/**
 * The run whose total this one's report continues from: the session's most
 * recent run that finished before this one started. Not simply the parent:
 * continue_task may resume an OLDER task of the session (C after B, both
 * from A), and the agent's running total then already includes B's turns.
 * A failed launch (no pid) ran no agent, so it is skipped. Without a session
 * id to go by, the parent.
 */
function predecessorOf(db: DB, taskId: string, parentId: string | null): string | null {
  if (parentId === null) return null;
  const me = db.get<{ session: string | null; started: number | null }>(
    `SELECT agent_session_id AS session, started_at AS started FROM tasks WHERE id = ?`, [taskId]);
  if (me?.session && me.started != null) {
    const p = db.get<{ id: string }>(
      `SELECT id FROM tasks
        WHERE agent_session_id = ? AND id != ? AND pid IS NOT NULL AND completed_at IS NOT NULL AND completed_at <= ?
        ORDER BY completed_at DESC LIMIT 1`, [me.session, taskId, me.started]);
    if (p != null) return p.id;
  }
  return parentId;
}

/**
 * The session total an earlier run reported, or null if it cannot be known.
 * At most a few runs back: each step may read a capture, and the reaper
 * budgets its reads per pass. Usage is collected before retention deletes a
 * capture, so a chain's earlier totals are normally stored already.
 */
const MAX_TOTAL_HOPS = 3;
function parentTotal(db: DB, parentId: string, depth: number): SessionTotal | null {
  if (depth >= MAX_TOTAL_HOPS) return null;
  const parent = db.get<{ parent_task_id: string | null }>(`SELECT parent_task_id FROM tasks WHERE id = ?`, [parentId]);
  if (parent == null) return null;
  const c = collectUsage(db, parentId, Date.now(), depth + 1);
  // A provisional parent counts too: a continuation starts only once the
  // session's earlier run is over (the session lock), so its report is
  // complete even while a Windows launcher keeps it from being final.
  if ((c.state !== "final" && c.state !== "provisional") || !c.usage) return null;
  if (c.usage.session_total) return c.usage.session_total;
  // Stored before session totals were kept: a session's first run reported
  // only its own turns, so its usage is the total. Any later run's is not.
  if (parent.parent_task_id === null && !c.usage.cumulative) {
    return Object.fromEntries(TOTAL_KEYS.map((k) => [k, c.usage![k]])) as SessionTotal;
  }
  return null;
}

/** The last provisional answer per task, with the capture state it was read from. */
const provisionalCache = new Map<string, { key: string; usage: TaskUsage | null }>();

function captureKey(path: string): string | null {
  try {
    const parts = [path, `${path}.err`].map((p) => { try { const st = lstatSync(p); return `${st.size}:${st.mtimeMs}`; } catch { return "-"; } });
    return parts.join("|");
  } catch { return null; }
}

function writtenWithin(path: string, now: number, ms: number): boolean {
  for (const f of [path, `${path}.err`]) {
    try { if (now - lstatSync(f).mtimeMs < ms) return true; } catch { /* not there */ }
  }
  return false;
}

function existsAt(path: string): boolean {
  try { lstatSync(path); return true; } catch (e) { return (e as NodeJS.ErrnoException).code !== "ENOENT"; }
}
