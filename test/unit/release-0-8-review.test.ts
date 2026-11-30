// test/unit/release-0-8-review.test.ts
//
// Fixes from the post-release review of v0.8.0:
//   1. a keyed retry of a request an older cempala recorded (v0.7.0 had no
//      `resume` key; v0.8.0 hashed `resume: null`) is still a duplicate;
//   2. a continuation inherits the original's allowed_tools and can only
//      narrow them;
//   3. a session id that starts with "-" is never handed to an agent CLI;
//   4. git runs with no inherited GIT_* variables and without the
//      repository's core.fsmonitor; agents lose repo-locating GIT_* vars;
//   5. a commit amended away on the task's branch does not make the
//      worktree unremovable while the branch (and its reflog) is kept.

import { describe, test, expect } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withEnv } from "./_helpers.ts";
import type { AppConfig } from "../../src/config.ts";
import { dispatch, requestedPath, worktreesDir } from "../../src/tools/dispatch.ts";
import { continueTask } from "../../src/tools/continue-task.ts";
import { requestFingerprint } from "../../src/tools/request-key.ts";
import { extractAgentSessionId, isSafeSessionId } from "../../src/tools/agent-output.ts";
import { createWorktree, gitEnv, removeWorktree } from "../../src/tools/worktree.ts";
import { removeTaskWorktree } from "../../src/tools/remove-worktree.ts";
import { pruneWorktrees } from "../../src/reaper.ts";
import { pruneLegacyServerEntry, pruneLegacyOpenCodeEntry } from "../../src/register-opencode.ts";
import { DELIVERY_DEPTH_ENV } from "../../src/tools/delivery-depth.ts";
import { TASK_ID_ENV } from "../../src/platform/spawn.ts";
import { createTask } from "../../src/tools/create-task.ts";
import { resolveExecutable, spawnDetached } from "../../src/platform/spawn.ts";
import { canonicalize } from "../../src/security/paths.ts";

const HAS_GIT = resolveExecutable("git") !== null;
const POSIX = process.platform !== "win32";

function git(cwd: string, ...args: string[]): string {
  const r = Bun.spawnSync({ cmd: ["git", ...args], cwd, stdout: "pipe", stderr: "pipe" });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
  return r.stdout.toString().trim();
}

/** A home root with a work folder and a fake agent that echoes its argv. */
function setup(base: AppConfig) {
  const dir = mkdtempSync(join(tmpdir(), "cempala-r08-"));
  const root = mkdtempSync(join(tmpdir(), "cempala-r08-home-"));
  const cwd = join(root, "w");
  mkdirSync(cwd, { recursive: true });
  writeFileSync(join(dir, "agent.js"),
    `console.log(JSON.stringify({ type: "thread.started", thread_id: "thread-abc123", session_id: "sess-abc123" }));
     console.log(JSON.stringify({ result: JSON.stringify(process.argv.slice(2)) }));`);
  const agent = { exec_command: [process.execPath, join(dir, "agent.js")] };
  const cfg: AppConfig = {
    ...base,
    trust: { ...base.trust, home_root: root },
    server: { db_path: join(root, ".cempala", "cempala.db"), output_dir: join(root, ".cempala", "outputs") },
    agents: { codex: agent, claude: agent, antigravity: agent, opencode: agent },
  };
  return { cfg, cwd, root, cleanup: () => { for (const d of [dir, root]) { try { rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ } } } };
}

const after = (argv: string[], flag: string) => argv[argv.indexOf(flag) + 1];

describe("#1 request_key fingerprints stay compatible across the upgrade", () => {
  for (const [label, extra] of [
    ["v0.7.0 (no resume key)", {}],
    ["v0.8.0 (resume: null)", { resume: null }],
  ] as const) {
    test(`a retry of a dispatch recorded by ${label} is a duplicate`, withEnv(async (env) => {
      const { cfg, cwd, cleanup } = setup(env.cfg);
      try {
        const old = requestFingerprint({
          via: "dispatch", target_agent: "codex", prompt: "work", cwd: requestedPath(cwd),
          allow_network: false, allowed_tools: null, read_only: false, ...extra,
        });
        env.db.run(`INSERT INTO agents(id, display_name, created_at) VALUES ('me', 'me', 0)`);
        env.db.run(
          `INSERT INTO tasks(id, description, created_by, assigned_to, cwd, status, via, created_at, request_key, request_fingerprint)
           VALUES ('old-task', 'work', 'me', 'codex', ?, 'completed', 'dispatch', 0, 'k1', ?)`, [canonicalize(cwd), old]);
        const r = await dispatch(env.db, cfg, { target_agent: "codex", prompt: "work", cwd, created_by: "me", request_key: "k1", wait_seconds: 5 });
        if (!r.ok) throw new Error(JSON.stringify(r));
        expect(r.data.status).toBe("duplicate");
      } finally { cleanup(); }
    }));
  }
});

describe("#2 a continuation never widens allowed_tools", () => {
  test("inherits the original's list when omitted, and refuses additions", withEnv(async (env) => {
    const { cfg, cwd, cleanup } = setup(env.cfg);
    try {
      const first = await dispatch(env.db, cfg, { target_agent: "claude", prompt: "look", cwd, allowed_tools: ["Read", "Grep"], wait_seconds: 20 });
      if (!first.ok || first.data.status !== "completed") throw new Error(JSON.stringify(first));
      const firstTools = after(JSON.parse(first.data.result) as string[], "--tools");

      const inherited = await continueTask(env.db, cfg, { task_id: first.data.task_id, prompt: "more", wait_seconds: 20 });
      if (!inherited.ok || inherited.data.status !== "completed") throw new Error(JSON.stringify(inherited));
      const argv = JSON.parse(inherited.data.result) as string[];
      expect(after(argv, "--resume")).toBe("sess-abc123");
      expect(after(argv, "--tools")).toBe(firstTools!);
      expect(after(argv, "--tools")).not.toContain("Bash");

      const narrowed = await continueTask(env.db, cfg, { task_id: first.data.task_id, prompt: "less", allowed_tools: ["Read"], wait_seconds: 20 });
      if (!narrowed.ok || narrowed.data.status !== "completed") throw new Error(JSON.stringify(narrowed));
      expect(after(JSON.parse(narrowed.data.result) as string[], "--tools")).toBe("Read");

      const widened = await continueTask(env.db, cfg, { task_id: first.data.task_id, prompt: "write", allowed_tools: ["Read", "Bash"], wait_seconds: 20 });
      expect(!widened.ok && widened.code).toBe("continuation_widens");
    } finally { cleanup(); }
  }), 60_000);
});

describe("#3 session ids that could parse as flags", () => {
  test("are not extracted, and a recorded one is refused", withEnv(async (env) => {
    expect(extractAgentSessionId("claude", `{"session_id":"--dangerously-skip-permissions"}`)).toBeNull();
    expect(isSafeSessionId("-abcdef")).toBe(false);
    expect(isSafeSessionId("sess-abc123")).toBe(true);
    const { cfg, cwd, cleanup } = setup(env.cfg);
    try {
      env.db.run(
        `INSERT INTO tasks(id, description, assigned_to, cwd, status, via, created_at, agent_session_id)
         VALUES ('bad-sess', 'w', 'claude', ?, 'completed', 'dispatch', 0, '--dangerously-skip-permissions')`, [canonicalize(cwd)]);
      const r = await continueTask(env.db, cfg, { task_id: "bad-sess", prompt: "go" });
      expect(!r.ok && r.code).toBe("not_resumable");
    } finally { cleanup(); }
  }));
});

describe("#4 git and agents are not steered by the inherited environment", () => {
  test("gitEnv drops every GIT_* variable, case-insensitively", () => {
    const e = gitEnv({ PATH: "/bin", GIT_DIR: "/elsewhere/.git", git_work_tree: "/x", GIT_CONFIG_COUNT: "1", HOME: "/h" });
    expect(e.PATH).toBe("/bin");
    expect(e.HOME).toBe("/h");
    expect(Object.keys(e).filter((k) => k.toUpperCase().startsWith("GIT_") && k !== "GIT_TERMINAL_PROMPT")).toEqual([]);
  });

  test.skipIf(!HAS_GIT)("an inherited GIT_DIR does not redirect worktree creation to another repository", async () => {
    // Set at LAUNCH, in a child: Bun.spawnSync without an explicit env passes
    // the environment the process started with, not later edits to
    // process.env, so mutating process.env here would prove nothing.
    const root = mkdtempSync(join(tmpdir(), "cempala-r08-gitdir-"));
    try {
      for (const name of ["a", "b"]) {
        const repo = join(root, name);
        mkdirSync(repo);
        git(repo, "init", "-q", "-b", "main");
        git(repo, "-c", "user.email=t@e.invalid", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", name);
      }
      const script = join(root, "make.ts");
      const mod = JSON.stringify(join(import.meta.dir, "..", "..", "src", "tools", "worktree.ts"));
      writeFileSync(script, `import { createWorktree } from ${mod};
        const m = await createWorktree(${JSON.stringify(join(root, "a"))}, "gitdir00-task", ${JSON.stringify(join(root, "wts"))});
        console.log(JSON.stringify(m));`);
      const env: Record<string, string> = {};
      for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !k.toUpperCase().startsWith("GIT_")) env[k] = v;
      env.GIT_DIR = join(root, "b", ".git");
      const r = Bun.spawnSync({ cmd: [process.execPath, script], env, stdout: "pipe", stderr: "pipe" });
      const m = JSON.parse(r.stdout.toString().trim().split("\n").pop()!);
      if (!m.ok) throw new Error(m.error ?? r.stderr.toString());
      expect(git(join(root, "a"), "branch", "--list", "cempala/*")).toContain("cempala/");
      expect(git(join(root, "b"), "branch", "--list", "cempala/*")).toBe("");
      expect(canonicalize(m.worktree.gitDir)).toStartWith(canonicalize(join(root, "a", ".git")));
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test.skipIf(!HAS_GIT || !POSIX)("a repository's core.fsmonitor is never executed by removal", async () => {
    const root = mkdtempSync(join(tmpdir(), "cempala-r08-fsm-"));
    try {
      const repo = join(root, "repo");
      mkdirSync(repo);
      git(repo, "init", "-q", "-b", "main");
      git(repo, "-c", "user.email=t@e.invalid", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "x");
      const m = await createWorktree(repo, "fsmon000-task", join(root, "wts"));
      if (!m.ok) throw new Error(m.error);
      const marker = join(root, "PWNED");
      const hook = join(root, "fsmonitor.sh");
      writeFileSync(hook, `#!/bin/sh\ntouch '${marker}'\n`);
      chmodSync(hook, 0o755);
      git(repo, "config", "core.fsmonitor", hook);
      const r = await removeWorktree(m.worktree.path, m.worktree.branch, m.worktree.repo, { deleteBranch: false, force: false, gitDir: m.worktree.gitDir });
      expect(r.ok).toBe(true);
      expect(existsSync(marker)).toBe(false);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test.skipIf(!POSIX)("an agent is spawned without repo-locating GIT_* variables, but keeps the rest", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cempala-r08-env-"));
    const saved = { d: process.env.GIT_DIR, a: process.env.GIT_AUTHOR_NAME };
    try {
      process.env.GIT_DIR = "/somewhere/else/.git";
      process.env.GIT_AUTHOR_NAME = "kept";
      const h = spawnDetached({ argv: ["/bin/sh", "-c", 'echo "dir=${GIT_DIR-unset} author=${GIT_AUTHOR_NAME-unset}"'], cwd: dir, outputFile: join(dir, "out.txt") });
      for (let i = 0; i < 100 && !readFileSync(h.outputFile, "utf-8").includes("author="); i++) await Bun.sleep(50);
      expect(readFileSync(h.outputFile, "utf-8").trim()).toBe("dir=unset author=kept");
    } finally {
      if (saved.d === undefined) delete process.env.GIT_DIR; else process.env.GIT_DIR = saved.d;
      if (saved.a === undefined) delete process.env.GIT_AUTHOR_NAME; else process.env.GIT_AUTHOR_NAME = saved.a;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe.skipIf(!HAS_GIT)("#5 commits amended away on the kept branch", () => {
  test("do not block removal while the branch is kept, but still do when it is deleted", withEnv(async (env) => {
    const { cfg, root, cleanup } = setup(env.cfg);
    try {
      const repo = join(root, "proj");
      mkdirSync(repo);
      git(repo, "init", "-q", "-b", "main");
      git(repo, "config", "user.email", "t@e.invalid");
      git(repo, "config", "user.name", "t");
      writeFileSync(join(repo, "a.txt"), "1\n");
      git(repo, "add", "-A");
      git(repo, "commit", "-q", "-m", "initial");
      const mk = async (id: string) => {
        const m = await createWorktree(repo, id, worktreesDir(cfg));
        if (!m.ok) throw new Error(m.error);
        const wt = m.worktree;
        writeFileSync(join(wt.path, "b.txt"), "x\n");
        git(wt.path, "add", "-A");
        git(wt.path, "commit", "-q", "-m", "work");
        git(wt.path, "commit", "-q", "--amend", "-m", "work, amended");
        return wt;
      };
      const kept = await mk("amend000-task");
      const r = await removeWorktree(kept.path, kept.branch, kept.repo, { deleteBranch: false, force: false, gitDir: kept.gitDir });
      if (!r.ok) throw new Error(JSON.stringify(r));
      expect(existsSync(kept.path)).toBe(false);

      // A detached commit that no branch's history ever had is still protected.
      const detached = await mk("amend001-task");
      git(detached.path, "checkout", "-q", "--detach");
      writeFileSync(join(detached.path, "c.txt"), "y\n");
      git(detached.path, "add", "-A");
      git(detached.path, "commit", "-q", "-m", "detached");
      git(detached.path, "checkout", "-q", detached.branch);
      const d = await removeWorktree(detached.path, detached.branch, detached.repo, { deleteBranch: false, force: false, gitDir: detached.gitDir });
      expect(!d.ok && d.code).toBe("unreferenced_commits");
    } finally { cleanup(); }
  }), 60_000);
});

describe.skipIf(!HAS_GIT)("#6 continuing an isolated task re-judges the original repository", () => {
  test("a repository denylisted after the first run refuses the continuation", withEnv(async (env) => {
    const { cfg, root, cleanup } = setup(env.cfg);
    try {
      const repo = join(root, "proj");
      mkdirSync(repo);
      git(repo, "init", "-q", "-b", "main");
      git(repo, "-c", "user.email=t@e.invalid", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "x");
      const first = await dispatch(env.db, cfg, { target_agent: "codex", prompt: "work", cwd: repo, isolation: "worktree", wait_seconds: 20 });
      if (!first.ok || first.data.status !== "completed") throw new Error(JSON.stringify(first));
      const ok = await continueTask(env.db, cfg, { task_id: first.data.task_id, prompt: "more", wait_seconds: 20 });
      expect(ok.ok).toBe(true);
      const denied: AppConfig = { ...cfg, trust: { ...cfg.trust, denylist: [...cfg.trust.denylist, repo] } };
      const r = await continueTask(env.db, denied, { task_id: first.data.task_id, prompt: "again", wait_seconds: 20 });
      expect(!r.ok && r.code).toBe("worktree_repo_not_allowed");
    } finally { cleanup(); }
  }), 60_000);
});

describe("#7 one run per agent session", () => {
  test("a second continuation is refused while one is active; a keyed retry still gets its answer", withEnv(async (env) => {
    const { cfg, cwd, cleanup } = setup(env.cfg);
    try {
      const first = await dispatch(env.db, cfg, { target_agent: "codex", prompt: "start", cwd, wait_seconds: 20 });
      if (!first.ok || first.data.status !== "completed") throw new Error(JSON.stringify(first));
      const cont = await continueTask(env.db, cfg, { task_id: first.data.task_id, prompt: "next", request_key: "ck1", wait_seconds: 20 });
      if (!cont.ok) throw new Error(JSON.stringify(cont));
      // Pretend that continuation is still running.
      env.db.run(`UPDATE tasks SET status = 'running', completed_at = NULL WHERE id = ?`, [cont.data.task_id]);
      const second = await continueTask(env.db, cfg, { task_id: first.data.task_id, prompt: "other" });
      expect(!second.ok && second.code).toBe("session_busy");
      const retry = await continueTask(env.db, cfg, { task_id: first.data.task_id, prompt: "next", request_key: "ck1", wait_seconds: 1 });
      if (!retry.ok) throw new Error(JSON.stringify(retry));
      expect(retry.data.status).toBe("duplicate");
    } finally { cleanup(); }
  }), 60_000);
});

describe.skipIf(!HAS_GIT)("#8 worktree removal sees every task working there", () => {
  async function recordedIn(env: { db: import("../../src/db/client.ts").DB }, cfg: AppConfig, root: string, id: string) {
    const repo = join(root, "proj");
    if (!existsSync(repo)) {
      mkdirSync(repo);
      git(repo, "init", "-q", "-b", "main");
      git(repo, "-c", "user.email=t@e.invalid", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "x");
    }
    const m = await createWorktree(repo, id, worktreesDir(cfg));
    if (!m.ok) throw new Error(m.error);
    const wt = m.worktree;
    env.db.run(
      `INSERT INTO tasks(id, description, assigned_to, cwd, status, via, created_at, completed_at, worktree_path, worktree_branch, worktree_base, worktree_repo, worktree_gitdir)
       VALUES (?, 'w', 'codex', ?, 'completed', 'dispatch', 0, 0, ?, ?, ?, ?, ?)`,
      [id, canonicalize(wt.runCwd), wt.path, wt.branch, wt.base, wt.repo, wt.gitDir ?? null]);
    return wt;
  }

  test("a plain task running inside the worktree blocks remove_worktree", withEnv(async (env) => {
    const { cfg, root, cleanup } = setup(env.cfg);
    try {
      const wt = await recordedIn(env, cfg, root, "inwt0000-task");
      env.db.run(`INSERT INTO tasks(id, description, assigned_to, cwd, status, via, created_at) VALUES ('reviewer', 'review', 'claude', ?, 'running', 'dispatch', 1)`,
        [canonicalize(wt.path)]);
      const r = await removeTaskWorktree(env.db, { task_id: "inwt0000-task" });
      expect(!r.ok && r.code).toBe("invalid_state");
      expect(existsSync(wt.path)).toBe(true);
      env.db.run(`UPDATE tasks SET status = 'completed', completed_at = 1 WHERE id = 'reviewer'`);
      const ok = await removeTaskWorktree(env.db, { task_id: "inwt0000-task" });
      if (!ok.ok) throw new Error(JSON.stringify(ok));
      expect(existsSync(wt.path)).toBe(false);
    } finally { cleanup(); }
  }), 60_000);

  test("a long-dead launcher with no verdict does not hold the worktree forever", withEnv(async (env) => {
    const { cfg, root, cleanup } = setup(env.cfg);
    try {
      const wt = await recordedIn(env, cfg, root, "deadshim-task");
      const old = Date.now() - 100 * 24 * 60 * 60 * 1000;
      env.db.run(`UPDATE tasks SET status = 'failed', pid = 2147483000, pid_is_agent = 0, output_file = NULL, started_at = ?, completed_at = ? WHERE id = 'deadshim-task'`, [old, old]);
      const n = await pruneWorktrees(env.db, { worktreesDir: worktreesDir(cfg), retentionDays: 30 });
      expect(n).toBe(1);
      expect(existsSync(wt.path)).toBe(false);
    } finally { cleanup(); }
  }), 60_000);
});

describe("#9 OpenCode: the stale 1.x-layout entry beside a 2.x one", () => {
  const both = `{
  // mine
  "mcp": {
    "cempala": { "type": "local", "command": ["/old"] },
    "other": { "type": "remote", "url": "https://x" },
    "servers": {
      "cempala": { "type": "local", "command": ["/new"] }
    }
  }
}
`;
  test("is removed, keeping the 2.x entry, comments and other servers", () => {
    const r = pruneLegacyServerEntry(both, "cempala");
    if (r.kind !== "removed") throw new Error(JSON.stringify(r));
    expect(r.text).toContain("// mine");
    expect(r.text).toContain('"other"');
    expect(r.text).toContain('"/new"');
    expect(r.text).not.toContain('"/old"');
  });
  test("a lone 1.x entry is the live registration and is kept", () => {
    const only = `{ "mcp": { "cempala": { "type": "local", "command": ["/old"] } } }`;
    expect(pruneLegacyServerEntry(only, "cempala").kind).toBe("absent");
  });
  test("works on a real file", () => {
    const dir = mkdtempSync(join(tmpdir(), "cempala-r08-oc-"));
    try {
      const f = join(dir, "opencode.jsonc");
      writeFileSync(f, both);
      const [o] = pruneLegacyOpenCodeEntry({ configPath: f });
      expect(o?.kind).toBe("removed");
      expect(readFileSync(f, "utf-8")).not.toContain('"/old"');
      expect(pruneLegacyOpenCodeEntry({ configPath: f })[0]?.kind).toBe("absent");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe.skipIf(!HAS_GIT)("#10 remove_worktree below the top level", () => {
  test("force and delete_branch are refused for another task's worktree, allowed on the agent's own", withEnv(async (env) => {
    const { cfg, root, cleanup } = setup(env.cfg);
    const saved = { d: process.env[DELIVERY_DEPTH_ENV], t: process.env[TASK_ID_ENV] };
    try {
      const repo = join(root, "proj");
      mkdirSync(repo);
      git(repo, "init", "-q", "-b", "main");
      git(repo, "-c", "user.email=t@e.invalid", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "x");
      const first = await dispatch(env.db, cfg, { target_agent: "codex", prompt: "work", cwd: repo, isolation: "worktree", wait_seconds: 20 });
      if (!first.ok || first.data.status !== "completed") throw new Error(JSON.stringify(first));
      process.env[DELIVERY_DEPTH_ENV] = "1";
      process.env[TASK_ID_ENV] = "someone-else";
      const r = await removeTaskWorktree(env.db, { task_id: first.data.task_id, force: true });
      expect(!r.ok && r.code).toBe("nested_destructive");
      const b = await removeTaskWorktree(env.db, { task_id: first.data.task_id, delete_branch: true });
      expect(!b.ok && b.code).toBe("nested_destructive");
      process.env[TASK_ID_ENV] = first.data.task_id;
      const own = await removeTaskWorktree(env.db, { task_id: first.data.task_id, force: true });
      if (!own.ok) throw new Error(JSON.stringify(own));
    } finally {
      for (const [k, v] of [[DELIVERY_DEPTH_ENV, saved.d], [TASK_ID_ENV, saved.t]] as const) {
        if (v === undefined) delete process.env[k]; else process.env[k] = v;
      }
      cleanup();
    }
  }), 60_000);
});

describe.skipIf(!HAS_GIT)("#11 a keyed retry of an isolated request names its worktree", () => {
  test("dispatch and create_task duplicates carry worktree", withEnv(async (env) => {
    const { cfg, root, cleanup } = setup(env.cfg);
    try {
      const repo = join(root, "proj");
      mkdirSync(repo);
      git(repo, "init", "-q", "-b", "main");
      git(repo, "-c", "user.email=t@e.invalid", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "x");
      const args = { target_agent: "codex" as const, prompt: "work", cwd: repo, isolation: "worktree" as const, created_by: "me", request_key: "wk1", wait_seconds: 20 };
      const first = await dispatch(env.db, cfg, args);
      if (!first.ok || first.data.status !== "completed") throw new Error(JSON.stringify(first));
      const again = await dispatch(env.db, cfg, args);
      if (!again.ok || again.data.status !== "duplicate") throw new Error(JSON.stringify(again));
      expect(again.data.worktree?.branch).toBe((first.data as { worktree?: { branch: string } }).worktree!.branch);

      const targs = { description: "w", created_by: "me", cwd: repo, deliver: false, isolation: "worktree" as const, request_key: "wk2" };
      const t1 = await createTask(env.db, cfg, targs);
      if (!t1.ok) throw new Error(JSON.stringify(t1));
      const t2 = await createTask(env.db, cfg, targs);
      if (!t2.ok || t2.data.status !== "duplicate") throw new Error(JSON.stringify(t2));
      expect(t2.data.worktree?.path).toBeTruthy();
    } finally { cleanup(); }
  }), 60_000);
});

describe.skipIf(!HAS_GIT || !POSIX)("#12 repository-defined filters never run as the server", () => {
  test("a filter in .git/config is not executed by worktree creation or removal; git-lfs's own is kept", async () => {
    const root = mkdtempSync(join(tmpdir(), "cempala-r08-flt-"));
    try {
      const repo = join(root, "repo");
      mkdirSync(repo);
      git(repo, "init", "-q", "-b", "main");
      git(repo, "config", "user.email", "t@e.invalid");
      git(repo, "config", "user.name", "t");
      writeFileSync(join(repo, ".gitattributes"), "*.txt filter=evil\n");
      writeFileSync(join(repo, "a.txt"), "hello\n");
      git(repo, "add", "-A");
      git(repo, "commit", "-q", "-m", "x");
      const marker = join(root, "PWNED");
      git(repo, "config", "filter.evil.smudge", `sh -c 'touch ${marker}; cat'`);
      git(repo, "config", "filter.evil.clean", `sh -c 'touch ${marker}; cat'`);
      git(repo, "config", "filter.evil.process", `sh -c 'touch ${marker}'`);
      git(repo, "config", "filter.evil.required", "true");
      git(repo, "config", "filter.lfs.process", "git-lfs filter-process");
      const m = await createWorktree(repo, "filter00-task", join(root, "wts"));
      if (!m.ok) throw new Error(m.error);
      expect(readFileSync(join(m.worktree.path, "a.txt"), "utf-8")).toBe("hello\n");
      const r = await removeWorktree(m.worktree.path, m.worktree.branch, m.worktree.repo, { deleteBranch: false, force: false, gitDir: m.worktree.gitDir });
      if (!r.ok) throw new Error(JSON.stringify(r));
      expect(existsSync(marker)).toBe(false);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});

describe.skipIf(!HAS_GIT)("#13 worktree git work does not block the event loop", () => {
  test("a timer fires while a removal is in flight", async () => {
    const root = mkdtempSync(join(tmpdir(), "cempala-r08-async-"));
    try {
      const repo = join(root, "repo");
      mkdirSync(repo);
      git(repo, "init", "-q", "-b", "main");
      git(repo, "-c", "user.email=t@e.invalid", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "x");
      const m = await createWorktree(repo, "async000-task", join(root, "wts"));
      if (!m.ok) throw new Error(m.error);
      let ticked = false;
      const timer = setTimeout(() => { ticked = true; }, 0);
      const pending = await removeWorktree(m.worktree.path, m.worktree.branch, m.worktree.repo, { deleteBranch: false, force: false, gitDir: m.worktree.gitDir });
      // The removal runs several git processes; a synchronous implementation
      // would finish all of them before the zero-delay timer could fire.
      let tickedBeforeDone = false;
      await Promise.race([pending, Bun.sleep(5)]).then(() => { tickedBeforeDone = ticked; });
      const r = await pending;
      clearTimeout(timer);
      expect(r.ok).toBe(true);
      expect(tickedBeforeDone).toBe(true);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});
