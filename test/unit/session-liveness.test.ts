// test/unit/session-liveness.test.ts
//
// A settled row is not proof its agent exited. check_task settles a run from
// the final event in its output, and an agent can call complete_task and keep
// going; while that agent is alive it still holds its session, and
// continue_task must not resume the session beside it.

import { describe, test, expect } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withEnv, CAN_SYMLINK } from "./_helpers.ts";
import type { AppConfig } from "../../src/config.ts";
import { dispatch } from "../../src/tools/dispatch.ts";
import { continueTask } from "../../src/tools/continue-task.ts";
import { checkTask } from "../../src/tools/check-task.ts";
import { sessionLiveRun } from "../../src/tools/session-liveness.ts";
import { completeTask } from "../../src/tools/complete-task.ts";
import { approvePath } from "../../src/tools/approve-path.ts";
import { canonicalize } from "../../src/security/paths.ts";
import type { DispatchContinuation } from "../../src/tools/dispatch.ts";
import { isAlive, processStartTime } from "../../src/platform/spawn.ts";

const POSIX = process.platform !== "win32";

/**
 * A fake Codex that prints its session id and its final result at once,
 * then stays alive while the `hold` file exists (up to 20 s) — the agent
 * that has said everything but not exited yet. With `background`, it also
 * leaves a `sleep` running in its process group and exits.
 */
function setup(base: AppConfig, opts: { background?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "cempala-slive-"));
  const root = mkdtempSync(join(tmpdir(), "cempala-slive-home-"));
  const cwd = join(root, "w");
  mkdirSync(cwd, { recursive: true });
  const hold = join(dir, "hold");
  const pidFile = join(dir, "agent.pid");
  const bgPidFile = join(dir, "bg.pid");
  writeFileSync(join(dir, "agent.js"),
    `const { existsSync, writeFileSync } = require("node:fs");
     console.log(JSON.stringify({ type: "thread.started", thread_id: "thread-live1" }));
     console.log(JSON.stringify({ result: "done" }));
     ${opts.background ? `const bg = require("node:child_process").spawn("sleep", ["10"], { stdio: "ignore" }); bg.unref();
     writeFileSync(${JSON.stringify(bgPidFile)}, String(bg.pid));` : ""}
     // Written after the final event, so a test that sees it knows the verdict is out.
     writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
     const t0 = Date.now();
     while (existsSync(${JSON.stringify(hold)}) && Date.now() - t0 < 20000) Bun.sleepSync(25);`);
  const agent = { exec_command: [process.execPath, join(dir, "agent.js")] };
  const cfg: AppConfig = {
    ...base,
    trust: { ...base.trust, home_root: root },
    agents: { codex: agent, claude: agent, antigravity: agent, opencode: agent },
  };
  return { cfg, cwd, hold, pidFile, bgPidFile, cleanup: () => { for (const d of [dir, root]) { try { rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ } } } };
}

async function until(cond: () => boolean, ms = 10_000) {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error("timed out waiting");
    await Bun.sleep(25);
  }
}

describe("continue_task and an agent that outlives its settled row", () => {
  test("before its start token is recorded, a live run this server holds still keeps the session busy", withEnv(async (env) => {
    const { cfg, cwd, hold, pidFile, cleanup } = setup(env.cfg);
    try {
      const first = await dispatch(env.db, cfg, { target_agent: "codex", prompt: "start", cwd, wait_seconds: 20 });
      if (!first.ok || first.data.status !== "completed") throw new Error(JSON.stringify(first));
      writeFileSync(hold, "");
      rmSync(pidFile, { force: true });
      const second = await continueTask(env.db, cfg, { task_id: first.data.task_id, prompt: "next", wait_seconds: 1 });
      if (!second.ok) throw new Error(JSON.stringify(second));
      await until(() => existsSync(pidFile));
      await until(() => { const c = checkTask(env.db, { task_id: second.data.task_id }); return c.ok && c.data.status === "completed"; });
      // As if the background identity lookup had not landed yet (it takes a
      // PowerShell start on Windows, seconds under load).
      await Bun.sleep(3_000);
      env.db.run(`UPDATE tasks SET pid_start_token = NULL, agent_pid = NULL, agent_pid_token = NULL WHERE id = ?`, [second.data.task_id]);

      const third = await continueTask(env.db, cfg, { task_id: second.data.task_id, prompt: "again", wait_seconds: 20 });
      expect(!third.ok && third.code).toBe("session_busy");
    } finally { rmSync(hold, { force: true }); cleanup(); }
  }), 60_000);

  test("settled by check_task from its final event while alive: session_busy until it exits", withEnv(async (env) => {
    const { cfg, cwd, hold, pidFile, cleanup } = setup(env.cfg);
    try {
      // The first run itself exits normally, so its session id is recorded.
      const first = await dispatch(env.db, cfg, { target_agent: "codex", prompt: "start", cwd, wait_seconds: 20 });
      if (!first.ok || first.data.status !== "completed") throw new Error(JSON.stringify(first));

      // A continuation that says everything, then lingers.
      writeFileSync(hold, "");
      rmSync(pidFile, { force: true });
      const second = await continueTask(env.db, cfg, { task_id: first.data.task_id, prompt: "next", wait_seconds: 1 });
      if (!second.ok) throw new Error(JSON.stringify(second));
      expect(second.data.status).toBe("running");
      await until(() => existsSync(pidFile));

      // check_task reads the final event and settles the row — the agent is still alive.
      await until(() => { const c = checkTask(env.db, { task_id: second.data.task_id }); return c.ok && c.data.status === "completed"; });
      const pid = Number(await Bun.file(pidFile).text());
      expect(isAlive(pid)).toBe(true);

      const third = await continueTask(env.db, cfg, { task_id: second.data.task_id, prompt: "again", wait_seconds: 20 });
      expect(!third.ok && third.code).toBe("session_busy");
      expect(!third.ok && third.error).toContain("still has a live process");

      // Once it exits, the session is free.
      rmSync(hold, { force: true });
      await until(() => !isAlive(pid));
      const fourth = await continueTask(env.db, cfg, { task_id: second.data.task_id, prompt: "again", wait_seconds: 20 });
      if (!fourth.ok) throw new Error(JSON.stringify(fourth));
      expect(fourth.data.status).toBe("completed");
    } finally { rmSync(hold, { force: true }); cleanup(); }
  }), 60_000);

  test.skipIf(!POSIX)("a background job the agent left in its process group does not hold the session", withEnv(async (env) => {
    const { cfg, cwd, bgPidFile, cleanup } = setup(env.cfg, { background: true });
    let bg = 0;
    try {
      const first = await dispatch(env.db, cfg, { target_agent: "codex", prompt: "start", cwd, wait_seconds: 20 });
      if (!first.ok || first.data.status !== "completed") throw new Error(JSON.stringify(first));
      bg = Number(await Bun.file(bgPidFile).text());
      // The agent is gone; the job it left in its process group is not.
      expect(isAlive(bg)).toBe(true);
      const next = await continueTask(env.db, cfg, { task_id: first.data.task_id, prompt: "next", wait_seconds: 20 });
      if (!next.ok) throw new Error(JSON.stringify(next));
      expect(next.data.status).toBe("completed");
    } finally { if (bg) { try { process.kill(bg); } catch { /* gone */ } } cleanup(); }
  }), 60_000);

  test("settled by its own complete_task while alive: older ancestors refused, an exact retry still a duplicate", withEnv(async (env) => {
    const { cfg, cwd, hold, pidFile, cleanup } = setup(env.cfg);
    try {
      const first = await dispatch(env.db, cfg, { target_agent: "codex", prompt: "start", cwd, wait_seconds: 20 });
      if (!first.ok || first.data.status !== "completed") throw new Error(JSON.stringify(first));
      writeFileSync(hold, "");
      rmSync(pidFile, { force: true });
      const req = { task_id: first.data.task_id, prompt: "next", request_key: "k-linger", wait_seconds: 1 };
      const second = await continueTask(env.db, cfg, req);
      if (!second.ok) throw new Error(JSON.stringify(second));
      await until(() => existsSync(pidFile));
      // The agent reports done itself, and keeps running.
      const done = completeTask(env.db, { task_id: second.data.task_id, status: "completed", result: "done" });
      expect(done.ok).toBe(true);
      // From the ancestor, with a fresh key: refused.
      const fresh = await continueTask(env.db, cfg, { task_id: first.data.task_id, prompt: "other", request_key: "k-fresh", wait_seconds: 20 });
      expect(!fresh.ok && fresh.code).toBe("session_busy");
      // The lingering continuation's own exact retry: its recorded answer.
      const retry = await continueTask(env.db, cfg, req);
      if (!retry.ok) throw new Error(JSON.stringify(retry));
      expect(retry.data.status).toBe("duplicate");
    } finally { rmSync(hold, { force: true }); cleanup(); }
  }), 60_000);

  test("a run that passed continue_task's check before the other settled is refused, records nothing, and keeps its key free", withEnv(async (env) => {
    const { cfg, cwd, hold, pidFile, cleanup } = setup(env.cfg);
    try {
      const first = await dispatch(env.db, cfg, { target_agent: "codex", prompt: "start", cwd, wait_seconds: 20 });
      if (!first.ok || first.data.status !== "completed") throw new Error(JSON.stringify(first));
      writeFileSync(hold, "");
      rmSync(pidFile, { force: true });
      const lingering = await continueTask(env.db, cfg, { task_id: first.data.task_id, prompt: "next", wait_seconds: 1 });
      if (!lingering.ok) throw new Error(JSON.stringify(lingering));
      await until(() => { const c = checkTask(env.db, { task_id: lingering.data.task_id }); return c.ok && c.data.status === "completed"; });
      // The state a continuation reaches after passing continue_task's
      // early check and pausing in dispatch while the other run started,
      // finished its output and was settled: call dispatch directly.
      const cont: DispatchContinuation = { resumeSessionId: "thread-live1", parentTaskId: first.data.task_id };
      // Two identical keyed requests at once: both refused, neither told
      // `duplicate` of work that never runs, and nothing recorded — no
      // provisional row anyone could claim or a retry could match.
      const late = await Promise.all([1, 2].map(() =>
        dispatch(env.db, cfg, { target_agent: "codex", prompt: "late", cwd, request_key: "k-late", wait_seconds: 20 }, cont)));
      for (const r of late) expect(!r.ok && r.code).toBe("session_busy");
      expect(env.db.get(`SELECT 1 FROM tasks WHERE description = 'late'`)).toBeNull();
      // Once the agent exits, the same request with the same key runs.
      const pid = Number(await Bun.file(pidFile).text());
      rmSync(hold, { force: true });
      await until(() => !isAlive(pid));
      const again = await dispatch(env.db, cfg, { target_agent: "codex", prompt: "late", cwd, request_key: "k-late", wait_seconds: 20 }, cont);
      if (!again.ok) throw new Error(JSON.stringify(again));
      expect(again.data.status).toBe("completed");
    } finally { rmSync(hold, { force: true }); cleanup(); }
  }), 60_000);
});

describe("reserving a continuation re-checks a session that changed during the probe", () => {
  test("an agent identified while the launcher's liveness was being read is caught", withEnv(async (env) => {
    const { cfg, cwd, cleanup } = setup(env.cfg);
    try {
      const me = await processStartTime(process.pid);
      expect(me).not.toBeNull();
      const first = await dispatch(env.db, cfg, { target_agent: "codex", prompt: "start", cwd, wait_seconds: 20 });
      if (!first.ok || first.data.status !== "completed") throw new Error(JSON.stringify(first));
      // A settled run in this session whose launcher is gone and whose agent
      // is not identified yet: nothing certain to block on, at first look.
      env.db.run(
        `INSERT INTO tasks(id, description, assigned_to, cwd, status, via, created_at, completed_at, agent_session_id, pid, pid_is_agent, pid_start_token)
         VALUES ('shim-run', 'x', 'codex', ?, 'completed', 'dispatch', 1, 1, 'thread-live1', 2147483000, 0, 't')`, [cwd]);
      // Right after the probe reads the rows, the launcher publishes its
      // agent — alive — and is gone: the handoff the probe would miss.
      let published = false;
      const db = {
        ...env.db,
        all: <T,>(sql: string, params?: unknown[]) => {
          const rows = env.db.all<T>(sql, params as never);
          if (!published && sql.includes("agent_session_id = ? OR id = ?")) {
            published = true;
            env.db.run(`UPDATE tasks SET agent_pid = ?, agent_pid_token = ? WHERE id = 'shim-run'`, [process.pid, me!.token]);
          }
          return rows;
        },
      };
      const cont: DispatchContinuation = { resumeSessionId: "thread-live1", parentTaskId: first.data.task_id };
      const r = await dispatch(db, cfg, { target_agent: "codex", prompt: "racing", cwd, wait_seconds: 20 }, cont);
      expect(published).toBe(true);
      expect(!r.ok && r.code).toBe("session_busy");
      expect(!r.ok && r.error).toContain("shim-run");
      expect(env.db.get(`SELECT 1 FROM tasks WHERE description = 'racing'`)).toBeNull();
    } finally { cleanup(); }
  }), 60_000);
});

describe("what a continuation decides after its liveness probe", () => {
  test("a path approval revoked during the probe is honoured", withEnv(async (env) => {
    const { cfg, cleanup } = setup(env.cfg);
    // Outside the home root, so it runs only while approved.
    const outside = mkdtempSync(join(tmpdir(), "cempala-slive-outside-"));
    try {
      const ok = approvePath(env.db, cfg, { agent_id: "claude", path: outside });
      if (!ok.ok) throw new Error(JSON.stringify(ok));
      const first = await dispatch(env.db, cfg, { target_agent: "codex", prompt: "start", cwd: outside, wait_seconds: 20 });
      if (!first.ok || first.data.status !== "completed") throw new Error(JSON.stringify(first));
      // The approval is withdrawn while the probe is reading the session.
      let revoked = false;
      const db = {
        ...env.db,
        all: <T,>(sql: string, params?: unknown[]) => {
          const rows = env.db.all<T>(sql, params as never);
          if (!revoked && sql.includes("agent_session_id = ? OR id = ?")) {
            revoked = true;
            env.db.run(`DELETE FROM approved_paths`);
          }
          return rows;
        },
      };
      const cont: DispatchContinuation = { resumeSessionId: "thread-live1", parentTaskId: first.data.task_id };
      const r = await dispatch(db, cfg, { target_agent: "codex", prompt: "after-revoke", cwd: outside, wait_seconds: 20 }, cont);
      expect(revoked).toBe(true);
      if (!r.ok) throw new Error(JSON.stringify(r));
      expect(r.data.status).toBe("needs_approval");
    } finally { rmSync(outside, { recursive: true, force: true }); cleanup(); }
  }), 60_000);

  test.skipIf(!POSIX || !CAN_SYMLINK)("a directory symlink retargeted during the probe: the run goes where it points now", withEnv(async (env) => {
    const { cfg, cwd, cleanup } = setup(env.cfg);
    try {
      const a = join(cwd, "a"), b = join(cwd, "b"), link = join(cwd, "link");
      mkdirSync(a); mkdirSync(b);
      symlinkSync(a, link);
      const first = await dispatch(env.db, cfg, { target_agent: "codex", prompt: "start", cwd: link, wait_seconds: 20 });
      if (!first.ok || first.data.status !== "completed") throw new Error(JSON.stringify(first));
      let moved = false;
      const db = {
        ...env.db,
        all: <T,>(sql: string, params?: unknown[]) => {
          const rows = env.db.all<T>(sql, params as never);
          if (!moved && sql.includes("agent_session_id = ? OR id = ?")) {
            moved = true;
            unlinkSync(link);
            symlinkSync(b, link);
          }
          return rows;
        },
      };
      const cont: DispatchContinuation = { resumeSessionId: "thread-live1", parentTaskId: first.data.task_id };
      const r = await dispatch(db, cfg, { target_agent: "codex", prompt: "after-move", cwd: link, wait_seconds: 20 }, cont);
      expect(moved).toBe(true);
      if (!r.ok || r.data.status !== "completed") throw new Error(JSON.stringify(r));
      const row = env.db.get<{ cwd: string }>(`SELECT cwd FROM tasks WHERE id = ?`, [r.data.task_id]);
      expect(row?.cwd).toBe(canonicalize(b));
    } finally { cleanup(); }
  }), 60_000);

  test("an exact keyed retry that finds its own original running is answered as the duplicate", withEnv(async (env) => {
    const { cfg, cwd, cleanup } = setup(env.cfg);
    try {
      const token = (await processStartTime(process.pid))?.token;
      expect(token).toBeDefined();
      const first = await dispatch(env.db, cfg, { target_agent: "codex", prompt: "start", cwd, wait_seconds: 20 });
      if (!first.ok || first.data.status !== "completed") throw new Error(JSON.stringify(first));
      const cont: DispatchContinuation = { resumeSessionId: "thread-live1", parentTaskId: first.data.task_id };
      // The request's fingerprint, taken from an identical request under another key.
      const model = await dispatch(env.db, cfg, { target_agent: "codex", prompt: "next", cwd, request_key: "k-model", wait_seconds: 20 }, cont);
      if (!model.ok || model.data.status !== "completed") throw new Error(JSON.stringify(model));
      const fp = env.db.get<{ f: string }>(`SELECT request_fingerprint AS f FROM tasks WHERE id = ?`, [model.data.task_id])!.f;
      // The retry's first key lookup has already missed when its probe reads
      // the session; at that moment the original attempt is recorded and its
      // agent is running (this process stands in for it).
      let started = false;
      const db = {
        ...env.db,
        all: <T,>(sql: string, params?: unknown[]) => {
          if (!started && sql.includes("agent_session_id = ? OR id = ?")) {
            started = true;
            env.db.run(
              `INSERT INTO tasks(id, description, created_by, assigned_to, cwd, status, via, created_at, started_at, request_key, request_fingerprint, agent_session_id, parent_task_id, pid, pid_is_agent, pid_start_token)
               VALUES ('winner', 'next', NULL, 'codex', ?, 'running', 'dispatch', 1, 1, 'k-exact', ?, 'thread-live1', ?, ?, 1, ?)`,
              [canonicalize(cwd), fp, first.data.task_id, process.pid, token!]);
          }
          return env.db.all<T>(sql, params as never);
        },
      };
      const r = await dispatch(db, cfg, { target_agent: "codex", prompt: "next", cwd, request_key: "k-exact", wait_seconds: 20 }, cont);
      expect(started).toBe(true);
      if (!r.ok) throw new Error(JSON.stringify(r));
      expect(r.data.status).toBe("duplicate");
      expect(r.data.task_id).toBe("winner");
    } finally { cleanup(); }
  }), 60_000);

  test("an exact keyed retry racing its own original, which starts and lingers, is a duplicate", withEnv(async (env) => {
    const { cfg, cwd, hold, cleanup } = setup(env.cfg);
    try {
      const first = await dispatch(env.db, cfg, { target_agent: "codex", prompt: "start", cwd, wait_seconds: 20 });
      if (!first.ok || first.data.status !== "completed") throw new Error(JSON.stringify(first));
      writeFileSync(hold, "");
      const req = { task_id: first.data.task_id, prompt: "next", request_key: "k-exact", wait_seconds: 1 };
      const both = await Promise.all([continueTask(env.db, cfg, req), continueTask(env.db, cfg, req)]);
      for (const r of both) if (!r.ok) throw new Error(JSON.stringify(r));
      const statuses = both.map((r) => (r.ok ? r.data.status : "")).sort();
      expect(statuses).toEqual(["duplicate", "running"]);
    } finally { rmSync(hold, { force: true }); cleanup(); }
  }), 60_000);
});

describe("sessionLiveRun", () => {
  const add = (db: import("../../src/db/client.ts").DB, id: string, fields: Record<string, unknown>) => {
    const cols = ["id", "description", "assigned_to", "cwd", "status", "via", "created_at", "completed_at", "agent_session_id", ...Object.keys(fields)];
    const vals = [id, "x", "codex", "/w", "completed", "dispatch", Date.now(), Date.now(), "sess-x", ...Object.values(fields)];
    db.run(`INSERT INTO tasks(${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`, vals as never);
  };
  /** This process's own start token. Required: a platform that cannot read it must fail here, not pass silently. */
  async function myToken(): Promise<string> {
    const me = await processStartTime(process.pid);
    expect(me).not.toBeNull();
    return me!.token;
  }

  test("a live process with a matching start token holds the session; a reused pid does not", withEnv(async (env) => {
    const token = await myToken();
    add(env.db, "reused", { pid: process.pid, pid_is_agent: 1, pid_start_token: "not-this-process" });
    expect((await sessionLiveRun(env.db, "sess-x", "reused")).live).toBeUndefined();
    add(env.db, "live", { pid: process.pid, pid_is_agent: 1, pid_start_token: token });
    expect((await sessionLiveRun(env.db, "sess-x", "reused")).live).toEqual({ id: "live", pid: process.pid });
  }));

  test("a run with no recorded start token is unknown and does not block", withEnv(async (env) => {
    add(env.db, "legacy", { pid: process.pid });
    expect((await sessionLiveRun(env.db, "sess-x", "legacy")).live).toBeUndefined();
  }));

  test("a live launcher counts before its agent is identified; an identified agent counts after the launcher is gone", withEnv(async (env) => {
    const token = await myToken();
    add(env.db, "shim-live", { pid: process.pid, pid_is_agent: 0, pid_start_token: token });
    expect((await sessionLiveRun(env.db, "sess-x", "shim-live")).live).toEqual({ id: "shim-live", pid: process.pid });
    env.db.run(`DELETE FROM tasks WHERE id = 'shim-live'`);
    // Launcher gone (a pid that cannot exist), agent never identified: unknown.
    add(env.db, "shim-gone", { pid: 2_147_483_000, pid_is_agent: 0, pid_start_token: "t" });
    expect((await sessionLiveRun(env.db, "sess-x", "shim-gone")).live).toBeUndefined();
    // Launcher gone, agent identified and alive.
    add(env.db, "shim-known", { pid: 2_147_483_001, pid_is_agent: 0, pid_start_token: "t", agent_pid: process.pid, agent_pid_token: token });
    expect((await sessionLiveRun(env.db, "sess-x", "shim-gone")).live).toEqual({ id: "shim-known", pid: process.pid });
  }));
});
