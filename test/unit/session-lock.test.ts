// test/unit/session-lock.test.ts
//
// One active run per agent session, enforced by the database rather than by
// continue_task's read alone. That read happens before dispatch inserts the
// new row, and a worktree continuation awaits git work in between, so two
// continuations of one session could both pass it and both resume the
// session. The unique index ACTIVE_SESSION_INDEX_SQL makes the insert the
// check; these tests pin each way the race can arrive.

import { describe, test, expect } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withEnv } from "./_helpers.ts";
import type { AppConfig } from "../../src/config.ts";
import { openDatabase } from "../../src/db/client.ts";
import { dispatch } from "../../src/tools/dispatch.ts";
import { continueTask } from "../../src/tools/continue-task.ts";
import { createTask } from "../../src/tools/create-task.ts";
import { claimTask } from "../../src/tools/claim-task.ts";
import { resolveExecutable } from "../../src/platform/spawn.ts";

// Spelled out rather than imported, so this file also loads against a build
// without the index and shows the race there.
const ACTIVE_SESSION_INDEX_NAME = "idx_tasks_active_session";
const HAS_GIT = resolveExecutable("git") !== null;

function git(cwd: string, ...args: string[]): void {
  const r = Bun.spawnSync({ cmd: ["git", ...args], cwd, stdout: "pipe", stderr: "pipe" });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
}

/**
 * A home root with a work folder and a fake Codex that prints a session id.
 * While the `hold` file exists the agent does not finish (up to 20 s), so a
 * test can keep the winning run active until the losing call has returned —
 * otherwise a fast agent could finish first and free the session, and the
 * race these tests are about would never happen.
 */
function setup(base: AppConfig) {
  const dir = mkdtempSync(join(tmpdir(), "cempala-lock-"));
  const root = mkdtempSync(join(tmpdir(), "cempala-lock-home-"));
  const cwd = join(root, "w");
  mkdirSync(cwd, { recursive: true });
  const hold = join(dir, "hold");
  writeFileSync(join(dir, "agent.js"),
    `const { existsSync } = require("node:fs");
     console.log(JSON.stringify({ type: "thread.started", thread_id: "thread-lock1" }));
     const t0 = Date.now();
     while (existsSync(${JSON.stringify(hold)}) && Date.now() - t0 < 20000) Bun.sleepSync(25);
     console.log(JSON.stringify({ result: "done" }));`);
  const agent = { exec_command: [process.execPath, join(dir, "agent.js")] };
  const cfg: AppConfig = {
    ...base,
    trust: { ...base.trust, home_root: root },
    // Worktrees are made beside the database, which must be inside the home.
    server: { db_path: join(root, ".cempala", "cempala.db"), output_dir: join(root, ".cempala", "outputs") },
    agents: { codex: agent, claude: agent, antigravity: agent, opencode: agent },
  };
  return { cfg, cwd, root, hold, cleanup: () => { for (const d of [dir, root]) { try { rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ } } } };
}

const hasIndex = (db: { get<T>(sql: string, p?: unknown[]): T | undefined }) =>
  !!db.get(`SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = ?`, [ACTIVE_SESSION_INDEX_NAME]);

describe("one active run per agent session, enforced at insert", () => {
  test("a fresh database has the index", withEnv(async (env) => {
    expect(hasIndex(env.db)).toBe(true);
  }));

  test.skipIf(!HAS_GIT)("two worktree continuations started together: one runs, the other is session_busy", withEnv(async (env) => {
    const { cfg, root, hold, cleanup } = setup(env.cfg);
    try {
      const repo = join(root, "proj");
      mkdirSync(repo);
      git(repo, "init", "-q", "-b", "main");
      git(repo, "-c", "user.email=t@e.invalid", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "x");
      const first = await dispatch(env.db, cfg, { target_agent: "codex", prompt: "work", cwd: repo, isolation: "worktree", wait_seconds: 20 });
      if (!first.ok || first.data.status !== "completed") throw new Error(JSON.stringify(first));

      // Both calls pass continue_task's read before either inserts: dispatch
      // awaits the worktree checks in between. Distinct keys, so neither is
      // a retry of the other.
      // The winner's agent is held until the loser has answered.
      writeFileSync(hold, "");
      const release = () => rmSync(hold, { force: true });
      const [a, b] = await Promise.all([
        continueTask(env.db, cfg, { task_id: first.data.task_id, prompt: "one", request_key: "k-a", wait_seconds: 20 }).finally(release),
        continueTask(env.db, cfg, { task_id: first.data.task_id, prompt: "two", request_key: "k-b", wait_seconds: 20 }).finally(release),
      ]);
      const codes = [a, b].map((r) => (r.ok ? "ok" : r.code)).sort();
      expect(codes).toEqual(["ok", "session_busy"]);
      const runs = env.db.get<{ n: number }>(
        `SELECT COUNT(*) AS n FROM tasks WHERE parent_task_id = ? AND status NOT IN ('rejected', 'needs_approval')`,
        [first.data.task_id]);
      expect(runs?.n).toBe(1);

      // The refused key recorded nothing, so it is free to use once the
      // session is idle again.
      const later = await continueTask(env.db, cfg, {
        task_id: first.data.task_id, prompt: "two", request_key: (a.ok ? "k-b" : "k-a"), wait_seconds: 20,
      });
      expect(later.ok).toBe(true);
    } finally { cleanup(); }
  }), 60_000);

  test("a run inserted by another server process blocks this one's insert", withEnv(async (env) => {
    const { cfg, cwd, cleanup } = setup(env.cfg);
    const other = openDatabase(env.cfg.server.db_path);
    try {
      const first = await dispatch(env.db, cfg, { target_agent: "codex", prompt: "start", cwd, wait_seconds: 20 });
      if (!first.ok || first.data.status !== "completed") throw new Error(JSON.stringify(first));
      // Another server's continuation, already in flight on its own
      // connection. Calling dispatch directly skips continue_task's read, as
      // a call that passed it a moment before this row landed would.
      other.run(
        `INSERT INTO tasks(id, description, assigned_to, cwd, status, via, created_at, agent_session_id, parent_task_id)
         VALUES ('elsewhere', 'x', 'codex', ?, 'running', 'dispatch', 1, 'thread-lock1', ?)`,
        [cwd, first.data.task_id]);
      const r = await dispatch(env.db, cfg,
        { target_agent: "codex", prompt: "next", cwd, wait_seconds: 20 },
        { resumeSessionId: "thread-lock1", parentTaskId: first.data.task_id });
      expect(!r.ok && r.code).toBe("session_busy");
      expect(!r.ok && r.error).toContain("elsewhere");
      const active = env.db.get<{ n: number }>(
        `SELECT COUNT(*) AS n FROM tasks WHERE agent_session_id = 'thread-lock1' AND status IN ('pending', 'claimed', 'running')`);
      expect(active?.n).toBe(1);
    } finally { other.close(); cleanup(); }
  }), 60_000);

  test.skipIf(!HAS_GIT)("an exact retry racing its own first attempt is a duplicate, not session_busy", withEnv(async (env) => {
    const { cfg, root, hold, cleanup } = setup(env.cfg);
    try {
      const repo = join(root, "proj");
      mkdirSync(repo);
      git(repo, "init", "-q", "-b", "main");
      git(repo, "-c", "user.email=t@e.invalid", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "x");
      const first = await dispatch(env.db, cfg, { target_agent: "codex", prompt: "work", cwd: repo, isolation: "worktree", wait_seconds: 20 });
      if (!first.ok || first.data.status !== "completed") throw new Error(JSON.stringify(first));
      // Same key, same request: both miss each other at the key lookup and
      // collide at insert, where SQLite may name the session index first.
      const req = { task_id: first.data.task_id, prompt: "again", request_key: "k-same", wait_seconds: 20 };
      writeFileSync(hold, "");
      const release = () => rmSync(hold, { force: true });
      const both = await Promise.all([
        continueTask(env.db, cfg, req).finally(release),
        continueTask(env.db, cfg, req).finally(release),
      ]);
      for (const r of both) if (!r.ok) throw new Error(JSON.stringify(r));
      const statuses = both.map((r) => (r.ok ? r.data.status : "error"));
      expect(statuses.filter((s) => s === "duplicate").length).toBe(1);
      expect(statuses.filter((s) => s !== "duplicate").length).toBe(1);
    } finally { cleanup(); }
  }), 60_000);

  test("a continuation whose capture folder cannot be made is settled, and frees its session", withEnv(async (env) => {
    const { cfg, cwd, root, cleanup } = setup(env.cfg);
    try {
      const first = await dispatch(env.db, cfg, { target_agent: "codex", prompt: "start", cwd, wait_seconds: 20 });
      if (!first.ok || first.data.status !== "completed") throw new Error(JSON.stringify(first));
      const blocker = join(root, "not-a-dir");
      writeFileSync(blocker, "");
      const broken: AppConfig = { ...cfg, server: { ...cfg.server, output_dir: join(blocker, "outputs") } };
      const bad = await continueTask(env.db, broken, { task_id: first.data.task_id, prompt: "next", wait_seconds: 20 });
      expect(!bad.ok && bad.code).toBe("capture_failed");
      // Nothing started, so no enforcement is claimed for it.
      const row = env.db.get<{ status: string; network_enforcement: string | null; started_at: number | null }>(
        `SELECT status, network_enforcement, started_at FROM tasks WHERE parent_task_id = ? ORDER BY created_at DESC LIMIT 1`,
        [first.data.task_id]);
      expect(row).toEqual({ status: "failed", network_enforcement: null, started_at: null });
      const good = await continueTask(env.db, cfg, { task_id: first.data.task_id, prompt: "next", wait_seconds: 20 });
      expect(good.ok).toBe(true);
    } finally { cleanup(); }
  }), 60_000);

  test("a capture failure that loses to a cancel claims no enforcement either", withEnv(async (env) => {
    const { cfg, cwd, root, cleanup } = setup(env.cfg);
    try {
      const blocker = join(root, "not-a-dir");
      writeFileSync(blocker, "");
      const broken: AppConfig = { ...cfg, server: { ...cfg.server, output_dir: join(blocker, "outputs") } };
      // Settle the row as cancelled at the exact moment the cleanup looks
      // at it, so the cleanup's pending-guarded write loses.
      const db = {
        ...env.db,
        get: <T,>(sql: string, params?: unknown[]) => {
          if (sql.includes("SELECT via FROM tasks") && params) {
            env.db.run(`UPDATE tasks SET status = 'failed', cancelled_at = 1, completed_at = 1, result = 'cancelled' WHERE id = ?`, [params[0] as string]);
          }
          return env.db.get<T>(sql, params as never);
        },
      };
      const r = await dispatch(db, broken, { target_agent: "codex", prompt: "go", cwd, wait_seconds: 5 });
      expect(!r.ok && r.code).toBe("capture_failed");
      expect(JSON.stringify(r)).not.toContain("sandboxed");
      expect(!r.ok && r.error).toContain("already failed");
    } finally { cleanup(); }
  }), 60_000);

  test("a mailbox task whose capture folder cannot be made stays queued and claimable", withEnv(async (env) => {
    const { cfg, cwd, root, cleanup } = setup(env.cfg);
    try {
      const blocker = join(root, "not-a-dir");
      writeFileSync(blocker, "");
      const broken: AppConfig = { ...cfg, server: { ...cfg.server, output_dir: join(blocker, "outputs") } };
      const r = await createTask(env.db, broken, { description: "work", created_by: "me", assigned_to: "codex", cwd });
      if (!r.ok) throw new Error(JSON.stringify(r));
      expect("delivery" in r.data && r.data.delivery).toBe("queued");
      const claimed = claimTask(env.db, { task_id: r.data.task_id, agent_id: "codex" });
      expect(claimed.ok).toBe(true);
    } finally { cleanup(); }
  }), 60_000);

  test("a row colliding on both its request key and its session is refused as a session collision", withEnv(async (env) => {
    // Why dispatch consults the key before answering session_busy: the
    // session trigger fires before the key index is checked, so an exact
    // retry that collides on both reaches dispatch as a session collision.
    const add = () => env.db.run(
      `INSERT INTO tasks(id, description, created_by, assigned_to, cwd, status, via, created_at, agent_session_id, request_key)
       VALUES (?, 'x', 'claude', 'codex', '/w', 'pending', 'dispatch', 1, 'sess-both', 'k-both')`, [crypto.randomUUID()]);
    add();
    expect(add).toThrow(/agent_session_id/);
  }));

  test("before the index can be built, the triggers still guard every session and let the old pair settle", withEnv(async (env) => {
    env.db.run(`DROP INDEX ${ACTIVE_SESSION_INDEX_NAME}`);
    const add = (id: string, session: string, status = "running") => env.db.run(
      `INSERT INTO tasks(id, description, assigned_to, cwd, status, via, created_at, agent_session_id)
       VALUES (?, 'x', 'codex', '/w', ?, 'dispatch', 1, ?)`, [id, status, session]);
    // A pair an older build left behind, bypassing the guard.
    env.db.run(`DROP TRIGGER tasks_one_active_session_insert`);
    add("dup-a", "sess-dup");
    add("dup-b", "sess-dup");
    const reopened = openDatabase(env.cfg.server.db_path);
    try {
      expect(hasIndex(reopened)).toBe(false);
      // Any other session is protected on this same connection, now.
      add("other-1", "sess-other");
      expect(() => reopened.run(
        `INSERT INTO tasks(id, description, assigned_to, cwd, status, via, created_at, agent_session_id)
         VALUES ('other-2', 'x', 'codex', '/w', 'pending', 'dispatch', 1, 'sess-other')`)).toThrow(/agent_session_id/);
      // A finished row cannot be revived into a busy session either.
      add("other-old", "sess-other", "completed");
      expect(() => reopened.run(`UPDATE tasks SET status = 'running' WHERE id = 'other-old'`)).toThrow(/agent_session_id/);
      // The old pair can still move on and settle.
      reopened.run(`UPDATE tasks SET status = 'claimed' WHERE id = 'dup-a'`);
      reopened.run(`UPDATE tasks SET status = 'failed', completed_at = 2 WHERE id = 'dup-b'`);
      // A third run of that session is refused while one is still active.
      expect(() => reopened.run(
        `INSERT INTO tasks(id, description, assigned_to, cwd, status, via, created_at, agent_session_id)
         VALUES ('dup-c', 'x', 'codex', '/w', 'pending', 'dispatch', 1, 'sess-dup')`)).toThrow(/agent_session_id/);
    } finally { reopened.close(); }
  }));

  test("a database already holding a duplicate pair still opens, and gets the index once they settle", withEnv(async (env) => {
    const path = env.cfg.server.db_path;
    env.db.run(`DROP INDEX ${ACTIVE_SESSION_INDEX_NAME}`);
    env.db.run(`DROP TRIGGER tasks_one_active_session_insert`);
    for (const id of ["dup-a", "dup-b"]) {
      env.db.run(
        `INSERT INTO tasks(id, description, assigned_to, cwd, status, via, created_at, agent_session_id)
         VALUES (?, 'x', 'codex', '/w', 'running', 'dispatch', 1, 'sess-dup')`, [id]);
    }
    const reopened = openDatabase(path);
    try {
      expect(hasIndex(reopened)).toBe(false);
      reopened.run(`UPDATE tasks SET status = 'failed', completed_at = 2 WHERE id = 'dup-b'`);
    } finally { reopened.close(); }
    const again = openDatabase(path);
    try { expect(hasIndex(again)).toBe(true); } finally { again.close(); }
  }));
});
