// test/unit/check-task-progress.test.ts
//
// check_task during a run: elapsed time and the time of the agent's last
// write on every reply, so a caller can tell a long run that is working from
// one that has gone quiet; and an opt-in, bounded tail of what it wrote.

import { describe, test, expect } from "bun:test";
import { utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { withEnv } from "./_helpers.ts";
import { checkTask, MAX_TAIL_CHARS, MAX_TAIL_LINES } from "../../src/tools/check-task.ts";

/** A running row whose pid is this test process, so it stays `running`. */
function runningTask(env: { db: import("../../src/db/client.ts").DB; dir: string }, id: string, startedAt: number) {
  const out = join(env.dir, `${id}.out`);
  env.db.run(
    `INSERT INTO tasks(id, description, assigned_to, cwd, status, via, created_at, started_at, pid, pid_is_agent, output_file, network_enforcement, parent_task_id)
     VALUES (?, 'work', 'codex', '/w', 'running', 'dispatch', ?, ?, ?, 1, ?, 'sandboxed', 'the-parent')`,
    [id, startedAt, startedAt, process.pid, out]);
  return out;
}

describe("check_task progress", () => {
  test("a running task reports elapsed_ms, last_output_at, its parent and network enforcement", withEnv(async (env) => {
    const started = Date.now() - 5_000;
    const out = runningTask(env, "t-prog", started);
    writeFileSync(out, `{"type":"turn.started"}\n`);
    const written = Date.now() - 2_000;
    utimesSync(out, written / 1000, written / 1000);
    writeFileSync(`${out}.err`, "");
    const errAt = Date.now() - 60_000;
    utimesSync(`${out}.err`, errAt / 1000, errAt / 1000);

    const r = checkTask(env.db, { task_id: "t-prog" });
    if (!r.ok) throw new Error(JSON.stringify(r));
    expect(r.data.status).toBe("running");
    expect(r.data.elapsed_ms).toBeGreaterThanOrEqual(5_000);
    expect(r.data.elapsed_ms).toBeLessThan(60_000);
    // The later of the two streams' writes.
    expect(Math.abs((r.data.last_output_at ?? 0) - written)).toBeLessThan(1_000);
    expect(r.data.parent_task_id).toBe("the-parent");
    expect(r.data.network_enforcement).toBe("sandboxed");
    expect(r.data.output_tail).toBeUndefined();
  }));

  test("a finished task's elapsed_ms stops at completion; a task never started has none", withEnv(async (env) => {
    env.db.run(
      `INSERT INTO tasks(id, description, assigned_to, cwd, status, via, created_at, started_at, completed_at)
       VALUES ('t-done', 'x', 'codex', '/w', 'completed', 'dispatch', 1000, 1000, 4000)`);
    env.db.run(`INSERT INTO tasks(id, description, cwd, status, via, created_at) VALUES ('t-queued', 'x', '/w', 'pending', 'mailbox', 1)`);
    const done = checkTask(env.db, { task_id: "t-done" });
    const queued = checkTask(env.db, { task_id: "t-queued" });
    if (!done.ok || !queued.ok) throw new Error("check failed");
    expect(done.data.elapsed_ms).toBe(3_000);
    expect(done.data.last_output_at).toBeNull();
    expect(queued.data.elapsed_ms).toBeNull();
  }));

  test("tail_lines returns the last lines of both streams", withEnv(async (env) => {
    const out = runningTask(env, "t-tail", Date.now());
    writeFileSync(out, ["one", "two", "three", "four", ""].join("\n"));
    writeFileSync(`${out}.err`, "warning: slow\n");
    const r = checkTask(env.db, { task_id: "t-tail", tail_lines: 2 });
    if (!r.ok) throw new Error(JSON.stringify(r));
    expect(r.data.output_tail).toEqual({ stdout: "three\nfour", stderr: "warning: slow", truncated: true });
    const all = checkTask(env.db, { task_id: "t-tail", tail_lines: 10 });
    if (!all.ok) throw new Error(JSON.stringify(all));
    expect(all.data.output_tail?.stdout).toBe("one\ntwo\nthree\nfour");
    expect(all.data.output_tail?.truncated).toBe(false);
  }));

  test("tail_lines is capped in lines and characters", withEnv(async (env) => {
    const out = runningTask(env, "t-cap", Date.now());
    writeFileSync(out, Array.from({ length: 200 }, (_, i) => `line ${i}`).join("\n"));
    const r = checkTask(env.db, { task_id: "t-cap", tail_lines: 1_000 });
    if (!r.ok) throw new Error(JSON.stringify(r));
    expect(r.data.output_tail?.stdout.split("\n").length).toBe(MAX_TAIL_LINES);
    expect(r.data.output_tail?.stdout.endsWith("line 199")).toBe(true);

    writeFileSync(out, "x".repeat(MAX_TAIL_CHARS * 3));
    const wide = checkTask(env.db, { task_id: "t-cap", tail_lines: 5 });
    if (!wide.ok) throw new Error(JSON.stringify(wide));
    expect(wide.data.output_tail?.stdout.length).toBe(MAX_TAIL_CHARS);
    expect(wide.data.output_tail?.truncated).toBe(true);
  }));

  test("no capture on disk means no output_tail; a bad tail_lines is refused", withEnv(async (env) => {
    runningTask(env, "t-none", Date.now());
    const r = checkTask(env.db, { task_id: "t-none", tail_lines: 5 });
    if (!r.ok) throw new Error(JSON.stringify(r));
    expect(r.data.output_tail).toBeUndefined();
    for (const bad of [-1, 2.5, "3"]) {
      const b = checkTask(env.db, { task_id: "t-none", tail_lines: bad as unknown as number });
      expect(!b.ok && b.code).toBe("invalid_input");
    }
  }));

  test("capture files that are still empty are not output", withEnv(async (env) => {
    const out = runningTask(env, "t-empty", Date.now() - 10_000);
    // Launch creates both files before the agent writes anything.
    writeFileSync(out, "");
    writeFileSync(`${out}.err`, "");
    const r = checkTask(env.db, { task_id: "t-empty" });
    if (!r.ok) throw new Error(JSON.stringify(r));
    expect(r.data.last_output_at).toBeNull();
  }));

  test("a line longer than the read window still shows, marked as cut", withEnv(async (env) => {
    const out = runningTask(env, "t-long", Date.now());
    writeFileSync(out, `start\n${"y".repeat(100 * 1024)}\n`);
    const r = checkTask(env.db, { task_id: "t-long", tail_lines: 3 });
    if (!r.ok) throw new Error(JSON.stringify(r));
    expect(r.data.output_tail?.stdout).toBe("y".repeat(MAX_TAIL_CHARS));
    expect(r.data.output_tail?.truncated).toBe(true);
  }));

  test("the tail is raw: CRLF read as line breaks, whitespace and blank lines kept", withEnv(async (env) => {
    const out = runningTask(env, "t-raw", Date.now());
    writeFileSync(out, "  indented\r\nnext  \r\n\r\n\r\n");
    const r = checkTask(env.db, { task_id: "t-raw", tail_lines: 10 });
    if (!r.ok) throw new Error(JSON.stringify(r));
    expect(r.data.output_tail?.stdout).toBe("  indented\nnext  \n\n");
    expect(r.data.output_tail?.truncated).toBe(false);
  }));

  test("the character cap never leaves half a surrogate pair at the start", withEnv(async (env) => {
    const out = runningTask(env, "t-emoji", Date.now());
    writeFileSync(out, "😀" + "z".repeat(MAX_TAIL_CHARS - 1));
    const r = checkTask(env.db, { task_id: "t-emoji", tail_lines: 5 });
    if (!r.ok) throw new Error(JSON.stringify(r));
    const tail = r.data.output_tail?.stdout ?? "";
    const first = tail.charCodeAt(0);
    expect(first >= 0xdc00 && first <= 0xdfff).toBe(false);
    expect(tail).toBe("z".repeat(MAX_TAIL_CHARS - 1));
    expect(r.data.output_tail?.truncated).toBe(true);
  }));
});
