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
