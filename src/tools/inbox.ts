// src/tools/inbox.ts
//
// The mailbox's announcement half: what is waiting for an agent, attached
// to every tool result that agent gets back.
//
// WHY THIS EXISTS. `create_task` and `send_message` write rows and return.
// Nothing in MCP lets a server interrupt an agent that is not currently
// asking it something, and none of these agents is a daemon — between
// sessions there is no process to notify at all. So work assigned to an
// agent that was not looking sat unread indefinitely: the shipped database
// that prompted this had 77 messages sent and 77 unread, `claim_task`
// never once called, and the single mailbox task ever created still
// pending hours later, invisible to the reaper because it only sweeps
// `running`.
//
// Delivery (see `executeTaskRow`) fixes that for the four agents cempala
// can spawn. This fixes the rest of it, and it is deliberately the humbler
// mechanism: any MCP client can join the mailbox — identities are created
// on first use — but only four can be spawned, so an announcement that
// depended on being spawnable would leave everyone else exactly where they
// started. Piggybacking on the reply to a call the agent ALREADY made
// needs no daemon, no polling, no push, and no cooperation from the client
// beyond reading the result it asked for.
//
// It is not a guarantee, and must not be described as one: an agent that
// never calls a cempala tool never learns anything. That is the honest
// half of a pull model, and it is why delivery exists alongside it rather
// than instead of it.

import type { DB } from "../db/client.ts";

/**
 * How many task ids to name before summarising. Enough to act on directly,
 * bounded so a neglected queue cannot bloat every unrelated tool result.
 * `pending_tasks` always reports the true total, so a truncated list never
 * reads as the whole picture.
 */
const MAX_TASKS_LISTED = 10;

/**
 * How much of a description to carry. Enough to decide whether to claim
 * the task without fetching it; short enough that ten of them riding on an
 * unrelated tool result stay a footnote rather than the payload.
 */
export const MAX_DESCRIPTION_CHARS = 300;

/**
 * One waiting task, described well enough to act on.
 *
 * The id alone was not enough: an agent could learn that task `9f3c…`
 * existed and even claim it without finding out what it had agreed to do.
 * This preview is enough to decide; the full text comes back from
 * `claim_task` and `check_task`, since claiming takes the task out of the
 * inbox and a clipped preview may have dropped the actual ask.
 */
export interface InboxTask {
  task_id: string;
  /** Truncated at MAX_DESCRIPTION_CHARS; `truncated` says when. */
  description: string;
  /** True when ANY field of this descriptor was shortened to fit. */
  truncated: boolean;
  /** Where the work is to be done — needed to judge whether to take it. */
  cwd: string;
  created_by: string | null;
  created_at: number;
}

/**
 * Cap for the other caller-controlled strings.
 *
 * `cwd` and `created_by` look structurally bounded and are not: a path is
 * whatever the caller passed that survived canonicalization, and an agent
 * id is created on first use from a string the caller chose. Capping only
 * the description would leave the payload this rides along on unbounded
 * through the two fields nobody thinks to check.
 */
const MAX_FIELD_CHARS = 512;

/** Shorten to `max`, reporting whether anything was removed. */
function clip(text: string, max: number): [string, boolean] {
  return text.length > max ? [text.slice(0, max), true] : [text, false];
}

export interface InboxSummary {
  /** Whose inbox this is — the agent that made the call. */
  agent: string;
  /** Messages addressed to them and not yet returned by `check_messages`. */
  unread_messages: number;
  /** Tasks assigned to them still awaiting a claim — the TRUE total. */
  pending_tasks: number;
  /** Up to MAX_TASKS_LISTED of those, newest first. */
  tasks: InboxTask[];
}

/**
 * What is waiting for `agentId`, or `null` when nothing is.
 *
 * Null rather than a zeroed summary on purpose: this rides along on EVERY
 * tool result, and an `inbox` field that is always present is one an agent
 * learns to skip. Absent when empty means its presence carries the signal.
 */
export function summarizeInbox(db: DB, agentId: string): InboxSummary | null {
  if (!agentId) return null;

  // One transaction around all three reads. They are separate statements
  // describing a single moment, and another agent's server shares this
  // database — so without it a task completed between the count and the
  // list yields a summary that contradicts itself: "3 waiting" beside two
  // descriptors, from a state that never existed.
  return db.tx(() => summarize(db, agentId));
}

function summarize(db: DB, agentId: string): InboxSummary | null {
  const unread = db.get<{ n: number }>(
    `SELECT COUNT(*) AS n FROM messages WHERE to_agent = ? AND read_at IS NULL`,
    [agentId],
  )?.n ?? 0;

  // 'pending' only. A 'claimed' task is already in the agent's own hands
  // and a 'running' one is being worked; re-announcing either would be
  // noise, and the thing this file exists to surface is work NOBODY has
  // picked up.
  //
  // Counted and listed separately, and bounded in SQL rather than after
  // the fact. This runs on EVERY identified tool call, so a neglected
  // queue of thousands must not become thousands of rows materialised into
  // memory to then discard all but ten. The count stays exact.
  const pending = db.get<{ n: number }>(
    `SELECT COUNT(*) AS n FROM tasks WHERE assigned_to = ? AND status = 'pending'`,
    [agentId],
  )?.n ?? 0;

  if (unread === 0 && pending === 0) return null;

  // `id` breaks ties on created_at: two tasks filed in the same
  // millisecond would otherwise come back in an order SQLite is free to
  // change between calls, so a task could sit just outside the listed ten
  // forever while appearing to be a different one each time.
  const rows = pending === 0 ? [] : db.all<{
    id: string; description: string; cwd: string; created_by: string | null; created_at: number;
  }>(
    `SELECT id, description, cwd, created_by, created_at FROM tasks
      WHERE assigned_to = ? AND status = 'pending'
      ORDER BY created_at DESC, id DESC
      LIMIT ?`,
    [agentId, MAX_TASKS_LISTED],
  );

  return {
    agent: agentId,
    unread_messages: unread,
    pending_tasks: pending,
    tasks: rows.map((r) => {
      const [description, descClipped] = clip(r.description, MAX_DESCRIPTION_CHARS);
      const [cwd, cwdClipped] = clip(r.cwd, MAX_FIELD_CHARS);
      const [createdBy, byClipped] = r.created_by === null
        ? [null, false] as const
        : clip(r.created_by, MAX_FIELD_CHARS);
      return {
        task_id: r.id,
        description,
        truncated: descClipped || cwdClipped || byClipped,
        cwd,
        created_by: createdBy,
        created_at: r.created_at,
      };
    }),
  };
}
