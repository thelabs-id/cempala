// test/unit/launch-failure.test.ts
//
// A launch that throws starts no agent, so no restriction was applied to
// anything. The reply and the row must say so (network_enforcement null)
// rather than report the sandbox the run would have had.

import { describe, test, expect } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withEnv } from "./_helpers.ts";
import type { AppConfig } from "../../src/config.ts";
import { dispatch, executeTaskRow } from "../../src/tools/dispatch.ts";
import { canonicalize } from "../../src/security/paths.ts";
import { createTask } from "../../src/tools/create-task.ts";
import { checkTask } from "../../src/tools/check-task.ts";
import { continueTask } from "../../src/tools/continue-task.ts";
import { openDatabase } from "../../src/db/client.ts";

/**
 * A home root with a work folder, a fake agent, and an output_dir that is an
 * existing regular file: the folder "exists", so it is not created, and
 * opening the capture file inside it makes the launch throw.
 */
function setup(base: AppConfig) {
  const dir = mkdtempSync(join(tmpdir(), "cempala-lf-"));
  const root = mkdtempSync(join(tmpdir(), "cempala-lf-home-"));
  const cwd = join(root, "w");
  mkdirSync(cwd, { recursive: true });
  writeFileSync(join(dir, "agent.js"), `console.log(JSON.stringify({ result: "done" }));`);
  const notADir = join(root, "outputs-is-a-file");
  writeFileSync(notADir, "");
  const agent = { exec_command: [process.execPath, join(dir, "agent.js")] };
  const cfg: AppConfig = {
    ...base,
    trust: { ...base.trust, home_root: root },
    server: { ...base.server, output_dir: notADir },
    agents: { codex: agent, claude: agent, antigravity: agent, opencode: agent },
  };
  return { cfg, cwd, cleanup: () => { for (const d of [dir, root]) { try { rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ } } } };
}

/** Configs whose fake Codex prints a session id: one that launches, one whose launch throws. */
function sessionAgents(cfg: AppConfig, cwd: string, thread: string) {
  const script = join(cwd, "..", `${thread}.js`);
  writeFileSync(script, `console.log(JSON.stringify({ type: "thread.started", thread_id: ${JSON.stringify(thread)} }));
    console.log(JSON.stringify({ result: "done" }));`);
  const agent = { exec_command: [process.execPath, script] };
  const good: AppConfig = { ...cfg, server: { ...cfg.server, output_dir: join(cwd, "..", "outputs") }, agents: { ...cfg.agents, codex: agent } };
  const bad: AppConfig = { ...cfg, agents: { ...cfg.agents, codex: agent } };
  return { good, bad };
}

type Row = { status: string; network_enforcement: string | null; read_only_enforcement: string | null; started_at: number | null; result: string | null };
const rowOf = (env: { db: import("../../src/db/client.ts").DB }, id: string) =>
  env.db.get<Row>(`SELECT status, network_enforcement, read_only_enforcement, started_at, result FROM tasks WHERE id = ?`, [id]);

describe("a launch that throws claims no enforcement", () => {
  test("dispatch: failed, network_enforcement null, and the row agrees", withEnv(async (env) => {
    const { cfg, cwd, cleanup } = setup(env.cfg);
    try {
      const r = await dispatch(env.db, cfg, { target_agent: "codex", prompt: "go", cwd, read_only: true, wait_seconds: 5 });
      if (!r.ok) throw new Error(JSON.stringify(r));
      expect(r.data.status).toBe("failed");
      if (r.data.status !== "failed") return;
      expect(r.data.network_enforcement).toBeNull();
      expect(r.data.read_only_enforcement).toBeUndefined();
      expect(r.data.result).toContain("spawn failed");
      const row = rowOf(env, r.data.task_id);
      expect(row?.status).toBe("failed");
      expect(row?.network_enforcement).toBeNull();
      expect(row?.read_only_enforcement).toBeNull();
      // The launch was attempted: that is what started_at records.
      expect(row?.started_at).not.toBeNull();
      // check_task reads the same.
      const c = checkTask(env.db, { task_id: r.data.task_id });
      if (!c.ok) throw new Error(JSON.stringify(c));
      expect(c.data.network_enforcement).toBeNull();
      expect(c.data.read_only_enforcement).toBeNull();
    } finally { cleanup(); }
  }), 30_000);

  test("create_task: delivered and failed, with network_enforcement null", withEnv(async (env) => {
    const { cfg, cwd, cleanup } = setup(env.cfg);
    try {
      const r = await createTask(env.db, cfg, { description: "work", created_by: "me", assigned_to: "codex", cwd });
      if (!r.ok) throw new Error(JSON.stringify(r));
      if (!("delivery" in r.data)) throw new Error(JSON.stringify(r));
      expect(r.data.status).toBe("failed");
      expect(r.data.delivery).toBe("dispatched");
      if (r.data.delivery !== "dispatched") return;
      expect(r.data.network_enforcement).toBeNull();
      expect(rowOf(env, r.data.task_id)?.network_enforcement).toBeNull();
    } finally { cleanup(); }
  }), 30_000);

  test("a run that did start keeps reporting what was enforced", withEnv(async (env) => {
    const { cfg, cwd, cleanup } = setup(env.cfg);
    try {
      const ok: AppConfig = { ...cfg, server: { ...cfg.server, output_dir: join(cwd, "..", "outputs") } };
      const r = await dispatch(env.db, ok, { target_agent: "codex", prompt: "go", cwd, wait_seconds: 20 });
      if (!r.ok) throw new Error(JSON.stringify(r));
      expect(r.data.status).toBe("completed");
      if (r.data.status !== "completed") return;
      expect(r.data.network_enforcement).not.toBeNull();
      expect(rowOf(env, r.data.task_id)?.network_enforcement).toBe(r.data.network_enforcement);
    } finally { cleanup(); }
  }), 30_000);

  test("enforcement is recorded only with the pid, never during the launch", withEnv(async (env) => {
    const { cfg, cwd, cleanup } = setup(env.cfg);
    try {
      const ok: AppConfig = { ...cfg, server: { ...cfg.server, output_dir: join(cwd, "..", "outputs") } };
      let beforePublish: { network_enforcement: string | null; read_only_enforcement: string | null; status: string } | undefined;
      const db = {
        ...env.db,
        run: (sql: string, params?: unknown[]) => {
          if (sql.includes("SET pid = ?") && params) {
            const id = params[params.length - 1] as string;
            beforePublish = env.db.get(`SELECT status, network_enforcement, read_only_enforcement FROM tasks WHERE id = ?`, [id]);
          }
          return env.db.run(sql, params as never);
        },
      };
      const r = await dispatch(db, ok, { target_agent: "codex", prompt: "go", cwd, read_only: true, wait_seconds: 20 });
      if (!r.ok) throw new Error(JSON.stringify(r));
      expect(beforePublish).toEqual({ status: "running", network_enforcement: null, read_only_enforcement: null });
      const row = rowOf(env, r.data.task_id);
      expect(row?.network_enforcement).not.toBeNull();
      expect(row?.read_only_enforcement).not.toBeNull();
    } finally { cleanup(); }
  }), 30_000);

  test("upgrading clears the planned enforcement older builds left on launch failures, and nothing else", withEnv(async (env) => {
    const add = (id: string, result: string, pid: number | null, status = "failed", exit: number | null = -1) => env.db.run(
      `INSERT INTO tasks(id, description, assigned_to, cwd, status, via, created_at, started_at, completed_at, result, exit_code, pid, network_enforcement, read_only_enforcement)
       VALUES (?, 'x', 'codex', '/w', ?, 'dispatch', 1, 1, 2, ?, ?, ?, 'sandboxed', 'sandboxed')`, [id, status, result, exit, pid]);
    add("old-spawn", "spawn failed: ENOENT", null);
    add("old-cancelled", "cancelled — output that arrived after the cancel request: spawn failed: ENOENT", null);
    add("ran-and-failed", "spawn failed: looks similar, but a pid was published", 4242);
    add("ordinary", "boom", null);
    add("done", "spawn failed: in a completed result's text", null, "completed");
    // An agent's own complete_task with a lookalike result: no exit code.
    add("lookalike", "spawn failed: says the agent, in its own words", null, "failed", null);
    const reopened = openDatabase(env.cfg.server.db_path);
    try {
      const enf = (id: string) => reopened.get<{ n: string | null; r: string | null; s: number | null }>(
        `SELECT network_enforcement AS n, read_only_enforcement AS r, started_at AS s FROM tasks WHERE id = ?`, [id]);
      expect(enf("old-spawn")).toEqual({ n: null, r: null, s: 1 });
      expect(enf("old-cancelled")).toEqual({ n: null, r: null, s: 1 });
      for (const id of ["ran-and-failed", "ordinary", "done", "lookalike"]) expect(enf(id)).toEqual({ n: "sandboxed", r: "sandboxed", s: 1 });
    } finally { reopened.close(); }
  }));

  test("upgrading clears the session id of a failed launch, so an older build cannot resume the session through it", withEnv(async (env) => {
    const add = (id: string, result: string, pid: number | null, session: string) => env.db.run(
      `INSERT INTO tasks(id, description, assigned_to, cwd, status, via, created_at, started_at, completed_at, result, exit_code, pid, agent_session_id, read_only_enforcement)
       VALUES (?, 'x', 'codex', '/w', 'failed', 'dispatch', 1, 1, 2, ?, -1, ?, ?, 'tools_only')`, [id, result, pid, session]);
    add("spawn-failed", "spawn failed: ENOENT", null, "S-old-1");
    add("capture-failed", "could not prepare the output capture in /x: EACCES", null, "S-old-2");
    add("ran", "spawn failed: looks similar, but a pid was published", 4242, "S-old-3");
    const reopened = openDatabase(env.cfg.server.db_path);
    try {
      const session = (id: string) => reopened.get<{ s: string | null }>(`SELECT agent_session_id AS s FROM tasks WHERE id = ?`, [id])?.s;
      expect(session("spawn-failed")).toBeNull();
      expect(session("capture-failed")).toBeNull();
      expect(session("ran")).toBe("S-old-3");
      // What an older build reads to judge read-only no longer leads anywhere:
      // with no session id and no capture, it answers not_resumable.
    } finally { reopened.close(); }
  }));

  test("a continuation whose launch failed keeps its session's read-only limit", withEnv(async (env) => {
    const { cfg, cwd, cleanup } = setup(env.cfg);
    try {
      const { good, bad } = sessionAgents(cfg, cwd, "thread-lf1");
      const first = await dispatch(env.db, good, { target_agent: "codex", prompt: "start", cwd, read_only: true, wait_seconds: 20 });
      if (!first.ok || first.data.status !== "completed") throw new Error(JSON.stringify(first));
      const failed = await continueTask(env.db, bad, { task_id: first.data.task_id, prompt: "next", wait_seconds: 5 });
      if (!failed.ok || failed.data.status !== "failed") throw new Error(JSON.stringify(failed));
      expect(failed.data.network_enforcement).toBeNull();
      // Its null enforcement is not read as "no restrictions".
      const widen = await continueTask(env.db, good, { task_id: failed.data.task_id, prompt: "write please", read_only: false, wait_seconds: 5 });
      expect(!widen.ok && widen.code).toBe("continuation_widens");
      const again = await continueTask(env.db, good, { task_id: failed.data.task_id, prompt: "next", wait_seconds: 20 });
      if (!again.ok || again.data.status !== "completed") throw new Error(JSON.stringify(again));
      expect(again.data.read_only_enforcement).toBeDefined();
    } finally { cleanup(); }
  }), 60_000);

  test("create_task: a row completed by someone else before the launch threw claims no enforcement", withEnv(async (env) => {
    const { cfg, cwd, cleanup } = setup(env.cfg);
    try {
      const db = {
        ...env.db,
        run: (sql: string, params?: unknown[]) => {
          if (sql.includes("SET status = 'failed', result = ?") && typeof params?.[0] === "string" && (params[0] as string).startsWith("spawn failed")) {
            const id = params[params.length - 1] as string;
            env.db.run(`UPDATE tasks SET status = 'completed', result = 'done by hand', completed_at = 1 WHERE id = ?`, [id]);
          }
          return env.db.run(sql, params as never);
        },
      };
      const r = await createTask(db, cfg, { description: "work", created_by: "me", assigned_to: "codex", cwd });
      if (!r.ok || !("delivery" in r.data)) throw new Error(JSON.stringify(r));
      expect(r.data.status).toBe("completed");
      if (r.data.delivery !== "dispatched") throw new Error(JSON.stringify(r));
      expect(r.data.network_enforcement).toBeNull();
    } finally { cleanup(); }
  }), 30_000);

  test("a launch that started but lost the row to another settle still records what it ran under", withEnv(async (env) => {
    const { cfg, cwd, cleanup } = setup(env.cfg);
    try {
      const ok: AppConfig = { ...cfg, server: { ...cfg.server, output_dir: join(cwd, "..", "outputs") } };
      const db = {
        ...env.db,
        run: (sql: string, params?: unknown[]) => {
          if (sql.includes("SET pid = ?") && params) {
            const id = params[params.length - 1] as string;
            env.db.run(`UPDATE tasks SET status = 'completed', result = 'settled elsewhere', completed_at = 1 WHERE id = ?`, [id]);
          }
          return env.db.run(sql, params as never);
        },
      };
      const r = await dispatch(db, ok, { target_agent: "codex", prompt: "go", cwd, read_only: true, wait_seconds: 20 });
      if (!r.ok || r.data.status !== "completed") throw new Error(JSON.stringify(r));
      expect(r.data.result).toBe("settled elsewhere");
      const row = rowOf(env, r.data.task_id);
      expect(row?.status).toBe("completed");
      expect(row?.result).toBe("settled elsewhere");
      expect(row?.network_enforcement).toBe(r.data.network_enforcement);
      expect(row?.network_enforcement).not.toBeNull();
      expect(row?.read_only_enforcement).not.toBeNull();
    } finally { cleanup(); }
  }), 30_000);

  test("keyed retries recorded before the upgrade, from a parent whose launch failed, answer as they did", withEnv(async (env) => {
    const { cfg, cwd, cleanup } = setup(env.cfg);
    try {
      const { good, bad } = sessionAgents(cfg, cwd, "thread-lf2");
      // A session granted network, so a continuation can pass it explicitly.
      const first = await dispatch(env.db, good, { target_agent: "codex", prompt: "start", cwd, allow_network: true, wait_seconds: 20 });
      if (!first.ok || first.data.status !== "completed") throw new Error(JSON.stringify(first));
      const failed = await continueTask(env.db, bad, { task_id: first.data.task_id, prompt: "next", wait_seconds: 5 });
      if (!failed.ok || failed.data.status !== "failed") throw new Error(JSON.stringify(failed));
      // As an older build left it: planned enforcement on the failed row,
      // and no policy columns.
      env.db.run(
        `UPDATE tasks SET network_enforcement = 'allowed', read_only_enforcement = NULL, policy_allow_network = NULL, policy_read_only = NULL
          WHERE id = ?`, [failed.data.task_id]);
      // Recorded then: one passing allow_network: true explicitly, one
      // narrowing it to false explicitly.
      const explicitTrue = { task_id: failed.data.task_id, prompt: "a", request_key: "k-true", allow_network: true, wait_seconds: 20 };
      const explicitFalse = { task_id: failed.data.task_id, prompt: "b", request_key: "k-false", allow_network: false, wait_seconds: 20 };
      const t = await continueTask(env.db, good, explicitTrue);
      if (!t.ok || t.data.status !== "completed") throw new Error(JSON.stringify(t));
      const f = await continueTask(env.db, good, explicitFalse);
      if (!f.ok || f.data.status !== "completed") throw new Error(JSON.stringify(f));
      // The upgrade's backfill.
      openDatabase(env.cfg.server.db_path).close();
      expect(rowOf(env, failed.data.task_id)?.network_enforcement).toBeNull();
      // Identical retries: their recorded answers.
      for (const [req, orig] of [[explicitTrue, t], [explicitFalse, f]] as const) {
        const r = await continueTask(env.db, good, req);
        if (!r.ok) throw new Error(JSON.stringify(r));
        expect(r.data.status).toBe("duplicate");
        expect(r.data.task_id).toBe(orig.data.task_id);
      }
      // Dropping the explicit narrowing is different work, as it was.
      const { allow_network: _dropped, ...dropped } = explicitFalse;
      const conflict = await continueTask(env.db, good, dropped);
      expect(!conflict.ok && conflict.code).toBe("request_key_conflict");
    } finally { cleanup(); }
  }), 60_000);

  test("a queued task records the grant it was started with, not the one it was recorded under", withEnv(async (env) => {
    const { cfg, cwd, cleanup } = setup(env.cfg);
    try {
      const { good } = sessionAgents(cfg, cwd, "thread-lf3");
      // Recorded under a network-on default, without starting anyone.
      const netDefault: AppConfig = { ...good, dispatch: { ...good.dispatch, allow_network_default: true } };
      const q = await createTask(env.db, netDefault, { description: "work", created_by: "me", assigned_to: "codex", cwd, deliver: false });
      if (!q.ok) throw new Error(JSON.stringify(q));
      const recorded = env.db.get<{ n: number | null; r: number | null }>(
        `SELECT policy_allow_network AS n, policy_read_only AS r FROM tasks WHERE id = ?`, [q.data.task_id]);
      expect(recorded).toEqual({ n: null, r: null });
      // Started later, without network.
      const ran = await executeTaskRow(env.db, good, {
        taskId: q.data.task_id, target_agent: "codex", prompt: "work", validatedCwd: canonicalize(cwd), allowNetwork: false, waitSeconds: 20,
      });
      if (!ran.ok || ran.data.status !== "completed") throw new Error(JSON.stringify(ran));
      const started = env.db.get<{ n: number | null; r: number | null }>(
        `SELECT policy_allow_network AS n, policy_read_only AS r FROM tasks WHERE id = ?`, [q.data.task_id]);
      expect(started).toEqual({ n: 0, r: 0 });
      // So a continuation cannot turn network on.
      const widen = await continueTask(env.db, good, { task_id: q.data.task_id, prompt: "x", allow_network: true, wait_seconds: 5 });
      expect(!widen.ok && widen.code).toBe("continuation_widens");
    } finally { cleanup(); }
  }), 60_000);

  test("a continuation settled as capture_failed keeps its session's read-only limit", withEnv(async (env) => {
    const { cfg, cwd, cleanup } = setup(env.cfg);
    try {
      const { good } = sessionAgents(cfg, cwd, "thread-lf4");
      const first = await dispatch(env.db, good, { target_agent: "codex", prompt: "start", cwd, read_only: true, wait_seconds: 20 });
      if (!first.ok || first.data.status !== "completed") throw new Error(JSON.stringify(first));
      // An output folder that cannot be created: the row is settled before
      // the runner starts it.
      const blocker = join(cwd, "..", "blocker");
      writeFileSync(blocker, "");
      const noCapture: AppConfig = { ...good, server: { ...good.server, output_dir: join(blocker, "outputs") } };
      const cf = await continueTask(env.db, noCapture, { task_id: first.data.task_id, prompt: "next", wait_seconds: 5 });
      expect(!cf.ok && cf.code).toBe("capture_failed");
      const row = env.db.get<{ id: string; status: string; r: number | null; n: number | null }>(
        `SELECT id, status, policy_read_only AS r, policy_allow_network AS n FROM tasks WHERE parent_task_id = ? AND description = 'next'`,
        [first.data.task_id]);
      expect(row).toMatchObject({ status: "failed", r: 1, n: 0 });
      const widen = await continueTask(env.db, good, { task_id: row!.id, prompt: "write please", read_only: false, wait_seconds: 5 });
      expect(!widen.ok && widen.code).toBe("continuation_widens");
    } finally { cleanup(); }
  }), 60_000);
});
