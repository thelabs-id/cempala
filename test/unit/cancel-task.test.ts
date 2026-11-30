// test/unit/cancel-task.test.ts
//
// cancel_task: report `cancelled` only when the process tree is known to be
// gone; otherwise record the request and let whatever settles the row later
// record it as cancelled. Never signal a pid that cannot be shown to be the
// task's own.

import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withEnv } from "./_helpers.ts";
import { cancelTask } from "../../src/tools/cancel-task.ts";
import { checkTask } from "../../src/tools/check-task.ts";
import { dispatch } from "../../src/tools/dispatch.ts";
import { isAlive, parseLstart } from "../../src/platform/spawn.ts";
import type { DB } from "../../src/db/client.ts";

let dir: string;
let root: string;
let cwd: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cempala-cancel-"));
  root = mkdtempSync(join(tmpdir(), "cempala-cancel-home-"));
  cwd = join(root, "w");
  mkdirSync(cwd, { recursive: true });
  writeFileSync(join(dir, "slow.js"), `setTimeout(() => console.log(JSON.stringify({ result: "finished" })), 60000);`);
});
afterEach(() => {
  for (const d of [dir, root]) { try { rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ } }
});

function insertRow(db: DB, id: string, fields: Record<string, unknown>) {
  const cols = { id, description: "work", cwd: "/w", via: "dispatch", created_at: Date.now(), status: "pending", ...fields };
  const keys = Object.keys(cols);
  db.run(`INSERT INTO tasks(${keys.join(", ")}) VALUES (${keys.map(() => "?").join(", ")})`, Object.values(cols) as never);
}

describe("cancel_task", () => {
  test("a task that never started is cancelled at once", withEnv(async (env) => {
    insertRow(env.db, "p", { status: "pending" });
    const r = await cancelTask(env.db, { task_id: "p", agent_id: "claude" });
    if (!r.ok) throw new Error(JSON.stringify(r));
    expect(r.data).toMatchObject({ status: "failed", cancelled: true });
    const c = checkTask(env.db, { task_id: "p" });
    if (!c.ok) throw new Error(JSON.stringify(c));
    expect(c.data.cancelled).toBe(true);
    expect(c.data.result).toContain("claude");
  }));

  test("a running dispatch is stopped, confirmed, and recorded as cancelled", withEnv(async (env) => {
    const agent = { exec_command: [process.execPath, join(dir, "slow.js")] };
    const cfg = {
      ...env.cfg,
      trust: { ...env.cfg.trust, home_root: root },
      agents: { codex: agent, claude: agent, antigravity: agent, opencode: agent },
    };
    const d = await dispatch(env.db, cfg, { target_agent: "codex", prompt: "go", cwd, wait_seconds: 1 });
    if (!d.ok || d.data.status !== "running") throw new Error(JSON.stringify(d));
    const pid = env.db.get<{ pid: number }>(`SELECT pid FROM tasks WHERE id = ?`, [d.data.task_id])!.pid;
    expect(isAlive(pid)).toBe(true);
    // The process identity is recorded in the background after launch (a
    // PowerShell call on Windows, slow on CI runners). Until it lands a
    // cancel is — correctly — unconfirmed; this test is about the confirmed
    // path, so wait for it the way a later caller would find it.
    const token = () => env.db.get<{ t: string | null }>(
      `SELECT pid_start_token AS t FROM tasks WHERE id = ?`, [d.data.task_id])?.t ?? null;
    for (let i = 0; i < 150 && token() === null; i++) await Bun.sleep(100);
    expect(token()).not.toBeNull();

    const r = await cancelTask(env.db, { task_id: d.data.task_id, agent_id: "claude" });
    if (!r.ok) throw new Error(JSON.stringify(r));
    // One assertion on the object, so a failure shows the detail saying why.
    expect(r.data).toMatchObject({ cancelled: true, status: "failed", terminated: true });
    // The killed process is this test's own child: until the runtime reaps
    // it, it is a zombie, which still answers kill(pid, 0). It has exited
    // (terminated: true above says so); give the reaping a moment.
    for (let i = 0; i < 30 && isAlive(pid); i++) await Bun.sleep(100);
    expect(isAlive(pid)).toBe(false);
    const c = checkTask(env.db, { task_id: d.data.task_id });
    if (!c.ok) throw new Error(JSON.stringify(c));
    expect(c.data.cancelled).toBe(true);
  }), 30_000);

  test("a pid that cannot be shown to be the task's is NEVER signalled", withEnv(async (env) => {
    // The live pid of this very test runner, recorded against a task that
    // "started" an hour ago: exactly what pid reuse looks like. Signalling
    // it would kill the runner — the test passing is the proof it wasn't.
    insertRow(env.db, "reused", {
      status: "running", pid: process.pid, pid_is_agent: 1, started_at: Date.now() - 3_600_000,
    });
    const r = await cancelTask(env.db, { task_id: "reused" });
    if (!r.ok) throw new Error(JSON.stringify(r));
    expect(r.data).toMatchObject({ status: "running", cancelled: false, cancel_requested: true });
    expect(r.data.detail).toContain("not signalled");
    expect(isAlive(process.pid)).toBe(true);
  }));

  test("an unconfirmed request wins whenever the row settles later — by any writer", withEnv(async (env) => {
    insertRow(env.db, "late", {
      status: "running", pid: process.pid, pid_is_agent: 1, started_at: Date.now() - 3_600_000,
    });
    await cancelTask(env.db, { task_id: "late" });
    // A settle that knows nothing about cancellation — any of the five
    // paths, the agent's own complete_task, or an older cempala binary.
    env.db.run(`UPDATE tasks SET status = 'completed', result = 'late answer', completed_at = ? WHERE id = 'late'`, [Date.now()]);
    const c = checkTask(env.db, { task_id: "late" });
    if (!c.ok) throw new Error(JSON.stringify(c));
    expect(c.data.status).toBe("failed");
    expect(c.data.cancelled).toBe(true);
    // Late output is attached, not discarded.
    expect(c.data.result).toContain("late answer");
  }));

  test("a run that already finished keeps its own result", withEnv(async (env) => {
    const out = join(dir, "done.log");
    writeFileSync(out, JSON.stringify({ result: "real answer" }) + "\n");
    insertRow(env.db, "done", {
      status: "running", pid: 2_147_483_000, pid_is_agent: 1, started_at: Date.now() - 1000, output_file: out,
    });
    const r = await cancelTask(env.db, { task_id: "done" });
    if (!r.ok) throw new Error(JSON.stringify(r));
    expect(r.data).toMatchObject({ status: "completed", cancelled: false, result: "real answer" });
  }));

  test("a settled task keeps its result; a never-run task and unknown ids are structured errors", withEnv(async (env) => {
    insertRow(env.db, "t", { status: "completed", result: "x" });
    const t = await cancelTask(env.db, { task_id: "t" });
    if (!t.ok) throw new Error(JSON.stringify(t));
    expect(t.data).toMatchObject({ status: "completed", cancelled: false, result: "x" });
    insertRow(env.db, "r", { status: "rejected", result: "denied" });
    const rj = await cancelTask(env.db, { task_id: "r" });
    expect(rj.ok).toBe(false);
    if (!rj.ok) expect(rj.code).toBe("invalid_state");
    const u = await cancelTask(env.db, { task_id: "nope" });
    expect(u.ok).toBe(false);
    if (!u.ok) expect(u.code).toBe("not_found");
  }));
});

describe("parseLstart", () => {
  test("parses ps lstart (C locale, local time), single- and double-digit days", () => {
    expect(parseLstart("Sun Nov 29 19:22:15 2026")).toBe(new Date(2026, 10, 29, 19, 22, 15).getTime());
    expect(parseLstart("Mon Feb  2 03:04:05 2026")).toBe(new Date(2026, 1, 2, 3, 4, 5).getTime());
    expect(parseLstart("garbage")).toBeNull();
    expect(parseLstart("Sun Xyz 29 19:22:15 2026")).toBeNull();
  });
});
