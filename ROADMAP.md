# Roadmap

Work agreed but not started, and follow-ups found while building. Items are picked up in roughly the order listed. When one ships, delete it here and mention it in that release's notes.

Earlier items from the same list (the session lock, `check_task` progress, `diff_worktree`, `review`, usage recording) shipped in 0.9.0.

## Next: security gaps in shipped behaviour

### `approve_path` only by a human
An agent can call `approve_path` itself today. Only the tool description and the README ask it to get the human's confirmation first, and no code checks that it did. Even an agent Cempala started can call it.

- Move approval to a CLI command only a person runs, e.g. `cempala --approve <path>`, writing to the same `approved_paths` table.
- Remove the MCP tool, or keep it as a request that records a pending approval and does not grant it.
- `needs_approval` replies and the README then point to the command.
- Code: `src/tools/approve-path.ts`, the `approve_path` registration in `src/index.ts`.

### Strict filter scan for worktree create and remove
`diff_worktree` reads with every git filter driver switched off through `GIT_CONFIG_*`. Driver names are matched exactly, including non-UTF-8 names, which refuse the read. `worktree add` and `worktree remove` still use the older `repoFilterOverrides` scan. That scan only covers the local and worktree config scopes, and decodes names as text.

- First write a test: does a driver with a non-UTF-8 name, or one in an included file, still run during `worktree add` or `remove`?
- If any does, switch those paths to the `noFiltersEnv` scan `gitRead` uses, keeping the git-lfs exemption for checkout.
- Code: `repoFilterOverrides` and `git()` in `src/tools/worktree.ts`.

## Later

### Check for Windows junctions before git lists untracked files
`diff_worktree` and `review` refuse a read (`link_in_worktree`) when a directory junction sits above a file they would cover, because git for Windows reads through junctions. The check of untracked paths runs on git's own listing, though, and `git ls-files --others` has already walked into the junction to produce it. Nothing from beyond the junction is returned, but a junction to a large folder (`C:\`) makes the call slow, until git's 60-second timeout ends it. The same holds for a junction to an empty or ignored folder, which is never reported at all.

- Before running `ls-files --others` on Windows, walk the non-ignored directories under the read root for junctions and refuse first. Use `git check-ignore` in batches to prune ignored folders, so pnpm's junction-heavy `node_modules` does not trigger it.
- Code: `linkAbove` and `changesWith` in `src/tools/diff-worktree.ts`.

### Small follow-ups from the 0.9.0 review
- **Sparse checkout and hidden deletions.** In a sparse checkout (`core.sparseCheckout`), `diff_worktree` treats every missing `skip-worktree` file as not checked out. A file the sparse rules include normally has no such flag, so this matters only if someone sets the flag by hand on an included file and then deletes it. To close it, ask git which paths the sparse rules include rather than reading the flag.
- **Reaper read budget and continuation usage.** Collecting a continuation's usage can read up to three earlier captures, to find the session total it subtracts (`MAX_TOTAL_HOPS`). The reaper charges only the current capture against its 64 MiB per-pass budget. Earlier runs' usage is normally stored before their captures are pruned, so this is rare. To close it, pass the budget into `collectUsage`.
- Code: `unhideFlaggedEntries` in `src/tools/diff-worktree.ts`; `parentTotal` in `src/tools/usage.ts` and `pruneOutputs` in `src/reaper.ts`.

### Save the session ID when a run finishes
`continue_task` gets the agent's session ID from the run's output file, and only the first time a continuation is asked for. It then stores it on the row. If output retention deletes the capture file before anyone continues the task, the ID is gone and the finished task can never be resumed (`not_resumable`).

- Extract and validate the session ID (`extractAgentSessionId`, `isSafeSessionId`) when the run settles, and store it in `agent_session_id` while the capture file is certain to exist.
- Keep the lazy read in `continue_task` as a fallback for rows settled by older builds.
- Also validate before storing in that fallback. Today it writes the ID to the row before `isSafeSessionId` checks it.
- Test: settle a run, prune its output, then continue it.
- Code: `continue-task.ts` (the lazy read), the settle paths in `dispatch.ts` and `agent-output.ts`.

### Treat new OpenCode major versions as unverified
`openCodeRuntimeForVersion` treats any major version from 2 up as verified: the policy applies, `--standalone` is passed, and read-only is vouched for. An OpenCode 3.x would get those claims without anyone having measured them, and 2.x already changed how the policy is read.

- Only verify majors that were measured (1 and 2 today).
- Report an unknown major like an unreadable version: no enforcement claimed, `read_only_unsupported`. Have `cempala --doctor` say why.
- Code: `openCodeRuntimeForVersion` in `src/tools/agent-args.ts`.

### `cempala --tasks` viewer
A terminal view of running and recent tasks: status, agent, folder, elapsed time, output tail and usage. Today that takes `check_task` or `list_tasks` from an agent, or SQL on the database. Read-only, like `--doctor`.

### Run the Windows path fixes for real
The fixes for 8.3 short names (`C:\PROJEC~1`) and mixed-case paths in the `review` and `diff_worktree` scope checks were exercised only as far as CI's tests reach. Add tests that build such paths on the Windows runner. The non-UTF-8 file name test also runs only on Linux, because macOS refuses those names.

### `review` on unusual repository layouts
`review` refuses a repository whose git directory or object store sits inside the checkout. Relax this only if someone needs it, and keep the rule that nothing it reads may pass through the work tree under review.

## Ideas, not yet agreed

- **Handing one task between agents** (Codex → OpenCode → Codex) with a shared history. Today `continue_task` resumes only the same agent's session, and the caller carries context between agents.
- **Vercel Board mirror.** Outbound only, off by default, with secrets redacted: post each task's lifecycle to a Board thread. Any inbound use (replies that become `continue_task`) would need the same human approval as a local request.
