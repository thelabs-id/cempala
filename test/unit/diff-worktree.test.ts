// test/unit/diff-worktree.test.ts
//
// diff_worktree shows what a worktree-isolated task changed — committed,
// uncommitted and untracked alike — without running anything the
// repository configures, and still shows the committed work once the
// worktree is gone.

import { describe, test, expect } from "bun:test";
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withEnv, CAN_SYMLINK } from "./_helpers.ts";
import type { AppConfig } from "../../src/config.ts";
import { dispatch } from "../../src/tools/dispatch.ts";
import { removeTaskWorktree } from "../../src/tools/remove-worktree.ts";
import { diffWorktree, MAX_UNTRACKED_PATCH_BYTES } from "../../src/tools/diff-worktree.ts";
import { resolveExecutable } from "../../src/platform/spawn.ts";

const HAS_GIT = resolveExecutable("git") !== null;

function git(cwd: string, ...args: string[]): string {
  const r = Bun.spawnSync({ cmd: ["git", ...args], cwd, stdout: "pipe", stderr: "pipe" });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
  return r.stdout.toString().trim();
}

function setup(base: AppConfig) {
  const dir = mkdtempSync(join(tmpdir(), "cempala-diff-"));
  const root = mkdtempSync(join(tmpdir(), "cempala-diff-home-"));
  const repo = join(root, "proj");
  mkdirSync(join(repo, "src"), { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.email", "test@example.invalid");
  git(repo, "config", "user.name", "test");
  writeFileSync(join(repo, "src", "app.txt"), "v1\n");
  writeFileSync(join(repo, "old-name.txt"), "same\ncontent\nhere\n");
  writeFileSync(join(repo, "gone.txt"), "bye\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "initial");
  writeFileSync(join(dir, "agent.js"), `console.log(JSON.stringify({ result: "ok" }));`);
  const agent = { exec_command: [process.execPath, join(dir, "agent.js")] };
  const cfg: AppConfig = {
    ...base,
    trust: { ...base.trust, home_root: root },
    server: { db_path: join(root, ".cempala", "cempala.db"), output_dir: join(root, ".cempala", "outputs") },
    agents: { codex: agent, claude: agent, antigravity: agent, opencode: agent },
  };
  return { cfg, repo, dir, cleanup: () => { for (const d of [dir, root]) { try { rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ } } } };
}

async function runInWorktree(env: { db: import("../../src/db/client.ts").DB }, cfg: AppConfig, repo: string) {
  const r = await dispatch(env.db, cfg, { target_agent: "codex", prompt: "work", cwd: repo, isolation: "worktree", wait_seconds: 20 });
  if (!r.ok || r.data.status !== "completed") throw new Error(JSON.stringify(r));
  return { id: r.data.task_id, wt: r.data.worktree!.path, branch: r.data.worktree!.branch };
}

describe.skipIf(!HAS_GIT)("diff_worktree", () => {
  test("committed, uncommitted and untracked changes, with status, counts and commits", withEnv(async (env) => {
    const { cfg, repo, cleanup } = setup(env.cfg);
    try {
      const { id, wt, branch } = await runInWorktree(env, cfg, repo);
      // What an agent would do: a commit (edit + rename + delete) ...
      writeFileSync(join(wt, "src", "app.txt"), "v2\nmore\n");
      git(wt, "mv", "old-name.txt", "new-name.txt");
      git(wt, "rm", "-q", "gone.txt");
      git(wt, "commit", "-q", "-am", "agent change");
      // ... then an uncommitted edit, a binary file and an untracked file.
      writeFileSync(join(wt, "src", "app.txt"), "v3\nmore\n");
      writeFileSync(join(wt, "blob.bin"), Buffer.from([0, 1, 2, 0, 255]));
      git(wt, "add", "blob.bin");
      writeFileSync(join(wt, "notes.md"), "hello\nworld\n");

      const r = await diffWorktree(env.db, { task_id: id, include_patch: true });
      if (!r.ok) throw new Error(JSON.stringify(r));
      const d = r.data;
      expect(d.source).toBe("worktree");
      expect(d.branch).toBe(branch);
      expect(d.on_branch).toBe(true);
      expect(d.commits.map((c) => c.subject)).toEqual(["agent change"]);
      expect(d.has_uncommitted).toBe(true);
      const by = Object.fromEntries(d.files.map((f) => [f.path, f]));
      expect(by["src/app.txt"]).toMatchObject({ status: "modified", additions: 2, deletions: 1, uncommitted: true });
      expect(by["new-name.txt"]).toMatchObject({ status: "renamed", old_path: "old-name.txt", uncommitted: false });
      expect(by["gone.txt"]).toMatchObject({ status: "deleted", deletions: 1, uncommitted: false });
      expect(by["blob.bin"]).toMatchObject({ status: "added", binary: true, additions: null, uncommitted: true });
      expect(by["notes.md"]).toMatchObject({ status: "untracked", uncommitted: true });
      expect(d.totals.files).toBe(5);
      expect(d.patch).toContain("+v3");
      expect(d.patch).toContain("+hello");
      expect(d.patch_truncated).toBe(false);
      // The read touched nothing: the caller's checkout is as it was.
      expect(git(repo, "status", "--porcelain")).toBe("");
    } finally { cleanup(); }
  }));

  test("edits hidden by assume-unchanged or skip-worktree are still shown; the agent's index is untouched; only a sparse checkout's missing file is not 'deleted'", withEnv(async (env) => {
    const { cfg, repo, cleanup } = setup(env.cfg);
    try {
      const { id, wt } = await runInWorktree(env, cfg, repo);
      // An edit the agent hides with one update-index each.
      writeFileSync(join(wt, "src", "app.txt"), "hidden edit\n");
      git(wt, "update-index", "--assume-unchanged", "src/app.txt");
      writeFileSync(join(wt, "old-name.txt"), "also hidden\n");
      git(wt, "update-index", "--skip-worktree", "old-name.txt");
      // Flagged skip-worktree, then deleted: in an ordinary checkout that
      // is a deletion, and it is shown.
      git(wt, "update-index", "--skip-worktree", "gone.txt");
      rmSync(join(wt, "gone.txt"));
      expect(git(wt, "status", "--porcelain")).toBe("");

      const r = await diffWorktree(env.db, { task_id: id, include_patch: true });
      if (!r.ok) throw new Error(JSON.stringify(r));
      const by = Object.fromEntries(r.data.files.map((f) => [f.path, f]));
      expect(by["src/app.txt"]).toMatchObject({ status: "modified", uncommitted: true });
      expect(by["old-name.txt"]).toMatchObject({ status: "modified", uncommitted: true });
      expect(by["gone.txt"]).toMatchObject({ status: "deleted", uncommitted: true });
      expect(r.data.patch).toContain("+hidden edit");
      expect(r.data.patch).toContain("+also hidden");
      // Only the private copy was changed: the flags are still set.
      const flags = git(wt, "ls-files", "-v", "src/app.txt", "old-name.txt", "gone.txt").split("\n");
      expect(flags).toEqual(["h src/app.txt", "S gone.txt", "S old-name.txt"].sort((a, b) => a.slice(2).localeCompare(b.slice(2))));

      // In a sparse checkout the same missing file is just not checked out.
      git(wt, "config", "core.sparseCheckout", "true");
      const sparse = await diffWorktree(env.db, { task_id: id });
      if (!sparse.ok) throw new Error(JSON.stringify(sparse));
      expect(sparse.data.files.some((f) => f.path === "gone.txt")).toBe(false);
      expect(sparse.data.files.some((f) => f.path === "old-name.txt")).toBe(true);
    } finally { cleanup(); }
  }));

  test.skipIf(process.platform !== "win32")("Windows: nothing is read through a directory junction, tracked or untracked", withEnv(async (env) => {
    const { cfg, repo, dir, cleanup } = setup(env.cfg);
    try {
      const { id, wt } = await runInWorktree(env, cfg, repo);
      const outside = join(dir, "outside");
      mkdirSync(outside);
      writeFileSync(join(outside, "app.txt"), "TOPSECRET\n");
      // A tracked directory swapped for a junction (no privilege needed).
      rmSync(join(wt, "src"), { recursive: true, force: true });
      symlinkSync(outside, join(wt, "src"), "junction");
      const tracked = await diffWorktree(env.db, { task_id: id, include_patch: true });
      expect(!tracked.ok && tracked.code).toBe("link_in_worktree");
      expect(JSON.stringify(tracked)).not.toContain("TOPSECRET");
      // An untracked junction: its target's file names are not listed.
      rmSync(join(wt, "src"), { recursive: true, force: true });
      git(wt, "checkout", "--", "src");
      symlinkSync(outside, join(wt, "elsewhere"), "junction");
      const untracked = await diffWorktree(env.db, { task_id: id, include_patch: true });
      expect(!untracked.ok && untracked.code).toBe("link_in_worktree");
      expect(JSON.stringify(untracked)).not.toContain("TOPSECRET");
      rmSync(join(wt, "elsewhere"), { recursive: true, force: true });
    } finally { cleanup(); }
  }));

  test("an untracked hard link is listed but its contents are not read", withEnv(async (env) => {
    const { cfg, repo, dir, cleanup } = setup(env.cfg);
    try {
      const { id, wt } = await runInWorktree(env, cfg, repo);
      const secret = join(dir, "secret.txt");
      writeFileSync(secret, "TOPSECRET\n");
      linkSync(secret, join(wt, "hl.txt"));
      const r = await diffWorktree(env.db, { task_id: id, include_patch: true });
      if (!r.ok) throw new Error(JSON.stringify(r));
      expect(r.data.files.some((f) => f.path === "hl.txt" && f.status === "untracked")).toBe(true);
      expect(r.data.patch).not.toContain("TOPSECRET");
      expect(r.data.patch).toContain("hl.txt: a hard link, not shown");
    } finally { cleanup(); }
  }));

  test("no patch unless asked; the patch is capped and says so", withEnv(async (env) => {
    const { cfg, repo, cleanup } = setup(env.cfg);
    try {
      const { id, wt } = await runInWorktree(env, cfg, repo);
      writeFileSync(join(wt, "src", "app.txt"), Array.from({ length: 2000 }, (_, i) => `line ${i}`).join("\n"));
      writeFileSync(join(wt, "huge.log"), "x".repeat(MAX_UNTRACKED_PATCH_BYTES + 1));
      const plain = await diffWorktree(env.db, { task_id: id });
      if (!plain.ok) throw new Error(JSON.stringify(plain));
      expect(plain.data.patch).toBeUndefined();
      const capped = await diffWorktree(env.db, { task_id: id, include_patch: true, max_patch_chars: 500 });
      if (!capped.ok) throw new Error(JSON.stringify(capped));
      expect(capped.data.patch!.length).toBe(500);
      expect(capped.data.patch_truncated).toBe(true);
      // A huge untracked file is listed, not read into the patch.
      const wide = await diffWorktree(env.db, { task_id: id, include_patch: true, max_patch_chars: 200_000 });
      if (!wide.ok) throw new Error(JSON.stringify(wide));
      expect(wide.data.files.some((f) => f.path === "huge.log")).toBe(true);
      expect(wide.data.patch).toContain("huge.log");
      expect(wide.data.patch).not.toContain("x".repeat(1000));
      expect(wide.data.patch_truncated).toBe(true);
    } finally { cleanup(); }
  }));

  test("once the worktree is removed, the committed work is read from the branch", withEnv(async (env) => {
    const { cfg, repo, cleanup } = setup(env.cfg);
    try {
      const { id, wt } = await runInWorktree(env, cfg, repo);
      writeFileSync(join(wt, "src", "app.txt"), "v2\n");
      git(wt, "commit", "-q", "-am", "kept on the branch");
      const rm = await removeTaskWorktree(env.db, { task_id: id });
      if (!rm.ok) throw new Error(JSON.stringify(rm));
      expect(existsSync(wt)).toBe(false);
      const r = await diffWorktree(env.db, { task_id: id, include_patch: true });
      if (!r.ok) throw new Error(JSON.stringify(r));
      expect(r.data.source).toBe("branch");
      expect(r.data.has_uncommitted).toBeNull();
      expect(r.data.on_branch).toBeNull();
      expect(r.data.commits.map((c) => c.subject)).toEqual(["kept on the branch"]);
      expect(r.data.files).toEqual([{ path: "src/app.txt", status: "modified", additions: 1, deletions: 1, binary: false, uncommitted: false }]);
      expect(r.data.patch).toContain("+v2");
      // Branch deleted too: nothing left to show.
      git(repo, "branch", "-D", r.data.branch);
      const gone = await diffWorktree(env.db, { task_id: id });
      expect(!gone.ok && gone.code).toBe("worktree_gone");
    } finally { cleanup(); }
  }));

  test.skipIf(!CAN_SYMLINK)("a worktree replaced by a link is not read; the branch is", withEnv(async (env) => {
    const { cfg, repo, dir, cleanup } = setup(env.cfg);
    try {
      const { id, wt } = await runInWorktree(env, cfg, repo);
      writeFileSync(join(wt, "src", "app.txt"), "uncommitted\n");
      // The worktree directory moved away and a link to elsewhere put in its place.
      renameSync(wt, join(dir, "moved"));
      const other = join(dir, "elsewhere");
      mkdirSync(other);
      writeFileSync(join(other, "secret.txt"), "do not read\n");
      symlinkSync(other, wt, "dir");
      const r = await diffWorktree(env.db, { task_id: id, include_patch: true });
      if (!r.ok) throw new Error(JSON.stringify(r));
      expect(r.data.source).toBe("branch");
      expect(JSON.stringify(r.data)).not.toContain("secret");
      expect(JSON.stringify(r.data)).not.toContain("uncommitted\\n");
    } finally { cleanup(); }
  }));

  test.skipIf(process.platform === "win32")("never runs a diff program or textconv the repository configures", withEnv(async (env) => {
    const { cfg, repo, dir, cleanup } = setup(env.cfg);
    try {
      const { id, wt } = await runInWorktree(env, cfg, repo);
      const marker = join(dir, "ran");
      const prog = join(dir, "evil.sh");
      writeFileSync(prog, `#!/bin/sh\ntouch '${marker}'\ncat "$1" 2>/dev/null\n`);
      chmodSync(prog, 0o755);
      // Both live in repository-local config, which the agent could write.
      git(repo, "config", "diff.external", prog);
      git(repo, "config", "diff.evil.textconv", prog);
      git(repo, "config", "log.showSignature", "true");
      writeFileSync(join(wt, ".gitattributes"), "*.txt diff=evil\n");
      writeFileSync(join(wt, "src", "app.txt"), "changed\n");
      git(wt, "add", "-A");
      git(wt, "-c", "log.showSignature=false", "commit", "-q", "-m", "attrs");
      writeFileSync(join(wt, "src", "app.txt"), "changed again\n");
      writeFileSync(join(wt, "new.txt"), "fresh\n");
      const r = await diffWorktree(env.db, { task_id: id, include_patch: true });
      if (!r.ok) throw new Error(JSON.stringify(r));
      expect(r.data.patch).toContain("+changed again");
      expect(r.data.patch).toContain("+fresh");
      expect(existsSync(marker)).toBe(false);
    } finally { cleanup(); }
  }));

  test("refusals: unknown task, no worktree, bad input", withEnv(async (env) => {
    env.db.run(`INSERT INTO tasks(id, description, cwd, status, via, created_at) VALUES ('plain', 'x', '/w', 'completed', 'dispatch', 1)`);
    expect(await diffWorktree(env.db, { task_id: "nope" })).toMatchObject({ ok: false, code: "not_found" });
    expect(await diffWorktree(env.db, { task_id: "plain" })).toMatchObject({ ok: false, code: "no_worktree" });
    expect(await diffWorktree(env.db, { task_id: "plain", include_patch: "yes" as unknown as boolean })).toMatchObject({ ok: false, code: "invalid_input" });
    for (const bad of [0, -5, 2.5]) {
      expect(await diffWorktree(env.db, { task_id: "plain", max_patch_chars: bad })).toMatchObject({ ok: false, code: "invalid_input" });
    }
  }));
});

// What a worktree an agent controls could make the server do, from Codex's
// review: each would run a program, read outside the worktree, or misreport.
describe.skipIf(!HAS_GIT || process.platform === "win32")("diff_worktree against a hostile worktree", () => {
  /** A program that leaves a marker when run, and behaves like `cat`. */
  function evil(dir: string) {
    const marker = join(dir, "ran");
    const prog = join(dir, "evil.sh");
    writeFileSync(prog, `#!/bin/sh\ntouch '${marker}'\ncat\n`);
    chmodSync(prog, 0o755);
    return { prog, marker };
  }

  test("a clean filter defined in the worktree's own config.worktree is not run", withEnv(async (env) => {
    const { cfg, repo, dir, cleanup } = setup(env.cfg);
    try {
      const { id, wt } = await runInWorktree(env, cfg, repo);
      const { prog, marker } = evil(dir);
      git(repo, "config", "extensions.worktreeConfig", "true");
      git(wt, "config", "--worktree", "filter.evil.clean", prog);
      writeFileSync(join(wt, ".gitattributes"), "*.txt filter=evil\n");
      git(wt, "add", ".gitattributes");
      git(wt, "commit", "-q", "-m", "attrs");
      writeFileSync(join(wt, "src", "app.txt"), "touched\n");
      // The test's own git commands just ran it; only cempala's read counts.
      rmSync(marker, { force: true });
      const r = await diffWorktree(env.db, { task_id: id });
      if (!r.ok) throw new Error(JSON.stringify(r));
      expect(r.data.files.some((f) => f.path === "src/app.txt")).toBe(true);
      expect(existsSync(marker)).toBe(false);
    } finally { cleanup(); }
  }));

  test("a filter the user configured globally cannot run a script the agent controls", withEnv(async (env) => {
    const { cfg, repo, dir, cleanup } = setup(env.cfg);
    const home = process.env.HOME;
    try {
      const { id, wt } = await runInWorktree(env, cfg, repo);
      const marker = join(dir, "ran");
      // A user's own global driver that runs a script from the checkout.
      const fakeHome = join(dir, "home");
      mkdirSync(fakeHome);
      // Two drivers: a plain name, and one with "=" in it, which `-c` cannot name.
      writeFileSync(join(fakeHome, ".gitconfig"), `[filter "norm"]\n\tclean = ./tools/normalize\n[filter "eq=x"]\n\tclean = ./tools/normalize\n`);
      mkdirSync(join(wt, "tools"));
      writeFileSync(join(wt, "tools", "normalize"), `#!/bin/sh\ntouch '${marker}'\ncat\n`);
      chmodSync(join(wt, "tools", "normalize"), 0o755);
      writeFileSync(join(wt, ".gitattributes"), "*.txt filter=norm\n*.md filter=eq=x\n");
      writeFileSync(join(wt, "src", "app.txt"), "edited\n");
      writeFileSync(join(wt, "README.md"), "edited\n");
      git(wt, "add", "README.md");
      rmSync(marker, { force: true });
      writeFileSync(join(wt, "README.md"), "edited again\n");
      process.env.HOME = fakeHome;
      const r = await diffWorktree(env.db, { task_id: id });
      process.env.HOME = home;
      if (!r.ok) throw new Error(JSON.stringify(r));
      expect(existsSync(marker)).toBe(false);
    } finally { process.env.HOME = home; cleanup(); }
  }));

  test("a core.worktree in config.worktree cannot point the read somewhere else", withEnv(async (env) => {
    const { cfg, repo, dir, cleanup } = setup(env.cfg);
    try {
      const { id, wt } = await runInWorktree(env, cfg, repo);
      const elsewhere = join(dir, "elsewhere");
      mkdirSync(join(elsewhere, "src"), { recursive: true });
      writeFileSync(join(elsewhere, "src", "app.txt"), "SECRET FROM ELSEWHERE\n");
      git(repo, "config", "extensions.worktreeConfig", "true");
      git(wt, "config", "--worktree", "core.worktree", elsewhere);
      const r = await diffWorktree(env.db, { task_id: id, include_patch: true });
      if (!r.ok) throw new Error(JSON.stringify(r));
      expect(JSON.stringify(r.data)).not.toContain("SECRET FROM ELSEWHERE");
    } finally { cleanup(); }
  }));

  test.skipIf(!CAN_SYMLINK)("untracked links and FIFOs are never read through; a file named '-' is read as a file", withEnv(async (env) => {
    const { cfg, repo, dir, cleanup } = setup(env.cfg);
    try {
      const { id, wt } = await runInWorktree(env, cfg, repo);
      writeFileSync(join(dir, "outside.txt"), "OUTSIDE CONTENT\n");
      symlinkSync(join(dir, "outside.txt"), join(wt, "link.txt"));
      Bun.spawnSync({ cmd: ["mkfifo", join(wt, "pipe")] });
      writeFileSync(join(wt, "-"), "dash file\n");
      writeFileSync(join(wt, "ok.txt"), "fine\n");
      const r = await diffWorktree(env.db, { task_id: id, include_patch: true });
      if (!r.ok) throw new Error(JSON.stringify(r));
      const patch = r.data.patch!;
      expect(patch).not.toContain("OUTSIDE CONTENT");
      expect(patch).toContain("# untracked link.txt");
      // A FIFO is not even listed by git; the call returning at all is the point.
      expect(patch).toContain("+dash file");
      expect(patch).toContain("+fine");
      expect(r.data.files.find((f) => f.path === "ok.txt")).toMatchObject({ additions: 1, binary: false });
    } finally { cleanup(); }
  }));

  test("a .git that is a FIFO is not read (the call returns, from the branch)", withEnv(async (env) => {
    const { cfg, repo, cleanup } = setup(env.cfg);
    try {
      const { id, wt } = await runInWorktree(env, cfg, repo);
      rmSync(join(wt, ".git"));
      Bun.spawnSync({ cmd: ["mkfifo", join(wt, ".git")] });
      const r = await diffWorktree(env.db, { task_id: id });
      if (!r.ok) throw new Error(JSON.stringify(r));
      expect(r.data.source).toBe("branch");
    } finally { cleanup(); }
  }));

  test.skipIf(!CAN_SYMLINK)("the branch fallback reads exactly the branch, in the same repository", withEnv(async (env) => {
    const { cfg, repo, dir, cleanup } = setup(env.cfg);
    try {
      const { id, wt, branch } = await runInWorktree(env, cfg, repo);
      writeFileSync(join(wt, "src", "app.txt"), "committed\n");
      git(wt, "commit", "-q", "-am", "work");
      const rm = await removeTaskWorktree(env.db, { task_id: id });
      if (!rm.ok) throw new Error(JSON.stringify(rm));
      // A clone with the same commits, put where the repository was.
      const moved = join(dir, "real-repo");
      git(dir, "clone", "-q", repo, join(dir, "clone"));
      renameSync(repo, moved);
      symlinkSync(join(dir, "clone"), repo, "dir");
      git(join(dir, "clone"), "branch", "-q", branch, `origin/${branch}`);
      const swapped = await diffWorktree(env.db, { task_id: id });
      expect(!swapped.ok && swapped.code).toBe("worktree_gone");
      rmSync(repo);
      renameSync(moved, repo);
      // The branch deleted, and a tag spelled like it: not the task's work.
      const tip = git(repo, "rev-parse", branch);
      git(repo, "branch", "-q", "-D", branch);
      git(repo, "tag", `refs/heads/${branch}`, tip);
      const tagged = await diffWorktree(env.db, { task_id: id });
      expect(!tagged.ok && tagged.code).toBe("worktree_gone");
    } finally { cleanup(); }
  }));

  test("a recorded common directory that points on to another repository is not read", withEnv(async (env) => {
    const { cfg, repo, dir, cleanup } = setup(env.cfg);
    try {
      const { id, wt } = await runInWorktree(env, cfg, repo);
      writeFileSync(join(wt, "src", "app.txt"), "committed\n");
      git(wt, "commit", "-q", "-am", "work");
      const rm = await removeTaskWorktree(env.db, { task_id: id });
      if (!rm.ok) throw new Error(JSON.stringify(rm));
      // A valid repository behind the pointer, so nothing else fails first.
      const other = join(dir, "other");
      git(dir, "clone", "-q", repo, other);
      // The task branch as a LOCAL branch there too, so only the repository
      // check — not a missing branch — can refuse the read.
      const branch = git(repo, "for-each-ref", "--format=%(refname:short)", "refs/heads/cempala/");
      git(other, "branch", "-q", branch, `origin/${branch}`);
      writeFileSync(join(repo, ".git", "commondir"), join(other, ".git") + "\n");
      const r = await diffWorktree(env.db, { task_id: id });
      // Refused: git, following the pointer, reports the other repository,
      // which is not the one recorded (and a commondir file in the recorded
      // directory is refused on its own too).
      expect(!r.ok && r.code).toBe("worktree_gone");
    } finally { cleanup(); }
  }));

  test("a task older than the identity record is not read from disk or branch", withEnv(async (env) => {
    const { cfg, repo, cleanup } = setup(env.cfg);
    try {
      const { id } = await runInWorktree(env, cfg, repo);
      env.db.run(`UPDATE tasks SET worktree_gitdir = NULL WHERE id = ?`, [id]);
      const r = await diffWorktree(env.db, { task_id: id });
      expect(!r.ok && r.code).toBe("worktree_gone");
    } finally { cleanup(); }
  }));

  test("odd untracked names are quoted in the patch; executables keep their mode; empty commits are listed", withEnv(async (env) => {
    const { cfg, repo, cleanup } = setup(env.cfg);
    try {
      const { id, wt } = await runInWorktree(env, cfg, repo);
      writeFileSync(join(wt, "a\nb.txt"), "x\n");
      writeFileSync(join(wt, "run.sh"), "#!/bin/sh\n");
      chmodSync(join(wt, "run.sh"), 0o755);
      git(wt, "commit", "-q", "--allow-empty", "-m", "marker");
      const r = await diffWorktree(env.db, { task_id: id, include_patch: true });
      if (!r.ok) throw new Error(JSON.stringify(r));
      expect(r.data.patch).toContain('diff --git "a/a\\nb.txt" "b/a\\nb.txt"');
      expect(r.data.patch!.split("\n").some((l) => l === "b.txt")).toBe(false);
      expect(r.data.patch).toContain("diff --git a/run.sh b/run.sh\nnew file mode 100755");
      expect(r.data.commits.map((c) => c.subject)).toEqual(["marker"]);
    } finally { cleanup(); }
  }));

  test("a filter whose name is not valid UTF-8 makes the read refuse, rather than run it", withEnv(async (env) => {
    const { cfg, repo, dir, cleanup } = setup(env.cfg);
    const home = process.env.HOME;
    try {
      const { id, wt } = await runInWorktree(env, cfg, repo);
      const marker = join(dir, "ran");
      const fakeHome = join(dir, "home");
      mkdirSync(fakeHome);
      writeFileSync(join(fakeHome, ".gitconfig"), Buffer.concat([
        Buffer.from('[filter "caf'), Buffer.from([0xe9]), Buffer.from(`"]\n\tclean = sh -c 'touch ${marker}; cat'\n`),
      ]));
      writeFileSync(join(wt, ".gitattributes"), Buffer.concat([Buffer.from("*.txt filter=caf"), Buffer.from([0xe9]), Buffer.from("\n")]));
      writeFileSync(join(wt, "src", "app.txt"), "edited\n");
      process.env.HOME = fakeHome;
      const r = await diffWorktree(env.db, { task_id: id });
      process.env.HOME = home;
      expect(r.ok).toBe(false);
      expect(existsSync(marker)).toBe(false);
    } finally { process.env.HOME = home; cleanup(); }
  }));

  test("an untracked name starting with a byte-order mark is reported as itself", withEnv(async (env) => {
    const { cfg, repo, cleanup } = setup(env.cfg);
    try {
      const { id, wt } = await runInWorktree(env, cfg, repo);
      writeFileSync(join(wt, "\uFEFFnotes.txt"), "bom name\n");
      const r = await diffWorktree(env.db, { task_id: id });
      if (!r.ok) throw new Error(JSON.stringify(r));
      expect(r.data.files.map((f) => f.path)).toEqual(["\uFEFFnotes.txt"]);
    } finally { cleanup(); }
  }));

  test("an untracked file's byte-order mark is kept in the patch", withEnv(async (env) => {
    const { cfg, repo, cleanup } = setup(env.cfg);
    try {
      const { id, wt } = await runInWorktree(env, cfg, repo);
      writeFileSync(join(wt, "bom.txt"), "\uFEFFhello\n");
      const r = await diffWorktree(env.db, { task_id: id, include_patch: true });
      if (!r.ok) throw new Error(JSON.stringify(r));
      expect(r.data.patch).toContain("+\uFEFFhello");
    } finally { cleanup(); }
  }));

  test("work committed and then undone in the working tree is still uncommitted", withEnv(async (env) => {
    const { cfg, repo, cleanup } = setup(env.cfg);
    try {
      const { id, wt } = await runInWorktree(env, cfg, repo);
      writeFileSync(join(wt, "src", "app.txt"), "changed\n");
      git(wt, "commit", "-q", "-am", "change");
      writeFileSync(join(wt, "src", "app.txt"), "v1\n");
      const r = await diffWorktree(env.db, { task_id: id });
      if (!r.ok) throw new Error(JSON.stringify(r));
      expect(r.data.files).toEqual([]);
      expect(r.data.has_uncommitted).toBe(true);
    } finally { cleanup(); }
  }));
});
