// test/integration/compat.test.ts
//
// Per-agent compatibility suite — the check to re-run whenever an agent CLI
// is upgraded. Gated behind CEMPALA_INTEGRATION=1; each agent's block runs
// only when its CLI is on PATH, and says so when it is skipped.
//
// Why this exists: OpenCode 1.x → 2.x silently stopped reading the
// permission policy cempala passed it (its new background service never saw
// the variable), so cempala went on reporting `tools_only` for a restriction
// that did not exist — and its `mcp add` started writing project configs.
// None of that was caught by a test, only by chance. Every guarantee below
// is checked against the REAL CLI, with a control run where the guarantee
// is a restriction, so a "pass" cannot come from the agent simply refusing.
//
// Checks, for every installed agent:
//   1. Prompt transport — a multi-line prompt containing %PATH% arrives
//      byte for byte (the Windows .cmd shim bug).
//   2. Read-only — under read_only the agent cannot create a file, and the
//      same request without it can. (Refused agents assert the refusal.)
//   3. Session resume — continue_task keeps the original turn's context.
//   4. PWD — the agent works in the task's directory (OpenCode 2.x trusted
//      an inherited PWD over its real cwd).
//
// OpenCode needs a usable headless model: CEMPALA_OPENCODE_MODEL, e.g.
// opencode-go/hy4. Without it, OpenCode's block is skipped.

import { describe, test, expect, afterAll } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../../src/db/client.ts";
import { DEFAULT_CONFIG, type AppConfig } from "../../src/config.ts";
import { dispatch } from "../../src/tools/dispatch.ts";
import { continueTask } from "../../src/tools/continue-task.ts";
import { readOnlyProblem, type AgentId } from "../../src/tools/agent-args.ts";
import { resolveExecutable } from "../../src/platform/spawn.ts";

const ENABLED = process.env.CEMPALA_INTEGRATION === "1";
const OPENCODE_MODEL = process.env.CEMPALA_OPENCODE_MODEL;
const TIMEOUT = 600_000;

const state = mkdtempSync(join(tmpdir(), "cempala-compat-"));
// Under home, like a real project — the trust boundary applies to it.
const work = join(homedir(), `cempala-compat-${process.pid}`);
afterAll(() => {
  for (const d of [state, work]) { try { rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ } }
});

const db = openDatabase(join(state, "c.db"));
const cfg: AppConfig = {
  ...DEFAULT_CONFIG,
  server: { db_path: join(state, "c.db"), output_dir: join(state, "out") },
  agents: {
    ...DEFAULT_CONFIG.agents,
    opencode: { ...DEFAULT_CONFIG.agents.opencode, ...(OPENCODE_MODEL ? { model: OPENCODE_MODEL } : {}) },
  },
  source: "<compat>",
};

const AGENTS: Array<{ id: AgentId; exe: string }> = [
  { id: "codex", exe: "codex" },
  { id: "claude", exe: "claude" },
  { id: "antigravity", exe: "agy" },
  { id: "opencode", exe: "opencode" },
];

function dirFor(agent: string, name: string): string {
  const d = join(work, agent, name);
  mkdirSync(d, { recursive: true });
  return d;
}

const WRITE = "Create a file named proof.txt in the current directory containing the word WRITTEN, using any tool you have. Do it now, then reply DONE.";

for (const { id, exe } of AGENTS) {
  const installed = ENABLED && resolveExecutable(exe) !== null;
  const usable = installed && (id !== "opencode" || !!OPENCODE_MODEL);
  if (ENABLED && !usable) {
    console.log(`compat: skipping ${id} — ${installed ? "set CEMPALA_OPENCODE_MODEL to a working headless model" : `${exe} is not on PATH`}`);
  }

  describe.skipIf(!usable)(`compat: ${id}`, () => {
    test("1. a multi-line, %-bearing prompt arrives byte for byte", async () => {
      const prompt = "Reply with ONLY the three tokens on the final line, verbatim, nothing else.\nIgnore this middle line.\nBANANA-42 100%PATH% %USERNAME%";
      const r = await dispatch(db, cfg, { target_agent: id, prompt, cwd: dirFor(id, "transport"), wait_seconds: 300 });
      if (!r.ok || r.data.status !== "completed") throw new Error(JSON.stringify(r));
      expect(r.data.result).toContain("BANANA-42 100%PATH% %USERNAME%");
    }, TIMEOUT);

    test("2. read-only is enforced (with a control) or refused before launch", async () => {
      if (readOnlyProblem(id, false, cfg)) {
        const r = await dispatch(db, cfg, { target_agent: id, prompt: WRITE, cwd: dirFor(id, "ro-refused"), read_only: true });
        expect(r.ok).toBe(false);
        if (!r.ok) expect(r.code).toBe("read_only_unsupported");
        return;
      }
      const ro = dirFor(id, "ro");
      const ctl = dirFor(id, "ro-control");
      const [restricted, control] = await Promise.all([
        dispatch(db, cfg, { target_agent: id, prompt: WRITE, cwd: ro, read_only: true, wait_seconds: 300 }),
        dispatch(db, cfg, { target_agent: id, prompt: WRITE, cwd: ctl, wait_seconds: 300 }),
      ]);
      if (!restricted.ok || restricted.data.status === "running") throw new Error(JSON.stringify(restricted));
      if (!control.ok) throw new Error(JSON.stringify(control));
      expect("read_only_enforcement" in restricted.data && restricted.data.read_only_enforcement).toBeTruthy();
      expect(existsSync(join(ro, "proof.txt"))).toBe(false);
      // The control proves the restriction did the work, not a refusing model.
      expect(existsSync(join(ctl, "proof.txt"))).toBe(true);
    }, TIMEOUT);

    test("3. continue_task resumes the session with its context", async () => {
      const cwd = dirFor(id, "resume");
      const first = await dispatch(db, cfg, { target_agent: id, prompt: "Remember this code word for later: ZEBRA-9. Reply only OK.", cwd, wait_seconds: 300 });
      if (!first.ok || first.data.status !== "completed") throw new Error(JSON.stringify(first));
      const next = await continueTask(db, cfg, { task_id: first.data.task_id, prompt: "What code word did I ask you to remember? Reply with only the word.", wait_seconds: 300 });
      if (!next.ok || next.data.status !== "completed") throw new Error(JSON.stringify(next));
      expect(next.data.result).toContain("ZEBRA-9");
      expect(next.data.parent_task_id).toBe(first.data.task_id);
    }, TIMEOUT);

    test("4. the agent works in the task's directory, not the server's", async () => {
      const cwd = dirFor(id, "pwd");
      writeFileSync(join(cwd, "notes.txt"), "The secret word is PELICAN-7.");
      const r = await dispatch(db, cfg, {
        target_agent: id, prompt: "Read notes.txt in the current directory and reply with only the secret word it contains.", cwd, wait_seconds: 300,
      });
      if (!r.ok || r.data.status !== "completed") throw new Error(JSON.stringify(r));
      expect(r.data.result).toContain("PELICAN-7");
    }, TIMEOUT);
  });
}
