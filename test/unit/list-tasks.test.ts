// test/unit/list-tasks.test.ts
//
// Task discovery: a caller must be able to find tasks without already holding
// their ids — above all, to recover the id of a dispatch whose reply was lost
// to a client-side timeout.

import { describe, test, expect } from "bun:test";
import { withEnv } from "./_helpers.ts";
import { listTasks } from "../../src/tools/list-tasks.ts";
import type { DB } from "../../src/db/client.ts";

function insert(db: DB, id: string, o: { status?: string; by?: string; to?: string; at: number; desc?: string }) {
  for (const a of [o.by, o.to]) if (a) db.run(`INSERT OR IGNORE INTO agents(id, display_name, created_at) VALUES (?, ?, 0)`, [a, a]);
  db.run(
    `INSERT INTO tasks(id, description, created_by, assigned_to, cwd, status, via, created_at)
     VALUES (?, ?, ?, ?, '/w', ?, 'dispatch', ?)`,
    [id, o.desc ?? `task ${id}`, o.by ?? null, o.to ?? null, o.status ?? "pending", o.at],
  );
}

describe("list_tasks", () => {
  test("recovers a lost dispatch: filter by creator and status, newest first", withEnv((env) => {
    insert(env.db, "a", { by: "claude", to: "codex", status: "running", at: 100 });
    insert(env.db, "b", { by: "claude", to: "codex", status: "completed", at: 200 });
    insert(env.db, "c", { by: "opencode", to: "codex", status: "running", at: 300 });
    insert(env.db, "d", { by: "claude", to: "claude", status: "running", at: 400 });

    const r = listTasks(env.db, { created_by: "claude", status: "running" });
    if (!r.ok) throw new Error(JSON.stringify(r));
    expect(r.data.tasks.map((t) => t.task_id)).toEqual(["d", "a"]);
    expect(r.data.next_cursor).toBeUndefined();

    const multi = listTasks(env.db, { status: ["completed", "running"], assigned_to: "codex" });
    if (!multi.ok) throw new Error(JSON.stringify(multi));
    expect(multi.data.tasks.map((t) => t.task_id)).toEqual(["c", "b", "a"]);

    const since = listTasks(env.db, { since: 250 });
    if (!since.ok) throw new Error(JSON.stringify(since));
    expect(since.data.tasks.map((t) => t.task_id)).toEqual(["d", "c"]);
  }));

  test("keyset pages are exact even with equal timestamps, and survive inserts between pages", withEnv((env) => {
    for (const id of ["t1", "t2", "t3", "t4", "t5"]) insert(env.db, id, { at: 500 });
    const seen: string[] = [];
    let cursor: string | undefined;
    let first = true;
    do {
      const r = listTasks(env.db, { limit: 2, cursor });
      if (!r.ok) throw new Error(JSON.stringify(r));
      seen.push(...r.data.tasks.map((t) => t.task_id));
      cursor = r.data.next_cursor;
      // A task arriving mid-listing must not shift the remaining pages.
      if (first) { insert(env.db, "t9", { at: 900 }); first = false; }
    } while (cursor);
    expect(seen).toEqual(["t5", "t4", "t3", "t2", "t1"]);
  }));

  test("descriptions are previews, flagged when clipped", withEnv((env) => {
    insert(env.db, "long", { at: 1, desc: "x".repeat(1000) });
    const r = listTasks(env.db, {});
    if (!r.ok) throw new Error(JSON.stringify(r));
    expect(r.data.tasks[0]!.truncated).toBe(true);
    expect(r.data.tasks[0]!.description.length).toBe(300);
  }));

  test("bad input is a structured error, not a silent full listing", withEnv((env) => {
    for (const bad of [
      { status: "cancelled" }, { status: [] }, { limit: 0 }, { limit: 1.5 },
      { since: Number.NaN }, { cursor: "garbage" }, { assigned_to: "" },
    ]) {
      const r = listTasks(env.db, bad as never);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.code).toBe("invalid_input");
    }
  }));

  test("limit is capped", withEnv((env) => {
    for (let i = 0; i < 120; i++) insert(env.db, `n${i}`, { at: i });
    const r = listTasks(env.db, { limit: 10_000 });
    if (!r.ok) throw new Error(JSON.stringify(r));
    expect(r.data.tasks.length).toBe(100);
    expect(r.data.next_cursor).toBeDefined();
  }));
});
