// test/unit/read-only.test.ts
//
// A read-only run is either enforced — and says how — or refused before
// launch. Never started on the hope that it will not write.
//
// The enforcement each agent gets was measured live (Windows 11): asked to
// create a file, codex `--sandbox read-only`, claude `--tools Read` and agy
// `--mode plan` did not; the same prompt with the normal flags did.

import { describe, test, expect } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withEnv } from "./_helpers.ts";
import { DEFAULT_CONFIG, type AppConfig } from "../../src/config.ts";
import { resolveAgentArgv, readOnlyProblem } from "../../src/tools/agent-args.ts";
import { dispatch } from "../../src/tools/dispatch.ts";
import { checkTask } from "../../src/tools/check-task.ts";
import { createTask } from "../../src/tools/create-task.ts";

const CFG = { ...DEFAULT_CONFIG, source: "<test>" };
const CWD = process.platform === "win32" ? "C:\\work\\proj" : "/work/proj";
const after = (argv: string[], flag: string) => argv[argv.indexOf(flag) + 1];

describe("resolver: how each agent is kept from writing", () => {
  test("codex: the OS sandbox switches to read-only", () => {
    const r = resolveAgentArgv(CFG, "codex", "look", CWD, false, null, true);
    expect(after(r.argv, "--sandbox")).toBe("read-only");
    expect(r.read_only_enforcement).toBe("sandboxed");
    expect(r.argv.join(" ")).not.toContain("workspace-write");
  });

  test("claude: only the Read tool exists, and the writing tools are denied", () => {
    const r = resolveAgentArgv(CFG, "claude", "look", CWD, false, null, true);
    expect(after(r.argv, "--tools")).toBe("Read");
    const denied = after(r.argv, "--disallowedTools")!.split(",");
    for (const t of ["Write", "Edit", "Bash", "WebFetch", "WebSearch"]) expect(denied).toContain(t);
    expect(r.read_only_enforcement).toBe("tools_only");
  });

  test("claude: allowed_tools can only narrow a read-only run, never widen it", () => {
    const r = resolveAgentArgv(CFG, "claude", "look", CWD, false, ["Read", "Write", "Bash"], true);
    expect(after(r.argv, "--tools")).toBe("Read");
  });

  test("claude: read-only with network keeps the web tools, still nothing that writes", () => {
    const r = resolveAgentArgv(CFG, "claude", "look", CWD, true, null, true);
    const tools = r.argv.filter((_, i) => r.argv[i - 1] === "--tools").join(",").split(",");
    expect(tools).toEqual(expect.arrayContaining(["Read", "WebFetch", "WebSearch"]));
    for (const t of ["Write", "Edit", "Bash"]) expect(tools).not.toContain(t);
  });

  test("antigravity: plan mode instead of accept-edits", () => {
    const r = resolveAgentArgv(CFG, "antigravity", "look", CWD, false, null, true);
    expect(after(r.argv, "--mode")).toBe("plan");
    expect(r.read_only_enforcement).toBe("tools_only");
  });

  test("an ordinary run carries no read-only label and keeps its write flags", () => {
    const r = resolveAgentArgv(CFG, "codex", "go", CWD, false);
    expect(after(r.argv, "--sandbox")).toBe("workspace-write");
    expect(r.read_only_enforcement).toBeUndefined();
  });

  test("what cannot be enforced is named, and the resolver refuses it outright", () => {
    expect(readOnlyProblem("opencode", false)).toContain("opencode");
    expect(readOnlyProblem("codex", true)).toContain("network");
    expect(readOnlyProblem("codex", false)).toBeNull();
    // An OpenCode whose version cannot be read: read-only is refused outright.
    const unknown = { ...CFG, agents: { ...CFG.agents, opencode: { exec_command: ["cempala-no-such-opencode", "run"] } } };
    expect(readOnlyProblem("opencode", false, unknown)).toContain("opencode");
    expect(() => resolveAgentArgv(unknown, "opencode", "x", CWD, false, null, true)).toThrow();
  });
});

describe("dispatch and create_task", () => {
  function setup(base: AppConfig) {
    const dir = mkdtempSync(join(tmpdir(), "cempala-ro-"));
    const root = mkdtempSync(join(tmpdir(), "cempala-ro-home-"));
    const cwd = join(root, "w");
    mkdirSync(cwd, { recursive: true });
    writeFileSync(join(dir, "agent.js"), `console.log(JSON.stringify({ result: "looked" }));`);
    const agent = { exec_command: [process.execPath, join(dir, "agent.js")] };
    // An INSTALLED OpenCode whose version cannot be read: the case read-only
    // refuses. (The fake agent is bun itself, whose --version would look
    // like 1.x, so OpenCode gets a wrapper that answers --version with junk.)
    const ocExe = process.platform === "win32" ? join(dir, "oc-unknown.cmd") : join(dir, "oc-unknown");
    writeFileSync(ocExe, process.platform === "win32" ? "@echo off\r\necho unknown-build\r\n" : "#!/bin/sh\necho unknown-build\n", { mode: 0o755 });
    const unknownOpenCode = { exec_command: [ocExe, "run"] };
    const cfg: AppConfig = { ...base, trust: { ...base.trust, home_root: root }, agents: { codex: agent, claude: agent, antigravity: agent, opencode: unknownOpenCode } };
    return { cfg, cwd, cleanup: () => { for (const d of [dir, root]) rmSync(d, { recursive: true, force: true }); } };
  }

  test("a read-only dispatch reports how writes were blocked, and check_task repeats it", withEnv(async (env) => {
    const { cfg, cwd, cleanup } = setup(env.cfg);
    try {
      const r = await dispatch(env.db, cfg, { target_agent: "codex", prompt: "look", cwd, read_only: true, wait_seconds: 20 });
      if (!r.ok || r.data.status !== "completed") throw new Error(JSON.stringify(r));
      expect(r.data.read_only_enforcement).toBe("sandboxed");
      const c = checkTask(env.db, { task_id: r.data.task_id });
      if (!c.ok) throw new Error(JSON.stringify(c));
      expect(c.data.read_only_enforcement).toBe("sandboxed");
    } finally { cleanup(); }
  }));

  test("an ordinary dispatch reports no read-only enforcement", withEnv(async (env) => {
    const { cfg, cwd, cleanup } = setup(env.cfg);
    try {
      const r = await dispatch(env.db, cfg, { target_agent: "codex", prompt: "go", cwd, wait_seconds: 20 });
      if (!r.ok || r.data.status !== "completed") throw new Error(JSON.stringify(r));
      expect("read_only_enforcement" in r.data).toBe(false);
    } finally { cleanup(); }
  }));

  test("read-only that cannot be enforced is refused before launch, and recorded", withEnv(async (env) => {
    const { cfg, cwd, cleanup } = setup(env.cfg);
    try {
      for (const [agent, net] of [["opencode", false], ["codex", true]] as const) {
        const r = await dispatch(env.db, cfg, { target_agent: agent, prompt: `look ${agent}`, cwd, read_only: true, allow_network: net });
        expect(r.ok).toBe(false);
        if (!r.ok) expect(r.code).toBe("read_only_unsupported");
        const row = env.db.get<{ status: string; started_at: number | null }>(
          `SELECT status, started_at FROM tasks WHERE description = ?`, [`look ${agent}`]);
        expect(row).toEqual({ status: "rejected", started_at: null });
      }
    } finally { cleanup(); }
  }));

  test("read_only must be a boolean", withEnv(async (env) => {
    const { cfg, cwd, cleanup } = setup(env.cfg);
    try {
      const r = await dispatch(env.db, cfg, { target_agent: "codex", prompt: "x", cwd, read_only: "true" as never });
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.code).toBe("invalid_input");
    } finally { cleanup(); }
  }));

  test("read_only is part of a keyed request's identity", withEnv(async (env) => {
    const { cfg, cwd, cleanup } = setup(env.cfg);
    try {
      const base = { target_agent: "codex" as const, prompt: "x", cwd, created_by: "claude", request_key: "ro", wait_seconds: 20 };
      expect((await dispatch(env.db, cfg, { ...base, read_only: true })).ok).toBe(true);
      const r = await dispatch(env.db, cfg, { ...base, read_only: false });
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.code).toBe("request_key_conflict");
    } finally { cleanup(); }
  }));

  test("create_task delivers read-only too, and refuses what cannot be enforced", withEnv(async (env) => {
    const { cfg, cwd, cleanup } = setup(env.cfg);
    try {
      const ok = await createTask(env.db, cfg, { description: "look", created_by: "codex", assigned_to: "claude", cwd, read_only: true });
      if (!ok.ok) throw new Error(JSON.stringify(ok));
      expect(ok.data).toMatchObject({ delivery: "dispatched" });
      const no = await createTask(env.db, cfg, { description: "look 2", created_by: "claude", assigned_to: "opencode", cwd, read_only: true });
      expect(no.ok).toBe(false);
      if (!no.ok) expect(no.code).toBe("read_only_unsupported");
      await Bun.sleep(1_500); // let the delivered run settle before cleanup
    } finally { cleanup(); }
  }));
});
