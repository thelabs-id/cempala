// test/unit/worktree.test.ts
//
// Worktree isolation runs an agent in its own git worktree, on its own
// branch, so the caller's working tree is never touched — and creating a
// worktree is never a way around the trust boundary. Cleanup never discards
// work silently. Uses a real git repository in a temp directory.

import { describe, test, expect } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withEnv } from "./_helpers.ts";
import type { AppConfig } from "../../src/config.ts";
import { dispatch } from "../../src/tools/dispatch.ts";
import { removeTaskWorktree } from "../../src/tools/remove-worktree.ts";
import { resolveExecutable } from "../../src/platform/spawn.ts";

const HAS_GIT = resolveExecutable("git") !== null;

function git(cwd: string, ...args: string[]): string {
  const r = Bun.spawnSync({ cmd: ["git", ...args], cwd, stdout: "pipe", stderr: "pipe" });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
  return r.stdout.toString().trim();
}

function setup(base: AppConfig) {
  const dir = mkdtempSync(join(tmpdir(), "cempala-wt-"));
  const root = mkdtempSync(join(tmpdir(), "cempala-wt-home-"));
  const repo = join(root, "proj");
  mkdirSync(join(repo, "src"), { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.email", "test@example.invalid");
  git(repo, "config", "user.name", "test");
  writeFileSync(join(repo, "src", "app.txt"), "v1\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "initial");
  // The agent writes a file where it runs, and reports where that was.
  writeFileSync(join(dir, "agent.js"),
    `require("node:fs").writeFileSync("agent-was-here.txt", "x");
     console.log(JSON.stringify({ result: process.cwd() }));`);
  const agent = { exec_command: [process.execPath, join(dir, "agent.js")] };
  const cfg: AppConfig = {
    ...base,
    trust: { ...base.trust, home_root: root },
    // As in a real install, the data dir (and so the worktrees beside the
    // database) lives inside the home trust boundary.
    server: { db_path: join(root, ".cempala", "cempala.db"), output_dir: join(root, ".cempala", "outputs") },
    agents: { codex: agent, claude: agent, antigravity: agent, opencode: agent },
  };
  return { cfg, repo, cleanup: () => { for (const d of [dir, root]) { try { rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ } } } };
}

describe.skipIf(!HAS_GIT)("worktree isolation", () => {
  test("the agent works in a fresh worktree on its own branch; the caller's tree is untouched", withEnv(async (env) => {
    const { cfg, repo, cleanup } = setup(env.cfg);
    try {
      const r = await dispatch(env.db, cfg, { target_agent: "codex", prompt: "work", cwd: join(repo, "src"), isolation: "worktree", wait_seconds: 20 });
      if (!r.ok || r.data.status !== "completed") throw new Error(JSON.stringify(r));
      const wt = r.data.worktree!;
      expect(wt.branch).toMatch(/^cempala\//);
      expect(wt.base).toBe(git(repo, "rev-parse", "HEAD"));
      // Ran in the worktree's copy of src/, not the caller's.
      expect(existsSync(join(wt.path, "src", "agent-was-here.txt"))).toBe(true);
      expect(existsSync(join(repo, "src", "agent-was-here.txt"))).toBe(false);
      expect(git(repo, "branch", "--list", wt.branch)).toContain(wt.branch);
      const row = env.db.get<{ cwd: string; worktree_path: string }>(`SELECT cwd, worktree_path FROM tasks WHERE id = ?`, [r.data.task_id]);
      expect(row?.worktree_path).toBe(wt.path);
    } finally { cleanup(); }
  }), 30_000);

  test("cleanup refuses to discard uncommitted work, keeps the branch, and deletes it only when asked", withEnv(async (env) => {
    const { cfg, repo, cleanup } = setup(env.cfg);
    try {
      const r = await dispatch(env.db, cfg, { target_agent: "codex", prompt: "work", cwd: repo, isolation: "worktree", wait_seconds: 20 });
      if (!r.ok || r.data.status !== "completed") throw new Error(JSON.stringify(r));
      const wt = r.data.worktree!;

      // The agent left an uncommitted file: refused without force.
      const dirty = await removeTaskWorktree(env.db, { task_id: r.data.task_id });
      expect(dirty.ok).toBe(false);
      if (!dirty.ok) expect(dirty.code).toBe("dirty_worktree");
      expect(existsSync(wt.path)).toBe(true);

      // Commit it on the worktree's branch: unmerged work now lives there.
      git(wt.path, "add", "-A");
      git(wt.path, "commit", "-q", "-m", "agent work");
      const unmerged = await removeTaskWorktree(env.db, { task_id: r.data.task_id, delete_branch: true });
      expect(unmerged.ok).toBe(false);
      if (!unmerged.ok) expect(unmerged.code).toBe("unmerged_branch");
      // The worktree went (it was clean), the unmerged branch stayed.
      expect(existsSync(wt.path)).toBe(false);
      expect(git(repo, "branch", "--list", wt.branch)).toContain(wt.branch);

      // Once merged, the safe delete is allowed.
      git(repo, "merge", "-q", "--no-edit", wt.branch);
      const merged = await removeTaskWorktree(env.db, { task_id: r.data.task_id, delete_branch: true });
      if (!merged.ok) throw new Error(JSON.stringify(merged));
      expect(merged.data.branch_deleted).toBe(true);
      expect(git(repo, "branch", "--list", wt.branch)).toBe("");
    } finally { cleanup(); }
  }), 30_000);

  test("a denylisted repository gets no worktree: the original location is judged first", withEnv(async (env) => {
    const { cfg, repo, cleanup } = setup(env.cfg);
    try {
      const denied = { ...cfg, trust: { ...cfg.trust, denylist: [...cfg.trust.denylist, repo] } };
      const r = await dispatch(env.db, denied, { target_agent: "codex", prompt: "work", cwd: repo, isolation: "worktree" });
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.code).toBe("denylist");
      expect(git(repo, "worktree", "list").split("\n").length).toBe(1); // only the main one
    } finally { cleanup(); }
  }), 30_000);

  test("outside a git repository it is refused, and recorded", withEnv(async (env) => {
    const { cfg, repo, cleanup } = setup(env.cfg);
    try {
      const plain = join(repo, "..", "not-a-repo");
      mkdirSync(plain, { recursive: true });
      const r = await dispatch(env.db, cfg, { target_agent: "codex", prompt: "work", cwd: plain, isolation: "worktree" });
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.code).toBe("worktree_failed");
      expect(env.db.get<{ status: string }>(`SELECT status FROM tasks`)?.status).toBe("rejected");
    } finally { cleanup(); }
  }), 30_000);

  test("an active task's worktree is not removed; a task without one says so", withEnv(async (env) => {
    env.db.run(`INSERT INTO tasks(id, description, cwd, status, via, created_at, worktree_path, worktree_branch) VALUES ('busy', 'w', '/w', 'running', 'dispatch', 0, '/tmp/wt', 'cempala/x')`);
    env.db.run(`INSERT INTO tasks(id, description, cwd, status, via, created_at) VALUES ('plain', 'w', '/w', 'completed', 'dispatch', 0)`);
    const busy = await removeTaskWorktree(env.db, { task_id: "busy" });
    expect(busy.ok).toBe(false);
    if (!busy.ok) expect(busy.code).toBe("invalid_state");
    const none = await removeTaskWorktree(env.db, { task_id: "plain" });
    expect(none.ok).toBe(false);
    if (!none.ok) expect(none.code).toBe("no_worktree");
  }));
});
