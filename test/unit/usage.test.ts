// test/unit/usage.test.ts
//
// What a run cost, as its agent reported it: parsed from each agent's own
// output shape (fixtures modelled on real captures), recorded on the task
// once it has finished, and kept after the capture is pruned.

import { describe, test, expect } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { withEnv, CAN_SYMLINK } from "./_helpers.ts";
import type { AppConfig } from "../../src/config.ts";
import { parseUsage, recordUsage, setUsageCaptureRoot } from "../../src/tools/usage.ts";
import { dispatch } from "../../src/tools/dispatch.ts";
import { checkTask } from "../../src/tools/check-task.ts";
import { listTasks } from "../../src/tools/list-tasks.ts";
import { pruneOutputs } from "../../src/reaper.ts";

const j = (o: unknown) => JSON.stringify(o);

const CODEX = [
  j({ type: "thread.started", thread_id: "t" }),
  j({ type: "item.completed", item: { type: "agent_message", text: "usage is fine" } }),
  j({ type: "turn.completed", usage: { input_tokens: 1000, cached_input_tokens: 800, cache_write_input_tokens: 0, output_tokens: 50, reasoning_output_tokens: 20 } }),
  j({ type: "turn.completed", usage: { input_tokens: 500, cached_input_tokens: 100, output_tokens: 10, reasoning_output_tokens: 5 } }),
].join("\n");

const CLAUDE = [
  j({ type: "assistant", message: { usage: { input_tokens: 999 } } }),
  j({
    type: "result", result: "done", total_cost_usd: 1.25, num_turns: 7,
    usage: { input_tokens: 68, cache_creation_input_tokens: 300, cache_read_input_tokens: 6000, output_tokens: 400, output_tokens_details: { thinking_tokens: 120 } },
    modelUsage: {
      "claude-opus-5": { inputTokens: 68, outputTokens: 400, cacheReadInputTokens: 6000, cacheCreationInputTokens: 300, costUSD: 1.2 },
      "claude-haiku-4-5": { inputTokens: 1600, outputTokens: 24, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: 0.05 },
    },
  }),
].join("\n");

const OPENCODE = [
  j({ type: "step_start", part: {} }),
  j({ type: "step_finish", part: { type: "step-finish", tokens: { total: 14529, input: 14347, output: 5, reasoning: 25, cache: { write: 0, read: 152 } }, cost: 0.02 } }),
  j({ type: "step_finish", part: { type: "step-finish", tokens: { input: 100, output: 10, reasoning: 0, cache: { write: 3, read: 50 } }, cost: 0.01 } }),
].join("\n");

const ANTIGRAVITY = j({
  conversation_id: "c", status: "SUCCESS", response: "OK", duration_seconds: 6.3, num_turns: 1,
  usage: { input_tokens: 18550, output_tokens: 873, thinking_tokens: 716, cache_read_tokens: 32524, total_tokens: 19423 },
});

describe("parseUsage", () => {
  test("codex: turns summed; cached input moved out of input", () => {
    expect(parseUsage("codex", CODEX)).toEqual({
      input_tokens: 600, cache_read_tokens: 900, cache_write_tokens: 0, output_tokens: 60, reasoning_tokens: 25, cost_usd: null, turns: 2,
    });
  });

  test("claude: the result's modelUsage summed across models, its cost and turns", () => {
    expect(parseUsage("claude", CLAUDE)).toEqual({
      input_tokens: 1668, cache_read_tokens: 6000, cache_write_tokens: 300, output_tokens: 424, reasoning_tokens: 120,
      cost_usd: 1.25, turns: 7, models: ["claude-opus-5", "claude-haiku-4-5"],
    });
  });

  test("claude without modelUsage falls back to usage", () => {
    const text = j({ type: "result", total_cost_usd: 0.5, num_turns: 1, usage: { input_tokens: 10, cache_creation_input_tokens: 2, cache_read_input_tokens: 3, output_tokens: 4 } });
    expect(parseUsage("claude", text)).toMatchObject({ input_tokens: 10, cache_write_tokens: 2, cache_read_tokens: 3, output_tokens: 4, cost_usd: 0.5 });
  });

  test("opencode: steps summed, cost included", () => {
    const u = parseUsage("opencode", OPENCODE)!;
    expect(u).toMatchObject({ input_tokens: 14447, cache_read_tokens: 202, cache_write_tokens: 3, output_tokens: 15, reasoning_tokens: 25, turns: null });
    expect(u.cost_usd).toBeCloseTo(0.03);
  });

  test("antigravity: its result object's usage", () => {
    expect(parseUsage("antigravity", ANTIGRAVITY)).toEqual({
      input_tokens: 18550, cache_read_tokens: 32524, cache_write_tokens: null, output_tokens: 873, reasoning_tokens: 716, cost_usd: null, turns: 1,
    });
  });

  test("nothing reported is null, not zero; junk and other agents' shapes are ignored", () => {
    expect(parseUsage("codex", "plain text\n{not json usage")).toBeNull();
    expect(parseUsage("codex", CLAUDE)).toBeNull();
    expect(parseUsage("claude", j({ type: "result", result: "x" }))).toBeNull();
    expect(parseUsage("codex", j({ type: "turn.completed", usage: { input_tokens: -5, output_tokens: "7" } }))).toMatchObject({ input_tokens: null, output_tokens: null });
    expect(parseUsage("someone-else", CODEX)).toBeNull();
  });
});

function fakeCodex(base: AppConfig, dir: string, lines: string): AppConfig {
  const script = join(dir, "codex-usage.js");
  writeFileSync(script, `process.stdout.write(${JSON.stringify(lines + "\n")});\nconsole.log(${JSON.stringify(j({ result: "ok" }))});`);
  const agent = { exec_command: [process.execPath, script] };
  return { ...base, trust: { ...base.trust, home_root: dir }, agents: { ...base.agents, codex: agent } };
}

describe("recording usage", () => {
  test("a finished dispatch reports it; check_task and list_tasks show it; it outlives the capture", withEnv(async (env) => {
    const cwd = join(env.dir, "work");
    mkdirSync(cwd);
    const cfg = fakeCodex(env.cfg, env.dir, CODEX);
    const r = await dispatch(env.db, cfg, { target_agent: "codex", prompt: "go", cwd, wait_seconds: 20 });
    if (!r.ok || r.data.status !== "completed") throw new Error(JSON.stringify(r));
    expect(r.data.usage).toMatchObject({ input_tokens: 600, output_tokens: 60, turns: 2 });

    const c = checkTask(env.db, { task_id: r.data.task_id });
    if (!c.ok) throw new Error(JSON.stringify(c));
    expect(c.data.usage).toEqual(r.data.usage!);
    const l = listTasks(env.db, {});
    if (!l.ok) throw new Error(JSON.stringify(l));
    expect(l.data.tasks.find((t) => t.task_id === r.data.task_id)?.usage).toEqual(r.data.usage!);

    // The capture can go; the record stays.
    const out = env.db.get<{ output_file: string }>(`SELECT output_file FROM tasks WHERE id = ?`, [r.data.task_id])!.output_file;
    writeFileSync(out, "");
    expect(checkTask(env.db, { task_id: r.data.task_id })).toMatchObject({ ok: true, data: { usage: { input_tokens: 600 } } });
  }));

  test("a running task has none yet; a run that reported nothing records that", withEnv(async (env) => {
    const out = join(env.dir, "run.log");
    writeFileSync(out, CODEX);
    env.db.run(`INSERT INTO tasks(id, description, assigned_to, cwd, status, via, created_at, started_at, pid, output_file)
                VALUES ('live', 'x', 'codex', '/w', 'running', 'dispatch', 1, ?, ?, ?)`, [Date.now(), process.pid, out]);
    expect(recordUsage(env.db, "live")).toBeNull();
    const quiet = join(env.dir, "quiet.log");
    writeFileSync(quiet, j({ result: "no usage here" }));
    env.db.run(`INSERT INTO tasks(id, description, assigned_to, cwd, status, via, created_at, completed_at, output_file)
                VALUES ('quiet', 'x', 'codex', '/w', 'completed', 'dispatch', 1, 2, ?)`, [quiet]);
    expect(recordUsage(env.db, "quiet")).toBeNull();
    // Remembered as "reported nothing" (JSON null), not left to be read again.
    expect(env.db.get<{ usage: string | null }>(`SELECT usage FROM tasks WHERE id = 'quiet'`)?.usage).toBe("null");
  }));

  test("retention records usage before deleting the capture", withEnv(async (env) => {
    const outDir = join(env.dir, "outputs");
    mkdirSync(outDir, { recursive: true });
    const out = join(outDir, "old.log");
    writeFileSync(out, CLAUDE);
    const longAgo = Date.now() - 40 * 24 * 60 * 60 * 1000;
    env.db.run(`INSERT INTO tasks(id, description, assigned_to, cwd, status, via, created_at, completed_at, output_file)
                VALUES ('old', 'x', 'claude', '/w', 'completed', 'dispatch', ?, ?, ?)`, [longAgo, longAgo, out]);
    // Old enough on disk too, or retention leaves it as still being written.
    require("node:fs").utimesSync(out, longAgo / 1000, longAgo / 1000);
    expect(pruneOutputs(env.db, { outputDir: outDir, retentionDays: 30 })).toBe(1);
    expect(existsSync(out)).toBe(false);
    const c = checkTask(env.db, { task_id: "old" });
    if (!c.ok) throw new Error(JSON.stringify(c));
    expect(c.data.usage).toMatchObject({ cost_usd: 1.25, turns: 7 });
  }));
});

describe("recording usage: when, and what is trusted", () => {
  test("not stored while the agent's process may still be running; stored once it is gone", withEnv(async (env) => {
    const out = join(env.dir, "early.log");
    writeFileSync(out, CODEX);
    // Settled (say, by its own complete_task) while its process is alive: this test process.
    env.db.run(`INSERT INTO tasks(id, description, assigned_to, cwd, status, via, created_at, completed_at, pid, output_file)
                VALUES ('early', 'x', 'codex', '/w', 'completed', 'dispatch', 1, 2, ?, ?)`, [process.pid, out]);
    expect(recordUsage(env.db, "early")).toMatchObject({ input_tokens: 600, provisional: true });
    expect(env.db.get<{ usage: string | null }>(`SELECT usage FROM tasks WHERE id = 'early'`)?.usage).toBeNull();
    env.db.run(`UPDATE tasks SET pid = NULL WHERE id = 'early'`);
    const u = recordUsage(env.db, "early");
    expect(u).toMatchObject({ input_tokens: 600 });
    expect(u?.provisional).toBeUndefined();
  }));

  test("a continuation's usage is its own share: the session's running total minus its parent's", withEnv(async (env) => {
    // Codex and Claude report a resumed session's WHOLE usage so far
    // (measured on real resumes), so the raw report counts the parent's
    // turns again.
    const turn = (input: number, cached: number, output: number) =>
      j({ type: "turn.completed", usage: { input_tokens: input, cached_input_tokens: cached, output_tokens: output, reasoning_output_tokens: 0 } });
    const claudeResult = (cost: number, output: number, cacheWrite: number) => j({
      type: "result", result: "ok", total_cost_usd: cost, num_turns: 1,
      usage: { input_tokens: 2, output_tokens: 3 },
      modelUsage: { "claude-opus-5": { inputTokens: 2 + output, outputTokens: output, cacheReadInputTokens: 0, cacheCreationInputTokens: cacheWrite } },
    });
    const files: Record<string, string> = {
      c1: turn(19892, 15488, 5), c2: turn(39801, 35328, 10), c3: turn(60000, 55000, 16),
      k1: claudeResult(0.275, 3, 34368), k2: claudeResult(0.2956, 6, 36110),
      orphan: turn(39801, 35328, 10),
    };
    for (const [id, text] of Object.entries(files)) writeFileSync(join(env.dir, `${id}.log`), text);
    const add = (id: string, agent: string, parent: string | null) => env.db.run(
      `INSERT INTO tasks(id, description, assigned_to, cwd, status, via, created_at, completed_at, output_file, parent_task_id)
       VALUES (?, 'x', ?, '/w', 'completed', 'dispatch', 1, 2, ?, ?)`, [id, agent, join(env.dir, `${id}.log`), parent]);
    add("c1", "codex", null); add("c2", "codex", "c1"); add("c3", "codex", "c2");
    add("k1", "claude", null); add("k2", "claude", "k1");
    // A continuation whose parent's usage cannot be known (no capture).
    env.db.run(`INSERT INTO tasks(id, description, assigned_to, cwd, status, via, created_at, completed_at)
                VALUES ('gone', 'x', 'codex', '/w', 'completed', 'dispatch', 1, 2)`);
    env.db.run(`INSERT INTO tasks(id, description, assigned_to, cwd, status, via, created_at, completed_at, output_file, parent_task_id)
                VALUES ('gone2', 'x', 'codex', '/w', 'completed', 'dispatch', 1, 2, NULL, 'gone')`);
    add("orphan", "codex", "gone2");

    // Collected newest first: each collects its parent on the way.
    const c3 = recordUsage(env.db, "c3")!;
    expect(c3).toMatchObject({ input_tokens: 5000 - 4473, cache_read_tokens: 55000 - 35328, output_tokens: 6 });
    expect(c3.cumulative).toBeUndefined();
    expect("session_total" in c3).toBe(false);
    expect(recordUsage(env.db, "c2")).toMatchObject({ input_tokens: 4473 - 4404, cache_read_tokens: 35328 - 15488, output_tokens: 5 });
    expect(recordUsage(env.db, "c1")).toMatchObject({ input_tokens: 4404, cache_read_tokens: 15488, output_tokens: 5 });

    const k2 = recordUsage(env.db, "k2")!;
    expect(k2.output_tokens).toBe(3);
    expect(k2.cache_write_tokens).toBe(36110 - 34368);
    expect(k2.cost_usd).toBeCloseTo(0.0206, 9);

    const orphan = recordUsage(env.db, "orphan")!;
    expect(orphan.cumulative).toBe(true);
    expect(orphan.output_tokens).toBe(10);
    // list_tasks shows the same, without the bookkeeping total.
    const listed = listTasks(env.db, { limit: 50 });
    if (!listed.ok) throw new Error(JSON.stringify(listed));
    const row = listed.data.tasks.find((t: { task_id?: string; id?: string }) => (t.task_id ?? t.id) === "c3") as { usage: Record<string, unknown> } | undefined;
    expect(row?.usage).toMatchObject({ output_tokens: 6 });
    expect(row && "session_total" in row.usage).toBe(false);
  }));

  test("resuming an older task of the session subtracts the run just before it, not the task it names", withEnv(async (env) => {
    const turn = (input: number, cached: number, output: number) =>
      j({ type: "turn.completed", usage: { input_tokens: input, cached_input_tokens: cached, output_tokens: output, reasoning_output_tokens: 0 } });
    // A, then B resumes A, then C resumes A too: the thread's running total
    // at C already includes B's turn.
    const runs: [string, string | null, number, number, string][] = [
      ["A", null, 10, 20, turn(100, 0, 10)],
      ["B", "A", 30, 40, turn(250, 0, 25)],
      ["C", "A", 50, 60, turn(400, 0, 33)],
    ];
    for (const [id, parent, started, completed, text] of runs) {
      const out = join(env.dir, `${id}.log`);
      writeFileSync(out, text);
      env.db.run(
        `INSERT INTO tasks(id, description, assigned_to, cwd, status, via, created_at, started_at, completed_at, output_file, parent_task_id, agent_session_id, pid)
         VALUES (?, 'x', 'codex', '/w', 'completed', 'dispatch', 1, ?, ?, ?, ?, 'thread-S', 999999)`,
        [id, started, completed, out, parent]);
    }
    expect(recordUsage(env.db, "C")).toMatchObject({ input_tokens: 150, output_tokens: 8 });
    expect(recordUsage(env.db, "B")).toMatchObject({ input_tokens: 150, output_tokens: 15 });
    expect(recordUsage(env.db, "C")!.cumulative).toBeUndefined();

    // A counter the earlier run did not report has no baseline: labelled.
    const out = join(env.dir, "D.log");
    writeFileSync(out, j({ type: "turn.completed", usage: { input_tokens: 500, cached_input_tokens: 0, output_tokens: 40, reasoning_output_tokens: 7 } }));
    writeFileSync(join(env.dir, "P.log"), j({ type: "turn.completed", usage: { input_tokens: 100, cached_input_tokens: 0, output_tokens: 10 } }));
    env.db.run(`INSERT INTO tasks(id, description, assigned_to, cwd, status, via, created_at, completed_at, output_file) VALUES ('P', 'x', 'codex', '/w', 'completed', 'dispatch', 1, 2, ?)`, [join(env.dir, "P.log")]);
    env.db.run(`INSERT INTO tasks(id, description, assigned_to, cwd, status, via, created_at, completed_at, output_file, parent_task_id) VALUES ('D', 'x', 'codex', '/w', 'completed', 'dispatch', 1, 2, ?, 'P')`, [out]);
    const d = recordUsage(env.db, "D")!;
    expect(d).toMatchObject({ input_tokens: 400, output_tokens: 30, reasoning_tokens: 7, cumulative: true });
  }));

  test("a finished capture that reported nothing is remembered, not read again", withEnv(async (env) => {
    const out = join(env.dir, "quiet.log");
    writeFileSync(out, j({ result: "nothing" }));
    env.db.run(`INSERT INTO tasks(id, description, assigned_to, cwd, status, via, created_at, completed_at, output_file)
                VALUES ('q', 'x', 'codex', '/w', 'completed', 'dispatch', 1, 2, ?)`, [out]);
    expect(recordUsage(env.db, "q")).toBeNull();
    expect(env.db.get<{ usage: string | null }>(`SELECT usage FROM tasks WHERE id = 'q'`)?.usage).toBe("null");
    // Even if usage appears later, the finished record stands.
    writeFileSync(out, CODEX);
    expect(recordUsage(env.db, "q")).toBeNull();
  }));

  test.skipIf(process.platform === "win32" || !CAN_SYMLINK)("a capture replaced by a FIFO or a link is not read", withEnv(async (env) => {
    const fifo = join(env.dir, "fifo.log");
    Bun.spawnSync({ cmd: ["mkfifo", fifo] });
    const target = join(env.dir, "elsewhere.log");
    writeFileSync(target, CODEX);
    const link = join(env.dir, "link.log");
    require("node:fs").symlinkSync(target, link);
    env.db.run(`INSERT INTO tasks(id, description, assigned_to, cwd, status, via, created_at, completed_at, output_file)
                VALUES ('f', 'x', 'codex', '/w', 'completed', 'dispatch', 1, 2, ?), ('l', 'x', 'codex', '/w', 'completed', 'dispatch', 1, 2, ?)`, [fifo, link]);
    expect(recordUsage(env.db, "f")).toBeNull(); // returns rather than blocking
    expect(recordUsage(env.db, "l")).toBeNull();
  }));

  test("model names are capped; sums that overflow are not reported as numbers", () => {
    const models: Record<string, unknown> = {};
    for (let i = 0; i < 50; i++) models[`m${i}-${"x".repeat(500)}`] = { inputTokens: 1, outputTokens: 1 };
    const u = parseUsage("claude", j({ type: "result", modelUsage: models }))!;
    expect(u.models!.length).toBe(10);
    expect(u.models!.every((m) => m.length <= 100)).toBe(true);
    const huge = [1, 2].map(() => j({ type: "turn.completed", usage: { input_tokens: Number.MAX_VALUE, output_tokens: Number.MAX_VALUE } }))
      .concat(j({ type: "turn.completed", usage: { input_tokens: 7, output_tokens: 7 } })).join("\n");
    const o = parseUsage("codex", huge)!;
    // Overflow is sticky: a later small report does not make it look small.
    expect(o.output_tokens).toBeNull();
  });

  test("a pretty-printed result document is read whole", () => {
    const pretty = JSON.stringify(JSON.parse(CLAUDE.split("\n")[1]!), null, 2);
    expect(parseUsage("claude", pretty)).toBeNull(); // line by line, nothing
    expect(parseUsage("claude", pretty, { whole: true })).toMatchObject({ cost_usd: 1.25, turns: 7 });
    // An unrelated object with a "usage" key is not Antigravity's result.
    expect(parseUsage("antigravity", j({ usage: { input_tokens: 5 } }))).toBeNull();
  });
});

describe("finality of a run that only its launcher identified", () => {
  test("a launcher-only run with a recently written capture stays provisional; a quiet one is final", withEnv(async (env) => {
    const out = join(env.dir, "shim.log");
    writeFileSync(out, CODEX);
    // A pid that is certainly not running, recorded as a launcher (pid_is_agent 0), its agent never identified.
    env.db.run(`INSERT INTO tasks(id, description, assigned_to, cwd, status, via, created_at, completed_at, pid, pid_is_agent, output_file)
                VALUES ('shim', 'x', 'codex', '/w', 'completed', 'dispatch', 1, 2, 2147483646, 0, ?)`, [out]);
    expect(recordUsage(env.db, "shim")).toMatchObject({ provisional: true });
    // An hour of quiet is not enough: an agent can sit in a long tool call.
    const hourAgo = (Date.now() - 60 * 60 * 1000) / 1000;
    require("node:fs").utimesSync(out, hourAgo, hourAgo);
    expect(recordUsage(env.db, "shim")).toMatchObject({ provisional: true });
    const dayAgo = (Date.now() - 25 * 60 * 60 * 1000) / 1000;
    require("node:fs").utimesSync(out, dayAgo, dayAgo);
    expect(recordUsage(env.db, "shim")?.provisional).toBeUndefined();
  }));

  test.skipIf(process.platform === "win32")("retention keeps a capture whose usage could not be read", withEnv(async (env) => {
    const outDir = join(env.dir, "outputs");
    mkdirSync(outDir, { recursive: true });
    const fifo = join(outDir, "stuck.log");
    Bun.spawnSync({ cmd: ["mkfifo", fifo] });
    const longAgo = Date.now() - 40 * 24 * 60 * 60 * 1000;
    require("node:fs").utimesSync(fifo, longAgo / 1000, longAgo / 1000);
    env.db.run(`INSERT INTO tasks(id, description, assigned_to, cwd, status, via, created_at, completed_at, output_file)
                VALUES ('stuck', 'x', 'codex', '/w', 'completed', 'dispatch', ?, ?, ?)`, [longAgo, longAgo, fifo]);
    expect(pruneOutputs(env.db, { outputDir: outDir, retentionDays: 30 })).toBe(0);
    expect(existsSync(fifo)).toBe(true);
  }));
});

describe("captures are read only from the output directory", () => {
  test.skipIf(!CAN_SYMLINK)("outside it, directly or through a linked parent directory, nothing is read", withEnv(async (env) => {
    const root = join(env.dir, "outputs");
    const outside = join(env.dir, "elsewhere");
    mkdirSync(root, { recursive: true });
    mkdirSync(outside);
    writeFileSync(join(outside, "x.log"), CODEX);
    writeFileSync(join(root, "ok.log"), CODEX);
    require("node:fs").symlinkSync(outside, join(root, "sub"), "dir");
    env.db.run(`INSERT INTO tasks(id, description, assigned_to, cwd, status, via, created_at, completed_at, output_file) VALUES
      ('out', 'x', 'codex', '/w', 'completed', 'dispatch', 1, 2, ?),
      ('via', 'x', 'codex', '/w', 'completed', 'dispatch', 1, 2, ?),
      ('in',  'x', 'codex', '/w', 'completed', 'dispatch', 1, 2, ?)`,
      [join(outside, "x.log"), join(root, "sub", "x.log"), join(root, "ok.log")]);
    setUsageCaptureRoot(root);
    try {
      expect(recordUsage(env.db, "out")).toBeNull();
      expect(recordUsage(env.db, "via")).toBeNull();
      expect(recordUsage(env.db, "in")).toMatchObject({ input_tokens: 600 });
    } finally { setUsageCaptureRoot(null); }
  }));
});

describe("a launch that lost its row to another settle", () => {
  test("no collector finalises usage while its child may still write; it is recorded once the child is stopped", withEnv(async (env) => {
    const cwd = join(env.dir, "work");
    mkdirSync(cwd);
    const script = join(env.dir, "slow-codex.js");
    // Reports one turn at once, then keeps going: a second turn only when the
    // test signals (it never does), so the stop always lands between the two.
    const signal = join(env.dir, "second-turn");
    writeFileSync(script, `
      const fs = require("node:fs");
      console.log(${JSON.stringify(j({ type: "turn.completed", usage: { input_tokens: 10, cached_input_tokens: 0, output_tokens: 1 } }))});
      const t = setInterval(() => {
        if (fs.existsSync(${JSON.stringify(signal)})) {
          console.log(${JSON.stringify(j({ type: "turn.completed", usage: { input_tokens: 10, cached_input_tokens: 0, output_tokens: 1 } }))});
          clearInterval(t);
        }
      }, 100);
      setTimeout(() => {}, 20000);`);
    const cfg: AppConfig = { ...env.cfg, trust: { ...env.cfg.trust, home_root: env.dir }, agents: { ...env.cfg.agents, codex: { exec_command: [process.execPath, script] } } };
    let taskId = "";
    const db = {
      ...env.db,
      run: (sql: string, params?: unknown[]) => {
        if (sql.includes("SET pid = ?") && params) {
          taskId = params[params.length - 1] as string;
          // The child is running: wait until its first report is in the capture.
          const out = env.db.get<{ output_file: string }>(`SELECT output_file FROM tasks WHERE id = ?`, [taskId])!.output_file;
          for (let i = 0; i < 100; i++) {
            try { if (require("node:fs").readFileSync(out, "utf8").includes("turn.completed")) break; } catch { /* not yet */ }
            Bun.sleepSync(50);
          }
          // Someone else settles the row first (complete_task, say).
          env.db.run(`UPDATE tasks SET status = 'completed', result = 'settled elsewhere', completed_at = ? WHERE id = ?`, [Date.now(), taskId]);
        }
        return env.db.run(sql, params as never);
      },
    };
    const r = await dispatch(db as typeof env.db, cfg, { target_agent: "codex", prompt: "go", cwd, wait_seconds: 20 });
    if (!r.ok || r.data.status !== "completed") throw new Error(JSON.stringify(r));
    expect(r.data.usage).toBeNull();
    // A concurrent collector, through the plain connection, while the child may still be writing.
    const c = checkTask(env.db, { task_id: taskId });
    if (!c.ok) throw new Error(JSON.stringify(c));
    // The first report is in the capture (the proxy waited for it): it shows, provisionally.
    expect(c.data.usage).toMatchObject({ input_tokens: 10, provisional: true });
    expect(env.db.get<{ usage: string | null }>(`SELECT usage FROM tasks WHERE id = ?`, [taskId])?.usage).toBeNull();
    // Once the stop is confirmed, usage is recorded.
    const deadline = Date.now() + 15_000;
    let stored: string | null = null;
    while (Date.now() < deadline) {
      stored = env.db.get<{ usage: string | null }>(`SELECT usage FROM tasks WHERE id = ?`, [taskId])?.usage ?? null;
      if (stored !== null) break;
      await Bun.sleep(100);
    }
    expect(stored).not.toBeNull();
    // The stop came after the first report and before the second: exactly the first.
    expect(JSON.parse(stored!)).toMatchObject({ input_tokens: 10, output_tokens: 1, turns: 1 });
    expect(env.db.get<{ usage_pending: number | null }>(`SELECT usage_pending FROM tasks WHERE id = ?`, [taskId])?.usage_pending).toBeNull();
  }), 30_000);
});

describe("a pending launch whose capture has not appeared yet", () => {
  test("is provisional, not final, with no capture and with an empty one", withEnv(async (env) => {
    const out = join(env.dir, "not-yet.log");
    env.db.run(`INSERT INTO tasks(id, description, assigned_to, cwd, status, via, created_at, started_at, completed_at, output_file, usage_pending)
                VALUES ('p', 'x', 'codex', '/w', 'completed', 'dispatch', ?, ?, ?, ?, 1)`, [Date.now(), Date.now(), Date.now(), out]);
    expect(recordUsage(env.db, "p")).toBeNull();
    // An empty capture that shows no recent write (as if it appeared after
    // the activity check): only the launch time says the run is young.
    writeFileSync(out, "");
    const old = (Date.now() - 2 * 24 * 60 * 60 * 1000) / 1000;
    require("node:fs").utimesSync(out, old, old);
    expect(recordUsage(env.db, "p")).toBeNull();
    expect(env.db.get<{ usage: string | null }>(`SELECT usage FROM tasks WHERE id = 'p'`)?.usage).toBeNull();
    // Its report arrives later and is still collected once it is final.
    writeFileSync(out, CODEX);
    env.db.run(`UPDATE tasks SET usage_pending = NULL WHERE id = 'p'`);
    expect(recordUsage(env.db, "p")).toMatchObject({ input_tokens: 600 });
  }));
});

