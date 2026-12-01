#!/usr/bin/env bun
// src/index.ts
//
// MCP server entrypoint. Two modes:
//   1. `cempala --init`  — write a default config if absent (FR-20).
//   2. (default)         — start the stdio MCP server.
//
// Every tool call is wrapped by `withAudit` to record the audit row (FR-8)
// and the reaper (FR-17) is invoked before returning.

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { loadConfig, initConfigIfMissing, AGENT_IDS, type AppConfig } from "./config.ts";
import { openDatabase, type DB } from "./db/client.ts";
import { existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

import { sendMessage } from "./tools/send-message.ts";
import { checkMessages } from "./tools/check-messages.ts";
import { createTask } from "./tools/create-task.ts";
import { claimTask } from "./tools/claim-task.ts";
import { completeTask } from "./tools/complete-task.ts";
import { dispatch, worktreesDir } from "./tools/dispatch.ts";
import { checkTask } from "./tools/check-task.ts";
import { listTasks } from "./tools/list-tasks.ts";
import { cancelTask } from "./tools/cancel-task.ts";
import { continueTask } from "./tools/continue-task.ts";
import { removeTaskWorktree } from "./tools/remove-worktree.ts";
import { diffWorktree } from "./tools/diff-worktree.ts";
import { review } from "./tools/review.ts";
import { setUsageCaptureRoot } from "./tools/usage.ts";
import { approvePath } from "./tools/approve-path.ts";
import { summarizeInbox } from "./tools/inbox.ts";
import { sweepStaleTasks, pruneOutputs, pruneWorktrees } from "./reaper.ts";

/** When worktree retention last ran in this process (see the sweep below). */
let lastWorktreePrune = 0;
import { appendAudit } from "./audit.ts";

/**
 * The version cempala reports, to `--version` and to every MCP client in
 * the `initialize` handshake.
 *
 * Hard-coded rather than read from package.json: the shipped artifact is a
 * compiled binary with no package.json beside it, so a runtime read would
 * work in development and fail in the one place it matters.
 *
 * It therefore has to be kept in step with package.json BY HAND. There
 * were previously three copies of this string — here, in the Server
 * constructor below, and in package.json — and two of them were free to
 * drift without anything noticing. One constant now feeds both call sites,
 * and test/unit/mcp-server.test.ts asserts it matches package.json, so the
 * remaining pair cannot silently disagree.
 *
 * DECLARED HERE, above the argument handling, and not beside the function
 * that returns it. A `const` is in the temporal dead zone until execution
 * reaches it, and `--version` is handled a few lines below: declared lower
 * down, `cempala --version` printed "cempala undefined". The bug is
 * invisible to a test that imports this module, because an import runs the
 * file to completion before asserting anything.
 */
export const CEMPALA_VERSION = "0.9.0";

const ARGS = process.argv.slice(2);

if (ARGS.includes("--init")) {
  const path = await import("./platform/paths.ts").then((m) => m.DEFAULT_CONFIG_PATH);
  const wrote = initConfigIfMissing(path);
  if (wrote) {
    process.stdout.write(`wrote default config to ${path}\n`);
  } else {
    process.stdout.write(`config already exists at ${path}; not overwriting\n`);
  }
  process.exit(0);
}

// `--register-antigravity [path-to-binary]` — used by the installers.
//
// Claude and Codex are registered by shelling out to their own `mcp add`;
// Antigravity has no such subcommand, so the JSON merge lives here instead
// of being written twice, in bash and in PowerShell, against a jq that may
// not be installed. See src/register-antigravity.ts.
if (ARGS.includes("--register-antigravity")) {
  const { registerWithAntigravity, describeOutcome } = await import("./register-antigravity.ts");
  const flagIdx = ARGS.indexOf("--register-antigravity");
  const next = ARGS[flagIdx + 1];
  // Default to this executable's own path. process.execPath is the
  // compiled binary itself, which is exactly what a client needs to
  // launch — and registering an absolute path rather than the bare name
  // `cempala` is what makes the registration work in an editor whose
  // PATH predates the install (the same reasoning as install.sh).
  const binaryPath = next && !next.startsWith("-") ? next : process.execPath;
  const outcome = registerWithAntigravity({ binaryPath });
  process.stdout.write(`${describeOutcome(outcome).join("\n")}\n`);
  // Exit 0 even for `manual`: a config we declined to rewrite is a
  // situation the user must resolve, not a failed install, and failing
  // here would abort an installer that has otherwise fully succeeded.
  process.exit(0);
}

// `--unregister-antigravity` — the inverse of the flag above, used by the
// uninstaller. Removes only cempala's own entry, leaving every other
// server and top-level key alone, and never deletes the file.
if (ARGS.includes("--unregister-antigravity")) {
  const { unregisterFromAntigravity, describeUnregisterOutcome } = await import("./register-antigravity.ts");
  const outcome = unregisterFromAntigravity();
  process.stdout.write(`${describeUnregisterOutcome(outcome).join("\n")}\n`);
  // NON-ZERO on `manual`, unlike registration.
  //
  // The two are not symmetric. A registration we declined to write leaves
  // the user no worse off, so exiting 0 there is honest. A REMOVAL we
  // declined leaves a live registration pointing at a binary the
  // uninstaller is about to delete — and the uninstaller decides whether
  // to delete it by reading this exit status. Reporting success here made
  // the message on stdout the only trace of a failure that then got acted
  // on as though it had not happened.
  process.exit(outcome.kind === "manual" ? 1 : 0);
}

// `--unregister-opencode` — used by the uninstaller.
//
// There is no matching `--register-opencode`: OpenCode ships a working,
// idempotent `opencode mcp add`, so the installers use it the same way they
// use `claude mcp add`. It ships no `mcp remove`, which is why only this
// half lives here. See src/register-opencode.ts.
if (ARGS.includes("--unregister-opencode")) {
  const { unregisterFromOpenCode, describeUnregisterOutcome } = await import("./register-opencode.ts");
  // One outcome per config file: OpenCode reads three possible filenames
  // and an entry can genuinely be in any of them.
  const outcomes = unregisterFromOpenCode();
  for (const outcome of outcomes) {
    process.stdout.write(`${describeUnregisterOutcome(outcome).join("\n")}\n`);
  }
  // Non-zero if ANY file could not be cleaned, for the reason spelled out
  // on --unregister-antigravity above: the uninstaller reads this status to
  // decide whether it is safe to delete the binary.
  process.exit(outcomes.some((o) => o.kind === "manual") ? 1 : 0);
}

// `--prune-opencode-legacy` — used by the installers after registering with
// OpenCode 2.x: drops the 1.x-layout entry an older install left beside the
// new one. Never fails the install: a file it cannot edit is reported and
// left alone, and OpenCode 2.x reads that layout too.
if (ARGS.includes("--prune-opencode-legacy")) {
  const { pruneLegacyOpenCodeEntry } = await import("./register-opencode.ts");
  for (const o of pruneLegacyOpenCodeEntry()) {
    if (o.kind === "removed") process.stdout.write(`  ✓ removed the old OpenCode 1.x-layout cempala entry from ${o.path}\n`);
    else if (o.kind === "manual") process.stdout.write(`  ! left an old OpenCode 1.x-layout cempala entry in ${o.path}: ${o.reason}\n`);
  }
  process.exit(0);
}

// `--remove-path-block <rc-file>...` — used by the uninstaller.
//
// The removal rule lives in the binary rather than in uninstall.sh because
// install.sh must stay self-contained for `curl | bash` and so cannot share
// a library with it; see src/uninstall-path-block.ts for the full reasoning.
if (ARGS.includes("--remove-path-block")) {
  const { removePathBlockFromFile } = await import("./uninstall-path-block.ts");
  const { existsSync: exists } = await import("node:fs");
  const files = ARGS.slice(ARGS.indexOf("--remove-path-block") + 1).filter((a) => !a.startsWith("-"));
  if (files.length === 0) {
    process.stdout.write("  ! --remove-path-block needs at least one file path\n");
    process.exit(2);
  }
  // EXIT NON-ZERO IF ANYTHING FAILED.
  //
  // Printing a warning and exiting 0 made the failure invisible to the
  // only caller that can act on it: uninstall.sh tests this command's
  // exit status, so a read-only .zshrc produced a warning on stdout, a
  // successful-looking exit, and then a deleted binary — leaving the user
  // with a PATH block and nothing left able to remove it.
  let failed = false;
  for (const f of files) {
    if (!exists(f)) continue;
    const r = removePathBlockFromFile(f);
    if (r.kind === "removed") {
      process.stdout.write(`  ✓ removed the PATH export from ${f}\n`);
    } else if (r.kind === "failed") {
      failed = true;
      process.stdout.write(`  ! ${f}: ${r.error}\n`);
    }
  }
  process.exit(failed ? 1 : 0);
}

if (ARGS.includes("--version") || ARGS.includes("-v")) {
  process.stdout.write(`cempala ${pkgVersion()}\n`);
  process.exit(0);
}

if (ARGS.includes("--help") || ARGS.includes("-h")) {
  process.stdout.write(usage());
  process.exit(0);
}

// `--doctor [--probe]` — diagnose, never repair. Exits 1 when any check
// fails, so a script (or the installer) can act on it.
if (ARGS.includes("--doctor")) {
  const { runDoctor, formatChecks } = await import("./doctor.ts");
  const checks = await runDoctor({ probe: ARGS.includes("--probe"), self: process.execPath, version: CEMPALA_VERSION });
  process.stdout.write(`cempala doctor\n\n${formatChecks(checks)}`);
  process.exit(checks.some((c) => c.level === "fail") ? 1 : 0);
}

function pkgVersion(): string {
  return CEMPALA_VERSION;
}

function usage(): string {
  return [
    "cempala — local MCP server for cross-agent task handoff",
    "",
    "Usage:",
    "  cempala           start the stdio MCP server (default)",
    "  cempala --init    write a default config if absent",
    "  cempala --version print version and exit",
    "  cempala --help    print this message",
    "",
    "  cempala --doctor [--probe]",
    "                    check the config, database, output directory, each",
    "                    agent CLI, and which binary every client's registration",
    "                    points at. --probe also sends one tiny real request per",
    "                    agent to catch expired sign-ins (uses provider quota).",
    "                    Leaves config, registrations and database contents and",
    "                    schema untouched (SQLite may create the database's",
    "                    -wal/-shm sidecars if absent); exits 1 if a check fails.",
    "",
    "  cempala --register-antigravity [binary-path]",
    "                    add cempala to Antigravity's global MCP config",
    "                    (~/.gemini/config/mcp_config.json), preserving any",
    "                    servers already there. Defaults to registering this",
    "                    executable. Used by the installer; safe to re-run.",
    "",
    "  cempala --unregister-antigravity",
    "                    remove only cempala's entry from that file, leaving",
    "                    every other server and setting untouched.",
    "",
    "  cempala --unregister-opencode",
    "                    remove only cempala's entry from OpenCode's global",
    "                    config (~/.config/opencode/opencode.json[c]), keeping",
    "                    the file's comments and every other server. Registering",
    "                    has no flag here — the installer runs `opencode mcp add`.",
    "",
    "  cempala --prune-opencode-legacy",
    "                    drop an old OpenCode 1.x-layout cempala entry that sits",
    "                    beside a 2.x one (run by the installer after upgrading).",
    "",
    "  cempala --remove-path-block <rc-file>...",
    "                    strip the PATH export the installer added to a shell",
    "                    startup file. Only removes a block still carrying the",
    "                    installer's marker comment.",
    "",
    "To uninstall completely, use scripts/uninstall.sh (or uninstall.ps1),",
    "which also unregisters cempala from Claude Code and Codex.",
    "",
  ].join("\n");
}

// ----- MCP server mode -----

const cfg: AppConfig = loadConfig();
if (!existsSync(dirname(cfg.server.db_path))) mkdirSync(dirname(cfg.server.db_path), { recursive: true });
if (!existsSync(cfg.server.output_dir)) mkdirSync(cfg.server.output_dir, { recursive: true });
const db: DB = openDatabase(cfg.server.db_path);
// Usage is read only from captures inside the output directory (tools/usage.ts).
setUsageCaptureRoot(cfg.server.output_dir);

const server = new Server(
  {
    name: "cempala",
    version: CEMPALA_VERSION,
  },
  {
    capabilities: {
      tools: {},
    },
  },
);

/**
 * Shared description for the optional caller-identity field on the tools
 * that would otherwise have none.
 *
 * `check_task` and `complete_task` are about a task, not about who is
 * asking — so neither carried a caller id, and neither could be told what
 * else was waiting for that caller. Since polling `check_task` is exactly
 * what an agent does while it waits on other work, those were the worst
 * two tools to stay silent on. The field is optional and unused by the
 * tool itself; it only lets the server address the `inbox` back.
 */
const CALLER_ID_DESCRIPTION =
  "Optional: who is calling. Not used by this tool — it only lets the reply carry your `inbox` (tasks assigned to you and unread messages).";

/** Shared by the two tools that start work, so the contract reads the same on both. */
const REQUEST_KEY_DESCRIPTION =
  "Optional idempotency key, unique per created_by (a UUID is ideal). Retrying with the same key returns the original task as status 'duplicate' and starts nothing — safe to retry after a client-side timeout.";

/** Shared by the two tools that start work. */
const READ_ONLY_DESCRIPTION =
  "Run the agent without the ability to write. Enforced, never assumed: codex uses its read-only OS sandbox (read_only_enforcement: sandboxed); claude gets only the Read tool and antigravity runs in plan mode (tools_only). Refused before launch (read_only_unsupported) where it cannot be enforced: opencode, and codex with allow_network.";

const TOOL_DEFS = [
  tool("send_message", "Write a row to the messages table. No side effects beyond storage.", {
    type: "object",
    properties: {
      from_agent: { type: "string" },
      to_agent: { type: "string" },
      content: { type: "string" },
      // Accept null for fields that handlers treat as "not set"; the
      // MCP wire format does not enforce type strictness, but some
      // clients reject properties whose schema does not list "null"
      // as an allowed type. Mirroring the handler's accept-null
      // behavior in the schema is the documented interop fix.
      thread_id: { type: ["string", "null"] },
    },
    required: ["from_agent", "to_agent", "content"],
  }),
  tool("check_messages", "Return unread messages addressed to the agent and mark them read.", {
    type: "object",
    properties: {
      agent_id: { type: "string" },
      since: { type: ["number", "null"], description: "Unix ms; when set, return all messages >= this timestamp" },
      thread_id: { type: ["string", "null"] },
    },
    required: ["agent_id"],
  }),
  tool("create_task", "Hand a task to another agent: records it, then runs the assignee in the background and returns immediately. Collect the outcome with check_task. The result's `delivery` says whether the assignee was actually started (`dispatched`) or the task was only recorded (`queued`, with a reason).", {
    type: "object",
    properties: {
      description: { type: "string" },
      created_by: { type: "string" },
      assigned_to: { type: ["string", "null"], description: "Agent to hand the work to. One of claude, codex, antigravity, opencode is run in the background; any other id is recorded and surfaced to that agent through the `inbox` on its own tool results." },
      cwd: { type: "string" },
      deliver: { type: ["boolean", "null"], description: "Default true. Set false to record the task without running anyone, leaving it for a manual claim_task." },
      request_key: { type: ["string", "null"], description: REQUEST_KEY_DESCRIPTION },
      read_only: { type: ["boolean", "null"], description: READ_ONLY_DESCRIPTION },
      isolation: { type: ["string", "null"], enum: ["worktree", null], description: "\"worktree\": the task is worked in a new git worktree on its own branch (cempala/<task>), made now from the repository HEAD, so the delivered agent - or whoever claims it - never touches your working tree. Needs a cwd inside a git repository. The result worktree gives the path and branch; remove_worktree cleans up." },
    },
    required: ["description", "created_by", "cwd"],
  }),
  tool("claim_task", "Claim a pending task; fails for non-pending states. A task assigned to an agent can only be claimed by that agent (not_assignee); an unassigned one by anyone, who then becomes its assignee. Returns the full task description — the inbox only shows a clipped preview.", {
    type: "object",
    properties: {
      task_id: { type: "string" },
      agent_id: { type: "string" },
    },
    required: ["task_id", "agent_id"],
  }),
  tool("complete_task", "Mark a claimed/running task as completed or failed. Pass agent_id to identify yourself: when given, it must be the task's assignee (not_assignee otherwise).", {
    type: "object",
    properties: {
      task_id: { type: "string" },
      result: { type: "string", description: "Required per FR-5. Use a non-empty string; 'no output' or similar is fine when the agent returned nothing." },
      status: { type: "string", enum: ["completed", "failed"] },
      agent_id: { type: ["string", "null"], description: CALLER_ID_DESCRIPTION },
    },
    required: ["task_id", "result", "status"],
  }),
  tool("dispatch", "Synchronously run a prompt in the target agent; returns the result or a 'running' status if it times out.", {
    type: "object",
    properties: {
      // Read from AGENT_IDS so the advertised enum and the validator in
      // dispatch.ts cannot disagree about what is dispatchable.
      target_agent: { type: "string", enum: [...AGENT_IDS] },
      prompt: { type: "string" },
      cwd: { type: "string" },
      wait_seconds: { type: ["number", "null"], description: "Max wait time; capped at 600 (config.dispatch.max_wait_seconds)" },
      allowed_tools: { type: ["array", "null"], items: { type: "string" }, description: "Narrows Claude's built-in tools by intersection. No-op for codex, antigravity, and opencode, which have no argv-level tool allowlist." },
      allow_network: { type: ["boolean", "null"], description: "Whether the spawned agent may reach the network. The result's network_enforcement says what was actually applied: OpenCode false is tools_only (web tools denied; Bash remains available); antigravity false is not_enforceable because agy has no argv-level network switch." },
      created_by: { type: ["string", "null"] },
      request_key: { type: ["string", "null"], description: REQUEST_KEY_DESCRIPTION },
      read_only: { type: ["boolean", "null"], description: READ_ONLY_DESCRIPTION },
      isolation: { type: ["string", "null"], enum: ["worktree", null], description: "\"worktree\": run the agent in a new git worktree on a new branch (cempala/<task>) made from the repository's HEAD, so its edits never touch your working tree. Needs a cwd inside a git repository; uncommitted changes are not carried over. The result's worktree gives the path and branch to review; remove_worktree cleans up." },
    },
    required: ["target_agent", "prompt", "cwd"],
  }),
  tool("check_task", "Read a task's current status and its full description; reconciles 'running' tasks whose process has exited. Every reply carries elapsed_ms and last_output_at (best-effort modification time of the agent's captured output; it can lag on Windows while the agent holds the file open), so a long run that is working can usually be told from one that has gone quiet; pass tail_lines to also see the last lines it wrote. A finished run carries usage: tokens, and cost and turns where the agent reports them (null = not reported; for a continuation, its own share of the session, or cumulative: true when the earlier share could not be subtracted); a completed review carries its parsed review.", {
    type: "object",
    properties: {
      task_id: { type: "string" },
      tail_lines: { type: ["number", "null"], description: "Opt-in: return the last N lines (max 50, at most 4000 characters per stream) of the agent's stdout and stderr as output_tail. Raw agent output, often its JSON event stream." },
      agent_id: { type: ["string", "null"], description: CALLER_ID_DESCRIPTION },
    },
    required: ["task_id"],
  }),
  tool("list_tasks", "Find tasks without knowing their ids — e.g. to recover the task_id of a dispatch whose reply was lost to a client timeout. Filters combine; newest first; page with next_cursor. Descriptions are previews: check_task returns the full text and reconciles a running task.", {
    type: "object",
    properties: {
      status: {
        type: ["string", "array", "null"],
        items: { type: "string" },
        description: "One status or several: pending, needs_approval, claimed, running, completed, failed, rejected.",
      },
      assigned_to: { type: ["string", "null"] },
      created_by: { type: ["string", "null"] },
      since: { type: ["number", "null"], description: "Unix ms; only tasks created at or after this." },
      limit: { type: ["number", "null"], description: "Default 20, max 100." },
      cursor: { type: ["string", "null"], description: "next_cursor from the previous page." },
      agent_id: { type: ["string", "null"], description: CALLER_ID_DESCRIPTION },
    },
  }),
  tool("cancel_task", "Stop a task and its process tree. Reports two separate facts: cancelled (the task is closed as cancelled; stored as status failed) and terminated (its process tree is known to be gone). A clean cancel is both. When the process cannot be verified or reached, returns status running with cancel_requested: true and the reason; the task is recorded as cancelled when it next settles, but terminated stays false. A task that already finished keeps its result; a leftover process of it is still stopped if it can be verified.", {
    type: "object",
    properties: {
      task_id: { type: "string" },
      agent_id: { type: ["string", "null"], description: "Who is cancelling; recorded in the result." },
    },
    required: ["task_id"],
  }),
  tool("continue_task", "Send a follow-up turn to the SAME agent session a finished task ran in, so the agent keeps its context. Runs in the original task's agent and cwd (its worktree, for an isolated task) and is judged like any dispatch (denylist, trust boundary, one-hop, sandbox). It can never be looser than the original: allow_network, read_only and allowed_tools default to the original's and may only narrow. Refused (session_busy) while another run of the same session is pending or running. Returns a dispatch result plus parent_task_id.", {
    type: "object",
    properties: {
      task_id: { type: "string", description: "The finished task to continue." },
      prompt: { type: "string" },
      created_by: { type: ["string", "null"] },
      wait_seconds: { type: ["number", "null"], description: "Max wait time; capped at 600 (config.dispatch.max_wait_seconds)" },
      request_key: { type: ["string", "null"], description: REQUEST_KEY_DESCRIPTION },
      allow_network: { type: ["boolean", "null"], description: "Default: the original task's. Cannot be turned on if the original ran without network." },
      read_only: { type: ["boolean", "null"], description: "Default: the original task's. Cannot be turned off if the original was read-only." },
      allowed_tools: { type: ["array", "null"], items: { type: "string" }, description: "Default: the original task's. Narrows Claude's built-in tools by intersection; cannot add a tool the original did not have." },
    },
    required: ["task_id", "prompt"],
  }),
  tool("diff_worktree", "Show what a worktree-isolated task changed: the net change from the commit its worktree started from to what is there now - its commits, its uncommitted edits and new files it has not added - with each file's status, line counts and whether it is still uncommitted, plus the commits made. Read-only and meant to be safe while the task runs: it reads through a private copy of the index (no lock on the agent's), so the answer is close to, but not exactly, one moment. Untracked files are read only for a patch, never through a link (hard links included). Edits hidden by assume-unchanged or skip-worktree flags are shown. On Windows a directory junction or link in the worktree is refused (link_in_worktree), since git there reads through it. Once the worktree is removed, shows what was committed on its branch (source: \"branch\"). Never runs repository-configured diff programs, filters or fetches.", {
    type: "object",
    properties: {
      task_id: { type: "string" },
      include_patch: { type: ["boolean", "null"], description: "Also return a unified patch (untracked files included, each against an empty file)." },
      max_patch_chars: { type: ["number", "null"], description: "Cap on the patch, in characters. Default 20000, at most 200000; patch_truncated says when it was cut." },
    },
    required: ["task_id"],
  }),
  tool("review", "Pilot. Have another agent review a change, read-only and without network, and get its findings back in a fixed shape: review.findings (severity P0/P1/P2, file, line, title, detail), review.summary and review.verdict (approved / not_approved). Review either a finished worktree-isolated task's change (task_id; refused while another run, such as a continuation, still works in that worktree) or a directory's working tree against a commit (cwd, base; default base HEAD = its uncommitted changes). No change is collected from a place the trust boundary would refuse now: the directory, its repository root, its git directories and the object stores it borrows from must all be inside it. The change goes into the reviewer's prompt as data, and the reviewer runs in that directory to read the surrounding code. Without network means what allow_network: false gives that agent (network_enforcement says how; MCP servers in the agent's own configuration are outside it); a reviewer it cannot be applied to at all is refused before launch (network_unenforceable). previous_review_id re-reviews the change as it is now, in the same place, in the reviewer's own session. At the wait timeout it returns running: collect with check_task, which parses the verdict of a completed review. review is null with review_error when the reply does not end with a valid JSON block; the raw text is in result.", {
    type: "object",
    properties: {
      target_agent: { type: "string", enum: [...AGENT_IDS], description: "The reviewer. It runs read-only and without network (refused when that cannot be enforced); the result's read_only_enforcement and network_enforcement say how." },
      task_id: { type: ["string", "null"], description: "A finished worktree-isolated task whose change to review. Give this or cwd." },
      cwd: { type: ["string", "null"], description: "A directory whose working tree to review (only what is under it). Give this or task_id." },
      base: { type: ["string", "null"], description: "With cwd: the commit to review against, e.g. \"main\". Default \"HEAD\": the uncommitted changes." },
      focus: { type: ["string", "null"], description: "What the reviewer should pay particular attention to." },
      previous_review_id: { type: ["string", "null"], description: "An earlier review to continue in the same reviewer session, after fixes." },
      created_by: { type: ["string", "null"] },
      wait_seconds: { type: ["number", "null"], description: "Max wait time; capped at 600 (config.dispatch.max_wait_seconds)" },
      request_key: { type: ["string", "null"], description: "Optional idempotency key, unique per created_by. A retry with the same key returns the original review (status duplicate) only while the change collected for the reviewer is the same: the change is collected again first, so a retry after it changed is request_key_conflict, and one after it was reverted is nothing_to_review. The comparison covers the change as collected, which is bounded: an edit only beyond the patch cap is not seen." },
    },
    required: ["target_agent"],
  }),
  tool("remove_worktree", "Remove the git worktree a worktree-isolated task ran in. Refuses while the task is active, and refuses a worktree with uncommitted changes unless force. The task's branch is kept unless delete_branch, and even then only deleted if merged, unless force.", {
    type: "object",
    properties: {
      task_id: { type: "string" },
      delete_branch: { type: ["boolean", "null"], description: "Also delete the task's branch (git's safe delete: only if merged, unless force)." },
      force: { type: ["boolean", "null"], description: "Discard uncommitted changes in the worktree, and allow deleting an unmerged branch." },
    },
    required: ["task_id"],
  }),
  tool("approve_path", "Persist a path outside the home directory into the approved_paths table. Denylisted paths cannot be approved.", {
    type: "object",
    properties: {
      agent_id: { type: "string" },
      path: { type: "string" },
    },
    required: ["agent_id", "path"],
  }),
];

server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOL_DEFS }));

/**
 * How often a long-running tool call sends a `notifications/progress`
 * heartbeat to the client (when the client asked for progress).
 *
 * WHY THIS EXISTS — the "dispatch looks non-responsive" failure. MCP
 * clients time out tool calls on their own clock, and those clocks are
 * far shorter than a dispatch is allowed to run: the MCP SDK's client
 * default is 60s, and OpenCode passes that default through unless the
 * user sets a per-server `timeout` in opencode.json(c). A dispatch with
 * `wait_seconds: 600` then plays out as: cempala runs the target agent
 * to completion, writes the task row, returns the result — and the
 * caller gave up at 60s and never sees any of it. Both sides behave
 * exactly as documented, and the handoff still dies.
 *
 * The protocol's own answer is progress. A client that wants to keep a
 * slow request alive sends a `progressToken` in `_meta` and resets its
 * timeout every time a progress notification for that token arrives
 * (`resetTimeoutOnProgress` in the SDK; OpenCode enables it for every
 * MCP tool call). So: when — and only when — the request carries a
 * token, we heartbeat against it until the tool returns. A client that
 * sent no token gets no notifications and keeps whatever timeout policy
 * it had; we cannot rescue it, and inventing tokens it never asked for
 * would be protocol noise, not help.
 *
 * 10s sits comfortably under the shortest default we have to beat (60s)
 * while staying invisible next to the work a dispatch does. The env
 * override exists for the test suite, which should not need a 10-second
 * sleep to observe one heartbeat.
 */
const PROGRESS_HEARTBEAT_MS = (() => {
  const raw = process.env.CEMPALA_PROGRESS_HEARTBEAT_MS;
  if (raw) {
    const n = Number(raw);
    // Bounded above by the largest delay a 32-bit timer honors: past
    // 2^31-1 ms, Node and Bun clamp the interval to 1ms — which would
    // turn an out-of-range override into a notification firehose, the
    // exact opposite of what a huge value asks for. Integers only, so a
    // fractional override is rejected rather than silently floored.
    if (Number.isInteger(n) && n >= 10 && n <= 2_147_483_647) return n;
  }
  return 10_000;
})();

interface ProgressExtra {
  _meta?: { progressToken?: string | number };
  signal: AbortSignal;
  sendNotification: (n: {
    method: "notifications/progress";
    params: { progressToken: string | number; progress: number };
  }) => Promise<void>;
}

/**
 * Start the per-call heartbeat. Returns a `stop` handle the caller MUST
 * invoke when the tool settles; until then, a notification goes out every
 * PROGRESS_HEARTBEAT_MS. Fast tools stop the timer before it ever fires,
 * so in practice only dispatch's bounded wait produces traffic.
 */
function startProgressHeartbeat(extra: ProgressExtra): { stop: () => void } {
  const token = extra._meta?.progressToken;
  if (token === undefined) return { stop: () => {} };
  let progress = 0;
  const timer = setInterval(() => {
    // The client cancelled or timed out anyway — nobody is listening for
    // this token any more, so go quiet rather than write to a dead request.
    if (extra.signal.aborted) {
      clearInterval(timer);
      return;
    }
    progress += 1;
    extra.sendNotification({
      method: "notifications/progress",
      params: { progressToken: token, progress },
    }).catch(() => clearInterval(timer)); // transport gone — stop trying
  }, PROGRESS_HEARTBEAT_MS);
  // Never let a heartbeat keep the server process alive on its own; the
  // guard mirrors dispatch.ts (Bun/Node expose unref(), other runtimes
  // degrade to a live timer rather than a crash).
  (timer as { unref?: () => void }).unref?.();
  return { stop: () => clearInterval(timer) };
}

server.setRequestHandler(CallToolRequestSchema, async (req, extra) => {
  const { name, arguments: args } = req.params;
  const t0 = Date.now();
  // Keep the client's own request timeout at bay for as long as the tool
  // is legitimately still working — see PROGRESS_HEARTBEAT_MS above.
  const heartbeat = startProgressHeartbeat(extra);
  let result: unknown;
  let summary = "ok";
  let ok = true;
  try {
    result = await dispatchCall(name, args ?? {}, db, cfg);
    if (result && typeof result === "object" && "ok" in result && (result as { ok: boolean }).ok === false) {
      ok = false;
      summary = `error: ${(result as { error?: string }).error ?? "unknown"}`;
    } else if (result && typeof result === "object" && "data" in result) {
      const data = (result as { data: unknown }).data;
      if (data && typeof data === "object" && "status" in data) {
        summary = `status=${(data as { status: unknown }).status}`;
      }
    }
  } catch (err) {
    ok = false;
    summary = `exception: ${err instanceof Error ? err.message : String(err)}`;
    result = { ok: false, error: summary, code: "exception" };
  }
  // The tool has settled either way; from here on the response races the
  // heartbeat only as noise, so stop it before the bookkeeping below.
  heartbeat.stop();

  // Tell the caller what is waiting for it (see tools/inbox.ts). This is
  // the mailbox's announcement half: nothing in MCP lets a server reach an
  // agent that is not currently asking it something, so the reply to a
  // call the agent already made is the one moment we are certain to have
  // its attention. Attached to every tool, not just the mailbox ones —
  // an agent that only ever dispatches should still find out that someone
  // left work for it.
  //
  // Never allowed to break the call it rides on: a summary is a courtesy,
  // and a failed courtesy must not turn a successful tool into an error.
  let inbox: unknown;
  try {
    const caller = extractAgent(args);
    if (caller) inbox = summarizeInbox(db, caller) ?? undefined;
  } catch { /* a missing summary is invisible; a thrown one is not */ }

  // Run the reaper (FR-17) on every tool call.
  try { sweepStaleTasks(db); } catch { /* never fail a tool on reaper errors */ }
  try {
    pruneOutputs(db, { outputDir: cfg.server.output_dir, retentionDays: cfg.server.output_retention_days });
  } catch { /* retention is housekeeping; it never fails a tool call */ }
  // Worktree retention runs git, so at most once every ten minutes rather
  // than on every call.
  if (cfg.server.worktree_retention_days && Date.now() - lastWorktreePrune > 10 * 60 * 1000) {
    lastWorktreePrune = Date.now();
    // Not awaited: housekeeping never delays the call it rides on.
    pruneWorktrees(db, { worktreesDir: worktreesDir(cfg), retentionDays: cfg.server.worktree_retention_days })
      .catch(() => { /* housekeeping, as above */ });
  }
  appendAudit(db, {
    tool: name,
    args: args ?? {},
    agent_id: extractAgent(args),
    result_summary: summary,
    duration_ms: Date.now() - t0,
    timestamp: t0,
  });
  // The MCP `tools/call` response distinguishes success from failure with
  // the top-level `isError` flag. Clients are not required to inspect the
  // `content[*].text` JSON to discover that `ok: false` — the spec
  // lets a client surface the error message from `isError=true` directly
  // and skip parsing the body. Without this flag, denylist hits and
  // invalid-state errors are indistinguishable from successful results
  // to a strict client. We keep the structured JSON body intact so
  // non-strict clients (and our own tests) can still consume it.
  // `inbox` sits BESIDE the tool's own payload rather than inside `data`,
  // so `ok`, `data`, `error` and `code` keep their exact meanings and a
  // client reading those reads what it always did. It IS a new top-level
  // key, though: an envelope change, not a no-op, and a strict decoder
  // that rejects unknown fields would notice. Omitted entirely when there
  // is nothing waiting, so its presence is the signal — and, incidentally,
  // so most calls are unchanged byte for byte.
  //
  // Identity here is whatever the caller said it was, which is the same
  // trust `check_messages` already extends (any agent may read any other's
  // messages by naming it). That is the local, cooperative model cempala
  // is built on; it is NOT privacy, and this field should not be described
  // as though it were.
  const body =
    inbox && result && typeof result === "object" ? { ...(result as object), inbox } : result;

  return {
    isError: !ok,
    content: [
      {
        type: "text",
        text: JSON.stringify(body, null, 2),
      },
    ],
  };
});

async function dispatchCall(name: string, args: Record<string, unknown>, db: DB, cfg: AppConfig): Promise<unknown> {
  switch (name) {
    case "send_message":
      return sendMessage(db, args as unknown as Parameters<typeof sendMessage>[1]);
    case "check_messages":
      return checkMessages(db, args as unknown as Parameters<typeof checkMessages>[1]);
    case "create_task":
      return createTask(db, cfg, args as unknown as Parameters<typeof createTask>[2]);
    case "claim_task":
      return claimTask(db, args as unknown as Parameters<typeof claimTask>[1]);
    case "complete_task":
      return completeTask(db, args as unknown as Parameters<typeof completeTask>[1]);
    case "dispatch":
      return dispatch(db, cfg, args as unknown as Parameters<typeof dispatch>[2]);
    case "check_task":
      return checkTask(db, args as unknown as Parameters<typeof checkTask>[1]);
    case "list_tasks":
      return listTasks(db, args as unknown as Parameters<typeof listTasks>[1]);
    case "cancel_task":
      return cancelTask(db, args as unknown as Parameters<typeof cancelTask>[1]);
    case "continue_task":
      return continueTask(db, cfg, args as unknown as Parameters<typeof continueTask>[2]);
    case "diff_worktree":
      return diffWorktree(db, args as unknown as Parameters<typeof diffWorktree>[1]);
    case "review":
      return review(db, cfg, args as unknown as Parameters<typeof review>[2]);
    case "remove_worktree":
      return removeTaskWorktree(db, args as unknown as Parameters<typeof removeTaskWorktree>[1]);
    case "approve_path":
      return approvePath(db, cfg, args as unknown as Parameters<typeof approvePath>[2]);
    default:
      return { ok: false, error: `unknown tool: ${name}`, code: "unknown_tool" };
  }
}

function extractAgent(args: unknown): string | null {
  if (args && typeof args === "object") {
    const a = args as Record<string, unknown>;
    for (const k of ["agent_id", "from_agent", "created_by"]) {
      if (typeof a[k] === "string") return a[k] as string;
    }
  }
  return null;
}

function tool(name: string, description: string, inputSchema: Record<string, unknown>) {
  return { name, description, inputSchema };
}

const transport = new StdioServerTransport();
await server.connect(transport);
