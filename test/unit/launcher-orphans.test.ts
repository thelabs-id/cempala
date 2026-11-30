// test/unit/launcher-orphans.test.ts
//
// Windows: a .cmd launcher (an npm shim) is cmd.exe running the agent, and
// the agent can outlive it. Before, once the launcher was gone a silent
// agent could not be told from a finished one: worktree removal had only the
// output's timestamps to go on, and called it "unconfirmed". Dispatch now
// identifies the agent behind the launcher at launch (pid + start time), so
// removal can ask the agent itself: running is certain, gone is certain.

import { describe, test, expect } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { platform } from "node:process";
import { withEnv } from "./_helpers.ts";
import type { AppConfig } from "../../src/config.ts";
import { dispatch, worktreesDir } from "../../src/tools/dispatch.ts";
import { createWorktree, worktreeLiveProcess } from "../../src/tools/worktree.ts";
import { removeTaskWorktree } from "../../src/tools/remove-worktree.ts";
import { isAlive, resolveExecutable } from "../../src/platform/spawn.ts";

const HAS_GIT = resolveExecutable("git") !== null;

function git(cwd: string, ...args: string[]): string {
  const r = Bun.spawnSync({ cmd: ["git", ...args], cwd, stdout: "pipe", stderr: "pipe" });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
  return r.stdout.toString().trim();
}

describe.skipIf(platform !== "win32" || !HAS_GIT)("Windows: the agent behind a launcher shim", () => {
  test("is identified at launch, keeps its worktree while it runs silently, and releases it once gone", withEnv(async (env) => {
    const dir = mkdtempSync(join(tmpdir(), "cempala-orphan-"));
    const root = mkdtempSync(join(tmpdir(), "cempala-orphan-home-"));
    let agentPid = 0;
    try {
      // A silent agent behind a .cmd launcher: it prints nothing and sleeps.
      writeFileSync(join(dir, "sleeper.js"), "setTimeout(() => {}, 60000);");
      const shim = join(dir, "agent.cmd");
      writeFileSync(shim, ["@echo off", `"${process.execPath}" "${join(dir, "sleeper.js")}"`, ""].join("\r\n"));
      const repo = join(root, "proj");
      mkdirSync(repo, { recursive: true });
      git(repo, "init", "-q", "-b", "main");
      writeFileSync(join(repo, "f.txt"), "x");
      git(repo, "add", "-A");
      git(repo, "-c", "user.email=t@example.invalid", "-c", "user.name=t", "commit", "-q", "-m", "i");
      const cfg: AppConfig = {
        ...env.cfg,
        trust: { ...env.cfg.trust, home_root: root },
        server: { db_path: join(root, ".cempala", "c.db"), output_dir: join(root, ".cempala", "out") },
        agents: { ...env.cfg.agents, codex: { exec_command: [shim] } },
      };
      const made = await createWorktree(repo, "orphan00-task", worktreesDir(cfg));
      if (!made.ok) throw new Error(made.error);
      const wt = made.worktree;

      const r = await dispatch(env.db, cfg, { target_agent: "codex", prompt: "work", cwd: repo, wait_seconds: 1 });
      if (!r.ok || r.data.status !== "running") throw new Error(JSON.stringify(r));
      const id = r.data.task_id;
      let row: { pid: number; pid_is_agent: number; agent_pid: number | null; agent_pid_token: string | null } | undefined;
      for (let i = 0; i < 100; i++) {
        row = env.db.get(`SELECT pid, pid_is_agent, agent_pid, agent_pid_token FROM tasks WHERE id = ?`, [id]);
        if (row?.agent_pid) break;
        await Bun.sleep(200);
      }
      expect(row?.pid_is_agent).toBe(0);           // the recorded pid is the launcher
      expect(row?.agent_pid).toBeGreaterThan(0);   // and the agent behind it was identified
      expect(row?.agent_pid_token).toMatch(/^win:\d+$/);
      agentPid = row!.agent_pid!;

      // The launcher goes; the agent keeps working, silently. The row is
      // settled as an agent calling complete_task early would leave it.
      Bun.spawnSync({ cmd: ["taskkill", "/PID", String(row!.pid), "/F"] });
      for (let i = 0; i < 30 && isAlive(row!.pid); i++) await Bun.sleep(100);
      expect(isAlive(agentPid)).toBe(true);
      env.db.run(`UPDATE tasks SET status = 'completed', completed_at = ?, worktree_path = ? WHERE id = ?`, [Date.now(), wt.path, id]);
      env.db.run(`INSERT INTO tasks(id, description, cwd, status, via, created_at, completed_at, worktree_path, worktree_branch, worktree_base, worktree_repo, worktree_gitdir)
                  VALUES ('orphan00-task', 'w', ?, 'completed', 'dispatch', 0, 0, ?, ?, ?, ?, ?)`,
        [wt.runCwd, wt.path, wt.branch, wt.base, wt.repo, wt.gitDir ?? null]);

      const live = await worktreeLiveProcess(env.db, wt.path);
      expect(live).toMatchObject({ pid: agentPid, certain: true });
      const refused = await removeTaskWorktree(env.db, { task_id: "orphan00-task", force: true });
      expect(!refused.ok && refused.code).toBe("process_running");

      // The agent finishes (here: is stopped). Its absence is now certain —
      // no output, no verdict, and still no "unconfirmed", no force needed.
      Bun.spawnSync({ cmd: ["taskkill", "/PID", String(agentPid), "/F"] });
      for (let i = 0; i < 30 && isAlive(agentPid); i++) await Bun.sleep(100);
      expect(await worktreeLiveProcess(env.db, wt.path)).toBeUndefined();
      const removed = await removeTaskWorktree(env.db, { task_id: "orphan00-task" });
      if (!removed.ok) throw new Error(JSON.stringify(removed));
    } finally {
      if (agentPid) Bun.spawnSync({ cmd: ["taskkill", "/PID", String(agentPid), "/F"] });
      for (const d of [dir, root]) { try { rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ } }
    }
  }), 60_000);
});
