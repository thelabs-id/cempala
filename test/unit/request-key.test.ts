// test/unit/request-key.test.ts
//
// Idempotency: a retry carrying a request_key already used returns the
// original task and starts NOTHING — including when two servers race the
// same retry against one database.

import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withEnv } from "./_helpers.ts";
import { openDatabase } from "../../src/db/client.ts";
import { dispatch } from "../../src/tools/dispatch.ts";
import { createTask } from "../../src/tools/create-task.ts";
import type { AppConfig } from "../../src/config.ts";
import { isRequestKeyCollision } from "../../src/tools/request-key.ts";

let dir: string;
let root: string;
let cwd: string;
let runs: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cempala-key-"));
  root = mkdtempSync(join(tmpdir(), "cempala-key-home-"));
  cwd = join(root, "w");
  mkdirSync(cwd, { recursive: true });
  runs = join(dir, "runs.txt");
  // Every real launch appends a line, so "started nothing" is countable.
  writeFileSync(join(dir, "count.js"),
    `require("node:fs").appendFileSync(${JSON.stringify(runs)}, "run\\n"); console.log(JSON.stringify({ result: "done" }));`);
});
afterEach(() => {
  for (const d of [dir, root]) { try { rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ } }
});

function cfgFor(base: AppConfig): AppConfig {
  const agent = { exec_command: [process.execPath, join(dir, "count.js")] };
  return { ...base, trust: { ...base.trust, home_root: root }, agents: { codex: agent, claude: agent, antigravity: agent, opencode: agent } };
}
const launches = () => (existsSync(runs) ? readFileSync(runs, "utf-8").trim().split("\n").length : 0);

describe("dispatch request_key", () => {
  test("a retry returns the original task and launches nothing", withEnv(async (env) => {
    const cfg = cfgFor(env.cfg);
    const args = { target_agent: "codex" as const, prompt: "work", cwd, created_by: "claude", request_key: "k1", wait_seconds: 20 };
    const first = await dispatch(env.db, cfg, args);
    if (!first.ok || first.data.status !== "completed") throw new Error(JSON.stringify(first));
    const retry = await dispatch(env.db, cfg, args);
    if (!retry.ok) throw new Error(JSON.stringify(retry));
    expect(retry.data).toMatchObject({
      status: "duplicate", task_status: "completed", task_id: first.data.task_id, result: "done",
      network_enforcement: "sandboxed",
    });
    expect(launches()).toBe(1);
    expect(env.db.get<{ n: number }>(`SELECT count(*) n FROM tasks`)!.n).toBe(1);
  }));

  test("the key is scoped to its creator", withEnv(async (env) => {
    const cfg = cfgFor(env.cfg);
    const base = { target_agent: "codex" as const, prompt: "work", cwd, request_key: "same", wait_seconds: 20 };
    await dispatch(env.db, cfg, { ...base, created_by: "claude" });
    const other = await dispatch(env.db, cfg, { ...base, created_by: "opencode" });
    if (!other.ok) throw new Error(JSON.stringify(other));
    expect(other.data.status).toBe("completed");
    expect(launches()).toBe(2);
  }));

  test("a key reused for DIFFERENT work is a conflict, not someone else's answer", withEnv(async (env) => {
    const cfg = cfgFor(env.cfg);
    await dispatch(env.db, cfg, { target_agent: "codex", prompt: "work A", cwd, created_by: "claude", request_key: "k", wait_seconds: 20 });
    const r = await dispatch(env.db, cfg, { target_agent: "codex", prompt: "work B", cwd, created_by: "claude", request_key: "k", wait_seconds: 20 });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe("request_key_conflict");
    expect(launches()).toBe(1);
  }));

  test("a retry of a rejected request is still a rejection", withEnv(async (env) => {
    const cfg = cfgFor(env.cfg);
    const args = { target_agent: "codex" as const, prompt: "please sudo rm -rf /", cwd, created_by: "claude", request_key: "bad" };
    const first = await dispatch(env.db, cfg, args);
    expect(first.ok).toBe(false);
    const retry = await dispatch(env.db, cfg, args);
    expect(retry.ok).toBe(false);
    if (!retry.ok) expect(retry.code).toBe("rejected_duplicate");
  }));

  test("two servers handling the same retry: exactly one run", withEnv(async (env) => {
    // A second connection to the same file = a second cempala process.
    const other = openDatabase(env.cfg.server.db_path);
    try {
      const cfg = cfgFor(env.cfg);
      const args = { target_agent: "codex" as const, prompt: "work", cwd, created_by: "claude", request_key: "race", wait_seconds: 20 };
      const [a, b] = await Promise.all([dispatch(env.db, cfg, args), dispatch(other, cfg, args)]);
      const statuses = [a, b].map((r) => (r.ok ? r.data.status : r.code)).sort();
      expect(statuses).toEqual(["completed", "duplicate"]);
      expect(launches()).toBe(1);
    } finally {
      other.close();
    }
  }));

  test("the unique index itself refuses a second row, and the collision is recognised", withEnv((env) => {
    // The lookup above usually answers a retry first; this pins the backstop
    // for the window between another server's lookup and its insert.
    const insert = (id: string) => env.db.run(
      `INSERT INTO tasks(id, description, created_by, cwd, status, via, created_at, request_key)
       VALUES (?, 'w', 'claude', '/w', 'pending', 'dispatch', 0, 'dup')`, [id]);
    insert("one");
    let err: unknown;
    try { insert("two"); } catch (e) { err = e; }
    expect(err).toBeDefined();
    expect(isRequestKeyCollision(err)).toBe(true);
    // Rows without a key are not constrained at all.
    env.db.run(`INSERT INTO tasks(id, description, cwd, status, via, created_at) VALUES ('a', 'w', '/w', 'pending', 'dispatch', 0)`);
    env.db.run(`INSERT INTO tasks(id, description, cwd, status, via, created_at) VALUES ('b', 'w', '/w', 'pending', 'dispatch', 0)`);
  }));

  test("malformed keys are rejected before anything is recorded", withEnv(async (env) => {
    for (const bad of ["", "x".repeat(201), 42]) {
      const r = await dispatch(env.db, cfgFor(env.cfg), { target_agent: "codex", prompt: "w", cwd, request_key: bad as never });
      expect(r.ok).toBe(false);
    }
    expect(env.db.get<{ n: number }>(`SELECT count(*) n FROM tasks`)!.n).toBe(0);
  }));
});

describe("create_task request_key", () => {
  test("a retry returns the original task and delivers nothing new", withEnv(async (env) => {
    const cfg = cfgFor(env.cfg);
    const args = { description: "work", created_by: "claude", assigned_to: "codex", cwd, request_key: "t1" };
    const first = await createTask(env.db, cfg, args);
    if (!first.ok) throw new Error(JSON.stringify(first));
    const retry = await createTask(env.db, cfg, args);
    if (!retry.ok) throw new Error(JSON.stringify(retry));
    expect(retry.data).toMatchObject({ status: "duplicate", task_id: first.data.task_id, deduplicated: true });
    expect(env.db.get<{ n: number }>(`SELECT count(*) n FROM tasks`)!.n).toBe(1);
    // Let the one delivery that did start finish, then count it.
    for (let i = 0; i < 50 && launches() === 0; i++) await Bun.sleep(100);
    await Bun.sleep(300);
    expect(launches()).toBe(1);
  }));
});
