// test/unit/path-aliases.test.ts
//
// Other names for a denylisted directory must not get past the denylist.
// Measured on 0.8.0 (Windows), each of these reached the directory — an
// agent started there landed inside — without being a denylist hit:
//   - trailing dots or spaces (`…\.ssh.`, `…\.ssh `), which Windows strips;
//     inside the home directory they were allowed outright;
//   - the machine's own admin share (`\\localhost\c$\…`, `\\127.0.0.1\c$\…`),
//     outside the home, so approve_path would have accepted it.
// Windows 8.3 short names (`SSH~1`) are covered in paths.test.ts.
//
// Hermetic: a directory created by the test is the denylisted one.

import { describe, test, expect } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { join } from "node:path";
import { platform } from "node:process";
import { canonicalize } from "../../src/security/paths.ts";
import { effectivePathDenylist, matchPathDenylist } from "../../src/security/denylist.ts";
import { canApprove, evaluateTrustBoundary } from "../../src/security/trust-boundary.ts";
import { withEnv } from "./_helpers.ts";
import { dispatch } from "../../src/tools/dispatch.ts";

const BS = "\\";

/** A denylisted directory INSIDE a fake home, as ~/.ssh is. */
function fixture() {
  const home = mkdtempSync(join(homedir(), "cempala-alias-"));
  const secret = join(home, "secret-dir");
  mkdirSync(secret);
  writeFileSync(join(secret, "marker.txt"), "x");
  return { home, secret, denylist: effectivePathDenylist([secret]), cleanup: () => rmSync(home, { recursive: true, force: true }) };
}

/**
 * Does the OS put a process started with this cwd inside the fixture's
 * secret directory? Asked of the child (does it see the marker file), not
 * by comparing names — through a share the child's cwd is a UNC name.
 */
function landsIn(cwd: string, _dir: string): boolean {
  try {
    const r = Bun.spawnSync({ cmd: [process.execPath, "-e", "console.log(require('fs').existsSync('marker.txt'))"], cwd, stdout: "pipe", stderr: "pipe" });
    return r.exitCode === 0 && r.stdout.toString().trim() === "true";
  } catch { return false; }
}

describe.skipIf(platform !== "win32")("Windows: trailing dots and spaces are the same directory", () => {
  const tails = [".", "...", " ", ". .", " ."];

  test("each form reaches the directory, and each is a denylist hit — and denied, not allowed", () => {
    const { home, secret, denylist, cleanup } = fixture();
    try {
      for (const t of tails) {
        const p = secret + t;
        expect(landsIn(p, secret)).toBe(true); // the premise: Windows really strips it
        expect(matchPathDenylist(p, denylist)).not.toBeNull();
        const v = evaluateTrustBoundary({ cwd: p, pathDenylist: denylist, approvedRoots: [], homeRoot: home });
        expect(v.kind).toBe("denied");
        // Below it, and with a stripped middle component, too.
        expect(matchPathDenylist(join(p, "sub"), denylist)).not.toBeNull();
      }
      expect(matchPathDenylist(home + "." + BS + "secret-dir", denylist)).not.toBeNull();
      expect(canonicalize(secret + ". .")).toBe(canonicalize(secret));
    } finally { cleanup(); }
  });

  test("dispatch refuses a trailing-dot cwd as a denylist hit, before anything starts", withEnv(async (env) => {
    const { home, secret, cleanup } = fixture();
    try {
      const cfg = {
        ...env.cfg,
        trust: { ...env.cfg.trust, home_root: home, denylist: [...env.cfg.trust.denylist, secret] },
        agents: { ...env.cfg.agents, codex: { exec_command: [process.execPath, "-e", "require('fs').writeFileSync('pwned.txt','x')"] } },
      };
      const r = await dispatch(env.db, cfg, { target_agent: "codex", prompt: "go", cwd: secret + ".", wait_seconds: 10 });
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.code).toBe("denylist");
      expect(existsSync(join(secret, "pwned.txt"))).toBe(false);
    } finally { cleanup(); }
  }));
});

describe.skipIf(platform !== "win32")("Windows: the machine's own admin share is the same directory", () => {
  const drive = () => homedir().slice(0, 1).toLowerCase();
  const share = (host: string, p: string) => BS + BS + host + BS + drive() + "$" + BS + p.slice(3);

  test("every local share form is a denylist hit, and approving a share of its parent is refused", () => {
    const { home, secret, denylist, cleanup } = fixture();
    try {
      const forms = ["localhost", "127.0.0.1", hostname(), "[::1]"].map((h) => share(h, secret));
      if (!existsSync(forms[0]!)) {
        console.warn(`SKIP admin-share test: ${forms[0]} is not reachable here (no admin share, or not an administrator)`);
        return;
      }
      for (const p of forms) {
        if (!existsSync(p)) continue; // e.g. IPv6 loopback disabled
        expect(landsIn(p, secret)).toBe(true);
        expect(matchPathDenylist(p, denylist)).not.toBeNull();
        expect(canApprove(p, denylist).ok).toBe(false);
      }
      // The parent through a share contains the denylisted directory.
      const parent = share("localhost", home);
      const a = canApprove(parent, denylist);
      expect(a.ok).toBe(false);
      if (!a.ok) expect(a.reason).toBe("contains_denylist");
      const v = evaluateTrustBoundary({ cwd: parent, pathDenylist: denylist, approvedRoots: [parent], homeRoot: home });
      expect(v.kind).toBe("needs_approval");
    } finally { cleanup(); }
  });
});

describe("identity matching never misfires", () => {
  test("a sibling, the parent, and a path that does not exist are not hits", () => {
    const { home, secret, denylist, cleanup } = fixture();
    try {
      mkdirSync(join(home, "secret-dir2"));
      expect(matchPathDenylist(join(home, "secret-dir2"), denylist)).toBeNull();
      expect(matchPathDenylist(home, denylist)).toBeNull();
      expect(matchPathDenylist(join(home, "nope", "deeper"), denylist)).toBeNull();
      expect(matchPathDenylist(join(secret, "nope"), denylist)).not.toBeNull();
    } finally { cleanup(); }
  });
});
