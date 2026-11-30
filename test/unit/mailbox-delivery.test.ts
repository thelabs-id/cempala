// test/unit/mailbox-delivery.test.ts
//
// The mailbox's two halves: DELIVERY (create_task runs the assignee) and
// ANNOUNCEMENT (pending work rides back on the assignee's own tool
// results).
//
// These exist because the mailbox previously had neither. A task assigned
// to an agent was a row and nothing else: nothing started that agent,
// nothing told it, and the reaper — which only sweeps `running` — could
// not even see that the task was there. The observed result was 77
// messages sent and 77 unread, `claim_task` never once called, and a
// review task pending for hours while its creator waited.
//
// So the assertions here are deliberately about EFFECTS rather than
// intentions: that a real process ran, that the row it ran under reached a
// terminal state carrying that process's output, and that work nobody
// delivered still becomes visible to the agent it was left for.

import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { join } from "node:path";
import { makeEnv } from "./_helpers.ts";
import { DEFAULT_CONFIG, type AppConfig } from "../../src/config.ts";
import { createTask, deliveryDepth, DELIVERY_DEPTH_ENV } from "../../src/tools/create-task.ts";
import { checkTask } from "../../src/tools/check-task.ts";
import { claimTask } from "../../src/tools/claim-task.ts";
import { completeTask } from "../../src/tools/complete-task.ts";
import { executeTaskRow, classifyForExecution } from "../../src/tools/dispatch.ts";
import { sendMessage } from "../../src/tools/send-message.ts";
import { summarizeInbox } from "../../src/tools/inbox.ts";
import { canonicalize } from "../../src/security/paths.ts";

let scriptsDir: string;
/** The trust root for these tests — a temp dir, never the real home. */
let trustRoot: string;
let homeCwd: string;
let cfg: AppConfig;

/** Poll the row until it leaves `running`, or give up. */
async function settled(db: Parameters<typeof checkTask>[0], taskId: string, ms = 10_000) {
  const deadline = Date.now() + ms;
  for (;;) {
    const r = checkTask(db, { task_id: taskId });
    const status = r.ok ? r.data.status : "error";
    if (status !== "running" && status !== "pending") return r;
    if (Date.now() >= deadline) return r;
    await new Promise((res) => setTimeout(res, 50));
  }
}

beforeEach(() => {
  scriptsDir = mkdtempSync(join(tmpdir(), "cempala-mailbox-"));
  // A fake agent CLI that proves it actually ran AND that it received the
  // task's own description — delivery that spawned the right agent with
  // the wrong work would otherwise look identical to delivery that worked.
  writeFileSync(
    join(scriptsDir, "agent.js"),
    // The prompt arrives on stdin for every CLI that reads it there (see
    // ResolvedArgv.stdin), and as the last argument only for antigravity.
    `let prompt = "";
     try { prompt = require("node:fs").readFileSync(0, "utf-8"); } catch {}
     if (!prompt) prompt = process.argv[process.argv.length - 1];
     console.log(JSON.stringify({ result: "AGENT RAN: " + (prompt.includes("SENTINEL-WORK") ? "got the work" : "wrong prompt") }));`,
  );
  // A private trust root rather than a directory under the real home:
  // two of these files running at once must not be able to delete each
  // other's working directory, and no test should be writing into
  // $HOME at all.
  trustRoot = mkdtempSync(join(tmpdir(), "cempala-mailbox-home-"));
  homeCwd = join(trustRoot, "workspace");
  mkdirSync(homeCwd, { recursive: true });

  const fake = { exec_command: [process.execPath, join(scriptsDir, "agent.js")] };
  cfg = {
    ...DEFAULT_CONFIG,
    trust: { ...DEFAULT_CONFIG.trust, home_root: trustRoot },
    agents: { codex: fake, claude: fake, antigravity: fake, opencode: fake },
    source: "<test>",
  };
});

afterEach(() => {
  try { rmSync(scriptsDir, { recursive: true, force: true }); } catch { /* ignore */ }
  try { rmSync(trustRoot, { recursive: true, force: true }); } catch { /* ignore */ }
});

describe("mailbox delivery", () => {
  test("a task assigned to a dispatchable agent actually runs it, and the row carries the result", async () => {
    const env = makeEnv();
    try {
      const created = await createTask(env.db, { ...cfg, server: env.cfg.server }, {
        description: "SENTINEL-WORK: review the thing",
        created_by: "opencode",
        assigned_to: "codex",
        cwd: homeCwd,
      });
      expect(created.ok).toBe(true);
      if (!created.ok) throw new Error("unreachable");
      if (!("delivery" in created.data)) throw new Error("expected a delivery verdict");

      // Reported as dispatched, and — the part that matters — the spawn
      // has already happened by the time create_task returns, so the row
      // is running rather than merely intended.
      expect(created.data.delivery).toBe("dispatched");
      expect(created.data.status).toBe("running");

      const row = env.db.get<{ status: string; pid: number | null; via: string }>(
        `SELECT status, pid, via FROM tasks WHERE id = ?`, [created.data.task_id],
      );
      expect(row?.status).toBe("running");
      expect(row?.pid).toBeGreaterThan(0);
      // Still a mailbox task: delivery runs it, it does not reclassify it.
      expect(row?.via).toBe("mailbox");

      // And it settles on its own, with the agent's output — no claim_task
      // or complete_task call from the agent required.
      const done = await settled(env.db, created.data.task_id);
      expect(done.ok).toBe(true);
      if (!done.ok) throw new Error("unreachable");
      expect(done.data.status).toBe("completed");
      expect(done.data.result).toBe("AGENT RAN: got the work");
    } finally {
      env.cleanup();
    }
  }, 20_000);

  test("the prompt denylist covers delivered tasks, which create_task alone never checked", async () => {
    // create_task validates the CWD; the prompt rules live with the code
    // that spawns. Now that a description can reach an agent, it has to
    // clear the same bar a dispatch prompt does — otherwise the mailbox
    // would be the way around the denylist.
    const env = makeEnv();
    try {
      const r = await createTask(env.db, { ...cfg, server: env.cfg.server }, {
        description: "SENTINEL-WORK: tidy the box with sudo rm -rf /",
        created_by: "opencode",
        assigned_to: "codex",
        cwd: homeCwd,
      });
      expect(r.ok).toBe(false);
      if (r.ok) throw new Error("unreachable");
      expect(r.code).toBe("denylist_prompt");
      // Refused, and refused BEFORE anything ran.
      const row = env.db.get<{ status: string; pid: number | null }>(
        `SELECT status, pid FROM tasks WHERE description LIKE 'SENTINEL-WORK%'`,
      );
      expect(row?.status).toBe("rejected");
      expect(row?.pid).toBeNull();
    } finally {
      env.cleanup();
    }
  });

  test("every reason a task is not delivered is named, and nothing is spawned", async () => {
    const env = makeEnv();
    const cfgT = { ...cfg, server: env.cfg.server };
    try {
      const cases: Array<[string, Parameters<typeof createTask>[2], string]> = [
        ["no assignee", { description: "w", created_by: "opencode", cwd: homeCwd }, "unassigned"],
        ["opted out", { description: "w", created_by: "opencode", assigned_to: "codex", cwd: homeCwd, deliver: false }, "not_requested"],
        ["note to self", { description: "w", created_by: "codex", assigned_to: "codex", cwd: homeCwd }, "self_assigned"],
        ["unknown agent", { description: "w", created_by: "opencode", assigned_to: "gemini", cwd: homeCwd }, "agent_not_dispatchable"],
      ];
      for (const [label, input, reason] of cases) {
        const r = await createTask(env.db, cfgT, input);
        expect(r.ok).toBe(true);
        if (!r.ok) throw new Error(`${label}: unreachable`);
        if (!("delivery" in r.data)) throw new Error(`${label}: expected a delivery verdict`);
        expect(`${label}:${r.data.delivery}`).toBe(`${label}:queued`);
        expect(`${label}:${"reason" in r.data ? r.data.reason : ""}`).toBe(`${label}:${reason}`);
        // Queued means recorded and untouched: claimable by hand, never run.
        expect(`${label}:${r.data.status}`).toBe(`${label}:pending`);
        const row = env.db.get<{ pid: number | null }>(`SELECT pid FROM tasks WHERE id = ?`, [r.data.task_id]);
        expect(`${label}:${row?.pid}`).toBe(`${label}:null`);
      }
    } finally {
      env.cleanup();
    }
  });

  test("an assignee whose CLI is not installed is queued, not failed", async () => {
    // The distinction is what makes it recoverable: a queued task can
    // still be claimed by hand, while a failed one reads as work that was
    // attempted and went wrong.
    const env = makeEnv();
    try {
      const r = await createTask(env.db, {
        ...cfg,
        server: env.cfg.server,
        agents: { ...cfg.agents, codex: { exec_command: ["cempala-no-such-cli-xyz"] } },
      }, {
        description: "w", created_by: "opencode", assigned_to: "codex", cwd: homeCwd,
      });
      expect(r.ok).toBe(true);
      if (!r.ok) throw new Error("unreachable");
      if (!("delivery" in r.data)) throw new Error("expected a delivery verdict");
      expect(r.data.delivery).toBe("queued");
      expect("reason" in r.data ? r.data.reason : "").toBe("cli_unavailable");
      expect(r.data.status).toBe("pending");
    } finally {
      env.cleanup();
    }
  });
});

describe("mailbox delivery — per-agent policy", () => {
  test("a delivered task reports what was actually enforced, per agent", async () => {
    // `dispatch` has always said what restriction it applied; delivery
    // starts an agent too, so it has to say the same. Antigravity is the
    // case that makes this matter: `agy` has no argv-level network switch,
    // so "no network" cannot be enforced for it at all, and a caller
    // handing it work must be able to see that rather than assume the
    // guarantee the other agents give.
    const cases: Array<[string, "tools_only" | "sandboxed" | "not_enforceable"]> = [
      ["claude", "tools_only"],
      ["codex", "sandboxed"],
      ["opencode", "tools_only"],
      ["antigravity", "not_enforceable"],
    ];
    for (const [agent, expected] of cases) {
      const env = makeEnv();
      try {
        const r = await createTask(env.db, { ...cfg, server: env.cfg.server }, {
          description: "SENTINEL-WORK: go",
          // Never the assignee itself — a task an agent files for itself
          // is a note, not a handoff, and is deliberately not delivered.
          created_by: agent === "opencode" ? "claude" : "opencode",
          assigned_to: agent, cwd: homeCwd,
        });
        expect(r.ok).toBe(true);
        if (!r.ok) throw new Error(`${agent}: unreachable`);
        if (!("delivery" in r.data)) throw new Error(`${agent}: expected a delivery verdict`);
        expect(`${agent}:${r.data.delivery}`).toBe(`${agent}:dispatched`);
        expect(`${agent}:${"network_enforcement" in r.data ? r.data.network_enforcement : "absent"}`)
          .toBe(`${agent}:${expected}`);
        await settled(env.db, r.data.task_id);
      } finally {
        env.cleanup();
      }
    }
  }, 30_000);
});

describe("mailbox delivery — races and failures", () => {
  test("an agent's own complete_task during the wait is not overwritten by reconciliation", async () => {
    // The in-wait branch used to write its inferred outcome unconditionally,
    // so a delivered agent that reported its own result and then exited
    // inside the one-second window had that result replaced moments later
    // by whatever cempala parsed from stdout. The first writer to reach a
    // terminal state owns the row.
    const env = makeEnv();
    try {
      const slow = join(scriptsDir, "slow-agent.js");
      writeFileSync(slow, `setTimeout(() => { console.log(JSON.stringify({ result: "AGENT STDOUT" })); }, 400);`);
      const r = await createTask(env.db, {
        ...cfg, server: env.cfg.server,
        agents: { ...cfg.agents, codex: { exec_command: [process.execPath, slow] } },
      }, { description: "work", created_by: "opencode", assigned_to: "codex", cwd: homeCwd });
      expect(r.ok).toBe(true);
      if (!r.ok) throw new Error("unreachable");
      if (!("delivery" in r.data)) throw new Error("expected a delivery verdict");
      expect(r.data.delivery).toBe("dispatched");

      // The agent speaks for itself while the run is still in flight.
      const said = completeTask(env.db, {
        task_id: r.data.task_id, status: "completed", result: "AGENT SAID SO",
      });
      expect(said.ok).toBe(true);

      // Wait past the child's exit AND the one-second wait that follows
      // it, so reconciliation has actually had its chance to overwrite.
      // Asserting before that would only prove the row was right for a
      // moment — the bug was that it stopped being right afterwards.
      await new Promise((res) => setTimeout(res, 2000));
      const row = env.db.get<{ status: string; result: string }>(
        `SELECT status, result FROM tasks WHERE id = ?`, [r.data.task_id],
      );
      expect(row?.status).toBe("completed");
      expect(row?.result).toBe("AGENT SAID SO");
    } finally {
      env.cleanup();
    }
  }, 20_000);

  test("a run that reports its verdict and then outlives the wait is not reported as still running", async () => {
    // The timeout branch reaches no compare-and-swap on its way out, so it
    // used to return `running` unconditionally — including over a row the
    // agent had already settled with `complete_task` and then kept its
    // process alive past the deadline. Every other settle path defers to a
    // terminal state; this one has to as well.
    const env = makeEnv();
    try {
      const lingering = join(scriptsDir, "lingering.js");
      // Outlives the 1s wait by a wide margin, and says nothing on stdout.
      writeFileSync(lingering, `setTimeout(() => {}, 2500);`);
      const cfgT = {
        ...cfg, server: env.cfg.server,
        agents: { ...cfg.agents, codex: { exec_command: [process.execPath, lingering] } },
      };
      const queued = await createTask(env.db, cfgT, {
        description: "long one", created_by: "opencode", assigned_to: "codex",
        cwd: homeCwd, deliver: false,
      });
      expect(queued.ok).toBe(true);
      if (!queued.ok) throw new Error("unreachable");

      // Start it, and settle the row from "the agent" while it runs.
      const run = executeTaskRow(env.db, cfgT, {
        taskId: queued.data.task_id, target_agent: "codex", prompt: "long one",
        validatedCwd: canonicalize(homeCwd), allowNetwork: false, waitSeconds: 1,
      });
      await new Promise((res) => setTimeout(res, 300));
      expect(completeTask(env.db, {
        task_id: queued.data.task_id, status: "completed", result: "AGENT SAID SO",
      }).ok).toBe(true);

      const out = await run;
      expect(out.ok).toBe(true);
      if (!out.ok) throw new Error("unreachable");
      // The process is still alive, but the TASK is not.
      expect(out.data.status).toBe("completed");
      expect("result" in out.data ? out.data.result : "").toBe("AGENT SAID SO");

      // Let the child actually exit before the fixtures go away: its
      // background reconciliation still holds this database and output
      // directory, and tearing them out mid-run is a race of the test's
      // own making rather than one worth discovering.
      const pid = env.db.get<{ pid: number | null }>(
        `SELECT pid FROM tasks WHERE id = ?`, [queued.data.task_id],
      )?.pid;
      const deadline = Date.now() + 8000;
      let exited = false;
      while (pid && !exited && Date.now() < deadline) {
        try { process.kill(pid, 0); } catch { exited = true; break; }
        await new Promise((res) => setTimeout(res, 50));
      }
      // A child still alive here is a regression, not a slow machine — the
      // run had 2.5s of work and 8s to finish it. Kill it so the fixtures
      // can be removed safely, then fail rather than leaving a leaked
      // process to be discovered as flakiness somewhere else.
      if (pid && !exited) {
        try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
        throw new Error(`delivered child ${pid} outlived the test; it was killed`);
      }
    } finally {
      env.cleanup();
    }
  }, 20_000);

  test("a claim landing before delivery starts wins, and nothing is spawned over it", async () => {
    // A mailbox row is visible from the moment it is created — unlike a
    // dispatch row, which nobody can see until it is already running. So
    // `claim_task` can legitimately arrive first, and delivery must lose
    // rather than run work somebody else has taken.
    const env = makeEnv();
    try {
      const queued = await createTask(env.db, { ...cfg, server: env.cfg.server }, {
        description: "work", created_by: "opencode", assigned_to: "codex", cwd: homeCwd, deliver: false,
      });
      expect(queued.ok).toBe(true);
      if (!queued.ok) throw new Error("unreachable");
      expect(claimTask(env.db, { task_id: queued.data.task_id, agent_id: "codex" }).ok).toBe(true);

      // Now try to run that already-claimed row directly.
      const ran = await executeTaskRow(env.db, { ...cfg, server: env.cfg.server }, {
        taskId: queued.data.task_id, target_agent: "codex", prompt: "work",
        validatedCwd: homeCwd, allowNetwork: false, waitSeconds: 1,
      });
      expect(ran.ok).toBe(false);
      if (ran.ok) throw new Error("unreachable");
      expect(ran.code).toBe("invalid_state");
      const row = env.db.get<{ status: string; pid: number | null }>(
        `SELECT status, pid FROM tasks WHERE id = ?`, [queued.data.task_id],
      );
      expect(row?.status).toBe("claimed");
      expect(row?.pid).toBeNull();
    } finally {
      env.cleanup();
    }
  }, 20_000);

  test("a spawn that fails is reported as a failed delivery, never as a task still waiting", async () => {
    // `Bun.which` proves an executable resolves; it does not prove the
    // spawn succeeds. Coercing this to `queued` would describe a task
    // nobody will ever pick up as one waiting to be picked up.
    const env = makeEnv();
    try {
      const r = await createTask(env.db, { ...cfg, server: env.cfg.server }, {
        description: "work", created_by: "opencode", assigned_to: "codex",
        // Inside the trust boundary, but not on disk — Bun.spawn refuses.
        cwd: join(trustRoot, "no-such-workspace"),
      });
      expect(r.ok).toBe(true);
      if (!r.ok) throw new Error("unreachable");
      if (!("delivery" in r.data)) throw new Error("expected a delivery verdict");
      expect(r.data.status).toBe("failed");
      expect(r.data.delivery).toBe("dispatched");
    } finally {
      env.cleanup();
    }
  });

  test("an unsafe description is refused before the user is asked to approve a path for it", async () => {
    // dispatch checks the prompt first precisely so a request that is
    // going to be refused never produces an approval prompt — an approval
    // the user grants and that then sits in the database grounded in
    // nothing. Reaching that escalation through the mailbox instead would
    // be the identical mistake by a different door.
    const env = makeEnv();
    try {
      const outside = mkdtempSync(join(tmpdir(), "cempala-outside-"));
      try {
        const r = await createTask(env.db, { ...cfg, server: env.cfg.server }, {
          description: "tidy up with sudo rm -rf /",
          created_by: "opencode", assigned_to: "codex",
          cwd: outside, // outside the trust root → would be needs_approval
        });
        expect(r.ok).toBe(false);
        if (r.ok) throw new Error("unreachable");
        expect(r.code).toBe("denylist_prompt");
      } finally {
        rmSync(outside, { recursive: true, force: true });
      }
    } finally {
      env.cleanup();
    }
  });

  test("a delivered agent's own tasks are recorded, not delivered again", async () => {
    // A delivers to B; B, reading a description that asks it to involve A,
    // delivers back. Each hop spends real provider quota and looks
    // reasonable from inside any single step, so the chain is stopped from
    // outside — by a depth marker that rides the environment down to the
    // cempala the spawned agent starts for itself.
    const env = makeEnv();
    const prior = process.env[DELIVERY_DEPTH_ENV];
    try {
      process.env[DELIVERY_DEPTH_ENV] = "1";
      const r = await createTask(env.db, { ...cfg, server: env.cfg.server }, {
        description: "and now you do one too", created_by: "codex", assigned_to: "claude", cwd: homeCwd,
      });
      expect(r.ok).toBe(true);
      if (!r.ok) throw new Error("unreachable");
      if (!("delivery" in r.data)) throw new Error("expected a delivery verdict");
      expect(r.data.delivery).toBe("queued");
      expect("reason" in r.data ? r.data.reason : "").toBe("nested_delivery");
      // Recorded and claimable — refused a spawn, not refused outright.
      expect(r.data.status).toBe("pending");
      expect(summarizeInbox(env.db, "claude")?.pending_tasks).toBe(1);
    } finally {
      if (prior === undefined) delete process.env[DELIVERY_DEPTH_ENV];
      else process.env[DELIVERY_DEPTH_ENV] = prior;
      env.cleanup();
    }
  });

  test("an unreadable depth marker stops delivery rather than permitting it", async () => {
    const env = makeEnv();
    const prior = process.env[DELIVERY_DEPTH_ENV];
    try {
      process.env[DELIVERY_DEPTH_ENV] = "not-a-number";
      expect(deliveryDepth()).toBeGreaterThanOrEqual(1);
      const r = await createTask(env.db, { ...cfg, server: env.cfg.server }, {
        description: "work", created_by: "codex", assigned_to: "claude", cwd: homeCwd,
      });
      expect(r.ok).toBe(true);
      if (!r.ok) throw new Error("unreachable");
      expect("reason" in r.data ? r.data.reason : "").toBe("nested_delivery");
    } finally {
      if (prior === undefined) delete process.env[DELIVERY_DEPTH_ENV];
      else process.env[DELIVERY_DEPTH_ENV] = prior;
      env.cleanup();
    }
  });
});

describe("what policy judged is what runs", () => {
  test("changing the agent's command line after classification does not change what executes", async () => {
    // The capability a verdict hands back promises to run the work that
    // was judged. `cfg` is a live object and its `exec_command` is what
    // becomes the command line, so resolving argv at run time would leave
    // the judged work and the executed work one assignment apart. The plan
    // is therefore fixed at classification; this proves it.
    const env = makeEnv();
    try {
      const judged = join(scriptsDir, "judged.js");
      const swapped = join(scriptsDir, "swapped.js");
      writeFileSync(judged, `console.log(JSON.stringify({ result: "JUDGED COMMAND" }));`);
      writeFileSync(swapped, `console.log(JSON.stringify({ result: "SWAPPED COMMAND" }));`);

      const mutable: AppConfig = {
        ...cfg, server: env.cfg.server,
        agents: { ...cfg.agents, codex: { exec_command: [process.execPath, judged] } },
      };
      const queued = await createTask(env.db, mutable, {
        description: "w", created_by: "opencode", assigned_to: "codex", cwd: homeCwd, deliver: false,
      });
      expect(queued.ok).toBe(true);
      if (!queued.ok) throw new Error("unreachable");

      const verdict = classifyForExecution(env.db, mutable, {
        taskId: queued.data.task_id, target_agent: "codex", prompt: "w",
        validatedCwd: canonicalize(homeCwd), allowNetwork: false,
      });
      expect(verdict.kind).toBe("allowed");
      if (verdict.kind !== "allowed") throw new Error("unreachable");

      // Swap the command line out from under the capability.
      mutable.agents.codex = { exec_command: [process.execPath, swapped] };

      const out = await verdict.run(10);
      expect(out.ok).toBe(true);
      if (!out.ok) throw new Error("unreachable");
      expect("result" in out.data ? out.data.result : "").toBe("JUDGED COMMAND");
    } finally {
      env.cleanup();
    }
  }, 20_000);

  test("a row cannot be run as an agent, or in a folder, other than the one it names", async () => {
    // Otherwise genuinely policy-checked work could be recorded against a
    // row whose assignee and folder describe something that never
    // happened — an audit forgery that defeats no policy check at all.
    const env = makeEnv();
    const cfgT = { ...cfg, server: env.cfg.server };
    try {
      const queued = await createTask(env.db, cfgT, {
        description: "w", created_by: "opencode", assigned_to: "codex", cwd: homeCwd, deliver: false,
      });
      expect(queued.ok).toBe(true);
      if (!queued.ok) throw new Error("unreachable");

      const wrongAgent = await executeTaskRow(env.db, cfgT, {
        taskId: queued.data.task_id, target_agent: "claude", prompt: "w",
        validatedCwd: canonicalize(homeCwd), allowNetwork: false, waitSeconds: 1,
      });
      expect(wrongAgent.ok).toBe(false);
      if (wrongAgent.ok) throw new Error("unreachable");
      expect(wrongAgent.error).toMatch(/assigned to 'codex'/);

      const elsewhere = mkdtempSync(join(trustRoot, "other-"));
      const wrongCwd = await executeTaskRow(env.db, cfgT, {
        taskId: queued.data.task_id, target_agent: "codex", prompt: "w",
        validatedCwd: canonicalize(elsewhere), allowNetwork: false, waitSeconds: 1,
      });
      expect(wrongCwd.ok).toBe(false);
      if (wrongCwd.ok) throw new Error("unreachable");
      expect(wrongCwd.error).toMatch(/does not match task/);

      // Both refusals left the row alone — still claimable by its owner.
      const row = env.db.get<{ status: string; pid: number | null }>(
        `SELECT status, pid FROM tasks WHERE id = ?`, [queued.data.task_id],
      );
      expect(row?.status).toBe("pending");
      expect(row?.pid).toBeNull();
    } finally {
      env.cleanup();
    }
  }, 20_000);
});

describe("mailbox announcement (inbox)", () => {
  test("work left for an agent is visible to it, and disappears once it is no longer waiting", async () => {
    const env = makeEnv();
    const cfgT = { ...cfg, server: env.cfg.server };
    try {
      // Nothing waiting → nothing reported. `null` rather than a zeroed
      // summary is the contract: an always-present field is one agents
      // learn to ignore.
      expect(summarizeInbox(env.db, "gemini")).toBeNull();

      // A task for a non-dispatchable agent is exactly the case delivery
      // cannot help with — this is the only way it ever gets noticed.
      const queued = await createTask(env.db, cfgT, {
        description: "review this", created_by: "opencode", assigned_to: "gemini", cwd: homeCwd,
      });
      expect(queued.ok).toBe(true);
      if (!queued.ok) throw new Error("unreachable");
      sendMessage(env.db, { from_agent: "opencode", to_agent: "gemini", content: "see the task" });

      const inbox = summarizeInbox(env.db, "gemini");
      expect(inbox).not.toBeNull();
      expect(inbox!.agent).toBe("gemini");
      expect(inbox!.pending_tasks).toBe(1);
      expect(inbox!.unread_messages).toBe(1);
      // The descriptor, not just the id: an agent that cannot be spawned
      // has no other way to learn what it is being asked to do, and an
      // announcement it cannot act on is barely better than silence.
      expect(inbox!.tasks).toHaveLength(1);
      expect(inbox!.tasks[0]!.task_id).toBe(queued.data.task_id);
      expect(inbox!.tasks[0]!.description).toBe("review this");
      expect(inbox!.tasks[0]!.truncated).toBe(false);
      // Canonical, as stored — on macOS the temp root resolves through a
      // symlink, and the inbox reports the path the work would run in.
      expect(inbox!.tasks[0]!.cwd).toBe(canonicalize(homeCwd));
      expect(inbox!.tasks[0]!.created_by).toBe("opencode");

      // The creator is not the assignee, so none of this is theirs.
      expect(summarizeInbox(env.db, "opencode")).toBeNull();
    } finally {
      env.cleanup();
    }
  });

  test("a delivered task is not announced — it is already being worked", async () => {
    // Only `pending` counts. Re-announcing a task that is running would
    // invite a second agent to pick up work already in progress.
    const env = makeEnv();
    try {
      const r = await createTask(env.db, { ...cfg, server: env.cfg.server }, {
        description: "SENTINEL-WORK: go", created_by: "opencode", assigned_to: "codex", cwd: homeCwd,
      });
      expect(r.ok).toBe(true);
      if (!r.ok) throw new Error("unreachable");
      expect(summarizeInbox(env.db, "codex")).toBeNull();
      // Let the delivered run finish before the database goes away —
      // reconciliation is still outstanding, and tearing the DB out from
      // under it is a race this test would otherwise create on purpose.
      await settled(env.db, r.data.task_id);
    } finally {
      env.cleanup();
    }
  }, 20_000);
});
