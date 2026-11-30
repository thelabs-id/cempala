// test/unit/worktree-followups.test.ts
//
// Worktree isolation beyond a single dispatch: create_task isolates too,
// continue_task works in the parent's worktree (and keeps it "in use"), a
// worktree made for a run that is then refused is discarded, and opt-in
// retention removes only clean, idle, old worktrees — never a branch.
// Uses real git repositories in temp directories.

import { describe, test, expect } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withEnv } from "./_helpers.ts";
import type { AppConfig } from "../../src/config.ts";
import { dispatch, worktreesDir } from "../../src/tools/dispatch.ts";
import { createTask } from "../../src/tools/create-task.ts";
import { continueTask } from "../../src/tools/continue-task.ts";
import { removeTaskWorktree } from "../../src/tools/remove-worktree.ts";
import { createWorktree } from "../../src/tools/worktree.ts";
import { pruneWorktrees } from "../../src/reaper.ts";
import { canonicalize } from "../../src/security/paths.ts";
import { resolveExecutable } from "../../src/platform/spawn.ts";

const HAS_GIT = resolveExecutable("git") !== null;
const same = (a: string, b: string) => expect(canonicalize(a).toLowerCase()).toBe(canonicalize(b).toLowerCase());

function git(cwd: string, ...args: string[]): string {
  const r = Bun.spawnSync({ cmd: ["git", ...args], cwd, stdout: "pipe", stderr: "pipe" });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
  return r.stdout.toString().trim();
}

function setup(base: AppConfig) {
  const dir = mkdtempSync(join(tmpdir(), "cempala-wtf-"));
  const root = mkdtempSync(join(tmpdir(), "cempala-wtf-home-"));
  const repo = join(root, "proj");
  mkdirSync(join(repo, "src"), { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.email", "test@example.invalid");
  git(repo, "config", "user.name", "test");
  writeFileSync(join(repo, "src", "app.txt"), "v1\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "initial");
  writeFileSync(join(dir, "agent.js"),
    `require("node:fs").writeFileSync("agent-was-here.txt", "x");
     console.log(JSON.stringify({ result: process.cwd() }));`);
  const agent = { exec_command: [process.execPath, join(dir, "agent.js")] };
  const cfg: AppConfig = {
    ...base,
    trust: { ...base.trust, home_root: root },
    server: { db_path: join(root, ".cempala", "cempala.db"), output_dir: join(root, ".cempala", "outputs") },
    agents: { codex: agent, claude: agent, antigravity: agent, opencode: agent },
  };
  return { cfg, repo, cleanup: () => { for (const d of [dir, root]) { try { rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ } } } };
}

describe.skipIf(!HAS_GIT)("worktree isolation — create_task, continue_task, discarding", () => {
  test("create_task isolates too: the row, its cwd and a manual claimer all point into the worktree", withEnv(async (env) => {
    const { cfg, repo, cleanup } = setup(env.cfg);
    try {
      const r = await createTask(env.db, cfg, { description: "work", created_by: "me", assigned_to: "codex", cwd: join(repo, "src"), deliver: false, isolation: "worktree" });
      if (!r.ok || r.data.status !== "pending") throw new Error(JSON.stringify(r));
      const wt = r.data.worktree!;
      same(r.data.cwd, join(wt.path, "src"));
      expect(existsSync(join(wt.path, "src", "app.txt"))).toBe(true);
      const row = env.db.get<{ worktree_path: string }>(`SELECT worktree_path FROM tasks WHERE id = ?`, [r.data.task_id]);
      expect(row?.worktree_path).toBe(wt.path);
      // Queued: the worktree is in use until the task is done or cancelled.
      const busy = await removeTaskWorktree(env.db, { task_id: r.data.task_id });
      expect(!busy.ok && busy.code).toBe("invalid_state");
    } finally { cleanup(); }
  }), 30_000);

  test("create_task delivers into the worktree", withEnv(async (env) => {
    const { cfg, repo, cleanup } = setup(env.cfg);
    try {
      const r = await createTask(env.db, cfg, { description: "work", created_by: "me", assigned_to: "codex", cwd: repo, isolation: "worktree" });
      if (!r.ok || !("worktree" in r.data) || !r.data.worktree) throw new Error(JSON.stringify(r));
      const wt = r.data.worktree;
      for (let i = 0; i < 100 && !existsSync(join(wt.path, "agent-was-here.txt")); i++) await Bun.sleep(100);
      expect(existsSync(join(wt.path, "agent-was-here.txt"))).toBe(true);
      expect(existsSync(join(repo, "agent-was-here.txt"))).toBe(false);
      for (let i = 0; i < 100; i++) {
        const s = env.db.get<{ status: string }>(`SELECT status FROM tasks WHERE id = ?`, [r.data.task_id])?.status;
        if (s !== "running") break;
        await Bun.sleep(100);
      }
    } finally { cleanup(); }
  }), 30_000);

  test("a worktree made for a run that is then refused is discarded, branch and all", withEnv(async (env) => {
    const { cfg, repo, cleanup } = setup(env.cfg);
    try {
      const d = await dispatch(env.db, cfg, { target_agent: "codex", prompt: "now rm -rf build", cwd: repo, isolation: "worktree" });
      expect(!d.ok && d.code).toBe("denylist_prompt");
      const c = await createTask(env.db, cfg, { description: "now rm -rf build", created_by: "me", assigned_to: "codex", cwd: repo, isolation: "worktree" });
      expect(!c.ok && c.code).toBe("denylist_prompt");
      expect(git(repo, "worktree", "list").split("\n").length).toBe(1);
      expect(git(repo, "branch", "--list", "cempala/*")).toBe("");
      // The refused rows record the original location, not a deleted worktree.
      const rows = env.db.all<{ cwd: string; worktree_path: string | null }>(`SELECT cwd, worktree_path FROM tasks`);
      expect(rows.length).toBe(2);
      for (const row of rows) { expect(row.worktree_path).toBeNull(); same(row.cwd, repo); }
    } finally { cleanup(); }
  }), 30_000);

  test("continue_task runs in the parent's worktree, keeps it in use, and refuses once it is gone", withEnv(async (env) => {
    const { cfg, repo, cleanup } = setup(env.cfg);
    try {
      const made = await createWorktree(repo, "parent00-task", worktreesDir(cfg));
      if (!made.ok) throw new Error(made.error);
      const wt = made.worktree;
      env.db.run(
        `INSERT INTO tasks(id, description, assigned_to, cwd, status, via, created_at, completed_at, agent_session_id, network_enforcement,
                           worktree_path, worktree_branch, worktree_base, worktree_repo)
         VALUES ('parent00-task', 'w', 'codex', ?, 'completed', 'dispatch', 0, 0, 'sess-1', 'sandboxed', ?, ?, ?, ?)`,
        [canonicalize(wt.runCwd), wt.path, wt.branch, wt.base, wt.repo]);
      const r = await continueTask(env.db, cfg, { task_id: "parent00-task", prompt: "more", wait_seconds: 20 });
      if (!r.ok || r.data.status !== "completed") throw new Error(JSON.stringify(r));
      expect(r.data.worktree?.path).toBe(wt.path);
      expect(existsSync(join(wt.path, "agent-was-here.txt"))).toBe(true);
      const child = env.db.get<{ worktree_path: string }>(`SELECT worktree_path FROM tasks WHERE id = ?`, [r.data.task_id]);
      expect(child?.worktree_path).toBe(wt.path);

      // While ANY task in the worktree is active, it stays.
      env.db.run(`UPDATE tasks SET status = 'running' WHERE id = ?`, [r.data.task_id]);
      const busy = await removeTaskWorktree(env.db, { task_id: "parent00-task" });
      expect(!busy.ok && busy.code).toBe("invalid_state");
      env.db.run(`UPDATE tasks SET status = 'completed' WHERE id = ?`, [r.data.task_id]);

      const gone = await removeTaskWorktree(env.db, { task_id: "parent00-task", force: true });
      if (!gone.ok) throw new Error(JSON.stringify(gone));
      const again = await continueTask(env.db, cfg, { task_id: "parent00-task", prompt: "more" });
      expect(!again.ok && again.code).toBe("worktree_removed");
      const viaChild = await continueTask(env.db, cfg, { task_id: r.data.task_id, prompt: "more" });
      expect(!viaChild.ok && viaChild.code).toBe("worktree_removed");
      // The branch keeps the work.
      expect(git(repo, "branch", "--list", wt.branch)).toContain(wt.branch);
    } finally { cleanup(); }
  }), 30_000);

  test("isolation cannot be set on a continuation", withEnv(async (env) => {
    const { cfg, repo, cleanup } = setup(env.cfg);
    try {
      const r = await dispatch(env.db, cfg, { target_agent: "codex", prompt: "x", cwd: repo, isolation: "worktree" },
        { resumeSessionId: "s", parentTaskId: "p" });
      expect(!r.ok && r.code).toBe("invalid_input");
    } finally { cleanup(); }
  }), 30_000);
});

describe.skipIf(!HAS_GIT)("worktree retention", () => {
  test("removes only clean, idle, old worktrees inside its own directory, and never a branch", withEnv(async (env) => {
    const { cfg, repo, cleanup } = setup(env.cfg);
    try {
      const dir = worktreesDir(cfg);
      const mk = async (id: string, status: string, completedAt: number) => {
        const m = await createWorktree(repo, id, dir);
        if (!m.ok) throw new Error(m.error);
        env.db.run(
          `INSERT INTO tasks(id, description, cwd, status, via, created_at, completed_at, worktree_path, worktree_branch, worktree_base, worktree_repo)
           VALUES (?, 'w', ?, ?, 'dispatch', 0, ?, ?, ?, ?, ?)`,
          [id, m.worktree.path, status, completedAt, m.worktree.path, m.worktree.branch, m.worktree.base, m.worktree.repo]);
        return m.worktree;
      };
      const day = 24 * 60 * 60 * 1000;
      const now = 100 * day;
      const oldClean = await mk("aaaaaaaa-1", "completed", now - 30 * day);
      const oldDirty = await mk("bbbbbbbb-1", "completed", now - 30 * day);
      writeFileSync(join(oldDirty.path, "unsaved.txt"), "work in progress");
      const recent = await mk("cccccccc-1", "completed", now - 1 * day);
      const active = await mk("dddddddd-1", "running", now - 30 * day);

      expect(await pruneWorktrees(env.db, { worktreesDir: dir, retentionDays: 0 }, now)).toBe(0);
      expect(await pruneWorktrees(env.db, { worktreesDir: dir, retentionDays: 14 }, now)).toBe(1);
      expect(existsSync(oldClean.path)).toBe(false);
      expect(git(repo, "branch", "--list", oldClean.branch)).toContain(oldClean.branch);
      expect(existsSync(join(oldDirty.path, "unsaved.txt"))).toBe(true);
      expect(existsSync(recent.path)).toBe(true);
      expect(existsSync(active.path)).toBe(true);
      expect(env.db.get<{ n: number }>(`SELECT count(*) AS n FROM tasks WHERE worktree_removed_at IS NOT NULL`)?.n).toBe(1);

      // A path outside cempala's worktrees directory is never touched.
      const foreign = join(repo, "..", "foreign-wt");
      git(repo, "worktree", "add", "-q", "-b", "foreign", foreign);
      env.db.run(
        `INSERT INTO tasks(id, description, cwd, status, via, created_at, completed_at, worktree_path, worktree_branch, worktree_repo)
         VALUES ('eeeeeeee-1', 'w', ?, 'completed', 'dispatch', 0, ?, ?, 'foreign', ?)`,
        [foreign, now - 30 * day, foreign, repo]);
      await pruneWorktrees(env.db, { worktreesDir: dir, retentionDays: 14 }, now);
      expect(existsSync(foreign)).toBe(true);
    } finally { cleanup(); }
  }), 30_000);
});
