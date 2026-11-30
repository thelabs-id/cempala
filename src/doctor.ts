// src/doctor.ts
//
// `cempala --doctor`: one command for the failures the README spends the most
// words on — an agent CLI that isn't on PATH, a registration pointing at a
// binary that has moved or was never there, a config that will not load, a
// database or output directory that cannot be written, and (with --probe) an
// expired sign-in or broken provider config that makes every handoff fail.
//
// It changes nothing cempala owns. The database is opened READ-ONLY (never
// created, never migrated — a diagnostic that upgraded the schema it reports
// on would hide the very thing it checks). SQLite itself may still create the
// database's -wal/-shm sidecar files if they are absent: a read-only WAL
// reader needs them (https://sqlite.org/wal.html#read_only_databases), and
// they are SQLite's bookkeeping, not data; the writability check uses a file
// it creates exclusively and removes; every external command runs in a
// private temp directory it creates and removes. No registration or config is
// touched: diagnosing is not repairing, and each fix is printed for the user.

import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { loadConfig, AGENT_IDS, type AppConfig } from "./config.ts";
import { openDatabaseReadOnly } from "./db/client.ts";
import { COLUMN_MIGRATIONS } from "./db/schema.ts";
import {
  ANTIGRAVITY_MCP_CONFIG_PATH, DEFAULT_CONFIG_PATH, INSTALLED_BINARY_PATH, openCodeConfigCandidates,
} from "./platform/paths.ts";
import { isCommandScript, resolveExecutable, spawnDetached, terminateTree, TASK_ID_ENV } from "./platform/spawn.ts";
import { openCodePolicyForVersion } from "./tools/agent-args.ts";
import { canonicalize } from "./security/paths.ts";
import { readServerCommand } from "./register-opencode.ts";

export type Level = "ok" | "warn" | "fail" | "info";
export interface Check { level: Level; area: string; message: string; fix?: string }

const SERVER_KEY = "cempala";

interface RunResult {
  code: number | null;
  out: string;
  err: string;
  /** Set when something the command started could not be confirmed stopped. */
  leftover?: string;
}

/** What to run, built once the private working directory exists. */
interface Launch { argv: string[]; stdin?: string; env?: Record<string, string> }

/**
 * Run a command to completion or `timeoutMs`, whichever comes first — with
 * the same launcher a real dispatch uses (spawnDetached: cwd, env, stdin,
 * output captured to files). Files rather than pipes, so a descendant that
 * inherits a pipe cannot keep the doctor waiting. The command is built
 * against its own private working directory, so an agent that anchors to an
 * explicit path (agy's --add-dir) gets exactly that directory; argv[0] is
 * pinned to the executable discovered beforehand, so what was checked is
 * what runs. Afterwards anything the command left running is stopped, and
 * reported when that cannot be confirmed.
 */
async function runBounded(build: (cwd: string) => Launch, timeoutMs: number): Promise<RunResult> {
  // A directory created for THIS run alone, and the only thing removed after.
  const dir = mkdtempSync(join(tmpdir(), "cempala-doctor-"));
  try {
    const launch = build(dir);
    const pinned = resolveExecutable(launch.argv[0]);
    const argv = pinned ? [pinned, ...launch.argv.slice(1)] : launch.argv;
    const outputFile = join(dir, "out.log");
    // A marker of this run's own, so anything it leaves behind can be shown
    // to be ours before it is stopped (see terminateTree).
    const runId = `doctor-${randomUUID()}`;
    let handle;
    try {
      handle = spawnDetached({ argv, cwd: dir, outputFile, stdin: launch.stdin, env: { ...launch.env, [TASK_ID_ENV]: runId } });
    } catch (e) {
      return { code: null, out: "", err: e instanceof Error ? e.message : String(e) };
    }
    const code = await Promise.race([handle.exited, Bun.sleep(timeoutMs).then(() => null)]);
    // On timeout, or when the command exited leaving its group behind
    // (POSIX), stop the tree. A command that exited cleanly on Windows has
    // no enumerable tree left, so there is nothing to attempt.
    // Whenever cleanup is attempted and cannot be confirmed, say so —
    // whatever the exit status. Windows after a SUCCESSFUL exit is the one
    // case not attempted: its tree can no longer be enumerated, and warning
    // on every passing check would bury real problems. A failed command on
    // Windows is attempted (and so warned about), since failure is exactly
    // when something may have been left behind.
    let leftover: string | undefined;
    if (code !== 0 || process.platform !== "win32") {
      const stopped = await terminateTree(handle.pid, handle.pidIsAgent, { kind: "just_spawned", running: handle.running, taskId: runId });
      if (!stopped.confirmed) leftover = stopped.detail;
    }
    const read = (f: string) => { try { return readFileSync(f, "utf-8"); } catch { return ""; } };
    return { code, out: read(outputFile), err: read(handle.stderrFile), leftover };
  } finally {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* a killed child may still hold a file */ }
  }
}

/** A command the doctor ran may have left processes behind. */
function leftoverWarning(area: string, detail: string): Check {
  return { level: "warn", area, message: `processes started by this check could not be confirmed stopped: ${detail}` };
}

/** The human part of an agent's error: a JSON envelope's message when there is one. */
export function readableError(text: string): string {
  for (const line of text.split(/\r?\n/).reverse()) {
    try {
      const j = JSON.parse(line) as { message?: unknown; error?: { message?: unknown }; data?: { message?: unknown } };
      const m = j.data?.message ?? j.error?.message ?? j.message;
      if (typeof m === "string" && m) return m.slice(0, 300);
    } catch { /* not JSON */ }
  }
  return text.trim().replace(/\s+/g, " ").slice(0, 300);
}

/** Same file? Through the one canonicalizer, so symlinks and case agree with the rest of cempala. */
function sameFile(a: string, b: string): boolean {
  return canonicalize(a) === canonicalize(b);
}

/** Where a registered command points, judged against what is on disk. */
export function judgeRegistration(client: string, command: string | null, expected: string): Check {
  if (!command) {
    return { level: "info", area: client, message: "cempala is not registered here" };
  }
  if (!existsSync(command)) {
    // A bare name is resolved by the client through ITS PATH, at launch.
    if (!resolveExecutable(command)) {
      return {
        level: "fail", area: client,
        message: `registered command ${JSON.stringify(command)} does not exist and is not on PATH — the client will report cempala as failed`,
        fix: "re-run the installer, which re-points every registration at the installed binary",
      };
    }
    return {
      level: "warn", area: client,
      message: `registered by bare name ${JSON.stringify(command)}; a client started before cempala was on PATH cannot find it`,
      fix: "re-run the installer to register the absolute path",
    };
  }
  return sameFile(command, expected)
    ? { level: "ok", area: client, message: `registered → ${command}` }
    : {
        level: "warn", area: client,
        message: `registered → ${command}, not the installed binary (${expected}); the client runs that one`,
        fix: "re-run the installer to re-point it",
      };
}

async function registrations(expected: string): Promise<Check[]> {
  const out: Check[] = [];

  // Claude Code: its own CLI is the authority on its config.
  if (resolveExecutable("claude")) {
    const r = await runBounded(() => ({ argv: ["claude", "mcp", "get", SERVER_KEY] }), 20_000);
    const m = /^\s*Command:\s*(.+?)\s*$/m.exec(r.out);
    if (r.leftover) out.push(leftoverWarning("claude registration", r.leftover));
    if (r.code === 0 && m) out.push(judgeRegistration("claude registration", m[1]!, expected));
    else if (/not found|no mcp server/i.test(r.out + r.err)) out.push(judgeRegistration("claude registration", null, expected));
    else out.push({ level: "warn", area: "claude registration", message: `could not read it (\`claude mcp get ${SERVER_KEY}\` ${r.code === null ? "timed out" : `exited ${r.code}`})` });
  }

  // Codex: [mcp_servers.cempala] in $CODEX_HOME/config.toml.
  const codexConfig = join(process.env.CODEX_HOME || join(homedir(), ".codex"), "config.toml");
  if (existsSync(codexConfig)) {
    try {
      const t = Bun.TOML.parse(readFileSync(codexConfig, "utf-8")) as { mcp_servers?: Record<string, { command?: unknown }> };
      const c = t.mcp_servers?.[SERVER_KEY]?.command;
      out.push(judgeRegistration("codex registration", typeof c === "string" ? c : null, expected));
    } catch (e) {
      out.push({ level: "warn", area: "codex registration", message: `${codexConfig} could not be parsed: ${String(e)}` });
    }
  }

  // Antigravity: mcpServers.cempala in its JSON config.
  if (existsSync(ANTIGRAVITY_MCP_CONFIG_PATH)) {
    try {
      const j = JSON.parse(readFileSync(ANTIGRAVITY_MCP_CONFIG_PATH, "utf-8")) as { mcpServers?: Record<string, { command?: unknown }> };
      const c = j.mcpServers?.[SERVER_KEY]?.command;
      out.push(judgeRegistration("antigravity registration", typeof c === "string" ? c : null, expected));
    } catch (e) {
      out.push({ level: "warn", area: "antigravity registration", message: `${ANTIGRAVITY_MCP_CONFIG_PATH} could not be parsed: ${String(e)}` });
    }
  }

  // OpenCode: mcp.cempala.command[0] in whichever global config exists.
  for (const path of openCodeConfigCandidates()) {
    if (!existsSync(path)) continue;
    try {
      const cmd = readServerCommand(readFileSync(path, "utf-8"), SERVER_KEY);
      if (cmd) out.push(judgeRegistration(`opencode registration (${path})`, cmd[0] ?? null, expected));
    } catch (e) {
      out.push({ level: "warn", area: "opencode registration", message: `${path} could not be read: ${String(e)}` });
    }
  }
  return out;
}

async function agents(cfg: AppConfig): Promise<Check[]> {
  const out: Check[] = [];
  for (const id of AGENT_IDS) {
    const exe = cfg.agents[id]?.exec_command?.[0];
    const resolved = resolveExecutable(exe);
    if (!exe || !resolved) {
      out.push({ level: "info", area: `${id} CLI`, message: `${exe ?? "(none configured)"} is not on PATH; handoffs to ${id} are unavailable` });
      continue;
    }
    const v = await runBounded(() => ({ argv: [resolved, "--version"] }), 15_000);
    if (v.leftover) out.push(leftoverWarning(`${id} CLI`, v.leftover));
    const version = (v.out || v.err).trim().split(/\r?\n/)[0] ?? "";
    const shim = isCommandScript(resolved) ? " (a command-script shim; prompts go over stdin)" : "";
    out.push({
      level: v.code === 0 ? "ok" : "warn", area: `${id} CLI`,
      message: `${resolved}${shim}${version ? ` — ${version}` : v.code === 0 ? "" : ` — \`--version\` ${v.code === null ? "timed out" : `exited ${v.code}`}`}`,
    });
    // Same judgement dispatch makes (tools/agent-args.ts), stated up front so
    // nobody learns it only from a result label.
    if (id === "opencode" && v.code === 0 && openCodePolicyForVersion(`${v.out} ${v.err}`) === "ignored") {
      out.push({
        level: "warn", area: "opencode policy",
        message: "could not tell which OpenCode version this is, so cempala cannot vouch that its runtime permission " +
          "policy applies: allow_network: false is reported as not_enforceable and read-only runs are refused",
      });
    }
  }
  return out;
}

/**
 * The opt-in check: one tiny real request per installed agent, launched
 * EXACTLY as a dispatch would be — the resolver's argv, stdin, and runtime
 * environment (OpenCode's permission policy travels in its env), in a
 * working directory of its own. Opt-in because it spends provider quota;
 * its value is that an expired session or a broken provider shows up here
 * instead of in the middle of a handoff.
 */
async function probe(cfg: AppConfig): Promise<Check[]> {
  const { resolveAgentArgv } = await import("./tools/agent-args.ts");
  const { parseAgentOutput } = await import("./tools/agent-output.ts");
  const out: Check[] = [];
  await Promise.all(AGENT_IDS.map(async (id) => {
    const exe = cfg.agents[id]?.exec_command?.[0];
    if (!exe || !resolveExecutable(exe)) return;
    // Resolved against the run's own private cwd, so agy's --add-dir names
    // exactly the directory it runs in, as in a real dispatch.
    const started = Date.now();
    const res = await runBounded((cwd) => {
      const r = resolveAgentArgv(cfg, id, "Reply with exactly: OK", cwd, false);
      return { argv: r.argv, stdin: r.stdin, env: r.env };
    }, 120_000);
    if (res.leftover) out.push(leftoverWarning(`${id} sign-in`, res.leftover));
    const { resultText, inferredExitCode } = parseAgentOutput(res.out);
    const secs = ((Date.now() - started) / 1000).toFixed(1);
    if (res.code === 0 && inferredExitCode !== 1 && /\bOK\b/i.test(resultText || res.out)) {
      out.push({ level: "ok", area: `${id} sign-in`, message: `a headless request succeeded (${secs}s)` });
    } else {
      out.push({
        level: "fail", area: `${id} sign-in`,
        message: `a headless request failed (${res.code === null ? "timed out" : `exit ${res.code}`}): ${readableError(resultText || res.err || res.out) || "no output"}`,
        fix: `check ${id}'s sign-in and provider/model configuration (e.g. run \`${exe}\` interactively)`,
      });
    }
  }));
  return out;
}

export async function runDoctor(opts: { probe: boolean; self: string; version: string }): Promise<Check[]> {
  const checks: Check[] = [];
  checks.push({ level: "info", area: "binary", message: `cempala ${opts.version} at ${opts.self}` });
  // Registrations should point at the INSTALLED binary — that is what the
  // installer registers and upgrades in place. Only when there is none
  // (a dev build, a manual install) is the running binary the reference.
  const expected = existsSync(INSTALLED_BINARY_PATH) ? INSTALLED_BINARY_PATH : opts.self;
  if (!sameFile(opts.self, expected)) {
    checks.push({ level: "info", area: "binary", message: `registrations are compared against the installed binary, ${expected}` });
  }

  let cfg: AppConfig;
  try {
    cfg = loadConfig();
    checks.push({ level: "ok", area: "config", message: existsSync(DEFAULT_CONFIG_PATH) ? `loaded ${DEFAULT_CONFIG_PATH}` : `no ${DEFAULT_CONFIG_PATH}; using built-in defaults` });
    for (const n of cfg.notices ?? []) checks.push({ level: "warn", area: "config", message: n, fix: `edit ${DEFAULT_CONFIG_PATH}` });
  } catch (e) {
    checks.push({ level: "fail", area: "config", message: e instanceof Error ? e.message : String(e), fix: `fix or remove ${DEFAULT_CONFIG_PATH}` });
    return checks; // Nothing below can be judged without a config.
  }

  try {
    const db = openDatabaseReadOnly(cfg.server.db_path);
    if (!db) {
      checks.push({ level: "info", area: "database", message: `${cfg.server.db_path} does not exist yet; it is created on first start` });
    } else {
      try {
        const cols = (table: string) => (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name);
        const missing = COLUMN_MIGRATIONS.filter((m) => !cols(m.table).includes(m.column));
        const n = (sql: string) => (db.prepare(sql).get() as { n: number } | null)?.n ?? 0;
        const tasks = n(`SELECT count(*) AS n FROM tasks`);
        const running = n(`SELECT count(*) AS n FROM tasks WHERE status = 'running'`);
        checks.push(missing.length === 0
          ? { level: "ok", area: "database", message: `${cfg.server.db_path} — schema current, ${tasks} task(s), ${running} running` }
          // Not a failure: the server migrates on its next start. Reported
          // so a shared database an older build created is visible as such.
          : { level: "info", area: "database", message: `${cfg.server.db_path} — schema predates this build (missing ${missing.map((m) => m.column).join(", ")}); upgraded automatically on next start` });
        // Worktrees left behind by isolated tasks: not a problem, but they
        // accumulate unless removed or given a retention.
        if (cols("tasks").includes("worktree_removed_at")) {
          // Only those still on disk: one deleted by hand is not "held".
          const held = (db.prepare(`SELECT DISTINCT worktree_path AS p FROM tasks WHERE worktree_path IS NOT NULL AND worktree_removed_at IS NULL`).all() as { p: string }[])
            .filter((r) => existsSync(r.p)).length;
          if (held > 0) {
            checks.push({
              level: "info", area: "worktrees",
              message: `${held} worktree(s) from isolated tasks are still on disk` +
                (cfg.server.worktree_retention_days ? ` (clean ones are removed ${cfg.server.worktree_retention_days} day(s) after their tasks finish)` : ""),
              ...(cfg.server.worktree_retention_days ? {} : { fix: "remove_worktree removes one; [server].worktree_retention_days removes clean ones automatically (branches are kept)" }),
            });
          }
        }
      } finally {
        db.close();
      }
    }
  } catch (e) {
    checks.push({ level: "fail", area: "database", message: `${cfg.server.db_path} cannot be read: ${e instanceof Error ? e.message : String(e)}` });
  }

  if (!existsSync(cfg.server.output_dir)) {
    checks.push({ level: "info", area: "outputs", message: `${cfg.server.output_dir} does not exist yet; it is created on first start` });
  } else {
    // Exclusive create ("wx") under a name nobody else can be using, so the
    // check can never overwrite or remove a file it did not make.
    const scratch = join(cfg.server.output_dir, `.doctor-${randomUUID()}`);
    try {
      closeSync(openSync(scratch, "wx"));
      rmSync(scratch);
      checks.push({ level: "ok", area: "outputs", message: `${cfg.server.output_dir} is writable` });
    } catch (e) {
      checks.push({ level: "fail", area: "outputs", message: `${cfg.server.output_dir} is not writable: ${e instanceof Error ? e.message : String(e)}` });
    }
  }

  checks.push(...await agents(cfg));
  checks.push(...await registrations(expected));
  if (opts.probe) checks.push(...await probe(cfg));
  else checks.push({ level: "info", area: "sign-in", message: "not checked; `cempala --doctor --probe` sends one tiny real request per agent (uses provider quota)" });
  return checks;
}

const MARK: Record<Level, string> = { ok: "ok  ", warn: "WARN", fail: "FAIL", info: "    " };

export function formatChecks(checks: Check[]): string {
  const lines = checks.map((c) => `  ${MARK[c.level]}  ${c.area}: ${c.message}${c.fix ? `\n          fix: ${c.fix}` : ""}`);
  const fails = checks.filter((c) => c.level === "fail").length;
  const warns = checks.filter((c) => c.level === "warn").length;
  lines.push("", fails ? `${fails} problem(s), ${warns} warning(s).` : warns ? `No problems; ${warns} warning(s).` : "No problems found.");
  return lines.join("\n") + "\n";
}
