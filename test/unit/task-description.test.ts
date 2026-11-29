// test/unit/task-description.test.ts
//
// A queued task's instructions must be readable in full by whoever takes it.
//
// The inbox carries only a clipped preview (300 chars), and claiming a task
// takes it out of the inbox — so before this, a recipient could accept work
// whose instructions it had no way to read through cempala at all. Both
// `claim_task` and `check_task` now return the stored description verbatim.

import { describe, test, expect } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withEnv } from "./_helpers.ts";
import { createTask } from "../../src/tools/create-task.ts";
import { claimTask } from "../../src/tools/claim-task.ts";
import { checkTask } from "../../src/tools/check-task.ts";
import { summarizeInbox } from "../../src/tools/inbox.ts";

// Long, multi-line, and with the one instruction that matters at the END —
// exactly the part a preview drops.
const LONG = "Background:\n" + "context line. ".repeat(60) + "\n\nTHE ACTUAL ASK: rename foo to bar in src/x.ts";

describe("full task description", () => {
  test("survives the clipped inbox: claim_task and check_task return it verbatim", withEnv(async (env) => {
    const root = mkdtempSync(join(tmpdir(), "cempala-desc-home-"));
    try {
      const cwd = join(root, "w");
      mkdirSync(cwd, { recursive: true });
      const cfg = { ...env.cfg, trust: { ...env.cfg.trust, home_root: root } };

      const created = await createTask(env.db, cfg, {
        description: LONG, created_by: "claude", assigned_to: "someone-else", cwd, deliver: false,
      });
      if (!created.ok) throw new Error(JSON.stringify(created));
      const id = created.data.task_id;

      // Precondition: the inbox really does clip it.
      const inbox = summarizeInbox(env.db, "someone-else");
      const preview = inbox?.tasks.find((t) => t.task_id === id);
      expect(preview?.truncated).toBe(true);
      expect(preview?.description).not.toContain("THE ACTUAL ASK");

      const claimed = claimTask(env.db, { task_id: id, agent_id: "someone-else" });
      if (!claimed.ok) throw new Error(JSON.stringify(claimed));
      expect(claimed.data.description).toBe(LONG);
      expect(claimed.data.created_by).toBe("claude");

      const checked = checkTask(env.db, { task_id: id });
      if (!checked.ok) throw new Error(JSON.stringify(checked));
      expect(checked.data.description).toBe(LONG);
      expect(checked.data.assigned_to).toBe("someone-else");
      expect(checked.data.cwd).toBe(claimed.data.cwd);
      // Internal liveness bookkeeping is not part of the tool's contract.
      expect("pid_is_agent" in checked.data).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }));
});
