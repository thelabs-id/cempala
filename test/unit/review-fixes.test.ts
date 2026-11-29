// test/unit/review-fixes.test.ts
//
// Regression tests for the findings of Codex's review of the P0/P1 work. Each
// test is written against the failure scenario the review described, so it
// fails on the code as it was and passes on the fix.

import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withEnv } from "./_helpers.ts";
import { openDatabase, openDatabaseReadOnly } from "../../src/db/client.ts";
import { cancelTask } from "../../src/tools/cancel-task.ts";
import { checkTask } from "../../src/tools/check-task.ts";
import { claimTask } from "../../src/tools/claim-task.ts";
import { completeTask } from "../../src/tools/complete-task.ts";
import { createTask } from "../../src/tools/create-task.ts";
import { dispatch, executeTaskRow, waitForExit } from "../../src/tools/dispatch.ts";
import {
  argvTransportProblem, isAlive, isCommandScript, linuxEnvironCarries, processStartTime, resolveExecutable, spawnDetached, terminateTree, TASK_ID_ENV,
} from "../../src/platform/spawn.ts";
import type { AppConfig } from "../../src/config.ts";
import type { DB } from "../../src/db/client.ts";

const IS_WINDOWS = process.platform === "win32";

let dir: string;
let root: string;
let cwd: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cempala-review-"));
  root = mkdtempSync(join(tmpdir(), "cempala-review-home-"));
  cwd = join(root, "w");
  mkdirSync(cwd, { recursive: true });
  writeFileSync(join(dir, "slow.js"), `setTimeout(() => console.log(JSON.stringify({ result: "finished" })), 60000);`);
  writeFileSync(join(dir, "fast.js"), `console.log(JSON.stringify({ result: "done" }));`);
});
afterEach(() => {
  for (const d of [dir, root]) { try { rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ } }
});

function cfgWith(base: AppConfig, script: string): AppConfig {
  const agent = { exec_command: [process.execPath, join(dir, script)] };
  return { ...base, trust: { ...base.trust, home_root: root }, agents: { codex: agent, claude: agent, antigravity: agent, opencode: agent } };
}

/** Exited, or a zombie awaiting reaping — either way no longer running. */
async function exitedOrZombie(pid: number): Promise<boolean> {
  if (!isAlive(pid)) return true;
  if (process.platform === "linux") {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf-8");
      return stat.slice(stat.lastIndexOf(")") + 2).startsWith("Z");
    } catch { return true; }
  }
  const p = Bun.spawn({ cmd: ["ps", "-o", "state=", "-p", String(pid)], stdout: "pipe" });
  const state = (await new Response(p.stdout).text()).trim();
  // No row: reaped between the two probes — exited.
  return state === "" ? true : state.startsWith("Z");
}

function insertRow(db: DB, id: string, fields: Record<string, unknown>) {
  const cols = { id, description: "work", cwd: "/w", via: "dispatch", created_at: Date.now(), status: "pending", ...fields };
  const keys = Object.keys(cols);
  db.run(`INSERT INTO tasks(${keys.join(", ")}) VALUES (${keys.map(() => "?").join(", ")})`, Object.values(cols) as never);
}

describe("#1 cancel never signals a reused pid", () => {
  test("a live process born 12s after the recorded start is NOT killed (inside the old 30s window)", withEnv(async (env) => {
    // A real, disposable process standing in for "whatever now holds the pid".
    const victim = spawnDetached({
      argv: [process.execPath, join(dir, "slow.js")], cwd: dir, outputFile: join(dir, "victim.log"),
    });
    try {
      const realStart = await processStartTime(victim.pid);
      expect(realStart).not.toBeNull();
      insertRow(env.db, "reuse", {
        status: "running", pid: victim.pid, pid_is_agent: 1,
        started_at: realStart!.at - 12_000, pid_start_token: "win:1",  // a different process's token
      });
      const r = await cancelTask(env.db, { task_id: "reuse" });
      if (!r.ok) throw new Error(JSON.stringify(r));
      expect(r.data).toMatchObject({ status: "running", cancelled: false, terminated: false, cancel_requested: true });
      expect(isAlive(victim.pid)).toBe(true);
    } finally {
      await terminateTree(victim.pid, victim.pidIsAgent, { kind: "just_spawned", running: victim.running });
    }
  }), 30_000);

  test("a row with no recorded process identity is never signalled", withEnv(async (env) => {
    insertRow(env.db, "legacy", { status: "running", pid: process.pid, pid_is_agent: 1, started_at: Date.now() });
    const r = await cancelTask(env.db, { task_id: "legacy" });
    if (!r.ok) throw new Error(JSON.stringify(r));
    expect(r.data.terminated).toBe(false);
    // Refused either way — on Linux by the missing marker, elsewhere by the
    // missing start time. What matters is that nothing was signalled.
    expect(r.data.detail).toContain("not signalled");
    expect(isAlive(process.pid)).toBe(true);
  }));
});

describe("#4 POSIX: a leader that exits first does not count as a stopped tree", () => {
  /** A group whose leader exits at once, leaving a child running in it. */
  async function orphanedGroup(env?: Record<string, string>): Promise<{ leaderPid: number; child: number }> {
    const childPidFile = join(dir, `child-${Math.random().toString(36).slice(2)}.pid`);
    writeFileSync(join(dir, "leader.js"), `
      const { spawn } = require("node:child_process");
      const c = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
      require("node:fs").writeFileSync(process.argv[2], String(c.pid));
      c.unref(); process.exit(0);`);
    const leader = spawnDetached({
      argv: [process.execPath, join(dir, "leader.js"), childPidFile], cwd: dir, outputFile: join(dir, "l.log"), env,
    });
    await leader.exited;
    for (let i = 0; i < 50 && !existsSync(childPidFile); i++) await Bun.sleep(50);
    const child = Number(readFileSync(childPidFile, "utf-8"));
    expect(isAlive(leader.pid)).toBe(false);
    expect(isAlive(child)).toBe(true);
    return { leaderPid: leader.pid, child };
  }
  const reap = (pid: number) => { try { process.kill(pid, "SIGKILL"); } catch { /* gone */ } };

  test.skipIf(IS_WINDOWS)("a leftover group member carrying this task's marker is stopped (Linux /proc, macOS ps -E)", withEnv(async (env) => {
    const { leaderPid, child } = await orphanedGroup({ [TASK_ID_ENV]: "tree" });
    try {
      insertRow(env.db, "tree", { status: "running", pid: leaderPid, pid_is_agent: 1, started_at: Date.now(), pid_start_token: null });
      const r = await cancelTask(env.db, { task_id: "tree" });
      if (!r.ok) throw new Error(JSON.stringify(r));
      // The leader is gone, but the task is only reported stopped once the
      // group member is — and the marker is what proves the group is ours.
      expect(r.data.terminated).toBe(true);
      // The child is an orphan, so whether it is reaped promptly depends on
      // PID 1; exited-or-zombie is what "stopped" means for it.
      let stopped = false;
      for (let i = 0; i < 30 && !(stopped = await exitedOrZombie(child)); i++) await Bun.sleep(100);
      expect(stopped).toBe(true);
    } finally {
      reap(child);
    }
  }), 30_000);

  test.skipIf(IS_WINDOWS)("a group that outlived its leader WITHOUT this task's marker is never signalled", withEnv(async (env) => {
    // What a reused group id looks like from here: a live group, leader
    // gone, nothing tying it to the task.
    const { leaderPid, child } = await orphanedGroup();
    try {
      insertRow(env.db, "stranger", { status: "running", pid: leaderPid, pid_is_agent: 1, started_at: Date.now(), pid_start_token: null });
      const r = await cancelTask(env.db, { task_id: "stranger" });
      if (!r.ok) throw new Error(JSON.stringify(r));
      expect(r.data.terminated).toBe(false);
      expect(isAlive(child)).toBe(true);
    } finally {
      reap(child);
    }
  }), 30_000);
});

describe("#6 Windows: a dead root is not proof the tree is gone", () => {
  test.skipIf(!IS_WINDOWS)("an exited native agent pid reports terminated: false", withEnv(async (env) => {
    const done = spawnDetached({ argv: [process.execPath, join(dir, "fast.js")], cwd: dir, outputFile: join(dir, "f.log") });
    await done.exited;
    const r = await terminateTree(done.pid, true, { kind: "recorded", startToken: "x", taskId: "x" });
    expect(r.confirmed).toBe(false);
  }));
});

describe("#11 a keyed retry whose path is now refused is a rejection, not 'approved'", () => {
  test("needs_approval → path denylisted since → rejected", withEnv(async (env) => {
    const outside = mkdtempSync(join(tmpdir(), "cempala-outside-"));
    try {
      const cfg = cfgWith(env.cfg, "fast.js");
      const args = { target_agent: "codex" as const, prompt: "work", cwd: outside, created_by: "claude", request_key: "den" };
      const first = await dispatch(env.db, cfg, args);
      if (!first.ok || first.data.status !== "needs_approval") throw new Error(JSON.stringify(first));
      const denied = { ...cfg, trust: { ...cfg.trust, denylist: [...cfg.trust.denylist, outside] } };
      const retry = await dispatch(env.db, denied, args);
      expect(retry.ok).toBe(false);
      if (!retry.ok) expect(retry.code).toBe("denylist");
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  }));
});

describe("#5 a cancel that lands before the pid is recorded is honoured by the launcher", () => {
  test("the agent is stopped right after launch and the row ends cancelled", withEnv(async (env) => {
    const cfg = cfgWith(env.cfg, "slow.js");
    // Exactly the state a second server leaves when it cancels in the window
    // between the row turning running and the pid being written: a request
    // recorded, no pid. Recorded here on the pending row the launcher takes.
    insertRow(env.db, "early", { status: "pending", cwd, assigned_to: "codex", cancel_requested_at: Date.now() });
    const r = await executeTaskRow(env.db, cfg, {
      taskId: "early", target_agent: "codex", prompt: "work", validatedCwd: cwd, allowNetwork: false, waitSeconds: 15,
    });
    if (!r.ok) throw new Error(JSON.stringify(r));
    // #6 too: the reply is the stored verdict, not the "completed"/"failed"
    // the in-wait branch inferred before the trigger rewrote it.
    expect(r.data.status).toBe("failed");
    const c = checkTask(env.db, { task_id: "early" });
    if (!c.ok) throw new Error(JSON.stringify(c));
    expect(c.data).toMatchObject({ status: "failed", cancelled: true });
    // The launcher stops the tree in the background (it must not spend the
    // caller's wait budget), so confirmation lands a moment later.
    let terminated = c.data.terminated;
    for (let i = 0; i < 50 && !terminated; i++) {
      await Bun.sleep(100);
      const again = checkTask(env.db, { task_id: "early" });
      terminated = again.ok && again.data.terminated;
    }
    expect(terminated).toBe(true);
  }), 30_000);

  test("a running row with no pid yet is NOT settled as failed; the request is recorded for the launcher", withEnv(async (env) => {
    // The exact window Codex reproduced: running, no pid, no output file.
    insertRow(env.db, "launching", { status: "running", started_at: Date.now() });
    const c0 = checkTask(env.db, { task_id: "launching" });
    if (!c0.ok) throw new Error(JSON.stringify(c0));
    expect(c0.data.status).toBe("running");
    const r = await cancelTask(env.db, { task_id: "launching" });
    if (!r.ok) throw new Error(JSON.stringify(r));
    expect(r.data).toMatchObject({ status: "running", cancel_requested: true });
    const row = env.db.get<{ status: string; cancel_requested_at: number | null }>(
      `SELECT status, cancel_requested_at FROM tasks WHERE id = 'launching'`);
    expect(row?.status).toBe("running");
    expect(row?.cancel_requested_at).not.toBeNull();
  }));

  test("a settled task keeps its result when cancelled", withEnv(async (env) => {
    insertRow(env.db, "settled", { status: "completed", result: "real" });
    const r = await cancelTask(env.db, { task_id: "settled" });
    if (!r.ok) throw new Error(JSON.stringify(r));
    expect(r.data).toMatchObject({ status: "completed", cancelled: false, result: "real" });
  }));
});

describe("#6 cancelled and terminated are reported separately and truthfully", () => {
  test("complete_task after an unconfirmed cancel reports the cancellation, not 'completed', and no termination", withEnv(async (env) => {
    insertRow(env.db, "alive", { status: "running", pid: process.pid, pid_is_agent: 1, started_at: Date.now() });
    const r = await cancelTask(env.db, { task_id: "alive" });
    if (!r.ok) throw new Error(JSON.stringify(r));
    expect(r.data.cancel_requested).toBe(true);

    const done = completeTask(env.db, { task_id: "alive", status: "completed", result: "agent says done" });
    if (!done.ok) throw new Error(JSON.stringify(done));
    expect(done.data).toMatchObject({ status: "failed", cancelled: true });

    const c = checkTask(env.db, { task_id: "alive" });
    if (!c.ok) throw new Error(JSON.stringify(c));
    expect(c.data.cancelled).toBe(true);
    // Nobody saw the process stop, so nothing claims it did.
    expect(c.data.terminated).toBe(false);
  }));
});

describe("#7 request fingerprints", () => {
  test("an exact retry after someone claimed the task is a duplicate, not a conflict", withEnv((env) => {
    const cfg = cfgWith(env.cfg, "fast.js");
    // Unassigned, so the claim is allowed — and it rewrites assigned_to,
    // which is exactly the mutable column the fingerprint must not depend on.
    const args = { description: "work", created_by: "claude", assigned_to: null, cwd, deliver: false, request_key: "k" };
    const first = createTask(env.db, cfg, args);
    if (!first.ok) throw new Error(JSON.stringify(first));
    expect(claimTask(env.db, { task_id: first.data.task_id, agent_id: "someone-else" }).ok).toBe(true);
    expect(env.db.get<{ a: string }>(`SELECT assigned_to AS a FROM tasks WHERE id = ?`, [first.data.task_id])?.a).toBe("someone-else");
    const retry = createTask(env.db, cfg, args);
    if (!retry.ok) throw new Error(JSON.stringify(retry));
    expect(retry.data.status).toBe("duplicate");
  }));

  test("changing deliver is a different request", withEnv((env) => {
    const cfg = cfgWith(env.cfg, "fast.js");
    const base = { description: "work", created_by: "claude", assigned_to: "someone", cwd, request_key: "k2" };
    expect(createTask(env.db, cfg, { ...base, deliver: false }).ok).toBe(true);
    const r = createTask(env.db, cfg, { ...base, deliver: true });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe("request_key_conflict");
  }));

  test("changing allow_network or allowed_tools is a different dispatch", withEnv(async (env) => {
    const cfg = cfgWith(env.cfg, "fast.js");
    const base = { target_agent: "claude" as const, prompt: "work", cwd, created_by: "claude", request_key: "k3", wait_seconds: 20 };
    const first = await dispatch(env.db, cfg, { ...base, allow_network: false });
    if (!first.ok) throw new Error(JSON.stringify(first));
    for (const changed of [{ allow_network: true }, { allowed_tools: ["Read"] }]) {
      const r = await dispatch(env.db, cfg, { ...base, allow_network: false, ...changed });
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.code).toBe("request_key_conflict");
    }
    // allowed_tools order does not make it a different request.
    const a = await dispatch(env.db, cfg, { ...base, request_key: "k4", allowed_tools: ["Read", "Edit"] });
    const b = await dispatch(env.db, cfg, { ...base, request_key: "k4", allowed_tools: ["Edit", "Read"] });
    expect(a.ok && b.ok && b.data.status).toBe("duplicate");
  }));
});

describe("#8 concurrent upgrades of an old database", () => {
  test("two servers opening the same pre-upgrade database at once both start", async () => {
    const dbPath = join(dir, "old.db");
    const old = new Database(dbPath, { create: true });
    // WAL, as every cempala build has always opened it.
    old.exec("PRAGMA journal_mode = WAL;");
    old.exec(`CREATE TABLE tasks (id TEXT PRIMARY KEY, description TEXT NOT NULL, created_by TEXT, assigned_to TEXT,
      cwd TEXT NOT NULL, status TEXT NOT NULL, result TEXT, exit_code INTEGER, via TEXT NOT NULL, pid INTEGER,
      output_file TEXT, created_at INTEGER NOT NULL, claimed_at INTEGER, started_at INTEGER, completed_at INTEGER);`);
    // A legacy connection stays open throughout, as an older cempala would.
    try {
      const opener = join(import.meta.dir, "../../src/db/client.ts").replace(/\\/g, "/");
      const script = `const { openDatabase } = await import(${JSON.stringify(opener)}); openDatabase(${JSON.stringify(dbPath)}).close(); console.log("ok");`;
      const procs = [0, 1, 2].map(() => Bun.spawn({ cmd: [process.execPath, "-e", script], stdout: "pipe", stderr: "pipe" }));
      const results = await Promise.all(procs.map(async (p) => ({
        code: await p.exited, out: await new Response(p.stdout).text(), err: await new Response(p.stderr).text(),
      })));
      for (const r of results) {
        expect(r.err).not.toContain("duplicate column");
        expect(r.code).toBe(0);
      }
    } finally {
      old.close();
    }
    const db = openDatabase(dbPath);
    const cols = db.all<{ name: string }>(`PRAGMA table_info(tasks)`).map((c) => c.name);
    expect(cols).toContain("pid_start_token");
    db.close();
  }, 30_000);
});

describe("#8b several servers creating a brand-new database at once", () => {
  test("all of them start", async () => {
    const dbPath = join(dir, "fresh.db");
    const opener = join(import.meta.dir, "../../src/db/client.ts").replace(/\\/g, "/");
    const script = `const { openDatabase } = await import(${JSON.stringify(opener)}); openDatabase(${JSON.stringify(dbPath)}).close();`;
    const procs = [0, 1, 2, 3].map(() => Bun.spawn({ cmd: [process.execPath, "-e", script], stdout: "pipe", stderr: "pipe" }));
    const codes = await Promise.all(procs.map(async (p) => ({ code: await p.exited, err: await new Response(p.stderr).text() })));
    for (const c of codes) expect({ code: c.code, err: c.code === 0 ? "" : c.err.slice(-300) }).toEqual({ code: 0, err: "" });
  }, 30_000);
});

describe("#10 doctor reads the database without creating or migrating it", () => {
  test("a missing database is reported, not created", () => {
    const p = join(dir, "absent.db");
    expect(openDatabaseReadOnly(p)).toBeNull();
    expect(existsSync(p)).toBe(false);
  });

  test("an old database is not upgraded by being inspected", () => {
    const p = join(dir, "old2.db");
    const old = new Database(p, { create: true });
    old.exec(`CREATE TABLE tasks (id TEXT PRIMARY KEY, status TEXT)`);
    old.close();
    const ro = openDatabaseReadOnly(p)!;
    expect(() => ro.exec(`ALTER TABLE tasks ADD COLUMN x INTEGER`)).toThrow();
    ro.close();
  });
});

describe("#11 a keyed retry of needs_approval returns the actionable verdict", () => {
  test("the reason comes back, not a bare 'duplicate'", withEnv(async (env) => {
    const outside = mkdtempSync(join(tmpdir(), "cempala-outside-"));
    try {
      // home_root elsewhere, so `outside` is outside it.
      const cfg = cfgWith(env.cfg, "fast.js");
      const args = { target_agent: "codex" as const, prompt: "work", cwd: outside, created_by: "claude", request_key: "ap" };
      const first = await dispatch(env.db, cfg, args);
      if (!first.ok || first.data.status !== "needs_approval") throw new Error(JSON.stringify(first));
      const retry = await dispatch(env.db, cfg, args);
      if (!retry.ok) throw new Error(JSON.stringify(retry));
      expect(retry.data).toMatchObject({ status: "needs_approval", reason: "outside_home", task_id: first.data.task_id, deduplicated: true });
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  }));
});

describe("#3 Windows: a relative, extensionless shim is resolved where it will run", () => {
  test.skipIf(!IS_WINDOWS)("isCommandScript and the transport check see the .cmd the child will launch", () => {
    writeFileSync(join(dir, "agent.cmd"), `@echo off\r\necho hi\r\n`);
    expect(isCommandScript(".\\agent", dir)).toBe(true);
    expect(argvTransportProblem([".\\agent", "line1\nline2"], dir)).toContain("multi-line");
  });
});

// ---- Round 3 ----

describe("round 3 #1: ownership evidence, not a timestamp tolerance", () => {
  test.skipIf(process.platform !== "linux")("Linux: a live root WITHOUT this task's marker is never signalled, even with an exact start-time match", withEnv(async (env) => {
    const victim = spawnDetached({ argv: [process.execPath, join(dir, "slow.js")], cwd: dir, outputFile: join(dir, "v.log") });
    try {
      const start = await processStartTime(victim.pid);
      expect(start?.exact).toBe(true);
      insertRow(env.db, "mark", { status: "running", pid: victim.pid, pid_is_agent: 1, started_at: Date.now(), pid_start_token: start!.token });
      const r = await cancelTask(env.db, { task_id: "mark" });
      if (!r.ok) throw new Error(JSON.stringify(r));
      expect(r.data.terminated).toBe(false);
      expect(r.data.detail).toContain("marker");
      expect(isAlive(victim.pid)).toBe(true);
    } finally {
      await terminateTree(victim.pid, victim.pidIsAgent, { kind: "just_spawned", running: victim.running });
    }
  }), 30_000);

  test.skipIf(process.platform !== "linux")("Linux: the same process WITH the marker and an exact start is stopped", withEnv(async (env) => {
    const victim = spawnDetached({
      argv: [process.execPath, join(dir, "slow.js")], cwd: dir, outputFile: join(dir, "v2.log"), env: { [TASK_ID_ENV]: "mine" },
    });
    const start = await processStartTime(victim.pid);
    insertRow(env.db, "mine", { status: "running", pid: victim.pid, pid_is_agent: 1, started_at: Date.now(), pid_start_token: start!.token });
    const r = await cancelTask(env.db, { task_id: "mine" });
    if (!r.ok) throw new Error(JSON.stringify(r));
    expect(r.data.terminated).toBe(true);
    // Our own child: a zombie until the runtime reaps it (see cancel-task.test.ts).
    for (let i = 0; i < 30 && isAlive(victim.pid); i++) await Bun.sleep(100);
    expect(isAlive(victim.pid)).toBe(false);
  }), 30_000);

  test("start times are compared losslessly: ONE clock tick off is a different process", withEnv(async (env) => {
    const victim = spawnDetached({ argv: [process.execPath, join(dir, "slow.js")], cwd: dir, outputFile: join(dir, "v3.log") });
    try {
      const start = await processStartTime(victim.pid);
      if (!start?.exact) return; // macOS: rounded clock, covered by the marker rule
      // The smallest difference the source can express: 100ns on Windows,
      // one clock tick on Linux. Milliseconds would have called these equal.
      const oneTickOff = start.token.replace(/(\d+)$/, (d) => String(BigInt(d) + 1n));
      insertRow(env.db, "off", { status: "running", pid: victim.pid, pid_is_agent: 1, started_at: Date.now(), pid_start_token: oneTickOff });
      const r = await cancelTask(env.db, { task_id: "off" });
      if (!r.ok) throw new Error(JSON.stringify(r));
      expect(r.data.terminated).toBe(false);
      expect(isAlive(victim.pid)).toBe(true);
    } finally {
      await terminateTree(victim.pid, victim.pidIsAgent, { kind: "just_spawned", running: victim.running });
    }
  }), 30_000);
});

describe("round 3 #14: an exit already delivered beats an elapsed deadline", () => {
  test("a run that exited 0 is reported exit 0, not a synthetic -1", async () => {
    const h = spawnDetached({ argv: [process.execPath, join(dir, "fast.js")], cwd: dir, outputFile: join(dir, "x.log") });
    expect(await h.exited).toBe(0);
    const outcome = await waitForExit(h, Date.now() - 1_000);
    expect(outcome).toEqual({ kind: "exited", exitCode: 0 });
  });
});

describe("round 3 #11: a symlink swapped under an approval retry is re-judged, not a key conflict", () => {
  test.skipIf(IS_WINDOWS)("the retry reports the path as it resolves now", withEnv(async (env) => {
    const outside = mkdtempSync(join(tmpdir(), "cempala-outside-"));
    const deny = mkdtempSync(join(tmpdir(), "cempala-deny-"));
    try {
      const link = join(outside, "work");
      mkdirSync(link);
      const cfg = cfgWith(env.cfg, "fast.js");
      const args = { target_agent: "codex" as const, prompt: "work", cwd: link, created_by: "claude", request_key: "sym" };
      const first = await dispatch(env.db, cfg, args);
      if (!first.ok || first.data.status !== "needs_approval") throw new Error(JSON.stringify(first));
      // The directory is replaced by a symlink into a denylisted root.
      rmSync(link, { recursive: true });
      require("node:fs").symlinkSync(deny, link);
      const denied = { ...cfg, trust: { ...cfg.trust, denylist: [...cfg.trust.denylist, deny] } };
      const retry = await dispatch(env.db, denied, args);
      expect(retry.ok).toBe(false);
      if (!retry.ok) expect(retry.code).toBe("denylist");
    } finally {
      rmSync(outside, { recursive: true, force: true });
      rmSync(deny, { recursive: true, force: true });
    }
  }));
});

// ---- Round 4 ----

describe("round 4 #3: an explicit path must be something the OS would launch", () => {
  test("a plain file that exists is not an executable", () => {
    writeFileSync(join(dir, "README.md"), "# not a program\n");
    expect(resolveExecutable("./README.md", dir)).toBeNull();
    expect(resolveExecutable(join(dir, "README.md"))).toBeNull();
  });

  test("a real executable still resolves by explicit path", () => {
    expect(resolveExecutable(process.execPath)).not.toBeNull();
  });
});

describe("round 4: the WAL switch never blocks startup past its budget", () => {
  test("a database held under an exclusive lock fails fast (seconds, not minutes)", async () => {
    const dbPath = join(dir, "held.db");
    const holder = new Database(dbPath, { create: true });
    holder.exec("CREATE TABLE t (x INTEGER)");
    holder.exec("BEGIN EXCLUSIVE");
    try {
      const opener = join(import.meta.dir, "../../src/db/client.ts").replace(/\\/g, "/");
      const script = `const { openDatabase } = await import(${JSON.stringify(opener)}); try { openDatabase(${JSON.stringify(dbPath)}); } catch { process.exit(3); }`;
      const started = Date.now();
      const p = Bun.spawn({ cmd: [process.execPath, "-e", script], stdout: "ignore", stderr: "ignore" });
      const code = await p.exited;
      const elapsed = Date.now() - started;
      expect(code).toBe(3);            // gave up, as it should while the lock is held
      expect(elapsed).toBeLessThan(15_000); // the 5s budget plus process start-up
    } finally {
      holder.exec("ROLLBACK");
      holder.close();
    }
  }, 30_000);
});

// ---- Round 9 ----

describe("round 9: a zombie main thread's environ is inconclusive, not 'no marker'", () => {
  const M = "CEMPALA_TASK_ID=t1";
  const fakeFs = (files: Record<string, string | Error>, tasks: string[]) => ({
    read: (p: string) => { const v = files[p]; if (v === undefined || v instanceof Error) throw v ?? new Error("ENOENT"); return v; },
    list: () => tasks,
  });

  test("an EMPTY main-thread read (Linux 6.12) falls through to the workers, which carry the marker", () => {
    const fs = fakeFs({
      "/proc/10/environ": "",
      "/proc/10/task/10/environ": "",
      "/proc/10/task/11/environ": `PATH=/bin\0${M}\0`,
    }, ["10", "11"]);
    expect(linuxEnvironCarries(10, M, fs)).toBe(true);
  });

  test("a REFUSED main-thread read falls through the same way", () => {
    const fs = fakeFs({
      "/proc/10/environ": new Error("EACCES"),
      "/proc/10/task/10/environ": new Error("EACCES"),
      "/proc/10/task/11/environ": `${M}\0`,
    }, ["10", "11"]);
    expect(linuxEnvironCarries(10, M, fs)).toBe(true);
  });

  test("a readable environ without the marker is a definite 'not ours'", () => {
    expect(linuxEnvironCarries(10, M, fakeFs({ "/proc/10/environ": "PATH=/bin\0" }, []))).toBe(false);
  });

  test("nothing readable anywhere stays inconclusive (null), never 'absent'", () => {
    const fs = fakeFs({ "/proc/10/environ": "", "/proc/10/task/10/environ": "" }, ["10"]);
    expect(linuxEnvironCarries(10, M, fs)).toBeNull();
  });
});
