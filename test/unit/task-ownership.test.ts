// test/unit/task-ownership.test.ts
//
// A task addressed to an agent is that agent's to claim and to complete.
// Agent ids are self-declared, so this stops accidents between cooperating
// agents — one taking, silently reassigning or closing another's work — not
// an agent that lies about who it is.

import { describe, test, expect } from "bun:test";
import { withEnv } from "./_helpers.ts";
import { claimTask } from "../../src/tools/claim-task.ts";
import { completeTask } from "../../src/tools/complete-task.ts";
import type { DB } from "../../src/db/client.ts";

function insertRow(db: DB, id: string, fields: Record<string, unknown>) {
  for (const a of [fields.assigned_to]) if (typeof a === "string") db.run(`INSERT OR IGNORE INTO agents(id, display_name, created_at) VALUES (?, ?, 0)`, [a, a]);
  const cols = { id, description: "work", cwd: "/w", via: "mailbox", created_at: 0, status: "pending", ...fields };
  const keys = Object.keys(cols);
  db.run(`INSERT INTO tasks(${keys.join(", ")}) VALUES (${keys.map(() => "?").join(", ")})`, Object.values(cols) as never);
}
const assignee = (db: DB, id: string) => db.get<{ a: string | null }>(`SELECT assigned_to AS a FROM tasks WHERE id = ?`, [id])?.a;

describe("claim_task", () => {
  test("only the assignee can claim an assigned task, and nothing is reassigned", withEnv((env) => {
    insertRow(env.db, "t", { assigned_to: "codex" });
    const other = claimTask(env.db, { task_id: "t", agent_id: "opencode" });
    expect(other.ok).toBe(false);
    if (!other.ok) expect(other.code).toBe("not_assignee");
    expect(assignee(env.db, "t")).toBe("codex");
    expect(claimTask(env.db, { task_id: "t", agent_id: "codex" }).ok).toBe(true);
  }));

  test("an unassigned task is open: the claimant becomes its assignee", withEnv((env) => {
    insertRow(env.db, "open", { assigned_to: null });
    expect(claimTask(env.db, { task_id: "open", agent_id: "claude" }).ok).toBe(true);
    expect(assignee(env.db, "open")).toBe("claude");
  }));
});

describe("complete_task", () => {
  test("a caller that names itself must be the assignee", withEnv((env) => {
    insertRow(env.db, "c", { assigned_to: "codex", status: "claimed" });
    const other = completeTask(env.db, { task_id: "c", status: "completed", result: "mine now", agent_id: "opencode" });
    expect(other.ok).toBe(false);
    if (!other.ok) expect(other.code).toBe("not_assignee");
    expect(env.db.get<{ s: string }>(`SELECT status AS s FROM tasks WHERE id = 'c'`)?.s).toBe("claimed");
    const own = completeTask(env.db, { task_id: "c", status: "completed", result: "done", agent_id: "codex" });
    expect(own.ok).toBe(true);
  }));

  test("omitting agent_id still works, so existing callers do not break", withEnv((env) => {
    insertRow(env.db, "legacy", { assigned_to: "codex", status: "running" });
    expect(completeTask(env.db, { task_id: "legacy", status: "completed", result: "done" }).ok).toBe(true);
  }));

  test("an unassigned task can be completed by whoever names itself", withEnv((env) => {
    insertRow(env.db, "u", { assigned_to: null, status: "running" });
    expect(completeTask(env.db, { task_id: "u", status: "failed", result: "x", agent_id: "anyone" }).ok).toBe(true);
  }));
});
