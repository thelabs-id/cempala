// test/unit/capture-open.test.ts
//
// Capture files are read only when they are regular files. A plain open of
// a FIFO waits for a writer, and every capture read runs on the server's one
// thread, so a capture replaced by a FIFO used to hang every tool call
// (check_task's output tail, the settle paths, continue_task's session id).

import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openCapture, readCaptureHead, readCaptureTail } from "../../src/tools/agent-output.ts";
import { CAN_SYMLINK } from "./_helpers.ts";

const POSIX = process.platform !== "win32";

describe("captures are opened only as regular files", () => {
  test("a regular file is read", () => {
    const dir = mkdtempSync(join(tmpdir(), "cempala-capture-"));
    try {
      const p = join(dir, "run.log");
      writeFileSync(p, "a\nb\n");
      expect(readCaptureTail(p)).toBe("a\nb\n");
      expect(readCaptureHead(p)).toBe("a\nb\n");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("a directory is refused, not read", () => {
    const dir = mkdtempSync(join(tmpdir(), "cempala-capture-"));
    try {
      expect(() => openCapture(dir)).toThrow();
      expect(readCaptureTail(dir)).toBe("");
      expect(readCaptureHead(dir)).toBe("");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test.skipIf(!POSIX)("a FIFO is refused at once instead of waiting for a writer", () => {
    const dir = mkdtempSync(join(tmpdir(), "cempala-capture-"));
    try {
      const p = join(dir, "run.log");
      const made = Bun.spawnSync(["mkfifo", p]);
      expect(made.exitCode).toBe(0);
      const t0 = Date.now();
      expect(readCaptureTail(p)).toBe("");
      expect(readCaptureHead(p)).toBe("");
      expect(() => openCapture(p)).toThrow();
      expect(Date.now() - t0).toBeLessThan(2_000);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test.skipIf(!POSIX || !CAN_SYMLINK)("a capture replaced by a link is not followed", () => {
    const dir = mkdtempSync(join(tmpdir(), "cempala-capture-"));
    try {
      const secret = join(dir, "secret.txt");
      writeFileSync(secret, "not a capture\n");
      const p = join(dir, "run.log");
      symlinkSync(secret, p);
      expect(readCaptureTail(p)).toBe("");
      expect(readCaptureHead(p)).toBe("");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
