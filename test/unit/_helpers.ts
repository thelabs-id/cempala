// test/unit/_helpers.ts
//
// Test helpers shared across unit tests. Provides:
//   - makeEnv()       — fresh in-memory DB + tmp dirs for a test
//   - outsideHomeDir() — a real, exists-on-disk, OUTSIDE the home dir;
//                        portable across Windows / macOS / Linux
//   - withEnv()       — async wrapper that auto-cleans the env
//
// Tests use bun:test, which is built into Bun — no extra deps.

import { afterEach, beforeEach } from "bun:test";
import { mkdtempSync, rmSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { isAlive } from "../../src/platform/spawn.ts";
import { tmpdir, homedir } from "node:os";
import { join } from "node:path";
import { openDatabase, type DB } from "../../src/db/client.ts";
import { DEFAULT_CONFIG, type AppConfig } from "../../src/config.ts";
import { canonicalize } from "../../src/security/paths.ts";

export interface TestEnv {
  dir: string;
  db: DB;
  cfg: AppConfig;
  cleanup: () => void;
}

export function makeEnv(): TestEnv {
  const dir = mkdtempSync(join(tmpdir(), "cempala-test-"));
  const dbPath = join(dir, "cempala.db");
  const outDir = join(dir, "outputs");
  const db = openDatabase(dbPath);
  const cfg: AppConfig = {
    ...DEFAULT_CONFIG,
    server: { db_path: dbPath, output_dir: outDir },
    source: "<test>",
  };
  return {
    dir,
    db,
    cfg,
    cleanup: () => {
      try { db.close(); } catch { /* ignore */ }
      try {
        if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
      } catch { /* ignore */ }
    },
  };
}

export function withEnv(fn: (env: TestEnv) => void | Promise<void>) {
  return async () => {
    const env = makeEnv();
    try {
      await fn(env);
    } finally {
      env.cleanup();
    }
  };
}

/**
 * Create a fresh, real-on-disk, OUTSIDE-the-home directory. Portable:
 *   - Windows: C:\cempala-outside-<rand>
 *   - macOS/Linux: /tmp/cempala-outside-<rand>
 *
 * `os.tmpdir()` is INSIDE the home on Windows (it lives under
 * %USERPROFILE%), so we can't use it for outside-home fixtures. On
 * macOS/Linux it's `/tmp` and is outside the home for our test
 * purposes. The split above is the only reliable portable approach.
 */
export function outsideHomeDir(prefix: string = "cempala-outside-"): string {
  const base = process.platform === "win32" ? "C:\\" : "/tmp";
  return mkdtempSync(join(base, prefix));
}

/**
 * The canonicalized home directory for the test environment. Used by
 * tests that need to assert "the trust boundary saw the canonical
 * home, not a different path" (e.g. cwd="~" expansion).
 */
export function canonicalizeHome(): string {
  return canonicalize(homedir());
}

/**
 * Exited, or a zombie awaiting reaping — either way no longer running.
 *
 * Use this, not `isAlive(pid) === false`, after a process ends: an orphan
 * is reaped by whatever is PID 1, and in a container whose PID 1 does not
 * reap (`su` started as the entrypoint, say) it stays a zombie, which still
 * answers kill(pid, 0).
 */
export async function exitedOrZombie(pid: number): Promise<boolean> {
  if (!isAlive(pid)) return true;
  if (process.platform === "linux") {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf-8");
      return stat.slice(stat.lastIndexOf(")") + 2).startsWith("Z");
    } catch { return true; }
  }
  if (process.platform === "win32") return false;
  const p = Bun.spawn({ cmd: ["ps", "-o", "state=", "-p", String(pid)], stdout: "pipe" });
  const state = (await new Response(p.stdout).text()).trim();
  // No row: reaped between the two probes — exited.
  return state === "" ? true : state.startsWith("Z");
}

/**
 * Whether this machine lets an unprivileged process create a symlink.
 * Windows refuses unless Developer Mode is on or the process is elevated.
 * A test that needs a real symlink skips on `!CAN_SYMLINK` — reported as a
 * skip, with the reason printed once, rather than failing with EPERM or
 * quietly returning early and counting as a pass.
 */
export const CAN_SYMLINK: boolean = (() => {
  const d = mkdtempSync(join(tmpdir(), "cempala-symlink-probe-"));
  try {
    writeFileSync(join(d, "t"), "");
    symlinkSync(join(d, "t"), join(d, "l"));
    return true;
  } catch (e) {
    console.warn(`SKIP symlink tests: this machine cannot create symlinks (${(e as Error).message}). On Windows, turn on Developer Mode or run elevated to include them.`);
    return false;
  } finally {
    try { rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ }
  }
})();
