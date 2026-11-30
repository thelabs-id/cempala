// test/unit/bounded-output.test.ts
//
// Output handling is bounded: capture files are read by their tail, results
// are capped inline (never silently), stale-task sweeps work in batches, and
// output retention — opt-in — deletes only what it owns.

import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withEnv } from "./_helpers.ts";
import {
  boundResultText, readCaptureTail, reconcileOutcome, parseAgentOutput,
  OUTPUT_READ_LIMIT_BYTES, RESULT_INLINE_LIMIT_CHARS,
} from "../../src/tools/agent-output.ts";
import { pruneOutputs, sweepStaleTasks, SWEEP_BATCH } from "../../src/reaper.ts";
import { loadConfig } from "../../src/config.ts";
import type { DB } from "../../src/db/client.ts";

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "cempala-bounded-")); });
afterEach(() => { try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } });

function insertRow(db: DB, id: string, fields: Record<string, unknown>) {
  const cols = { id, description: "work", cwd: "/w", via: "dispatch", created_at: 0, status: "pending", ...fields };
  const keys = Object.keys(cols);
  db.run(`INSERT INTO tasks(${keys.join(", ")}) VALUES (${keys.map(() => "?").join(", ")})`, Object.values(cols) as never);
}

describe("readCaptureTail", () => {
  test("a small file is read whole; a missing one is empty", () => {
    const f = join(dir, "small.log");
    writeFileSync(f, "line1\nline2\n");
    expect(readCaptureTail(f)).toBe("line1\nline2\n");
    expect(readCaptureTail(join(dir, "absent.log"))).toBe("");
    expect(readCaptureTail(null)).toBe("");
  });

  test("a large file is read by its tail, starting at a line boundary", () => {
    const f = join(dir, "big.log");
    writeFileSync(f, "first line that must not survive\n" + "x".repeat(100) + "\nlast\n");
    const tail = readCaptureTail(f, 60);
    expect(tail.length).toBeLessThanOrEqual(60);
    expect(tail).toBe("last\n"); // the half-cut line before it is dropped
  });

  test("the verdict at the end of a capture far beyond the limit is still found", () => {
    const f = join(dir, "huge.log");
    const filler = (JSON.stringify({ type: "item.started", item: { text: "x".repeat(1000) } }) + "\n")
      .repeat(Math.ceil((OUTPUT_READ_LIMIT_BYTES * 1.2) / 1000));
    const final = JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "FINAL ANSWER" }) + "\n";
    writeFileSync(f, filler + final);
    const tail = readCaptureTail(f);
    expect(tail.length).toBeLessThanOrEqual(OUTPUT_READ_LIMIT_BYTES);
    expect(parseAgentOutput(tail).resultText).toBe("FINAL ANSWER");
  });
});

describe("inline results are capped, and say so", () => {
  test("boundResultText leaves short text alone and marks a cut", () => {
    expect(boundResultText("short")).toBe("short");
    const long = "y".repeat(RESULT_INLINE_LIMIT_CHARS + 500);
    const bounded = boundResultText(long);
    expect(bounded.length).toBeLessThan(long.length);
    expect(bounded).toContain("truncated: 500 more characters");
    expect(bounded).toContain("output_file");
  });

  test("every settle path is bounded, through reconcileOutcome", () => {
    const r = reconcileOutcome({ resultText: "z".repeat(RESULT_INLINE_LIMIT_CHARS * 2), exitCode: 0, readStderr: () => "" });
    expect(r.resultText.length).toBeLessThan(RESULT_INLINE_LIMIT_CHARS + 200);
    expect(r.ok).toBe(true);
  });
});

describe("the stale sweep works in batches", () => {
  test("a backlog bigger than one batch is worked off across calls", withEnv((env) => {
    const n = SWEEP_BATCH + 7;
    for (let i = 0; i < n; i++) insertRow(env.db, `s${i}`, { status: "running", started_at: 1, pid: null });
    const first = sweepStaleTasks(env.db, 10_000_000_000);
    expect(first.swept).toBe(SWEEP_BATCH);
    const second = sweepStaleTasks(env.db, 10_000_000_000);
    expect(second.swept).toBe(7);
  }));
});

describe("output retention (opt-in)", () => {
  const DAY = 24 * 60 * 60 * 1000;
  const NOW = 100 * DAY;

  /**
   * A capture last written `age` before NOW. Retention never deletes a
   * capture still being written, so the files carry an mtime on the same
   * clock as NOW, not the real one.
   */
  function capture(name: string, age: number = 40 * DAY): string {
    const f = join(dir, "outputs", name);
    mkdirSync(join(dir, "outputs"), { recursive: true });
    const at = new Date(NOW - age);
    for (const suffix of ["", ".err", ".in"]) { writeFileSync(f + suffix, "data"); utimesSync(f + suffix, at, at); }
    return f;
  }

  test("off by default: nothing is deleted", withEnv((env) => {
    const f = capture("old.log");
    insertRow(env.db, "old", { status: "completed", completed_at: 1, output_file: f });
    expect(pruneOutputs(env.db, { outputDir: join(dir, "outputs"), retentionDays: undefined }, NOW)).toBe(0);
    expect(pruneOutputs(env.db, { outputDir: join(dir, "outputs"), retentionDays: 0 }, NOW)).toBe(0);
    expect(existsSync(f)).toBe(true);
  }));

  test("finished tasks past the window lose their files; the row keeps its result", withEnv((env) => {
    const old = capture("old.log");
    const young = capture("young.log");
    const live = capture("live.log");
    insertRow(env.db, "old", { status: "completed", result: "kept", completed_at: NOW - 40 * DAY, output_file: old });
    insertRow(env.db, "young", { status: "completed", completed_at: NOW - 5 * DAY, output_file: young });
    insertRow(env.db, "live", { status: "running", started_at: NOW - 40 * DAY, output_file: live });
    expect(pruneOutputs(env.db, { outputDir: join(dir, "outputs"), retentionDays: 30 }, NOW)).toBe(1);
    for (const s of ["", ".err", ".in"]) expect(existsSync(old + s)).toBe(false);
    expect(existsSync(young)).toBe(true);
    expect(existsSync(live)).toBe(true);
    const row = env.db.get<{ result: string; output_file: string | null }>(`SELECT result, output_file FROM tasks WHERE id = 'old'`);
    expect(row).toEqual({ result: "kept", output_file: null });
  }));

  test("a recorded path outside the output directory is never deleted", withEnv((env) => {
    const outside = join(dir, "elsewhere.txt");
    writeFileSync(outside, "not ours");
    mkdirSync(join(dir, "outputs"), { recursive: true });
    insertRow(env.db, "x", { status: "completed", completed_at: 1, output_file: outside });
    pruneOutputs(env.db, { outputDir: join(dir, "outputs"), retentionDays: 1 }, NOW);
    expect(existsSync(outside)).toBe(true);
  }));

  test("a retention that is not a whole number of days is rejected at load", () => {
    for (const key of ["output_retention_days", "worktree_retention_days"]) {
      for (const bad of ["-1", "1.5", "\"30\""]) {
        const p = join(dir, `cfg-${Math.random().toString(36).slice(2)}.toml`);
        writeFileSync(p, `[server]\n${key} = ${bad}\n`);
        expect(() => loadConfig(p)).toThrow(new RegExp(key));
      }
    }
    const ok = join(dir, "ok.toml");
    writeFileSync(ok, `[server]\noutput_retention_days = 30\nworktree_retention_days = 14\n`);
    expect(loadConfig(ok).server.output_retention_days).toBe(30);
    expect(loadConfig(ok).server.worktree_retention_days).toBe(14);
  });
});

describe("output retention resumes where it stopped", () => {
  test("rows it must keep skipping, more than one window's worth, never hold back the rows behind them", withEnv((env) => {
    const dir = mkdtempSync(join(tmpdir(), "cempala-cursor-"));
    try {
      const outDir = join(dir, "outputs");
      mkdirSync(outDir);
      const DAY = 24 * 60 * 60 * 1000;
      const now = Date.now();
      // 1,200 old rows whose process still exists (this test runner): kept, every time.
      env.db.raw.transaction(() => {
        for (let i = 0; i < 1200; i++) {
          env.db.run(`INSERT INTO tasks(id, description, cwd, status, via, created_at, completed_at, output_file, pid)
                      VALUES (?, 'w', '/w', 'completed', 'dispatch', 0, ?, ?, ?)`, [`held-${String(i).padStart(4, "0")}`, 1 + i, join(outDir, `held-${i}.log`), process.pid]);
        }
      })();
      // Behind them all, one that can go.
      const idle = join(outDir, "idle.log");
      writeFileSync(idle, "x");
      utimesSync(idle, new Date(now - 40 * DAY), new Date(now - 40 * DAY));
      env.db.run(`INSERT INTO tasks(id, description, cwd, status, via, created_at, completed_at, output_file) VALUES ('idle', 'w', '/w', 'completed', 'dispatch', 0, 5000, ?)`, [idle]);
      let pruned = 0;
      for (let pass = 0; pass < 3 && existsSync(idle); pass++) pruned += pruneOutputs(env.db, { outputDir: outDir, retentionDays: 1 }, now);
      expect(existsSync(idle)).toBe(false);
      expect(pruned).toBe(1);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }));
});
