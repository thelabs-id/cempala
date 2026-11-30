// test/setup.ts — preloaded by bunfig.toml for every `bun test` run.
//
// A 30-second default per-test timeout instead of Bun's 5 seconds. Many
// tests spawn real (fake-agent) processes, which take well under a second
// here but several on a loaded CI runner. When a test times out, `bun test`
// kills the processes it spawned, so a slow runner did not show up as a
// timeout: a dispatched agent "failed" with exit 143 (SIGTERM through its
// own handle, measured), which looked like a product bug. A test that
// needs more still says so itself.
import { setDefaultTimeout } from "bun:test";

setDefaultTimeout(30_000);
