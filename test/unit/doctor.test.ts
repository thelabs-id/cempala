// test/unit/doctor.test.ts
//
// `cempala --doctor`'s judgements, which are the part worth pinning: whether a
// registration points somewhere that will actually launch, and reading the
// OpenCode registration through the same JSONC scanner the uninstaller uses.

import { describe, test, expect } from "bun:test";
import { judgeRegistration, readableError, formatChecks } from "../../src/doctor.ts";
import { readServerCommand } from "../../src/register-opencode.ts";

describe("judgeRegistration", () => {
  const self = process.execPath; // a file that certainly exists

  test("pointing at the expected binary is ok", () => {
    expect(judgeRegistration("x", self, self).level).toBe("ok");
  });

  test("pointing at a missing file is a failure, with the fix", () => {
    const c = judgeRegistration("x", "/no/such/dir/cempala-missing", self);
    expect(c.level).toBe("fail");
    expect(c.fix).toContain("installer");
  });

  test("a bare name that resolves on PATH is only a warning — but a real one", () => {
    // `bun` is on PATH wherever this suite runs.
    expect(judgeRegistration("x", "bun", self).level).toBe("warn");
  });

  test("absent is informational, not a problem", () => {
    expect(judgeRegistration("x", null, self).level).toBe("info");
  });
});

describe("readServerCommand (OpenCode JSONC)", () => {
  test("reads the command through comments and trailing commas", () => {
    const text = `{
      // a comment
      "$schema": "https://opencode.ai/config.json",
      "mcp": {
        "other": { "type": "local", "command": ["x"] },
        "cempala": { "type": "local", "command": ["/abs/cempala"], }, /* trailing */
      },
    }`;
    expect(readServerCommand(text, "cempala")).toEqual(["/abs/cempala"]);
  });

  test("absent entries and empty files are null, not errors", () => {
    expect(readServerCommand(`{ "mcp": {} }`, "cempala")).toBeNull();
    expect(readServerCommand(``, "cempala")).toBeNull();
  });

  test("an unreadable file throws rather than being guessed at", () => {
    expect(() => readServerCommand(`[1, 2]`, "cempala")).toThrow();
  });
});

describe("output", () => {
  test("readableError pulls the message out of a JSON envelope", () => {
    const line = JSON.stringify({ name: "APIError", data: { message: "Unknown model: x", statusCode: 400 } });
    expect(readableError(`noise\n${line}\n`)).toBe("Unknown model: x");
    expect(readableError("plain   text\nerror")).toBe("plain text error");
  });

  test("the summary counts problems and warnings", () => {
    expect(formatChecks([{ level: "fail", area: "a", message: "m" }, { level: "warn", area: "b", message: "m" }]))
      .toContain("1 problem(s), 1 warning(s).");
    expect(formatChecks([{ level: "ok", area: "a", message: "m" }])).toContain("No problems found.");
  });
});
