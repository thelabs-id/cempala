// test/unit/delivery-report.test.ts
//
// create_task reports `delivery: "dispatched"` (and a network_enforcement)
// only when THIS call actually launched a worker. A task that someone else
// claimed and completed before delivery could start it is reported as
// settled elsewhere, with no enforcement label for a process that never ran.

import { describe, test, expect } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withEnv } from "./_helpers.ts";
import { createTask } from "../../src/tools/create-task.ts";
import type { AppConfig } from "../../src/config.ts";

function setup(base: AppConfig) {
  const dir = mkdtempSync(join(tmpdir(), "cempala-delivery-"));
  const root = mkdtempSync(join(tmpdir(), "cempala-delivery-home-"));
  const cwd = join(root, "w");
  mkdirSync(cwd, { recursive: true });
  writeFileSync(join(dir, "agent.js"), `console.log(JSON.stringify({ result: "agent ran" }));`);
  const agent = { exec_command: [process.execPath, join(dir, "agent.js")] };
  const cfg: AppConfig = {
    ...base,
    trust: { ...base.trust, home_root: root },
    agents: { codex: agent, claude: agent, antigravity: agent, opencode: agent },
  };
  return { cfg, cwd, cleanup: () => { for (const d of [dir, root]) rmSync(d, { recursive: true, force: true }); } };
}

describe("delivery is reported from what this call did", () => {
  test("a task settled by someone else before delivery started is NOT reported dispatched", withEnv(async (env) => {
    const { cfg, cwd, cleanup } = setup(env.cfg);
    try {
      // Another server claims and completes the row the instant it appears —
      // the window between create_task's insert and its launch.
      env.db.raw.exec(`
        CREATE TRIGGER test_settle_elsewhere AFTER INSERT ON tasks
        BEGIN
          UPDATE tasks SET status = 'completed', result = 'done by hand', completed_at = 1 WHERE id = NEW.id;
        END;`);
      const r = await createTask(env.db, cfg, { description: "work", created_by: "claude", assigned_to: "codex", cwd });
      if (!r.ok) throw new Error(JSON.stringify(r));
      expect(r.data).toMatchObject({ status: "completed", delivery: "queued", reason: "settled_elsewhere", detail: "done by hand" });
      expect("network_enforcement" in r.data).toBe(false);
      const row = env.db.get<{ pid: number | null; started_at: number | null }>(`SELECT pid, started_at FROM tasks`);
      expect(row).toEqual({ pid: null, started_at: null });
    } finally {
      cleanup();
    }
  }));

  test("a task this call did launch is still reported dispatched, with its enforcement", withEnv(async (env) => {
    const { cfg, cwd, cleanup } = setup(env.cfg);
    try {
      const r = await createTask(env.db, cfg, { description: "work", created_by: "claude", assigned_to: "codex", cwd });
      if (!r.ok) throw new Error(JSON.stringify(r));
      expect(r.data).toMatchObject({ delivery: "dispatched", network_enforcement: "sandboxed" });
      // Let the delivered run settle before the temp dirs go away.
      await Bun.sleep(1_500);
    } finally {
      cleanup();
    }
  }));
});
