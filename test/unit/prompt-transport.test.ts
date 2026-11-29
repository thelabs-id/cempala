// test/unit/prompt-transport.test.ts
//
// P0: a dispatched agent must receive the prompt it was sent — all of it,
// byte for byte — or the dispatch must be refused before launch.
//
// The bug this pins: on Windows, npm installs `codex` and `opencode` as
// `.cmd` shims, and a shim's argv is re-parsed by cmd.exe. A multi-line
// prompt was cut at its first newline (1,611 chars reached codex as 77) and
// `%VAR%` was expanded from the environment, while the run still reported
// `completed`. Prompts now travel on stdin; whatever remains on argv is
// checked, and refused when a shim would corrupt it.
//
// Also pins the one-hop limit on `dispatch`, which before this applied to
// mailbox delivery only.

import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeEnv } from "./_helpers.ts";
import { DEFAULT_CONFIG, type AppConfig } from "../../src/config.ts";
import { resolveAgentArgv, type AgentId } from "../../src/tools/agent-args.ts";
import { argvTransportProblem, spawnDetached } from "../../src/platform/spawn.ts";
import { dispatch } from "../../src/tools/dispatch.ts";
import { DELIVERY_DEPTH_ENV } from "../../src/tools/delivery-depth.ts";

const IS_WINDOWS = process.platform === "win32";

/** Everything cmd.exe mangles, plus the characters Bun already protects. */
const HOSTILE_PROMPT =
  "Reply with the code word on the next line.\n" +
  "BANANA-42 100%PATH% %USERNAME%\r\n" +
  'third line: "quoted" & piped | caret ^ <angle> done';

let dir: string;
let trustRoot: string;
let cwd: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cempala-transport-"));
  trustRoot = mkdtempSync(join(tmpdir(), "cempala-transport-home-"));
  cwd = join(trustRoot, "workspace");
  mkdirSync(cwd, { recursive: true });
  // A fake agent that reports exactly what it was given: stdin, argv and the
  // depth marker, so a test can compare bytes rather than infer them.
  writeFileSync(
    join(dir, "echo.js"),
    `let stdin = "";
     try { stdin = require("node:fs").readFileSync(0, "utf-8"); } catch {}
     console.log(JSON.stringify({ result: JSON.stringify({
       stdin, argv: process.argv.slice(2), depth: process.env.${DELIVERY_DEPTH_ENV} ?? null,
     }) }));`,
  );
  // The same agent behind a Windows command script — the shape of an npm
  // install. `%*` forwards argv through cmd.exe, as npm's shims do.
  writeFileSync(join(dir, "echo.cmd"), `@echo off\r\n"${process.execPath}" "%~dp0echo.js" %*\r\n`);
});

afterEach(() => {
  for (const d of [dir, trustRoot]) {
    try { rmSync(d, { recursive: true, force: true }); } catch { /* a child may still hold a file */ }
  }
});

function cfgWith(exec: string[], base: AppConfig): AppConfig {
  const agent = { exec_command: exec };
  return {
    ...base,
    trust: { ...base.trust, home_root: trustRoot },
    agents: { codex: agent, claude: agent, antigravity: agent, opencode: agent },
  };
}

type Echo = { stdin: string; argv: string[]; depth: string | null };
function parseEcho(result: string): Echo {
  return JSON.parse(result) as Echo;
}

describe("resolver: the prompt leaves argv for every CLI that reads stdin", () => {
  const cfg = { ...DEFAULT_CONFIG, source: "<test>" };
  for (const agent of ["codex", "claude", "opencode"] as AgentId[]) {
    test(`${agent}: prompt on stdin, and nowhere in argv`, () => {
      const r = resolveAgentArgv(cfg, agent, HOSTILE_PROMPT, "/abs/cwd", false);
      expect(r.stdin).toBe(HOSTILE_PROMPT);
      for (const arg of r.argv) expect(arg).not.toContain("BANANA-42");
    });
  }

  test("codex is told to read stdin with `-`", () => {
    const r = resolveAgentArgv(cfg, "codex", "x", "/abs/cwd", false);
    expect(r.argv[r.argv.length - 1]).toBe("-");
  });

  test("antigravity stays on argv: agy has no plain-text stdin mode", () => {
    const r = resolveAgentArgv(cfg, "antigravity", "do it", "/abs/cwd", false);
    expect(r.stdin).toBeUndefined();
    expect(r.argv[r.argv.indexOf("-p") + 1]).toBe("do it");
  });
});

describe("argvTransportProblem", () => {
  test("a real executable carries anything, on every platform", () => {
    expect(argvTransportProblem([process.execPath, "line1\nline2", "%PATH%"])).toBeNull();
  });

  test.skipIf(IS_WINDOWS)("POSIX has no command scripts: never a problem", () => {
    expect(argvTransportProblem(["/bin/foo.cmd", "a\nb", "%PATH%"])).toBeNull();
  });

  test.skipIf(!IS_WINDOWS)("Windows shim: a line break is refused", () => {
    expect(argvTransportProblem([join(dir, "echo.cmd"), "line1\nline2"])).toContain("multi-line");
    expect(argvTransportProblem([join(dir, "echo.cmd"), "line1\rline2"])).toContain("multi-line");
  });

  test.skipIf(!IS_WINDOWS)("Windows shim: %VAR% is refused, spaces in the name included", () => {
    expect(argvTransportProblem([join(dir, "echo.cmd"), "show %PATH%"])).toContain("%");
    expect(argvTransportProblem([join(dir, "echo.cmd"), "50% and 20%"])).toContain("%");
  });

  test.skipIf(!IS_WINDOWS)("Windows shim: text Bun already quotes safely passes", () => {
    expect(argvTransportProblem([join(dir, "echo.cmd"), 'a "q" & b | c ^ d', "100%"])).toBeNull();
  });
});

describe("spawnDetached delivers stdin byte for byte", () => {
  async function roundTrip(argv0: string[]): Promise<Echo> {
    const outputFile = join(dir, `out-${Math.random().toString(36).slice(2)}.log`);
    const h = spawnDetached({ argv: argv0, cwd: dir, outputFile, stdin: HOSTILE_PROMPT });
    await h.exited;
    const line = readFileSync(outputFile, "utf-8").trim();
    return parseEcho((JSON.parse(line) as { result: string }).result);
  }

  test("through a real executable", async () => {
    const got = await roundTrip([process.execPath, join(dir, "echo.js")]);
    expect(got.stdin).toBe(HOSTILE_PROMPT);
  });

  test.skipIf(!IS_WINDOWS)("through a Windows .cmd shim — the case that used to truncate", async () => {
    const got = await roundTrip([join(dir, "echo.cmd")]);
    expect(got.stdin).toBe(HOSTILE_PROMPT);
  });

  test.skipIf(!IS_WINDOWS)("spawnDetached itself refuses argv a shim would corrupt", () => {
    expect(() => spawnDetached({
      argv: [join(dir, "echo.cmd"), "line1\nline2"], cwd: dir, outputFile: join(dir, "refused.log"),
    })).toThrow(/multi-line/);
  });
});

describe("dispatch end to end", () => {
  test.skipIf(!IS_WINDOWS)("a multi-line, %-bearing prompt reaches a shim-installed agent intact", async () => {
    const env = makeEnv();
    try {
      const cfg = cfgWith([join(dir, "echo.cmd")], env.cfg);
      const r = await dispatch(env.db, cfg, { target_agent: "codex", prompt: HOSTILE_PROMPT, cwd, wait_seconds: 20 });
      expect(r.ok).toBe(true);
      if (!r.ok || r.data.status !== "completed") throw new Error(JSON.stringify(r));
      expect(parseEcho(r.data.result).stdin).toBe(HOSTILE_PROMPT);
    } finally {
      env.cleanup();
    }
  });

  test.skipIf(!IS_WINDOWS)("an argv prompt a shim would corrupt is rejected before launch, and recorded", async () => {
    const env = makeEnv();
    try {
      // antigravity is the agent whose prompt stays on argv; point it at a shim.
      const cfg = cfgWith([join(dir, "echo.cmd"), "-p"], env.cfg);
      const r = await dispatch(env.db, cfg, { target_agent: "antigravity", prompt: "line1\nline2", cwd, wait_seconds: 20 });
      expect(r.ok).toBe(false);
      if (r.ok) return;
      expect(r.code).toBe("prompt_transport");
      const row = env.db.get<{ status: string; pid: number | null; started_at: number | null }>(
        `SELECT status, pid, started_at FROM tasks WHERE assigned_to = 'antigravity'`,
      );
      expect(row?.status).toBe("rejected");
      // Refused BEFORE launch: nothing was ever started.
      expect(row?.pid).toBeNull();
      expect(row?.started_at).toBeNull();
    } finally {
      env.cleanup();
    }
  });
});

describe("dispatch enforces the one-hop limit (shared with mailbox delivery)", () => {
  function withDepth<T>(value: string | undefined, fn: () => Promise<T>): Promise<T> {
    const prior = process.env[DELIVERY_DEPTH_ENV];
    if (value === undefined) delete process.env[DELIVERY_DEPTH_ENV];
    else process.env[DELIVERY_DEPTH_ENV] = value;
    return fn().finally(() => {
      if (prior === undefined) delete process.env[DELIVERY_DEPTH_ENV];
      else process.env[DELIVERY_DEPTH_ENV] = prior;
    });
  }

  test("a top-level dispatch marks its child one hop deep", async () => {
    const env = makeEnv();
    try {
      const cfg = cfgWith([process.execPath, join(dir, "echo.js")], env.cfg);
      const r = await withDepth(undefined, () =>
        dispatch(env.db, cfg, { target_agent: "claude", prompt: "hi", cwd, wait_seconds: 20 }));
      if (!r.ok || r.data.status !== "completed") throw new Error(JSON.stringify(r));
      expect(parseEcho(r.data.result).depth).toBe("1");
    } finally {
      env.cleanup();
    }
  });

  test("a dispatch from under a cempala-started agent is refused, and recorded", async () => {
    const env = makeEnv();
    try {
      const cfg = cfgWith([process.execPath, join(dir, "echo.js")], env.cfg);
      const r = await withDepth("1", () =>
        dispatch(env.db, cfg, { target_agent: "codex", prompt: "go again", cwd, wait_seconds: 20 }));
      expect(r.ok).toBe(false);
      if (r.ok) return;
      expect(r.code).toBe("nested_dispatch");
      const row = env.db.get<{ status: string; pid: number | null }>(
        `SELECT status, pid FROM tasks WHERE description = 'go again'`,
      );
      expect(row?.status).toBe("rejected");
      expect(row?.pid).toBeNull();
    } finally {
      env.cleanup();
    }
  });

  test("a corrupted marker fails closed, never open", async () => {
    const env = makeEnv();
    try {
      const cfg = cfgWith([process.execPath, join(dir, "echo.js")], env.cfg);
      const r = await withDepth("", () =>
        dispatch(env.db, cfg, { target_agent: "codex", prompt: "x", cwd, wait_seconds: 20 }));
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.code).toBe("nested_dispatch");
    } finally {
      env.cleanup();
    }
  });
});

describe("the child's PWD names its real working directory", () => {
  test("PWD is the cwd it was launched in, not the server's", async () => {
    // Bun.spawn changes the directory but not the inherited PWD variable;
    // an agent that trusts PWD (OpenCode 2.x) then works on the wrong
    // project. spawnDetached sets it explicitly.
    writeFileSync(join(dir, "pwd.js"), `console.log(JSON.stringify({ result: process.env.PWD ?? "" }));`);
    const outputFile = join(dir, "pwd.log");
    const h = spawnDetached({ argv: [process.execPath, join(dir, "pwd.js")], cwd, outputFile });
    await h.exited;
    const line = readFileSync(outputFile, "utf-8").trim();
    expect((JSON.parse(line) as { result: string }).result).toBe(cwd);
    expect(process.env.PWD ?? "").not.toBe(cwd);
  });
});
