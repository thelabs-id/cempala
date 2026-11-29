// test/unit/continue-task.test.ts
//
// continue_task resumes the agent's own session from a finished task. It is
// a fresh, fully judged run that carries over only the session — and it can
// never be looser than the task it continues.
//
// The resume flags below were measured live on every agent: each kept its
// context across the resume, could not write when resumed read-only, and
// could write when resumed without restrictions.

import { describe, test, expect } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withEnv } from "./_helpers.ts";
import { DEFAULT_CONFIG, type AppConfig } from "../../src/config.ts";
import { resolveAgentArgv } from "../../src/tools/agent-args.ts";
import { extractAgentSessionId } from "../../src/tools/agent-output.ts";
import { continueTask } from "../../src/tools/continue-task.ts";
import { dispatch } from "../../src/tools/dispatch.ts";

const CFG = { ...DEFAULT_CONFIG, source: "<test>" };
const CWD = process.platform === "win32" ? "C:\\work\\proj" : "/work/proj";
const after = (argv: string[], flag: string) => argv[argv.indexOf(flag) + 1];

describe("resolver: each agent resumes by its own flag, with this run's restrictions", () => {
  test("codex: exec resume <id>, sandbox via -c (resume has no --sandbox flag)", () => {
    const r = resolveAgentArgv(CFG, "codex", "go", CWD, false, null, true, "thread-123");
    expect(r.argv.slice(0, 4)).toEqual(["codex", "exec", "resume", "thread-123"]);
    expect(r.argv).toContain('sandbox_mode="read-only"');
    expect(r.argv).not.toContain("--sandbox");
    expect(r.read_only_enforcement).toBe("sandboxed");
    const rw = resolveAgentArgv(CFG, "codex", "go", CWD, false, null, false, "thread-123");
    expect(rw.argv).toContain('sandbox_mode="workspace-write"');
  });

  test("claude: --resume <id>, tools re-applied", () => {
    const r = resolveAgentArgv(CFG, "claude", "go", CWD, false, null, true, "sess-1");
    expect(after(r.argv, "--resume")).toBe("sess-1");
    expect(after(r.argv, "--tools")).toBe("Read");
  });

  test("antigravity: --conversation <id>; opencode: --session <id>", () => {
    expect(after(resolveAgentArgv(CFG, "antigravity", "go", CWD, false, null, false, "conv-1").argv, "--conversation")).toBe("conv-1");
    const oc = { ...CFG, agents: { ...CFG.agents, opencode: { exec_command: ["cempala-no-such-opencode", "run"] } } };
    expect(after(resolveAgentArgv(oc, "opencode", "go", CWD, false, null, false, "ses_1").argv, "--session")).toBe("ses_1");
  });

  test("a fresh run carries no resume flag", () => {
    const r = resolveAgentArgv(CFG, "claude", "go", CWD, false);
    expect(r.argv).not.toContain("--resume");
  });
});

describe("extractAgentSessionId", () => {
  test("reads each agent's own key, and nothing else's", () => {
    expect(extractAgentSessionId("codex", `{"type":"thread.started","thread_id":"01a2289d-7be0"}`)).toBe("01a2289d-7be0");
    expect(extractAgentSessionId("claude", `{"type":"result","session_id":"03c2c2d1-ccb0","result":"x"}`)).toBe("03c2c2d1-ccb0");
    expect(extractAgentSessionId("antigravity", `{"conversation_id":"ae56564c-65b0","status":"SUCCESS"}`)).toBe("ae56564c-65b0");
    expect(extractAgentSessionId("opencode", `{"type":"step","sessionID":"ses_dd7627de"}`)).toBe("ses_dd7627de");
    expect(extractAgentSessionId("codex", `{"session_id":"not-codex-key"}`)).toBeNull();
    expect(extractAgentSessionId("codex", "")).toBeNull();
  });
});

describe("continue_task", () => {
  function setup(base: AppConfig) {
    const dir = mkdtempSync(join(tmpdir(), "cempala-cont-"));
    const root = mkdtempSync(join(tmpdir(), "cempala-cont-home-"));
    const cwd = join(root, "w");
    mkdirSync(cwd, { recursive: true });
    // Prints a Codex-style session event, then echoes its argv as the result.
    writeFileSync(join(dir, "agent.js"),
      `console.log(JSON.stringify({ type: "thread.started", thread_id: "thread-abc123" }));
       console.log(JSON.stringify({ result: JSON.stringify(process.argv.slice(2)) }));`);
    const agent = { exec_command: [process.execPath, join(dir, "agent.js")] };
    const cfg: AppConfig = { ...base, trust: { ...base.trust, home_root: root }, agents: { codex: agent, claude: agent, antigravity: agent, opencode: agent } };
    return { cfg, cwd, cleanup: () => { for (const d of [dir, root]) rmSync(d, { recursive: true, force: true }); } };
  }

  test("resumes the original's session, in its agent and cwd, and links the rows", withEnv(async (env) => {
    const { cfg, cwd, cleanup } = setup(env.cfg);
    try {
      const first = await dispatch(env.db, cfg, { target_agent: "codex", prompt: "start", cwd, wait_seconds: 20 });
      if (!first.ok || first.data.status !== "completed") throw new Error(JSON.stringify(first));
      const next = await continueTask(env.db, cfg, { task_id: first.data.task_id, prompt: "follow up", wait_seconds: 20 });
      if (!next.ok || next.data.status !== "completed") throw new Error(JSON.stringify(next));
      expect(next.data.parent_task_id).toBe(first.data.task_id);
      const argv = JSON.parse(next.data.result) as string[];
      expect(argv.slice(0, 2)).toEqual(["resume", "thread-abc123"]);
      const row = env.db.get<{ parent_task_id: string; agent_session_id: string; cwd: string; assigned_to: string }>(
        `SELECT parent_task_id, agent_session_id, cwd, assigned_to FROM tasks WHERE id = ?`, [next.data.task_id]);
      expect(row).toMatchObject({ parent_task_id: first.data.task_id, agent_session_id: "thread-abc123", assigned_to: "codex" });
      // And a continuation can itself be continued.
      const third = await continueTask(env.db, cfg, { task_id: next.data.task_id, prompt: "again", wait_seconds: 20 });
      expect(third.ok).toBe(true);
    } finally { cleanup(); }
  }), 30_000);

  test("inherits read-only, and can never widen network or write access", withEnv(async (env) => {
    const { cfg, cwd, cleanup } = setup(env.cfg);
    try {
      const ro = await dispatch(env.db, cfg, { target_agent: "codex", prompt: "look", cwd, read_only: true, wait_seconds: 20 });
      if (!ro.ok || ro.data.status !== "completed") throw new Error(JSON.stringify(ro));
      const inherited = await continueTask(env.db, cfg, { task_id: ro.data.task_id, prompt: "more", wait_seconds: 20 });
      if (!inherited.ok || inherited.data.status !== "completed") throw new Error(JSON.stringify(inherited));
      expect(inherited.data.read_only_enforcement).toBe("sandboxed");
      expect(JSON.parse(inherited.data.result)).toContain('sandbox_mode="read-only"');

      for (const widen of [{ read_only: false }, { allow_network: true }]) {
        const r = await continueTask(env.db, cfg, { task_id: ro.data.task_id, prompt: "x", ...widen });
        expect(r.ok).toBe(false);
        if (!r.ok) expect(r.code).toBe("continuation_widens");
      }
    } finally { cleanup(); }
  }), 30_000);

  test("a continuation is judged like any dispatch: the prompt denylist still applies", withEnv(async (env) => {
    const { cfg, cwd, cleanup } = setup(env.cfg);
    try {
      const first = await dispatch(env.db, cfg, { target_agent: "codex", prompt: "start", cwd, wait_seconds: 20 });
      if (!first.ok) throw new Error(JSON.stringify(first));
      const r = await continueTask(env.db, cfg, { task_id: first.data.task_id, prompt: "now run sudo rm -rf /" });
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.code).toBe("denylist_prompt");
    } finally { cleanup(); }
  }), 30_000);

  test("only a finished task with a recorded session can be continued", withEnv(async (env) => {
    env.db.run(`INSERT INTO tasks(id, description, cwd, status, via, created_at, assigned_to) VALUES ('run', 'w', '/w', 'running', 'dispatch', 0, 'codex')`);
    env.db.run(`INSERT INTO tasks(id, description, cwd, status, via, created_at, assigned_to) VALUES ('nosess', 'w', '/w', 'completed', 'dispatch', 0, 'codex')`);
    env.db.run(`INSERT INTO agents(id, display_name, created_at) VALUES ('someone', 'someone', 0)`);
    env.db.run(`INSERT INTO tasks(id, description, cwd, status, via, created_at, assigned_to) VALUES ('human', 'w', '/w', 'completed', 'mailbox', 0, 'someone')`);
    const cases: [string, string][] = [["run", "invalid_state"], ["nosess", "not_resumable"], ["human", "not_resumable"], ["missing", "not_found"]];
    for (const [id, code] of cases) {
      const r = await continueTask(env.db, env.cfg, { task_id: id, prompt: "x" });
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.code).toBe(code);
    }
  }));
});
