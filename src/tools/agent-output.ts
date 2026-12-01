import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readSync } from "node:fs";
// src/tools/agent-output.ts
//
// The single parser for a spawned agent's captured stdout. `dispatch` (both
// the in-wait path and the background reconcile), `check_task` and the
// reaper all read agent output, and each used to carry its own near-copy of
// this logic. They had already drifted — which is how the codex result bug
// got in: two of them looked only for a top-level `result` key, which codex
// never emits, so the caller got a token-usage line or the raw JSONL blob
// instead of the agent's answer.
//
// Four CLIs, four output shapes:
//
//   claude -p --output-format json
//     ONE JSON object with a `result` field (plus `is_error` / `subtype`).
//
//   codex exec --json
//     A JSONL event stream. The agent's answer is the `text` of the LAST
//     `item.completed` event whose `item.type` is "agent_message"; the run
//     is terminated by a `turn.completed` event. Note that the per-command
//     `command_execution` items carry their own `exit_code` — that is the
//     exit status of a command the agent ran, NOT the agent's exit status,
//     and reading it as such was the other half of the drift.
//
//   agy -p --output-format json
//     ONE JSON object again, but the answer is under `response` and the
//     verdict under `status` — no `result`, no `is_error`. Verified against
//     agy 1.1.12, which emits e.g.
//       {"conversation_id":"","status":"ERROR","response":"",
//        "error":"authentication failed or timed out","duration_seconds":0,
//        "num_turns":0,"usage":{...}}
//     This shape needs its own branch and not a `response ?? result`
//     fallback: without one, a SUCCESS envelope matches none of the rules
//     below and the caller receives the raw JSON blob where the answer
//     should be — the exact failure the codex bug in this file's history
//     was. (The ERROR case would have limped through the bare-`error`
//     rule, which is what makes the success case so easy to miss.)
//
//   opencode run --format json
//     A JSONL stream. Assistant text is emitted in `text` events under
//     `part.text`. A run is terminal only when its final `step_finish`
//     carries `part.reason: "stop"`; `tool-calls` is merely the boundary
//     before OpenCode invokes an MCP or built-in tool and starts another
//     step. This distinction is essential on restart / Windows launcher
//     reconciliation, where a partial stream must not be promoted to a
//     completed task.

export interface ParsedAgentOutput {
  /** The agent's final answer — what the calling agent should read. */
  resultText: string;
  /**
   * Exit status inferred from the output text alone, or null when the
   * output carries no verdict.
   *
   * This is only consulted on the restart path (`check_task` / the reaper),
   * where the child was spawned by a previous server process and its OS
   * exit status is no longer available to us. When the real exit code is
   * known it always wins — inference never overrides it.
   */
  inferredExitCode: number | null;
}

function tryParse(line: string): Record<string, unknown> | null {
  try {
    const o: unknown = JSON.parse(line);
    return o && typeof o === "object" ? (o as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** Claude's shape: a lone object carrying `result`. */
function fromResultObject(o: Record<string, unknown> | null): ParsedAgentOutput | null {
  if (!o || !("result" in o)) return null;
  // `is_error: true` with an otherwise-successful envelope is how the CLI
  // reports API-level failures (e.g. an expired OAuth token), so it has to
  // count as a failure even though `subtype` still says "success".
  const isError = o.is_error === true || (typeof o.subtype === "string" && o.subtype !== "success");
  return { resultText: String(o.result ?? ""), inferredExitCode: isError ? 1 : 0 };
}

/**
 * Antigravity's shape: a lone object carrying `status` plus `response`.
 *
 * `status` is one of SUCCESS | ERROR | CANCELED | INTERRUPTED | INVALID |
 * WAITING | RUNNING. The first is success and the next four are failures;
 * WAITING and RUNNING are neither — they mean the run had not reached a
 * verdict when this envelope was written, so we return `null` and let the
 * caller's own signal (the real OS exit code, or liveness on the restart
 * path) decide. Mapping them to 0 would report a half-finished run as
 * completed; mapping them to 1 would fail a run still doing its job.
 *
 * A failed run's text comes from `error`, falling back to `response`: agy
 * leaves `response` empty on failure and puts the reason in `error`, and a
 * caller handed an empty string has been told nothing.
 */
function fromAntigravityObject(o: Record<string, unknown> | null): ParsedAgentOutput | null {
  if (!o || typeof o.status !== "string") return null;
  // Require `response` as well. `status` alone is far too common a key to
  // claim an envelope on — a bare `{"status":"ok"}` from some other tool
  // would otherwise be read as an agy verdict.
  if (!("response" in o)) return null;

  const status = o.status.toUpperCase();
  const inferredExitCode =
    status === "SUCCESS" ? 0
    : status === "WAITING" || status === "RUNNING" ? null
    : 1;

  const response = typeof o.response === "string" ? o.response : "";
  if (inferredExitCode === 0) return { resultText: response, inferredExitCode };

  const err = errorTextOf(o);
  return { resultText: err ?? response, inferredExitCode };
}

function errorTextOf(o: Record<string, unknown>): string | null {
  const e = o.error;
  if (typeof e === "string" && e.length > 0) return e;
  if (e && typeof e === "object") return JSON.stringify(e);
  if (typeof o.message === "string" && o.message.length > 0) return o.message;
  return null;
}

/**
 * Does this output look like an agent's structured event stream, rather than
 * a launcher's plain-text diagnostics?
 *
 * Used to answer "did an agent ever actually start behind this process?".
 * The CLIs emit JSON objects carrying an event `type`, a `result`, or —
 * for agy — a `status`/`response` pair; a shim that dies printing
 * `usage: bad args` emits none of them. The distinction decides whether a
 * dead launcher's failure is the whole story or whether something is still
 * working behind it, so getting it wrong means either a false failure or a
 * task left sitting at `running`.
 *
 * The agy clause is not optional garnish. Its envelope carries neither
 * `type` nor `result`, so without it every Antigravity run behind a Windows
 * .cmd shim would look like output no agent produced — and a completed run
 * would be recorded as a failure on the strength of the shim's exit status.
 */
export function looksLikeAgentStream(text: string): boolean {
  if (!text || !text.trim()) return false;
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const o = tryParse(trimmed);
    if (!o) continue;
    if (typeof o.type === "string" || "result" in o) return true;
    if (typeof o.status === "string" && "response" in o) return true;
  }
  return false;
}

/**
 * A CLI announcing, in prose on stderr, that it ran but deliberately did
 * nothing.
 *
 * `agy` in headless mode auto-denies any tool needing a permission it cannot
 * prompt for. It reports that denial in the worst possible way: exit 0,
 * `status: "SUCCESS"`, `response: ""`, and the only explanation on stderr —
 *
 *   jetski: no output produced — a tool required the "command" permission
 *   that headless mode cannot prompt for, so it was auto-denied. Add an
 *   allow-rule under permissions.allow in settings.json …
 *
 * Both phrases matched here come from the fixed part of that message; the
 * permission name in the middle varies. Matching on the internal codename
 * (`jetski`) instead would be brittle in a way that buys nothing.
 *
 * The match is deliberately narrow, because the two ways of being wrong here
 * are not symmetric. A false negative leaves a run reported exactly as it is
 * today. A false positive fails a run that genuinely succeeded — so this must
 * only fire on a CLI's own explicit statement that it produced no output.
 *
 * The phrases must appear in order and within one statement of each other,
 * not merely both somewhere in the stream. Two independent regexes tested
 * against the whole capture would let unrelated diagnostics — a warning
 * mentioning "no output produced" early, an unrelated "auto-denied" much
 * later — combine into a false positive that fails a run which actually
 * succeeded.
 */
const SILENT_NO_OP_STDERR = /no output produced[^\n]{0,400}?auto-denied/i;

function isSilentNoOp(stderrText: string): boolean {
  return SILENT_NO_OP_STDERR.test(stderrText);
}

export interface ReconciledOutcome {
  /** What the caller reads. */
  resultText: string;
  /** Exit code to persist — may differ from the one passed in (see below). */
  exitCode: number;
  /** Whether this counts as success. Always `exitCode === 0`. */
  ok: boolean;
}

/**
 * Settle a finished run: combine the parsed answer with whatever went to
 * stderr, and decide whether stderr contradicts an apparent success.
 *
 * Every path that settles a task — dispatch's in-wait branch, its background
 * reconcile, the orphan watcher, check_task and the reaper — used to carry
 * its own copy of this logic, and every copy read stderr ONLY when the run
 * had already failed. That left one case reporting nothing at all: a run that
 * exits 0, declares success, and produces an empty answer. Cempala recorded
 * `completed` / exit 0 / empty result — telling the caller the work succeeded
 * when nothing had happened, and discarding the one line that said why.
 *
 * Two rules, in one place so the five paths cannot drift apart again:
 *
 *  1. An empty answer earns the stderr read, just as a failure does. It is
 *     precisely the case where stderr is the only thing that can explain the
 *     outcome.
 *
 *  2. If that stderr is the agent stating it deliberately produced no output,
 *     the run is a FAILURE regardless of the zero exit status. This is not
 *     cempala inventing a verdict — it is reading the one the CLI gave in
 *     prose rather than in its JSON envelope, and it is the same principle
 *     `judgeOutcome` already applies to Claude's `is_error: true` alongside
 *     a successful exit.
 *
 * What rule 2 deliberately does NOT do is fail every empty answer. A prompt
 * whose whole effect is a file edit can legitimately return no prose, and
 * failing that would be its own misreport. Only an explicit did-nothing
 * statement flips the verdict.
 *
 * `readStderr` is a thunk so the file is touched only when needed, and so
 * this module stays free of filesystem access.
 */
/**
 * How much of a capture is ever read. Polling reads a running task's output
 * on every check_task and every sweep, and an agent that streams a large
 * transcript made each read cost the whole file. Every CLI cempala drives
 * puts its verdict at the END (Claude's single JSON result, the final JSONL
 * events of Codex and OpenCode), so the tail is the part that decides.
 */
export const OUTPUT_READ_LIMIT_BYTES = 8 * 1024 * 1024;
/** stderr is only ever an explanation; its last lines are the useful ones. */
export const STDERR_READ_LIMIT_BYTES = 64 * 1024;
/**
 * The most result text returned to a caller or stored on the row. The full
 * output stays in `output_file`; a result that size in a tool reply would
 * swamp the calling agent's context for no gain.
 */
export const RESULT_INLINE_LIMIT_CHARS = 256 * 1024;

/**
 * Read at most the last `maxBytes` of a capture file, starting at a line
 * boundary so a JSONL event is never handed over half-cut. Missing or
 * unreadable files read as "". The ONE way capture files are read — every
 * settle path, the liveness check and the reaper go through it.
 */
/**
 * Open a capture for reading only if it is a regular file: without following
 * a final link, and without waiting for a writer if it is a FIFO (a plain
 * open of a FIFO blocks the whole server until something opens its other
 * end). Throws on anything else, so callers' catch treats it as unreadable.
 * Windows has neither flag, so the type is also checked before opening: there
 * the open would follow a link (to a UNC path, say) before any check ran.
 */
export function openCapture(path: string): number {
  if (!lstatSync(path).isFile()) throw new Error(`${path} is not a regular file`);
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    if (!fstatSync(fd).isFile()) throw new Error(`${path} is not a regular file`);
  } catch (e) {
    closeSync(fd);
    throw e;
  }
  return fd;
}

export function readCaptureTail(path: string | null | undefined, maxBytes: number = OUTPUT_READ_LIMIT_BYTES): string {
  if (!path) return "";
  let fd: number | null = null;
  try {
    fd = openCapture(path);
    const size = fstatSync(fd).size;
    if (size <= maxBytes) return readFileSync(fd, "utf-8");
    const buf = Buffer.alloc(maxBytes);
    const n = readSync(fd, buf, 0, maxBytes, size - maxBytes);
    const text = buf.subarray(0, n).toString("utf-8");
    const firstBreak = text.indexOf("\n");
    return firstBreak === -1 ? text : text.slice(firstBreak + 1);
  } catch {
    return "";
  } finally {
    if (fd !== null) { try { closeSync(fd); } catch { /* ignore */ } }
  }
}

/**
 * The agent's own session id, from its captured output — what each CLI
 * prints and resumes by (measured on each): Codex `thread_id` (its first
 * event), Claude `session_id`, Antigravity `conversation_id`, OpenCode
 * `sessionID`. The first match wins; null when there is none.
 */
export function extractAgentSessionId(agent: string, text: string): string | null {
  const key = { codex: "thread_id", claude: "session_id", antigravity: "conversation_id", opencode: "sessionID" }[agent];
  if (!key) return null;
  const m = new RegExp(`"${key}"\\s*:\\s*"(${SESSION_ID_PATTERN})"`).exec(text);
  return m ? m[1]! : null;
}

/**
 * What a session id may look like. It is passed to the agent CLI as its own
 * argv element, so it must never begin with `-`: `--resume <id>` takes an
 * OPTIONAL value in Claude, and an id like `--dangerously-…` would be parsed
 * as a flag rather than as the value.
 */
const SESSION_ID_PATTERN = "[A-Za-z0-9][A-Za-z0-9_.:-]{5,199}";
const SESSION_ID_RE = new RegExp(`^${SESSION_ID_PATTERN}$`);

/** Whether `id` is safe to hand an agent CLI as a session id. */
export function isSafeSessionId(id: string): boolean {
  return SESSION_ID_RE.test(id);
}

/** The FIRST `maxBytes` of a capture — where Codex prints its session id. */
export function readCaptureHead(path: string | null | undefined, maxBytes = 256 * 1024): string {
  if (!path) return "";
  let fd: number | null = null;
  try {
    fd = openCapture(path);
    const buf = Buffer.alloc(maxBytes);
    const n = readSync(fd, buf, 0, maxBytes, 0);
    return buf.subarray(0, n).toString("utf-8");
  } catch {
    return "";
  } finally {
    if (fd !== null) { try { closeSync(fd); } catch { /* ignore */ } }
  }
}

/** Cap result text for inline use, saying so — never a silent cut. */
export function boundResultText(text: string): string {
  if (text.length <= RESULT_INLINE_LIMIT_CHARS) return text;
  const omitted = text.length - RESULT_INLINE_LIMIT_CHARS;
  return `${text.slice(0, RESULT_INLINE_LIMIT_CHARS)}\n\n… [truncated: ${omitted} more characters; the full output is in output_file]`;
}

export function reconcileOutcome(opts: {
  resultText: string;
  /** The exit code as judged so far (OS status reconciled with the output). */
  exitCode: number;
  readStderr: () => string;
}): ReconciledOutcome {
  // Bounded here, in the one rule every settle path shares, so no path can
  // store or return an unbounded result.
  const resultText = boundResultText(opts.resultText);
  const { exitCode } = opts;
  const ok = exitCode === 0;

  // A successful run that actually said something needs nothing from stderr,
  // and must not have progress chatter glued onto its answer.
  if (ok && resultText.trim()) return { resultText, exitCode, ok: true };

  const errText = boundResultText(opts.readStderr().trim());

  // Rule 2: an explicit "I produced no output" outranks the zero exit.
  if (ok && !resultText.trim() && isSilentNoOp(errText)) {
    return { resultText: errText, exitCode: SILENT_NO_OP_EXIT_CODE, ok: false };
  }

  if (!errText) return { resultText, exitCode, ok };
  if (!resultText.trim()) return { resultText: errText, exitCode, ok };
  return { resultText: `${resultText}\n\nstderr:\n${errText}`, exitCode, ok };
}

/**
 * The exit code recorded for a run that announced it did nothing. The OS
 * status was 0, so a code has to be chosen; 1 is the same value
 * `parseAgentOutput` infers for an agent-reported error, which keeps a
 * soft-denied run indistinguishable in shape from any other failed one.
 */
export const SILENT_NO_OP_EXIT_CODE = 1;

/**
 * Extract the agent's final answer (and, where the output says so, a verdict)
 * from captured stdout. Tolerant by design: unparseable output is handed back
 * verbatim rather than swallowed, because a caller staring at raw CLI output
 * is strictly better off than one staring at an empty string.
 */
export function parseAgentOutput(text: string): ParsedAgentOutput {
  if (!text || !text.trim()) return { resultText: "", inferredExitCode: null };

  // --- Claude: the whole file is one JSON object with `result`. ---
  const whole = fromResultObject(tryParse(text));
  if (whole) return whole;

  // --- Antigravity: the whole file is one JSON object with `status` +
  //     `response`. Checked after claude's `result` so an envelope that
  //     somehow carried both keeps its existing meaning. ---
  const wholeAg = fromAntigravityObject(tryParse(text));
  if (wholeAg) return wholeAg;

  // --- JSONL: parse every line we can, then interpret the stream. ---
  const objs = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0)
    .map(tryParse)
    .filter((o): o is Record<string, unknown> => o !== null);

  // A `result` field anywhere still wins — it is the canonical final answer
  // whenever a CLI emits one. Same for an agy envelope on a line of its
  // own: a CLI that prefixes its JSON with a banner line, or a shell that
  // appends one, must not cost the caller the answer.
  for (const o of objs) {
    const hit = fromResultObject(o) ?? fromAntigravityObject(o);
    if (hit) return hit;
  }

  let lastMessage: string | null = null;
  let lastOpenCodeText: string | null = null;
  let sawCompletion = false;
  let errorText: string | null = null;

  for (const o of objs) {
    const type = typeof o.type === "string" ? o.type : "";
    const item = o.item && typeof o.item === "object" ? (o.item as Record<string, unknown>) : null;

    if (
      type === "item.completed" &&
      item &&
      item.type === "agent_message" &&
      typeof item.text === "string"
    ) {
      lastMessage = item.text;
    }

    // `opencode run --format json` emits assistant text as
    // `{ type: "text", part: { type: "text", text: "..." } }`. Retain
    // text as it arrives, but only infer success after a `step_finish` whose
    // reason is `stop`: `tool-calls` is a per-step boundary, so text plus it
    // may still be a stream truncated by a restart or Windows launcher shim.
    const part = o.part && typeof o.part === "object" ? (o.part as Record<string, unknown>) : null;
    if (type === "text" && part && part.type === "text" && typeof part.text === "string") {
      lastOpenCodeText = part.text;
    }

    if (type === "step_finish" && part && part.type === "step-finish") {
      // A tool-using run emits `reason: "tool-calls"` before its next
      // step, so only the documented terminal `stop` reason is a verdict.
      // Do not turn other reasons into errors here: an error event, when
      // present, carries the real provider message and wins below.
      if (part.reason === "stop") {
        sawCompletion = true;
      }
    }

    if (type === "turn.completed" || type === "thread.completed") {
      sawCompletion = true;
      // A completion event can still carry an error: the run finished, and
      // finished badly. Reading the event's mere presence as success would
      // report exit 0 for a failed run and hide the reason in a field nobody
      // looks at.
      errorText = errorText ?? errorTextOf(o);
    }

    if (type === "turn.failed" || type === "error") {
      errorText = errorText ?? errorTextOf(o);
    } else if (!type && errorText === null) {
      // A bare `{"error": "..."}` line with no event type.
      errorText = errorTextOf(o);
    }
  }

  if (errorText) return { resultText: errorText, inferredExitCode: 1 };
  if (lastMessage !== null) {
    return { resultText: lastMessage, inferredExitCode: sawCompletion ? 0 : null };
  }
  if (lastOpenCodeText !== null) {
    return { resultText: lastOpenCodeText, inferredExitCode: sawCompletion ? 0 : null };
  }
  if (sawCompletion) return { resultText: text.trim(), inferredExitCode: 0 };

  // Nothing structured to go on — raw text, no verdict.
  return { resultText: text.trim(), inferredExitCode: null };
}
