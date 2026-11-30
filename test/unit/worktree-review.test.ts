// test/unit/worktree-review.test.ts
//
// Fixes from the Codex review of worktree isolation:
//   1. a run directory that a symlink in HEAD points outside the worktree is
//      refused, and its worktree discarded;
//   2. removing a worktree never orphans commits only its detached HEAD
//      reaches — neither remove_worktree nor retention;
//   3. request_key fingerprints keep their old shape without isolation, so
//      a retry of a row an older cempala recorded is still a duplicate;
//   4. removal is claimed in the database, so a continuation starting
//      elsewhere cannot run in a worktree being deleted;
//   5. retention looks at a skipped worktree again later.

import { describe, test, expect } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { withEnv, CAN_SYMLINK, outsideHomeDir } from "./_helpers.ts";
import type { AppConfig } from "../../src/config.ts";
import { dispatch, requestedPath, worktreesDir } from "../../src/tools/dispatch.ts";
import { createTask } from "../../src/tools/create-task.ts";
import { removeTaskWorktree } from "../../src/tools/remove-worktree.ts";
import { claimWorktreeRemoval, createWorktree, finishWorktreeRemoval, REMOVAL_CLAIM_STALE_MS } from "../../src/tools/worktree.ts";
import { continueTask } from "../../src/tools/continue-task.ts";
import { requestFingerprint } from "../../src/tools/request-key.ts";
import { pruneOutputs, pruneWorktrees } from "../../src/reaper.ts";
import { claimTask } from "../../src/tools/claim-task.ts";
import { canonicalize } from "../../src/security/paths.ts";
import { processStartTime, resolveExecutable } from "../../src/platform/spawn.ts";

const HAS_GIT = resolveExecutable("git") !== null;

function git(cwd: string, ...args: string[]): string {
  const r = Bun.spawnSync({ cmd: ["git", ...args], cwd, stdout: "pipe", stderr: "pipe" });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
  return r.stdout.toString().trim();
}

function setup(base: AppConfig) {
  const dir = mkdtempSync(join(tmpdir(), "cempala-wtr-"));
  const root = mkdtempSync(join(tmpdir(), "cempala-wtr-home-"));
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

/** A worktree recorded as a finished task's, the way dispatch records it. */
async function recorded(env: { db: import("../../src/db/client.ts").DB }, cfg: AppConfig, repo: string, id: string, completedAt = 0) {
  const m = await createWorktree(repo, id, worktreesDir(cfg));
  if (!m.ok) throw new Error(m.error);
  const wt = m.worktree;
  env.db.run(
    `INSERT INTO tasks(id, description, assigned_to, cwd, status, via, created_at, completed_at, agent_session_id, network_enforcement,
                       worktree_path, worktree_branch, worktree_base, worktree_repo, worktree_gitdir)
     VALUES (?, 'w', 'codex', ?, 'completed', 'dispatch', 0, ?, 'sess-1', 'sandboxed', ?, ?, ?, ?, ?)`,
    [id, canonicalize(wt.runCwd), completedAt, wt.path, wt.branch, wt.base, wt.repo, wt.gitDir ?? null]);
  return { ...wt, runCwd: canonicalize(wt.runCwd) };
}

describe.skipIf(!HAS_GIT)("worktree review fixes", () => {
  test.skipIf(!CAN_SYMLINK)("#1 a run directory a symlink in HEAD points outside the worktree is refused, and nothing is left behind", withEnv(async (env) => {
    const { cfg, repo, cleanup } = setup(env.cfg);
    try {
      // In HEAD, `lib` is a symlink to an absolute path in the caller's own
      // checkout; locally it is a real directory (uncommitted).
      const target = join(repo, "src");
      symlinkSync(target, join(repo, "lib"), "dir");
      git(repo, "add", "lib");
      git(repo, "commit", "-q", "-m", "lib link");
      rmSync(join(repo, "lib"), { recursive: true, force: true });
      mkdirSync(join(repo, "lib"));
      const r = await dispatch(env.db, cfg, { target_agent: "codex", prompt: "work", cwd: join(repo, "lib"), isolation: "worktree", wait_seconds: 20 });
      expect(!r.ok && r.code).toBe("worktree_failed");
      expect(existsSync(join(target, "agent-was-here.txt"))).toBe(false);
      expect(git(repo, "worktree", "list").split("\n").length).toBe(1);
      expect(git(repo, "branch", "--list", "cempala/*")).toBe("");
    } finally { cleanup(); }
  }));

  test("#2 commits only a detached HEAD reaches are never orphaned by removal", withEnv(async (env) => {
    const { cfg, repo, cleanup } = setup(env.cfg);
    try {
      const day = 24 * 60 * 60 * 1000;
      const now = 100 * day;
      const wt = await recorded(env, cfg, repo, "detach00-task", now - 30 * day);
      git(wt.path, "checkout", "-q", "--detach");
      git(wt.path, "config", "user.email", "test@example.invalid");
      git(wt.path, "config", "user.name", "test");
      writeFileSync(join(wt.path, "only-here.txt"), "precious");
      git(wt.path, "add", "-A");
      git(wt.path, "commit", "-q", "-m", "on no branch");
      expect(git(wt.path, "status", "--porcelain")).toBe(""); // clean, yet not safe

      const r = await removeTaskWorktree(env.db, { task_id: "detach00-task" });
      expect(!r.ok && r.code).toBe("unreferenced_commits");
      expect(existsSync(wt.path)).toBe(true);
      // The claim was released: the task is not marked removed.
      expect(env.db.get<{ r: number | null }>(`SELECT worktree_removed_at AS r FROM tasks WHERE id = 'detach00-task'`)?.r).toBeNull();

      expect(await pruneWorktrees(env.db, { worktreesDir: worktreesDir(cfg), retentionDays: 14 }, now)).toBe(0);
      expect(existsSync(join(wt.path, "only-here.txt"))).toBe(true);

      // With a branch on it, removal is safe again.
      git(wt.path, "branch", "keep-this");
      const ok = await removeTaskWorktree(env.db, { task_id: "detach00-task" });
      if (!ok.ok) throw new Error(JSON.stringify(ok));
      expect(git(repo, "log", "-1", "--format=%s", "keep-this")).toBe("on no branch");
    } finally { cleanup(); }
  }));

  test("#3 a retry of a request recorded before isolation existed is still a duplicate", withEnv(async (env) => {
    const { cfg, repo, cleanup } = setup(env.cfg);
    try {
      // The fingerprint exactly as 0.7.0 computed it — no isolation key.
      const old = requestFingerprint({
        via: "mailbox", description: "work", assigned_to: null, cwd: requestedPath(repo), deliver: false, read_only: false,
      });
      env.db.run(`INSERT INTO agents(id, display_name, created_at) VALUES ('me', 'me', 0)`);
      env.db.run(
        `INSERT INTO tasks(id, description, created_by, cwd, status, via, created_at, request_key, request_fingerprint)
         VALUES ('old-task', 'work', 'me', ?, 'pending', 'mailbox', 0, 'k1', ?)`, [canonicalize(repo), old]);
      const r = await createTask(env.db, cfg, { description: "work", created_by: "me", cwd: repo, deliver: false, request_key: "k1" });
      if (!r.ok) throw new Error(JSON.stringify(r));
      expect(r.data.status).toBe("duplicate");
      // With isolation it is different work.
      const iso = await createTask(env.db, cfg, { description: "work", created_by: "me", cwd: repo, deliver: false, request_key: "k1", isolation: "worktree" });
      expect(!iso.ok && iso.code).toBe("request_key_conflict");
    } finally { cleanup(); }
  }));

  test("#4 a continuation that loses the race to a removal claim never runs", withEnv(async (env) => {
    const { cfg, repo, cleanup } = setup(env.cfg);
    try {
      const wt = await recorded(env, cfg, repo, "race0000-task");
      // Another server claimed the worktree after this one checked it.
      expect(claimWorktreeRemoval(env.db, wt.path, Date.now())).toBe("claimed");
      const r = await dispatch(env.db, cfg, { target_agent: "codex", prompt: "more", cwd: wt.runCwd, wait_seconds: 20 },
        { resumeSessionId: "sess-1", parentTaskId: "race0000-task", worktree: wt });
      expect(!r.ok && r.code).toBe("worktree_removed");
      expect(existsSync(join(wt.path, "agent-was-here.txt"))).toBe(false);
      // Refused before anything was recorded or started. (A claim that lands
      // between the check and the insert is caught by the re-check after it.)
      expect(env.db.get<{ n: number }>(`SELECT count(*) AS n FROM tasks WHERE id != 'race0000-task' AND status != 'rejected'`)?.n).toBe(0);
    } finally { cleanup(); }
  }));

  test("#4 a claim backs off while any task in the worktree is active", withEnv(async (env) => {
    const { cfg, repo, cleanup } = setup(env.cfg);
    try {
      const wt = await recorded(env, cfg, repo, "busy0000-task");
      env.db.run(`INSERT INTO tasks(id, description, cwd, status, via, created_at, worktree_path) VALUES ('child', 'w', ?, 'pending', 'dispatch', 0, ?)`, [wt.runCwd, wt.path]);
      expect(claimWorktreeRemoval(env.db, wt.path, Date.now())).toBe("busy");
      expect(env.db.get<{ n: number }>(`SELECT count(*) AS n FROM tasks WHERE worktree_removing_at IS NOT NULL OR worktree_removed_at IS NOT NULL`)?.n).toBe(0);
    } finally { cleanup(); }
  }));

  test("#5 retention looks at a skipped worktree again later, and removes it once clean", withEnv(async (env) => {
    const { cfg, repo, cleanup } = setup(env.cfg);
    try {
      const day = 24 * 60 * 60 * 1000;
      const now = 200 * day;
      const wt = await recorded(env, cfg, repo, "retry000-task", now - 30 * day);
      writeFileSync(join(wt.path, "wip.txt"), "x");
      const opts = { worktreesDir: worktreesDir(cfg), retentionDays: 14 };
      expect(await pruneWorktrees(env.db, opts, now)).toBe(0);
      rmSync(join(wt.path, "wip.txt"));
      expect(await pruneWorktrees(env.db, opts, now + 60 * 60 * 1000)).toBe(0); // within the retry window
      expect(await pruneWorktrees(env.db, opts, now + 7 * 60 * 60 * 1000)).toBe(1);
      expect(existsSync(wt.path)).toBe(false);
    } finally { cleanup(); }
  }));
});

describe.skipIf(!HAS_GIT)("worktree review fixes, round 2", () => {
  test.skipIf(!CAN_SYMLINK)("a continuation whose directory became a symlink out of the worktree is refused", withEnv(async (env) => {
    const { cfg, repo, cleanup } = setup(env.cfg);
    try {
      const wt = await recorded(env, cfg, repo, "escape00-task");
      const inside = join(wt.path, "src");
      rmSync(inside, { recursive: true, force: true });
      symlinkSync(join(repo, "src"), inside, "dir");
      const r = await dispatch(env.db, cfg, { target_agent: "codex", prompt: "more", cwd: inside, wait_seconds: 20 },
        { resumeSessionId: "sess-1", parentTaskId: "escape00-task", worktree: wt });
      expect(!r.ok && r.code).toBe("worktree_escape");
      expect(existsSync(join(repo, "src", "agent-was-here.txt"))).toBe(false);
    } finally { cleanup(); }
  }));

  test("the repository ROOT is judged too: a repo containing a denylisted directory gets no worktree", withEnv(async (env) => {
    const { cfg, repo, cleanup } = setup(env.cfg);
    try {
      mkdirSync(join(repo, "secrets"));
      writeFileSync(join(repo, "secrets", "key"), "k");
      git(repo, "add", "-A");
      git(repo, "commit", "-q", "-m", "secrets");
      const denied = { ...cfg, trust: { ...cfg.trust, denylist: [...cfg.trust.denylist, join(repo, "secrets")] } };
      // The requested folder itself is fine; the checkout would not be.
      const r = await dispatch(env.db, denied, { target_agent: "codex", prompt: "work", cwd: join(repo, "src"), isolation: "worktree" });
      expect(!r.ok && r.code).toBe("worktree_failed");
      if (!r.ok) expect(r.error).toContain("whole repository");
      expect(git(repo, "worktree", "list").split("\n").length).toBe(1);
      expect(git(repo, "branch", "--list", "cempala/*")).toBe("");
    } finally { cleanup(); }
  }));

  test("remove_worktree never touches a worktree another removal has claimed", withEnv(async (env) => {
    const { cfg, repo, cleanup } = setup(env.cfg);
    try {
      const wt = await recorded(env, cfg, repo, "claimed0-task");
      expect(claimWorktreeRemoval(env.db, wt.path, Date.now())).toBe("claimed");
      const r = await removeTaskWorktree(env.db, { task_id: "claimed0-task", force: true });
      expect(!r.ok && r.code).toBe("removal_in_progress");
      expect(existsSync(wt.path)).toBe(true);
    } finally { cleanup(); }
  }));

  test("a claim from a server that died mid-removal goes stale: continuations work again, and a new removal takes over", withEnv(async (env) => {
    const { cfg, repo, cleanup } = setup(env.cfg);
    try {
      const wt = await recorded(env, cfg, repo, "stale000-task");
      expect(claimWorktreeRemoval(env.db, wt.path, Date.now() - REMOVAL_CLAIM_STALE_MS - 1000)).toBe("claimed");
      // Not marked removed — and the dead claim does not block.
      const c = await continueTask(env.db, cfg, { task_id: "stale000-task", prompt: "more", wait_seconds: 20 });
      if (!c.ok || c.data.status !== "completed") throw new Error(JSON.stringify(c));
      const r = await removeTaskWorktree(env.db, { task_id: "stale000-task", force: true });
      if (!r.ok) throw new Error(JSON.stringify(r));
      expect(existsSync(wt.path)).toBe(false);
      expect(env.db.get<{ n: number }>(`SELECT count(*) AS n FROM tasks WHERE worktree_removed_at IS NULL`)?.n).toBe(0);
      expect(env.db.get<{ n: number }>(`SELECT count(*) AS n FROM tasks WHERE worktree_removing_at IS NOT NULL`)?.n).toBe(0);
    } finally { cleanup(); }
  }));

  test("retention re-checks idleness inside the claim", withEnv(async (env) => {
    const { cfg, repo, cleanup } = setup(env.cfg);
    try {
      const wt = await recorded(env, cfg, repo, "idle0000-task", 1000);
      // A continuation finished after the candidate was picked.
      env.db.run(`INSERT INTO tasks(id, description, cwd, status, via, created_at, completed_at, worktree_path) VALUES ('late', 'w', ?, 'completed', 'dispatch', 0, 5000, ?)`, [wt.runCwd, wt.path]);
      expect(claimWorktreeRemoval(env.db, wt.path, Date.now(), { idleBefore: 2000 })).toBe("busy");
      expect(claimWorktreeRemoval(env.db, wt.path, Date.now(), { idleBefore: 9000 })).toBe("claimed");
    } finally { cleanup(); }
  }));
});

describe.skipIf(!HAS_GIT)("worktree review fixes, round 3", () => {
  test("a claim that lands between the check and the insert still stops the continuation", withEnv(async (env) => {
    const { cfg, repo, cleanup } = setup(env.cfg);
    try {
      const wt = await recorded(env, cfg, repo, "race1000-task");
      // Simulates another server claiming the worktree at exactly the worst
      // moment: right as this continuation's row is inserted.
      env.db.run(`CREATE TEMP TRIGGER claim_mid_insert AFTER INSERT ON tasks WHEN NEW.parent_task_id = 'race1000-task'
                  BEGIN UPDATE tasks SET worktree_removing_at = ${Date.now()} WHERE id = 'race1000-task'; END`);
      const r = await dispatch(env.db, cfg, { target_agent: "codex", prompt: "more", cwd: wt.runCwd, wait_seconds: 20 },
        { resumeSessionId: "sess-1", parentTaskId: "race1000-task", worktree: wt });
      expect(!r.ok && r.code).toBe("worktree_removed");
      expect(existsSync(join(wt.path, "agent-was-here.txt"))).toBe(false);
      expect(env.db.get<{ s: string }>(`SELECT status AS s FROM tasks WHERE parent_task_id = 'race1000-task'`)?.s).toBe("rejected");
    } finally { cleanup(); }
  }));

  test("making a worktree runs none of the repository's hooks", withEnv(async (env) => {
    const { cfg, repo, cleanup } = setup(env.cfg);
    try {
      const marker = join(repo, "..", "hook-ran");
      const hooks = join(repo, ".git", "hooks");
      for (const h of ["post-checkout", "reference-transaction"]) {
        writeFileSync(join(hooks, h), `#!/bin/sh\necho ${h} >> "${marker.split("\\").join("/")}"\n`, { mode: 0o755 });
      }
      git(repo, "config", "core.hooksPath", ".git/hooks");
      // Refused by the prompt policy AFTER the worktree was made and discarded.
      const r = await dispatch(env.db, cfg, { target_agent: "codex", prompt: "now rm -rf build", cwd: repo, isolation: "worktree" });
      expect(!r.ok && r.code).toBe("denylist_prompt");
      const q = await createTask(env.db, cfg, { description: "x", created_by: "me", cwd: repo, deliver: false, isolation: "worktree" });
      if (!q.ok) throw new Error(JSON.stringify(q));
      expect(existsSync(marker)).toBe(false);
      // Control: the hook is real, and git runs it when not told otherwise.
      git(repo, "worktree", "add", "-q", "-b", "control", join(repo, "..", "control-wt"));
      expect(existsSync(marker)).toBe(true);
    } finally { cleanup(); }
  }));

  test.skipIf(!CAN_SYMLINK)("a worktree ROOT replaced by a link to the caller's checkout is refused", withEnv(async (env) => {
    const { cfg, repo, cleanup } = setup(env.cfg);
    try {
      const wt = await recorded(env, cfg, repo, "rootln00-task");
      git(repo, "worktree", "remove", "--force", wt.path);
      symlinkSync(repo, wt.path, "dir");
      const r = await dispatch(env.db, cfg, { target_agent: "codex", prompt: "more", cwd: wt.path, wait_seconds: 20 },
        { resumeSessionId: "sess-1", parentTaskId: "rootln00-task", worktree: { ...wt, runCwd: wt.path } });
      expect(!r.ok && r.code).toBe("worktree_escape");
      expect(existsSync(join(repo, "agent-was-here.txt"))).toBe(false);
    } finally { cleanup(); }
  }));

  test("a keyed retry of a continuation still gets its answer after the worktree is removed", withEnv(async (env) => {
    const { cfg, repo, cleanup } = setup(env.cfg);
    try {
      const wt = await recorded(env, cfg, repo, "keyed000-task");
      const first = await continueTask(env.db, cfg, { task_id: "keyed000-task", prompt: "more", request_key: "c1", created_by: "claude", wait_seconds: 20 });
      if (!first.ok || first.data.status !== "completed") throw new Error(JSON.stringify(first));
      const gone = await removeTaskWorktree(env.db, { task_id: "keyed000-task", force: true });
      if (!gone.ok) throw new Error(JSON.stringify(gone));
      expect(existsSync(wt.path)).toBe(false);
      const retry = await continueTask(env.db, cfg, { task_id: "keyed000-task", prompt: "more", request_key: "c1", created_by: "claude" });
      if (!retry.ok) throw new Error(JSON.stringify(retry));
      expect(retry.data.status).toBe("duplicate");
      expect(retry.data.task_id).toBe(first.data.task_id);
    } finally { cleanup(); }
  }));

  test("removal is recorded only when the directory is really gone", withEnv(async (env) => {
    const { cfg, repo, cleanup } = setup(env.cfg);
    try {
      const wt = await recorded(env, cfg, repo, "finish00-task");
      expect(finishWorktreeRemoval(env.db, wt.path, Date.now())).toBe(false);
      expect(env.db.get<{ r: number | null }>(`SELECT worktree_removed_at AS r FROM tasks WHERE id = 'finish00-task'`)?.r).toBeNull();
    } finally { cleanup(); }
  }));

  test("a worktree deleted by hand is unregistered alone; other worktrees' registrations stay", withEnv(async (env) => {
    const { cfg, repo, cleanup } = setup(env.cfg);
    try {
      const a = await recorded(env, cfg, repo, "handdel1-task");
      const b = await recorded(env, cfg, repo, "handdel2-task");
      rmSync(a.path, { recursive: true, force: true });
      rmSync(b.path, { recursive: true, force: true });
      const r = await removeTaskWorktree(env.db, { task_id: "handdel1-task", delete_branch: true });
      if (!r.ok) throw new Error(JSON.stringify(r));
      expect(r.data.branch_deleted).toBe(true);
      const listed = git(repo, "worktree", "list", "--porcelain");
      expect(listed).not.toContain(basename(a.path));
      expect(listed).toContain(basename(b.path));
    } finally { cleanup(); }
  }));
});

describe.skipIf(!HAS_GIT)("worktree review fixes, round 4", () => {
  test("a directory recreated by hand where the worktree was is not the worktree", withEnv(async (env) => {
    const { cfg, repo, cleanup } = setup(env.cfg);
    try {
      const wt = await recorded(env, cfg, repo, "recreat0-task");
      git(repo, "worktree", "remove", "--force", wt.path);
      mkdirSync(wt.path);
      const r = await dispatch(env.db, cfg, { target_agent: "codex", prompt: "more", cwd: wt.path, wait_seconds: 20 },
        { resumeSessionId: "sess-1", parentTaskId: "recreat0-task", worktree: { ...wt, runCwd: wt.path } });
      expect(!r.ok && r.code).toBe("worktree_escape");
      expect(existsSync(join(wt.path, "agent-was-here.txt"))).toBe(false);
    } finally { cleanup(); }
  }));

  test("worktrees are not made at all where the trust boundary would refuse them", withEnv(async (env) => {
    const { cfg, repo, cleanup } = setup(env.cfg);
    const outside = outsideHomeDir("cempala-wt-db-");
    try {
      const far = { ...cfg, server: { ...cfg.server, db_path: join(outside, "cempala.db") } };
      const r = await dispatch(env.db, far, { target_agent: "codex", prompt: "work", cwd: repo, isolation: "worktree" });
      expect(!r.ok && r.code).toBe("worktree_failed");
      if (!r.ok) expect(r.error).toContain("approve_path");
      expect(existsSync(join(outside, "worktrees"))).toBe(false);
      expect(git(repo, "branch", "--list", "cempala/*")).toBe("");
    } finally {
      cleanup();
      try { rmSync(outside, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }));
});

describe.skipIf(!HAS_GIT)("worktree review fixes, round 5", () => {
  test("a different worktree later made at the same path is neither continued in nor removed", withEnv(async (env) => {
    const { cfg, repo, cleanup } = setup(env.cfg);
    try {
      const wt = await recorded(env, cfg, repo, "replace0-task");
      const movedTo = join(repo, "..", "moved-away");
      git(repo, "worktree", "move", wt.path, movedTo);
      git(repo, "worktree", "add", "-q", "-b", "impostor", wt.path);
      const r = await dispatch(env.db, cfg, { target_agent: "codex", prompt: "more", cwd: wt.path, wait_seconds: 20 },
        { resumeSessionId: "sess-1", parentTaskId: "replace0-task", worktree: { ...wt, runCwd: wt.path } });
      expect(!r.ok && r.code).toBe("worktree_escape");
      const rm = await removeTaskWorktree(env.db, { task_id: "replace0-task", force: true });
      expect(!rm.ok && rm.code).toBe("not_this_worktree");
      expect(existsSync(wt.path)).toBe(true);
    } finally { cleanup(); }
  }));

  test("a worktree deleted by hand whose registration holds the only reference to detached commits is not unregistered", withEnv(async (env) => {
    const { cfg, repo, cleanup } = setup(env.cfg);
    try {
      const wt = await recorded(env, cfg, repo, "handdet0-task");
      git(wt.path, "checkout", "-q", "--detach");
      writeFileSync(join(wt.path, "only-here.txt"), "precious");
      git(wt.path, "add", "-A");
      git(wt.path, "-c", "user.email=t@example.invalid", "-c", "user.name=t", "commit", "-q", "-m", "detached work");
      const sha = git(wt.path, "rev-parse", "HEAD");
      rmSync(wt.path, { recursive: true, force: true });
      const r = await removeTaskWorktree(env.db, { task_id: "handdet0-task" });
      expect(!r.ok && r.code).toBe("unreferenced_commits");
      expect(git(repo, "worktree", "list", "--porcelain")).toContain(sha);
      const forced = await removeTaskWorktree(env.db, { task_id: "handdet0-task", force: true });
      if (!forced.ok) throw new Error(JSON.stringify(forced));
    } finally { cleanup(); }
  }));

  test("a run directory missing from HEAD (untracked locally) is refused, and nothing is left behind", withEnv(async (env) => {
    const { cfg, repo, cleanup } = setup(env.cfg);
    try {
      mkdirSync(join(repo, "scratch"));
      const r = await createTask(env.db, cfg, { description: "x", created_by: "me", cwd: join(repo, "scratch"), deliver: false, isolation: "worktree" });
      expect(!r.ok && r.code).toBe("worktree_failed");
      if (!r.ok) expect(r.error).toContain("last commit");
      expect(git(repo, "worktree", "list").split(/\r?\n/).length).toBe(1);
      expect(git(repo, "branch", "--list", "cempala/*")).toBe("");
    } finally { cleanup(); }
  }));

  test("a repository whose git directory is denylisted gets no worktree", withEnv(async (env) => {
    const { cfg, repo, cleanup } = setup(env.cfg);
    try {
      const sep = join(repo, "..", "separate-proj");
      const gitDir = join(repo, "..", "vault", "proj.git");
      mkdirSync(join(repo, "..", "vault"));
      git(join(repo, ".."), "init", "-q", "-b", "main", "--separate-git-dir", gitDir, sep);
      writeFileSync(join(sep, "f.txt"), "x");
      git(sep, "add", "-A");
      git(sep, "-c", "user.email=t@example.invalid", "-c", "user.name=t", "commit", "-q", "-m", "i");
      const denied = { ...cfg, trust: { ...cfg.trust, denylist: [...cfg.trust.denylist, join(repo, "..", "vault")] } };
      const r = await dispatch(env.db, denied, { target_agent: "codex", prompt: "work", cwd: sep, isolation: "worktree" });
      expect(!r.ok && r.code).toBe("worktree_failed");
      if (!r.ok) expect(r.error).toContain("git directory");
      expect(git(sep, "branch", "--list", "cempala/*")).toBe("");
    } finally { cleanup(); }
  }));
});

describe.skipIf(!HAS_GIT)("worktree review fixes, round 6", () => {
  test("a worktree removed and re-added at the same path (same admin dir name) is not the original", withEnv(async (env) => {
    const { cfg, repo, cleanup } = setup(env.cfg);
    try {
      const wt = await recorded(env, cfg, repo, "readd000-task");
      git(repo, "worktree", "remove", "--force", wt.path);
      git(repo, "worktree", "add", "-q", "-b", "impostor", wt.path);
      // Git reused the admin directory name; only the owner marker tells them apart.
      expect(git(wt.path, "rev-parse", "--absolute-git-dir").toLowerCase()).toBe(String(wt.gitDir).split("\\").join("/").toLowerCase());
      const r = await dispatch(env.db, cfg, { target_agent: "codex", prompt: "more", cwd: wt.path, wait_seconds: 20 },
        { resumeSessionId: "sess-1", parentTaskId: "readd000-task", worktree: { ...wt, runCwd: wt.path } });
      expect(!r.ok && r.code).toBe("worktree_escape");
      const rm = await removeTaskWorktree(env.db, { task_id: "readd000-task", force: true });
      expect(!rm.ok && rm.code).toBe("not_this_worktree");
      expect(existsSync(wt.path)).toBe(true);
    } finally { cleanup(); }
  }));

  test("a moved worktree whose replacement then vanished: the replacement's registration is not touched", withEnv(async (env) => {
    const { cfg, repo, cleanup } = setup(env.cfg);
    try {
      const wt = await recorded(env, cfg, repo, "movedel0-task");
      const movedTo = join(repo, "..", "moved-away");
      git(repo, "worktree", "move", wt.path, movedTo);
      git(repo, "worktree", "add", "-q", "-b", "impostor", wt.path);
      rmSync(wt.path, { recursive: true, force: true });
      const rm = await removeTaskWorktree(env.db, { task_id: "movedel0-task", force: true });
      expect(!rm.ok && rm.code).toBe("not_this_worktree");
      expect(git(repo, "worktree", "list", "--porcelain")).toContain(basename(wt.path));
      expect(existsSync(movedTo)).toBe(true);
    } finally { cleanup(); }
  }));

  test("a settled task whose process still runs keeps its worktree, even with force", withEnv(async (env) => {
    const { cfg, repo, cleanup } = setup(env.cfg);
    try {
      const wt = await recorded(env, cfg, repo, "liveproc-task", Date.now());
      env.db.run(`UPDATE tasks SET pid = ? WHERE id = 'liveproc-task'`, [process.pid]);
      const rm = await removeTaskWorktree(env.db, { task_id: "liveproc-task", force: true });
      expect(!rm.ok && rm.code).toBe("process_running");
      expect(existsSync(wt.path)).toBe(true);
    } finally { cleanup(); }
  }));
});

const GIT_VERSION = (() => {
  const m = /(\d+)\.(\d+)/.exec(HAS_GIT ? Bun.spawnSync({ cmd: ["git", "--version"], stdout: "pipe" }).stdout.toString() : "");
  return m ? Number(m[1]) * 1000 + Number(m[2]) : 0;
})();

describe.skipIf(!HAS_GIT)("worktree review fixes, round 7", () => {
  test("ignored files count as something removal would lose: refused without force, skipped by retention", withEnv(async (env) => {
    const { cfg, repo, cleanup } = setup(env.cfg);
    try {
      writeFileSync(join(repo, ".gitignore"), ".env\n");
      git(repo, "add", "-A");
      git(repo, "commit", "-q", "-m", "ignore .env");
      const day = 24 * 60 * 60 * 1000;
      const now = 300 * day;
      const wt = await recorded(env, cfg, repo, "ignored0-task", now - 30 * day);
      writeFileSync(join(wt.path, ".env"), "SECRET=only-copy");
      expect(git(wt.path, "status", "--porcelain")).toBe(""); // looks clean without --ignored
      const r = await removeTaskWorktree(env.db, { task_id: "ignored0-task" });
      expect(!r.ok && r.code).toBe("ignored_files");
      if (!r.ok) expect(r.error).toContain(".env");
      expect(await pruneWorktrees(env.db, { worktreesDir: worktreesDir(cfg), retentionDays: 14 }, now)).toBe(0);
      expect(existsSync(join(wt.path, ".env"))).toBe(true);
      const forced = await removeTaskWorktree(env.db, { task_id: "ignored0-task", force: true });
      if (!forced.ok) throw new Error(JSON.stringify(forced));
      expect(existsSync(wt.path)).toBe(false);
    } finally { cleanup(); }
  }));

  test("retention never removes a worktree under a live process — and a reused pid does not block it", withEnv(async (env) => {
    const { cfg, repo, cleanup } = setup(env.cfg);
    try {
      const day = 24 * 60 * 60 * 1000;
      const now = 400 * day;
      const wt = await recorded(env, cfg, repo, "liveret0-task", now - 30 * day);
      const me = await processStartTime(process.pid);
      if (!me) throw new Error("could not read this process's start time");
      const opts = { worktreesDir: worktreesDir(cfg), retentionDays: 14 };
      // The recorded process is alive and is the same process: kept.
      env.db.run(`UPDATE tasks SET pid = ?, pid_start_token = ? WHERE id = 'liveret0-task'`, [process.pid, me.token]);
      expect(await pruneWorktrees(env.db, opts, now)).toBe(0);
      expect(existsSync(wt.path)).toBe(true);
      // The same pid with a different start: a reused pid, not ours.
      env.db.run(`UPDATE tasks SET pid_start_token = 'someone-else' WHERE id = 'liveret0-task'`);
      expect(await pruneWorktrees(env.db, opts, now + 7 * 60 * 60 * 1000)).toBe(1);
      expect(existsSync(wt.path)).toBe(false);
    } finally { cleanup(); }
  }));

  test.skipIf(GIT_VERSION < 2048)("worktrees with git's relative links (worktree.useRelativePaths) keep working", withEnv(async (env) => {
    const { cfg, repo, cleanup } = setup(env.cfg);
    try {
      git(repo, "config", "worktree.useRelativePaths", "true");
      const wt = await recorded(env, cfg, repo, "relpath0-task");
      expect(readFileSync(join(wt.path, ".git"), "utf-8")).not.toMatch(/gitdir:\s*([A-Za-z]:|\/)/); // really relative
      const r = await dispatch(env.db, cfg, { target_agent: "codex", prompt: "more", cwd: wt.runCwd, wait_seconds: 20 },
        { resumeSessionId: "sess-1", parentTaskId: "relpath0-task", worktree: wt });
      if (!r.ok || r.data.status !== "completed") throw new Error(JSON.stringify(r));
      // Deleted by hand, then cleaned up: its own registration is found and dropped.
      rmSync(wt.path, { recursive: true, force: true });
      const rm = await removeTaskWorktree(env.db, { task_id: "relpath0-task", delete_branch: true, force: true });
      if (!rm.ok) throw new Error(JSON.stringify(rm));
      expect(git(repo, "worktree", "list", "--porcelain")).not.toContain(basename(wt.path));
    } finally { cleanup(); }
  }));
});

describe.skipIf(!HAS_GIT)("worktree review fixes, round 8", () => {
  test("ignored files are seen even when the user's git hides untracked files", withEnv(async (env) => {
    const { cfg, repo, cleanup } = setup(env.cfg);
    try {
      writeFileSync(join(repo, ".gitignore"), ".env\n");
      git(repo, "add", "-A");
      git(repo, "commit", "-q", "-m", "ignore .env");
      git(repo, "config", "status.showUntrackedFiles", "no");
      const wt = await recorded(env, cfg, repo, "hidden00-task");
      writeFileSync(join(wt.path, ".env"), "SECRET=only-copy");
      expect(git(wt.path, "status", "--porcelain", "--ignored")).toBe(""); // what the setting does
      const r = await removeTaskWorktree(env.db, { task_id: "hidden00-task" });
      expect(!r.ok && r.code).toBe("ignored_files");
      expect(existsSync(join(wt.path, ".env"))).toBe(true);
    } finally { cleanup(); }
  }));

  test("a dead launcher shim whose agent is still writing output keeps the worktree", withEnv(async (env) => {
    const { cfg, repo, cleanup } = setup(env.cfg);
    const out = join(repo, "..", "run.log");
    try {
      const day = 24 * 60 * 60 * 1000;
      const wt = await recorded(env, cfg, repo, "orphan00-task", Date.now() - 30 * day);
      writeFileSync(out, "still working\n"); // written just now
      // A pid that is certainly dead, recorded as a launcher (pid_is_agent = 0).
      env.db.run(`UPDATE tasks SET pid = 2147483000, pid_is_agent = 0, output_file = ? WHERE id = 'orphan00-task'`, [out]);
      const r = await removeTaskWorktree(env.db, { task_id: "orphan00-task", force: true });
      expect(!r.ok && r.code).toBe("process_running");
      expect(await pruneWorktrees(env.db, { worktreesDir: worktreesDir(cfg), retentionDays: 14 })).toBe(0);
      expect(existsSync(wt.path)).toBe(true);
      // The same row recorded as the agent itself: a dead agent pid is dead.
      env.db.run(`UPDATE tasks SET pid_is_agent = 1 WHERE id = 'orphan00-task'`);
      const gone = await removeTaskWorktree(env.db, { task_id: "orphan00-task", force: true });
      if (!gone.ok) throw new Error(JSON.stringify(gone));
    } finally { cleanup(); }
  }));
});

describe.skipIf(!HAS_GIT)("worktree review fixes, round 9", () => {
  test.skipIf(process.platform === "win32")("POSIX: a background child left in the run's process group keeps the worktree", withEnv(async (env) => {
    const { cfg, repo, cleanup } = setup(env.cfg);
    let leader = 0;
    try {
      const wt = await recorded(env, cfg, repo, "pgroup00-task", Date.now());
      // A group leader that starts a background job and exits at once.
      const p = Bun.spawn({ cmd: ["sh", "-c", "sleep 30 & exit 0"], detached: true, stdout: "ignore", stderr: "ignore" });
      leader = p.pid;
      await p.exited;
      env.db.run(`UPDATE tasks SET pid = ?, pid_is_agent = 1 WHERE id = 'pgroup00-task'`, [leader]);
      const r = await removeTaskWorktree(env.db, { task_id: "pgroup00-task", force: true });
      expect(!r.ok && r.code).toBe("process_running");
      expect(existsSync(wt.path)).toBe(true);
    } finally {
      try { if (leader) process.kill(-leader, "SIGKILL"); } catch { /* gone */ }
      cleanup();
    }
  }));

  test("output retention leaves a capture that is still being written", withEnv(async (env) => {
    const { cfg, cleanup } = setup(env.cfg);
    try {
      const outDir = cfg.server.output_dir;
      mkdirSync(outDir, { recursive: true });
      const out = join(outDir, "live.log");
      writeFileSync(out, "still writing\n");
      env.db.run(`INSERT INTO tasks(id, description, cwd, status, via, created_at, completed_at, output_file) VALUES ('livecap', 'w', '/w', 'completed', 'dispatch', 0, 1, ?)`, [out]);
      expect(pruneOutputs(env.db, { outputDir: outDir, retentionDays: 1 })).toBe(0);
      expect(existsSync(out)).toBe(true);
      expect(env.db.get<{ f: string | null }>(`SELECT output_file AS f FROM tasks WHERE id = 'livecap'`)?.f).toBe(out);
    } finally { cleanup(); }
  }));

  test("a queued isolated task whose worktree is gone or replaced cannot be claimed", withEnv(async (env) => {
    const { cfg, repo, cleanup } = setup(env.cfg);
    try {
      const mk = async () => {
        const r = await createTask(env.db, cfg, { description: "x", created_by: "me", cwd: repo, deliver: false, isolation: "worktree" });
        if (!r.ok || r.data.status !== "pending" || !r.data.worktree) throw new Error(JSON.stringify(r));
        return r.data;
      };
      const gone = await mk();
      git(repo, "worktree", "remove", "--force", gone.worktree!.path);
      const c1 = claimTask(env.db, { task_id: gone.task_id, agent_id: "someone" });
      expect(!c1.ok && c1.code).toBe("worktree_removed");

      const replaced = await mk();
      git(repo, "worktree", "remove", "--force", replaced.worktree!.path);
      git(repo, "worktree", "add", "-q", "-b", "impostor", replaced.worktree!.path);
      const c2 = claimTask(env.db, { task_id: replaced.task_id, agent_id: "someone" });
      expect(!c2.ok && c2.code).toBe("worktree_escape");
      expect(env.db.get<{ n: number }>(`SELECT count(*) AS n FROM tasks WHERE status = 'claimed'`)?.n).toBe(0);

      const fine = await mk();
      const c3 = claimTask(env.db, { task_id: fine.task_id, agent_id: "someone" });
      if (!c3.ok) throw new Error(JSON.stringify(c3));
    } finally { cleanup(); }
  }));
});

describe.skipIf(!HAS_GIT)("worktree review fixes, round 10", () => {
  test.skipIf(process.platform === "win32")("POSIX: a surviving process group keeps the worktree at any age, with no start token", withEnv(async (env) => {
    const { cfg, repo, cleanup } = setup(env.cfg);
    let leader = 0;
    try {
      const day = 24 * 60 * 60 * 1000;
      const wt = await recorded(env, cfg, repo, "pgroldx0-task", Date.now() - 30 * day);
      const p = Bun.spawn({ cmd: ["sh", "-c", "sleep 30 & exit 0"], detached: true, stdout: "ignore", stderr: "ignore" });
      leader = p.pid;
      await p.exited;
      env.db.run(`UPDATE tasks SET pid = ?, pid_is_agent = 1, pid_start_token = NULL WHERE id = 'pgroldx0-task'`, [leader]);
      const r = await removeTaskWorktree(env.db, { task_id: "pgroldx0-task", force: true });
      expect(!r.ok && r.code).toBe("process_running");
      expect(await pruneWorktrees(env.db, { worktreesDir: worktreesDir(cfg), retentionDays: 14 })).toBe(0);
      expect(existsSync(wt.path)).toBe(true);
    } finally {
      try { if (leader) process.kill(-leader, "SIGKILL"); } catch { /* gone */ }
      cleanup();
    }
  }));

  test("output retention scans past captures it has to skip, and retries a file that would not delete", withEnv(async (env) => {
    const { cfg, cleanup } = setup(env.cfg);
    try {
      const outDir = cfg.server.output_dir;
      mkdirSync(outDir, { recursive: true });
      const day = 24 * 60 * 60 * 1000;
      const now = Date.now();
      // The 30 oldest rows' captures are still being written.
      for (let i = 0; i < 30; i++) {
        const f = join(outDir, `live-${i}.log`);
        writeFileSync(f, "x");
        env.db.run(`INSERT INTO tasks(id, description, cwd, status, via, created_at, completed_at, output_file) VALUES (?, 'w', '/w', 'completed', 'dispatch', 0, ?, ?)`, [`live-${i}`, 1 + i, f]);
      }
      // Behind them, an inactive one, and one whose capture cannot be deleted.
      const idle = join(outDir, "idle.log");
      writeFileSync(idle, "x");
      utimesSync(idle, new Date(now - 40 * day), new Date(now - 40 * day));
      const stuck = join(outDir, "stuck.log");
      mkdirSync(join(stuck, "inside"), { recursive: true }); // a non-empty directory: rmSync refuses it
      utimesSync(stuck, new Date(now - 40 * day), new Date(now - 40 * day));
      env.db.run(`INSERT INTO tasks(id, description, cwd, status, via, created_at, completed_at, output_file) VALUES ('idle', 'w', '/w', 'completed', 'dispatch', 0, 1000, ?)`, [idle]);
      env.db.run(`INSERT INTO tasks(id, description, cwd, status, via, created_at, completed_at, output_file) VALUES ('stuck', 'w', '/w', 'completed', 'dispatch', 0, 1001, ?)`, [stuck]);
      expect(pruneOutputs(env.db, { outputDir: outDir, retentionDays: 1 }, now)).toBe(1);
      expect(existsSync(idle)).toBe(false);
      expect(env.db.get<{ f: string | null }>(`SELECT output_file AS f FROM tasks WHERE id = 'stuck'`)?.f).toBe(stuck);
    } finally { cleanup(); }
  }));

  test("a queued isolated task whose run directory was deleted cannot be claimed", withEnv(async (env) => {
    const { cfg, repo, cleanup } = setup(env.cfg);
    try {
      const r = await createTask(env.db, cfg, { description: "x", created_by: "me", cwd: join(repo, "src"), deliver: false, isolation: "worktree" });
      if (!r.ok || r.data.status !== "pending" || !r.data.worktree) throw new Error(JSON.stringify(r));
      rmSync(join(r.data.worktree.path, "src"), { recursive: true, force: true });
      const c = claimTask(env.db, { task_id: r.data.task_id, agent_id: "someone" });
      expect(!c.ok && c.code).toBe("worktree_escape");
    } finally { cleanup(); }
  }));
});

describe.skipIf(!HAS_GIT)("worktree review fixes, round 11", () => {
  test("a launcher pid reused by another process still lets recent agent output keep the worktree", withEnv(async (env) => {
    const { cfg, repo, cleanup } = setup(env.cfg);
    const out = join(repo, "..", "orphan.log");
    try {
      const wt = await recorded(env, cfg, repo, "reused00-task", Date.now());
      writeFileSync(out, "agent still writing\n");
      // The recorded launcher pid is now this test runner: alive, but not the launcher.
      env.db.run(`UPDATE tasks SET pid = ?, pid_is_agent = 0, pid_start_token = 'not-this-process', output_file = ? WHERE id = 'reused00-task'`, [process.pid, out]);
      const r = await removeTaskWorktree(env.db, { task_id: "reused00-task", force: true });
      expect(!r.ok && r.code).toBe("process_running");
      expect(existsSync(wt.path)).toBe(true);
    } finally { cleanup(); }
  }));

  test("output retention keeps a quiet capture whose process still exists", withEnv(async (env) => {
    const { cfg, cleanup } = setup(env.cfg);
    try {
      const outDir = cfg.server.output_dir;
      mkdirSync(outDir, { recursive: true });
      const now = Date.now();
      const old = new Date(now - 40 * 24 * 60 * 60 * 1000);
      const f = join(outDir, "quiet.log");
      writeFileSync(f, "x");
      utimesSync(f, old, old);
      env.db.run(`INSERT INTO tasks(id, description, cwd, status, via, created_at, completed_at, output_file, pid) VALUES ('quiet', 'w', '/w', 'completed', 'dispatch', 0, 1, ?, ?)`, [f, process.pid]);
      expect(pruneOutputs(env.db, { outputDir: outDir, retentionDays: 1 }, now)).toBe(0);
      expect(existsSync(f)).toBe(true);
    } finally { cleanup(); }
  }));
});

describe.skipIf(!HAS_GIT)("worktree review fixes, round 12", () => {
  test("an edit hidden by assume-unchanged or skip-worktree is not deleted as 'clean'", withEnv(async (env) => {
    const { cfg, repo, cleanup } = setup(env.cfg);
    try {
      for (const flag of ["--assume-unchanged", "--skip-worktree"]) {
        const id = flag === "--assume-unchanged" ? "assume00-task" : "skipwt00-task";
        const wt = await recorded(env, cfg, repo, id);
        git(wt.path, "update-index", flag, "src/app.txt");
        writeFileSync(join(wt.path, "src", "app.txt"), "an edit git status will not show\n");
        expect(git(wt.path, "status", "--porcelain")).toBe("");
        const r = await removeTaskWorktree(env.db, { task_id: id });
        expect(!r.ok && r.code).toBe("dirty_worktree");
        expect(existsSync(join(wt.path, "src", "app.txt"))).toBe(true);
      }
    } finally { cleanup(); }
  }));
});

describe.skipIf(!HAS_GIT)("worktree review fixes, round 13", () => {
  test("a commit made on a detached HEAD and left behind by switching back is not lost", withEnv(async (env) => {
    const { cfg, repo, cleanup } = setup(env.cfg);
    try {
      const wt = await recorded(env, cfg, repo, "reflog00-task");
      git(wt.path, "checkout", "-q", "--detach");
      writeFileSync(join(wt.path, "detached.txt"), "x");
      git(wt.path, "add", "-A");
      git(wt.path, "-c", "user.email=t@example.invalid", "-c", "user.name=t", "commit", "-q", "-m", "left behind");
      git(wt.path, "checkout", "-q", wt.branch); // back on the branch: HEAD is referenced, the commit is not
      expect(git(wt.path, "status", "--porcelain")).toBe("");
      const r = await removeTaskWorktree(env.db, { task_id: "reflog00-task" });
      expect(!r.ok && r.code).toBe("unreferenced_commits");
      expect(existsSync(wt.path)).toBe(true);
    } finally { cleanup(); }
  }));

  test("a gone launcher whose agent never reported finishing: retention leaves it, remove_worktree needs force", withEnv(async (env) => {
    const { cfg, repo, cleanup } = setup(env.cfg);
    const out = join(repo, "..", "unfinished.log");
    try {
      const day = 24 * 60 * 60 * 1000;
      const wt = await recorded(env, cfg, repo, "unconf00-task", Date.now() - 30 * day);
      writeFileSync(out, "working on it...\n");
      utimesSync(out, new Date(Date.now() - 2 * 60 * 60 * 1000), new Date(Date.now() - 2 * 60 * 60 * 1000)); // quiet for two hours
      env.db.run(`UPDATE tasks SET pid = 2147483000, pid_is_agent = 0, output_file = ? WHERE id = 'unconf00-task'`, [out]);
      expect(await pruneWorktrees(env.db, { worktreesDir: worktreesDir(cfg), retentionDays: 14 })).toBe(0);
      const r = await removeTaskWorktree(env.db, { task_id: "unconf00-task" });
      expect(!r.ok && r.code).toBe("process_running");
      if (!r.ok) expect(r.error).toContain("never reported finishing");
      const forced = await removeTaskWorktree(env.db, { task_id: "unconf00-task", force: true });
      if (!forced.ok) throw new Error(JSON.stringify(forced));
      expect(existsSync(wt.path)).toBe(false);
    } finally { cleanup(); }
  }));

  test("a gone launcher whose agent DID report finishing does not hold the worktree", withEnv(async (env) => {
    const { cfg, repo, cleanup } = setup(env.cfg);
    const out = join(repo, "..", "finished.log");
    try {
      const wt = await recorded(env, cfg, repo, "finish10-task", Date.now() - 1000);
      writeFileSync(out, JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "done" }) + "\n");
      utimesSync(out, new Date(Date.now() - 2 * 60 * 60 * 1000), new Date(Date.now() - 2 * 60 * 60 * 1000));
      env.db.run(`UPDATE tasks SET pid = 2147483000, pid_is_agent = 0, output_file = ? WHERE id = 'finish10-task'`, [out]);
      const r = await removeTaskWorktree(env.db, { task_id: "finish10-task" });
      if (!r.ok) throw new Error(JSON.stringify(r));
      expect(existsSync(wt.path)).toBe(false);
    } finally { cleanup(); }
  }));

  test("a retry of a request a development build fingerprinted with isolation: null is still a duplicate", withEnv(async (env) => {
    const { cfg, repo, cleanup } = setup(env.cfg);
    try {
      const devShape = requestFingerprint({
        via: "mailbox", description: "work", assigned_to: null, cwd: requestedPath(repo), deliver: false, read_only: false, isolation: null,
      });
      env.db.run(`INSERT INTO agents(id, display_name, created_at) VALUES ('me', 'me', 0)`);
      env.db.run(
        `INSERT INTO tasks(id, description, created_by, cwd, status, via, created_at, request_key, request_fingerprint)
         VALUES ('dev-task', 'work', 'me', ?, 'pending', 'mailbox', 0, 'k2', ?)`, [canonicalize(repo), devShape]);
      const r = await createTask(env.db, cfg, { description: "work", created_by: "me", cwd: repo, deliver: false, request_key: "k2" });
      if (!r.ok) throw new Error(JSON.stringify(r));
      expect(r.data.status).toBe("duplicate");
    } finally { cleanup(); }
  }));
});

describe.skipIf(!HAS_GIT)("worktree review fixes, round 14", () => {
  test("force never overrides a certainly-running row hidden behind an unconfirmed one", withEnv(async (env) => {
    const { cfg, repo, cleanup } = setup(env.cfg);
    const out = join(repo, "..", "quiet.log");
    try {
      const wt = await recorded(env, cfg, repo, "mixed000-task", Date.now() - 1000);
      writeFileSync(out, "no verdict\n");
      utimesSync(out, new Date(Date.now() - 2 * 60 * 60 * 1000), new Date(Date.now() - 2 * 60 * 60 * 1000));
      // First row: a gone launcher, exit unconfirmed. Second: a continuation still running (this process).
      env.db.run(`UPDATE tasks SET pid = 2147483000, pid_is_agent = 0, output_file = ? WHERE id = 'mixed000-task'`, [out]);
      env.db.run(`INSERT INTO tasks(id, description, cwd, status, via, created_at, completed_at, worktree_path, pid, pid_is_agent)
                  VALUES ('mixed-child', 'w', ?, 'completed', 'dispatch', 1, ?, ?, ?, 1)`, [wt.runCwd, Date.now(), wt.path, process.pid]);
      const r = await removeTaskWorktree(env.db, { task_id: "mixed000-task", force: true });
      expect(!r.ok && r.code).toBe("process_running");
      expect(existsSync(wt.path)).toBe(true);
    } finally { cleanup(); }
  }));

  test("a worktree deleted by hand keeps reflog-only detached commits from being unregistered", withEnv(async (env) => {
    const { cfg, repo, cleanup } = setup(env.cfg);
    try {
      const wt = await recorded(env, cfg, repo, "rlmiss00-task");
      git(wt.path, "checkout", "-q", "--detach");
      writeFileSync(join(wt.path, "detached.txt"), "x");
      git(wt.path, "add", "-A");
      git(wt.path, "-c", "user.email=t@example.invalid", "-c", "user.name=t", "commit", "-q", "-m", "left behind");
      git(wt.path, "checkout", "-q", wt.branch);
      rmSync(wt.path, { recursive: true, force: true });
      const r = await removeTaskWorktree(env.db, { task_id: "rlmiss00-task" });
      expect(!r.ok && r.code).toBe("unreferenced_commits");
      expect(git(repo, "worktree", "list", "--porcelain")).toContain(basename(wt.path));
    } finally { cleanup(); }
  }));
});

describe.skipIf(!HAS_GIT)("worktree review fixes, round 15", () => {
  test("a commit that survives only as a reflog entry's OLD value is still protected", withEnv(async (env) => {
    const { cfg, repo, cleanup } = setup(env.cfg);
    try {
      const wt = await recorded(env, cfg, repo, "oldside0-task");
      git(wt.path, "checkout", "-q", "--detach");
      writeFileSync(join(wt.path, "detached.txt"), "x");
      git(wt.path, "add", "-A");
      git(wt.path, "-c", "user.email=t@example.invalid", "-c", "user.name=t", "commit", "-q", "-m", "only an old value");
      const detached = git(wt.path, "rev-parse", "HEAD");
      git(wt.path, "checkout", "-q", wt.branch);
      // What an expiry without --rewrite leaves: only the last entry, whose
      // OLD value is the detached commit. `git log -g` would not list it.
      const log = git(wt.path, "rev-parse", "--path-format=absolute", "--git-path", "logs/HEAD");
      const last = readFileSync(log, "utf-8").trim().split(/\r?\n/).pop()!;
      expect(last.startsWith(detached)).toBe(true);
      writeFileSync(log, last + "\n");
      expect(git(wt.path, "log", "-g", "--format=%H", "HEAD")).not.toContain(detached);
      const r = await removeTaskWorktree(env.db, { task_id: "oldside0-task" });
      expect(!r.ok && r.code).toBe("unreferenced_commits");
    } finally { cleanup(); }
  }));

  test("a hand-deleted worktree of a task older than the identity record needs force to unregister", withEnv(async (env) => {
    const { cfg, repo, cleanup } = setup(env.cfg);
    try {
      const wt = await recorded(env, cfg, repo, "legacy00-task");
      env.db.run(`UPDATE tasks SET worktree_gitdir = NULL WHERE id = 'legacy00-task'`);
      rmSync(wt.path, { recursive: true, force: true });
      const r = await removeTaskWorktree(env.db, { task_id: "legacy00-task" });
      expect(!r.ok && r.code).toBe("unreferenced_commits");
      if (!r.ok) expect(r.error).toContain("force");
      const forced = await removeTaskWorktree(env.db, { task_id: "legacy00-task", force: true });
      if (!forced.ok) throw new Error(JSON.stringify(forced));
      expect(git(repo, "worktree", "list", "--porcelain")).not.toContain(basename(wt.path));
    } finally { cleanup(); }
  }));
});

describe.skipIf(!HAS_GIT)("worktree review fixes, round 16", () => {
  test("an unborn HEAD (switch --orphan) does not skip the reflog", withEnv(async (env) => {
    const { cfg, repo, cleanup } = setup(env.cfg);
    try {
      const wt = await recorded(env, cfg, repo, "orphan10-task");
      git(wt.path, "checkout", "-q", "--detach");
      writeFileSync(join(wt.path, "detached.txt"), "x");
      git(wt.path, "add", "-A");
      git(wt.path, "-c", "user.email=t@example.invalid", "-c", "user.name=t", "commit", "-q", "-m", "before orphan");
      git(wt.path, "switch", "-q", "--orphan", "empty-start");
      expect(git(wt.path, "status", "--porcelain")).toBe("");
      const r = await removeTaskWorktree(env.db, { task_id: "orphan10-task" });
      expect(!r.ok && r.code).toBe("unreferenced_commits");
    } finally { cleanup(); }
  }));

  test.skipIf(GIT_VERSION < 2045)("a reftable repository's reflog is still checked", withEnv(async (env) => {
    const { cfg, repo, cleanup } = setup(env.cfg);
    try {
      const rt = join(repo, "..", "rt");
      git(join(repo, ".."), "init", "-q", "-b", "main", "--ref-format=reftable", rt);
      writeFileSync(join(rt, "f.txt"), "x");
      git(rt, "add", "-A");
      git(rt, "-c", "user.email=t@example.invalid", "-c", "user.name=t", "commit", "-q", "-m", "i");
      const wt = await recorded(env, cfg, rt, "reftabl0-task");
      expect(git(wt.path, "rev-parse", "--show-ref-format")).toBe("reftable");
      git(wt.path, "checkout", "-q", "--detach");
      git(wt.path, "-c", "user.email=t@example.invalid", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "left behind");
      git(wt.path, "checkout", "-q", wt.branch);
      const r = await removeTaskWorktree(env.db, { task_id: "reftabl0-task" });
      expect(!r.ok && r.code).toBe("unreferenced_commits");
      // And once the directory is gone, through the main repository.
      rmSync(wt.path, { recursive: true, force: true });
      const gone = await removeTaskWorktree(env.db, { task_id: "reftabl0-task" });
      expect(!gone.ok && gone.code).toBe("unreferenced_commits");
    } finally { cleanup(); }
  }));
});
