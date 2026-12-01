<div align="center">

<img src="assets/cempala-logo.svg" alt="Cempala" width="88" height="88" />

# Cempala

### Cue your agents.

**One agent asks. The other just does it.** Same machine, plain language, one turn.

Cempala is a local [MCP](https://modelcontextprotocol.io) server that gets Claude Code, Codex CLI, Antigravity and OpenCode working together. Ask one for something and it pulls in another, right there in the same session. No second window, no copy-paste, no cloud service in the middle.

<p>
<a href="https://github.com/thelabs-id/cempala/actions/workflows/verify.yml"><img alt="verify" src="https://github.com/thelabs-id/cempala/actions/workflows/verify.yml/badge.svg" /></a>
<a href="https://github.com/thelabs-id/cempala/releases/latest"><img alt="latest release" src="https://img.shields.io/github/v/release/thelabs-id/cempala?color=6366f1" /></a>
<img alt="Platforms: macOS · Linux · Windows" src="https://img.shields.io/badge/platforms-macOS%20%C2%B7%20Linux%20%C2%B7%20Windows-555" />
<img alt="Runtime: Bun" src="https://img.shields.io/badge/runtime-Bun%20%E2%89%A5%201.3-f472b6" />
<img alt="Transport: MCP (stdio)" src="https://img.shields.io/badge/transport-MCP%20stdio-6366f1" />
<img alt="Runtime dependencies: 1" src="https://img.shields.io/badge/runtime%20deps-1-2ea043" />
</p>

[Install](#install) · [Uninstall](#uninstalling) · [How it works](#how-it-works) · [Tools](#the-12-mcp-tools) · [Trust &amp; safety](#trust--safety-model) · [Configuration](#configuration) · [Development](#development)

<sub>Part of the <b>theLabs</b> product family, alongside Dalang and Kayon.</sub>

</div>

---

## Why

Claude Code, Codex, Antigravity and OpenCode are all capable, but on your machine none of them knows the others exist. Every time you want them to team up, you become the courier. You copy the output from one window, paste it into another, keep track of who did what, and do it again. Cempala takes you out of the middle.

Ask in plain language and the handoff happens for you:

> *"Ask Codex to add tests for the file I just changed, then run them."*
>
> *"Have Claude write a clear README for this project."*
>
> *"Get Antigravity to review this migration and tell me what it would break."*

## How it works

Cempala gives each agent two complementary ways to hand off work, backed by one shared SQLite notebook (`~/.cempala/cempala.db`) that both read and write:

- **`dispatch` (synchronous).** Shells out to the target agent's headless CLI (`codex exec`, `claude -p`, `agy -p`, `opencode run`), waits (bounded timeout), and returns the result inline in the same turn. You wait once; both do the work.
- **Mailbox (asynchronous).** `create_task` hands work to another agent and returns immediately — it *starts* that agent in the background rather than only recording the request, so you get your turn back and collect the outcome later with `check_task`. `send_message` / `check_messages` and `claim_task` / `complete_task` round out the same shared queue.

A mailbox task is delivered under `dispatch`'s policy, by the same code — the denylists in the same order, the trust boundary, the FR-14 argv baseline and the FR-15 ceiling all apply, so work cannot reach an agent on easier terms by being assigned instead of dispatched. The result says which actually happened: `delivery: "dispatched"` means the assignee's launch was attempted (it is running, or settled before the call returned), and `delivery: "queued"` means the task was recorded with nobody started, naming the reason (no assignee, `deliver: false`, an assignee that isn't a spawnable CLI, that CLI not installed, a task an agent filed for itself, or a chain already one delivery deep). A `dispatched` result also carries `network_enforcement`, exactly as a dispatch does, so a handoff never starts an agent without saying what restriction it runs under — which matters most for Antigravity, where "no network" cannot be enforced at all. A launch that throws outright — no such directory, for instance — comes back as `status: "failed"` rather than pretending to be work still waiting, with `network_enforcement: null` (from `dispatch`, `continue_task` and `check_task` too): no agent started, so no restriction applied to anything. Enforcement is recorded only once the agent's process exists, so a task still launching shows none yet, and rows written by older builds for a launch that threw are cleared on upgrade. A client that validates `network_enforcement` as a required value must accept `null` on a `failed` or `completed` result: either can come from a row settled before any agent started. What a continuation may not loosen is read from what each run was granted, recorded when it starts, not from this reported value — so a run that never started still carries its session's read-only and network limits. A CLI that starts cleanly and then dies is reported `running`, because the call returns without waiting on it; the row settles to `failed` a moment later, where `check_task` finds it.

Because delivery runs on the task's own row, that row is settled from the agent's output whether or not the agent ever calls `complete_task` — and if it *does* call it, its own verdict stands: every reconciliation path only writes a row still marked `running`, so the first writer to reach a terminal state owns it. The same guard means a `claim_task` that lands first wins and nothing is spawned over it.

Delivery goes one hop, and so does `dispatch`. An agent that Cempala started, by either route, can still create tasks, but they are recorded rather than started, and a `dispatch` it makes is refused with `code: "nested_dispatch"` (and recorded, like every other verdict) — one handoff is a handoff, while a chain that delivers each time it is delivered to is a fork bomb with a credit card.

**The prompt reaches the agent intact, or the agent is not started.** Codex, Claude and OpenCode receive the prompt on stdin, not as a command-line argument. That matters on Windows, where npm installs `codex` and `opencode` as `.cmd` shims whose arguments `cmd.exe` re-parses: a multi-line prompt used to arrive cut at its first line break, with `%NAME%` expanded from the environment, while the run reported success. Antigravity has no plain-text stdin mode and keeps its prompt on the command line — safe, because `agy` is a real executable — and if anything left on a command line is headed for a `.cmd`/`.bat` file that would corrupt it (a line break, or a `%…%` span), the dispatch is rejected before launch with `code: "prompt_transport"` instead of delivering a fragment.

**Work nobody was started for still gets noticed.** Any MCP client can join the mailbox — identities are created on first use — but only the four mapped CLIs can be spawned, so a task assigned to anyone else would just sit there. Nothing in MCP lets a server interrupt an agent that isn't currently asking it something, and none of these agents is a daemon. So the reply to a call the agent *did* make carries an `inbox` — its unread message count, and the tasks waiting for it described well enough to act on (id, description, folder, who asked) — on every tool, not just the mailbox ones. It's absent when there's nothing waiting, so its presence is the signal. Identity there is whatever the caller says it is, the same trust `check_messages` already extends; this is the local cooperative model, not privacy. This is a pull model told honestly: an agent that never calls Cempala at all still learns nothing, which is exactly why delivery exists alongside it.

Every valid `dispatch` and every assigned task is recorded, whatever the outcome — denials and escalations included — so the synchronous and mailbox paths share one audit log. The row is written already carrying its verdict rather than written first and judged after, because a task row is claimable the moment it exists and a `pending` row nobody had checked yet was work another agent could take. (A call rejected for malformed arguments returns before any row is written.) Because it speaks standard MCP, any compatible agent can call these tools and take part in the mailbox — agent identities are created on first use. Becoming a `dispatch` *target* is the narrower case: that needs the agent's headless flags mapped in `agent-args.ts`, so it's a code change rather than configuration.

For OpenCode, these directions are independent. The installer registers Cempala as an MCP server when the `opencode` CLI is on `PATH`, which is what lets **OpenCode call Cempala**; for **Cempala to dispatch work to OpenCode**, that CLI also needs a working provider configured. Either direction works without the other.

**Long dispatches survive the caller's own MCP timeout.** A `dispatch` may legitimately wait up to 600 seconds, but MCP clients time out tool calls on their own clock — 60 seconds by default in the MCP SDK, which OpenCode inherits unless a per-server `timeout` is configured. Without countermeasures the handoff dies invisibly: Cempala runs the target agent to completion and records the result, while the caller gave up minutes earlier and reports the dispatch as non-responsive. So whenever a caller sends a `progressToken` with the tool call (OpenCode sends one on every call), Cempala emits a `notifications/progress` heartbeat every 10 seconds until the tool returns, and clients that reset their timeout on progress — OpenCode enables `resetTimeoutOnProgress` for all MCP calls — keep the request alive for as long as the work honestly continues. Callers that send no token keep their own timeout policy; for those, ask for a short `wait_seconds` and poll `check_task`.

**Retrying is safe when you pass a `request_key`.** If a reply is lost anyway, a blind retry would run the agent a second time — two runs, two bills, possibly two sets of edits. `dispatch` and `create_task` both take an optional `request_key` (unique per `created_by`; a UUID is ideal). A retry with a key already used returns the original task as `status: "duplicate"`, with its current `task_status`, and starts nothing; a unique index enforces this even when two Cempala servers race on one database. Reusing a key for *different* work — including the same prompt with a different `allow_network`, `allowed_tools` or `deliver` — is refused with `code: "request_key_conflict"`; the comparison is against a fingerprint fixed when the task was recorded, so a later `claim_task` doesn't turn an exact retry into a conflict. A retry of a request that needed approval returns the `needs_approval` verdict again, with its `reason`. Without a key, `list_tasks` is the way to find the task the lost reply was about.

## Highlights

- **Instant handoff.** Delegate now, get the result back in the same reply.
- **Hand it off and move on.** Assign a task and get your turn back; the other agent starts on it immediately and you collect the result when you're ready.
- **Plain-language requests.** No commands or config to learn.
- **Stay in control of what you started.** Find any task with `list_tasks`, stop one with `cancel_task`, and retry a lost request safely with a `request_key` — it won't run twice.
- **One command to see what's wrong.** `cempala --doctor` checks every agent CLI, every client registration and the database; add `--probe` to catch an expired sign-in before it fails a handoff.
- **Complete audit log.** Every MCP tool call is logged; each task and dispatch records the request, folder, duration, and outcome.
- **Local-first.** No account, no server to sign into, no open port. Your data lives in `~/.cempala/`; installation registers Claude, Codex, Antigravity, and OpenCode when available. The [uninstaller](#uninstalling) removes the registrations it created and the binary (your data stays unless you ask for it to go).
- **Honest network control.** Handoffs *ask* for no network by default, and every result that got as far as spawning reports what was actually enforced — including admitting when the request could not be enforced at all.

## Requirements

- **Bun** is not needed — the installer ships a self-contained binary.
- **At least one agent CLI**, on `PATH`: [Claude Code](https://claude.com/claude-code) (`claude`), [Codex](https://developers.openai.com/codex/cli) (`codex`), [Antigravity](https://antigravity.google/docs/cli) (`agy`), and/or [OpenCode](https://opencode.ai) (`opencode`). Install more than one to hand work in either direction.
- **Each CLI must be ready for non-interactive use.** This is the requirement people trip over. Cempala holds no API keys and never talks to a model itself — it shells out to the installed agent CLIs and lets each one use its own credentials or provider configuration. If a CLI session has expired or its provider is unavailable, handoffs to that agent fail, often with an authentication or provider error such as `401`.

Once Cempala is installed, one command checks all of this, plus the config, the database, and which binary every client's registration actually points at:

```sh
cempala --doctor --probe
```

`--probe` sends each installed agent one tiny real request (so it uses a little provider quota) and reports any that fail headlessly; leave it off for a check that only reads. The doctor leaves your config, registrations, and database contents and schema untouched — SQLite itself may create the database's `-wal`/`-shm` sidecar files if they are missing, which a read-only reader needs — and it exits non-zero when a check fails. To check by hand instead:

```sh
claude -p "reply with OK"
```

```sh
codex exec "reply with OK"
```

```sh
agy -p "reply with OK"
```

```sh
opencode run "reply with OK"
```

If any of them prints an authentication or provider error instead of `OK`, refresh that CLI's sign-in or provider configuration and re-run the check. Credentials expire periodically, so it's worth re-checking whenever handoffs to one agent suddenly start failing: a `dispatch` result of `status: "failed"` carrying a `401` is almost always this, not a Cempala problem. An unauthenticated `agy` is distinctive: it waits 60 seconds for a sign-in that a headless dispatch can never complete, then returns `authentication failed or timed out`.

One failure that is *not* an agent problem: a dispatch that "never comes back" even though `check_task` (or the `tasks` table) shows it `completed`. That is the calling client's own MCP request timeout expiring mid-dispatch, and it is what the progress heartbeat in [How it works](#how-it-works) exists to prevent — if you see it, you are running a Cempala that predates the heartbeat, or a caller that neither sends a progress token nor honors progress resets. Upgrade Cempala first; failing that, dispatch with a short `wait_seconds` and poll `check_task`.

## Install

Linux / macOS:

```sh
curl -fsSL https://raw.githubusercontent.com/thelabs-id/cempala/main/scripts/install.sh | bash
```

Windows (PowerShell):

```powershell
irm https://raw.githubusercontent.com/thelabs-id/cempala/main/scripts/install.ps1 | iex
```

| Platform | Asset | Validation |
|---|---|---|
| Linux x64 | `cempala-linux-x64` | Linux 6.6 and a CI x64 runner |
| Linux arm64 | `cempala-linux-arm64` | a real ARM64 CI runner |
| macOS Apple Silicon | `cempala-darwin-arm64` | macOS 15 arm64 |
| macOS Intel | `cempala-darwin-x64` | macOS 15 x86_64 |
| Windows x64 | `cempala-windows-x64.exe` | Windows 11 |
| Windows ARM64 | `cempala-windows-arm64.exe` | a real Windows 11 ARM64 CI runner |

Every binary selected by an installer has been *run* on the platform it targets — a cross-compile that succeeds proves nothing about the artifact. `scripts/smoke-test.sh` is that check, and CI runs it against every one of the six build artifacts on matching hardware, Windows on ARM included.

On **Windows on ARM** the installer fetches the native `windows-arm64` build. It asks the OS for its architecture rather than the shell, because an x64 PowerShell running under emulation reports itself as x64.

Both installers:
- detect OS + architecture and download a supported pre-compiled binary
- verify a SHA-256 checksum before doing anything with the file
- drop the binary into `~/.cempala/bin` — the same place on every platform (`%USERPROFILE%\.cempala\bin` on Windows), deliberately **not** under `AppData`, which some agent clients cannot see from the processes they spawn
- put it on `PATH` for future shells — on Windows by updating the user `PATH` variable (and the current PowerShell process); on macOS and Linux by writing to the startup file your shell actually reads (see below). **Open a new shell afterwards**: a script piped into `bash` runs in a child process, so it cannot change the `PATH` of the shell you launched it from
- run `cempala --init` to write a default `~/.cempala/config.toml` if absent
- auto-register with `claude`, `codex` and/or `opencode` MCP if found on `PATH`, using each CLI's own `mcp add`. For OpenCode that writes `~/.config/opencode/opencode.jsonc` (or an `opencode.json` already there), keeping the comments and other servers in it intact — letting the CLI edit its own config is why that file survives the round trip unchanged
- register with Antigravity by merging an entry into `~/.gemini/config/mcp_config.json` (`%USERPROFILE%\.gemini\config\mcp_config.json` on Windows), which covers both the Antigravity IDE and the `agy` CLI. Antigravity has no `mcp add` subcommand, so this is a JSON edit rather than a CLI call — it preserves every other server and top-level key already in that file, and if the file can't be parsed it's left untouched and the exact snippet is printed for you to paste. You can re-run just this step with `cempala --register-antigravity`.

Each installer is idempotent, so re-running one to upgrade re-points every registration at the new binary rather than duplicating it.

### OpenCode MCP setup

OpenCode can use all Cempala tools as a standard local MCP server, and the installer sets that up for you whenever the `opencode` CLI is on `PATH`, the same as Claude Code and Codex. **Restart OpenCode afterwards**, then check it with `opencode mcp list`. On OpenCode 2.4.2, `mcp list` reports "No MCP servers configured" even when Cempala is registered and working. The reliable check is a session that calls one of Cempala's tools.

It registers by running the CLI's own command:

```sh
opencode mcp add cempala -- /absolute/path/to/cempala            # OpenCode 1.x
opencode mcp add cempala --global -- /absolute/path/to/cempala   # OpenCode 2.x
```

On 2.x, `--global` matters. Without it, `mcp add` writes a *project* `opencode.json` into whatever directory you run it from. The installer passes `--global` whenever `opencode mcp add --help` offers it. 2.x writes the entry under `mcp.servers.cempala`, while 1.x writes it directly under `mcp.cempala`. 2.x reads both, and the uninstaller and `cempala --doctor` handle both. The 1.x layout looks like this in `~/.config/opencode/opencode.jsonc` (or in an `opencode.json` you already had):

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "cempala": {
      "type": "local",
      "command": ["/absolute/path/to/cempala"]
    }
  }
}
```

Run that command yourself if you install the `opencode` CLI later, using the exact executable path the installer printed — normally `~/.cempala/bin/cempala`, or `%USERPROFILE%\.cempala\bin\cempala.exe` on Windows. A project-root `opencode.json` works too if you want Cempala in one project rather than globally; the installer only ever touches the global file.

Letting `opencode mcp add` do the writing is deliberate: OpenCode's config is JSONC, and its own CLI is the thing that knows how to add an entry without discarding your comments or reformatting the rest. Uninstalling has to edit that file directly — OpenCode ships no `mcp remove` — so it cuts out the one entry and copies every other byte through unchanged.

**No `timeout` field is needed in that entry.** OpenCode times out MCP tool calls after 60 seconds by default — far short of the 600 seconds a `dispatch` may legitimately wait — but it also resets that clock every time the server reports progress, and Cempala heartbeats a progress notification every 10 seconds for exactly this reason (see [How it works](#how-it-works)). If you run an OpenCode old enough to predate progress-token/`onprogress` support (the SDK only sends a token when that hook is present, so without it the heartbeat never starts) and long dispatches still come back as client-side timeouts while `check_task` shows them `completed`, add `"timeout": 630000` to the `cempala` entry above — `opencode mcp add` has no flag for it, so that one field has to be edited in by hand.

To send work *to* OpenCode, no MCP entry is needed: install the `opencode` CLI, configure a working provider, then dispatch with `target_agent: "opencode"`. Cempala runs `opencode run --format json`, retains its JSONL output with the task, and returns the final response. The model is the one configured in OpenCode itself, exactly as for the other agents: Cempala never passes `--model` to any CLI. (An `[agents.opencode].model` line left from an earlier version is ignored, and `cempala --doctor` points it out.)

On macOS and Linux "the file your shell actually reads" is `~/.zshrc` for zsh. For bash it's *two* files — a login one (`~/.bash_profile`, or whichever of `~/.bash_login` / `~/.profile` you already use) **and** `~/.bashrc` — because bash reads a different file depending on whether the shell is a login shell, and which one your terminal opens varies by platform. Picking one means being wrong for a lot of people. The snippet is guarded, so being read from both adds the directory to `PATH` exactly once.

The script is idempotent. Re-running it (e.g. to upgrade) leaves your machine in the state a fresh install would:

- **The binary is replaced even while it's running** — the normal case when upgrading, since an agent is usually holding cempala open as an MCP server. It's staged beside the target and renamed into place, so a running server keeps the file it already opened until it exits and nothing has to be killed.
- **Exactly one PATH block survives**, in the right file. A block written by an older version is replaced rather than stepped over, and one left behind in a file the installer no longer writes to is removed. A file that already holds the current block is left byte-identical.
- `config.toml` is left untouched, and the MCP registrations are re-pointed at the new binary without duplicating them.

Editing your shell config is the part with the least room for error, so on macOS and Linux the rules are narrow: a block is only ever removed together with the marker comment the installer itself wrote. Matching text without that marker — in a heredoc, a quoted string, or a line you wrote yourself — is left alone, and so are your line endings and a missing final newline. An rc file that's a symlink into a dotfiles repo is written *through*, so it stays a symlink.

## Uninstalling

```sh
curl -fsSL https://raw.githubusercontent.com/thelabs-id/cempala/main/scripts/uninstall.sh | bash
```

```powershell
irm https://raw.githubusercontent.com/thelabs-id/cempala/main/scripts/uninstall.ps1 | iex
```

**Deleting `~/.cempala/` on its own is not enough**, which is why this exists. The installer can write its own install directory and `PATH` entry, plus registrations in Claude Code, Codex, Antigravity, and OpenCode when those clients are available. Remove only the directory and any registrations it made can survive, pointing at a binary that no longer exists — so an affected agent can report Cempala as a failed server until you remove the stale entry. The uninstaller removes all four. A project-root `opencode.json` you wrote yourself is the one exception: the installer never added that, so it does not come out either.

The uninstaller removes the registrations it can manage, the `PATH` entry and the executable, and by default keeps everything *else* under `~/.cempala/` — your config, database and audit log:

- **Registrations** go through each CLI's own `mcp remove`, so their config files stay theirs to edit. Antigravity and OpenCode ship no such command, so those two are edited directly — one key removed from each, every other server and setting left exactly as it was, and neither file ever deleted, because they're that agent's rather than ours.
- **The `PATH` export** is removed only where the marker comment the installer wrote is still present. A block someone has edited, a commented-out copy, or a file that merely mentions the same path is left alone — and your line endings and a missing final newline are preserved. Install then uninstall returns a startup file to its original bytes.
- **The OpenCode entry is cut out, not rewritten around.** OpenCode has no `mcp remove`, so `cempala --unregister-opencode` edits the config itself — every global file OpenCode reads, which is `opencode.json`, `opencode.jsonc` and the legacy `config.json` it still loads but no longer writes: it deletes the one `mcp.cempala` member and copies every other byte through, comments and indentation included. Install then uninstall returns that file to its original bytes, the same standard the shell startup files are held to. A config it cannot parse is left untouched and reported instead.
- **Your data is kept.** `~/.cempala/` holds the config, the task history and the audit log; that's a record, not installation debris, and uninstalling the software isn't an instruction to discard it. Only the binary is removed from it — and on Windows, if that binary is still open, it is renamed aside to `cempala.exe.old-…` for you to delete once the session holding it closes. Pass `--purge` (`-Purge` on Windows) to delete the whole directory.

**A step that can't be completed is reported as a failure, not smoothed over.** If a registration won't come out, an rc file can't be written, or the installed binary is too old to know these flags, the run prints what to finish by hand, exits non-zero under a `PARTIALLY uninstalled` banner, and *keeps the binary* — it's the only thing that can retry. When any of that happens *before* the purge step, `--purge` (`-Purge` on Windows) is refused outright, so a half-undone system doesn't also lose its database. (A failure during the deletion itself is different: by then some of the directory may already be gone. That is reported too, but it cannot be undone.)

`--dry-run` (`-DryRun` on Windows) prints the actions it would take and changes nothing. It doesn't invoke the agent CLIs at all, so it shows what would be attempted rather than predicting whether each step would succeed.

## The 14 MCP tools

| Tool | What it does | Spec |
|---|---|---|
| `send_message` | Write a row to the `messages` table. | FR-1 |
| `check_messages` | Return unread (or all, with `since`) messages addressed to an agent; mark read. | FR-2 |
| `create_task` | Hand a task to another agent: validates the `cwd` (and, for a task that will actually be run, the prompt), records the task carrying that verdict (denials and escalations included, for the audit trail), then runs the assignee in the background and returns immediately. `delivery` says whether the assignee's launch was attempted (`dispatched`; its `network_enforcement` is `null` when no agent started) or the task was only recorded (`queued`, with a reason); `deliver: false` records without starting anyone. | FR-3 |
| `claim_task` | Claim a pending task; fails for non-`pending` states. Needed only for a `queued` task — a delivered one is already running. A task assigned to an agent can be claimed only by that agent (`not_assignee`); an unassigned one by anyone, who then becomes its assignee. Returns the full description, since the inbox only carries a clipped preview. | FR-4 |
| `complete_task` | Mark a claimed/running task `completed` or `failed`. Pass `agent_id` to identify yourself; when given, it must be the task's assignee (`not_assignee`). Omitting it still works, for existing callers. Agent ids are self-declared, so these checks stop accidents between cooperating agents, not an agent that lies about who it is. | FR-5 |
| `dispatch` | Synchronously run a prompt in the target agent's CLI — `target_agent` is `"claude"`, `"codex"`, `"antigravity"` or `"opencode"`. Returns the result, or `running` at the wait timeout. A `completed`, `failed` or `running` result carries `network_enforcement`, saying what was actually applied — `null` on a `completed` or `failed` result when no agent ever started for it. `needs_approval` results carry a `reason` (`"outside_home"` or `"ancestor_of_denylist"`) so the caller can tell "approve this path" from "narrow the cwd". | FR-6 |
| `check_task` | Read current task state and its full description; reconciles a `running` task whose process has died. Every reply carries `elapsed_ms` and `last_output_at` — the best-effort modification time of the agent's captured stdout or stderr, which on Windows can lag while the agent holds the file open — so a long run that is working can be told from one that has gone quiet (a quiet agent may still be thinking; a stale `last_output_at` is evidence, not a verdict). Pass `tail_lines` to also get `output_tail`: the last lines of both streams, at most 50 lines and 4000 characters each, raw. A finished run also carries `usage`: tokens, plus cost and turns where the agent reports them (Claude and OpenCode report a cost; Codex and Antigravity do not). It is read from the agent's own output and stored on the task once the output is final, that is, once no process of the run is still alive. Before that it is returned with `provisional: true` and read again next time, since an agent can keep working after its task is settled. Usage is recorded when Cempala sees the run end, when the reaper settles it, or when it is first collected, and at the latest just before output retention deletes the capture (a capture whose usage could not be read is kept for a later pass). A run whose agent Cempala knows only through its launcher (a Windows `.cmd` shim whose agent was never identified, or a row from before that was recorded) stays provisional until its capture has been quiet for a day. That is an inference from silence, not proof the agent exited: an agent quiet for longer and then writing again would have its later steps missed. Until usage is final, `list_tasks` shows none, and `check_task` shows the provisional figures, read again whenever the capture has changed. Usage is best effort in two more ways: the stale-task sweep reads at most 64 MB of captures per call and leaves the rest for `check_task` or retention, so with retention off a run nobody collects can show no usage indefinitely; and captures are read only from inside `output_dir`, which an agent able to write there could race by swapping a directory for a link. A run that reported nothing is remembered as such. Counts are kept apart rather than added up: `input_tokens` excludes cached input, `cache_read_tokens` and `cache_write_tokens` are reported separately, and `reasoning_tokens` sits beside `output_tokens` because agents disagree on whether one includes the other. Null means not reported, never zero. A capture over 32 MB is read from its end only (`partial: true`). The figures are the agent's own: `cost_usd` for Claude on a subscription is an estimate at API prices, not a bill. For a continuation, Codex and Claude report the session so far, not the new turn (measured), so Cempala subtracts the parent run's total and reports the continuation's own share. Where the parent's total cannot be known (its usage was never recorded, or it was stored by 0.9.0 and was itself a continuation), the figures include the earlier turns and carry `cumulative: true`. Turn counts are reported as the agent gives them. OpenCode and Antigravity continuations are reported as their captures say; whether those include earlier turns has not been measured. A completed `review` task also carries its parsed `review` (or `review_error`). | FR-7 |
| `list_tasks` | Find tasks without knowing their ids — filter by `status`, `assigned_to`, `created_by`, `since`; newest first, paged with `next_cursor`. The way back to a dispatch whose reply was lost to a client-side timeout. Read-only. Each row carries the task's stored `usage` (see `check_task`), or null until it has been recorded. A run cancelled by `cancel_task` is recorded when it is next collected. | — |
| `cancel_task` | Stop a task and its process tree. Two facts are reported separately: `cancelled` (the task is closed as cancelled) and `terminated` (the process tree is *known* to be gone — on macOS/Linux every member of its process group, not just the leader). It never signals a pid whose OS start time doesn't match the one recorded at launch, since a stored pid can be reused by an unrelated process. When termination can't be confirmed (e.g. a Windows shim that already exited, orphaning its agent), the request is recorded and the task reported `running` with `cancel_requested: true`; whatever settles it later — including the agent's own `complete_task` — records it as cancelled with any late output attached, while `terminated` stays false because nobody saw it stop. A finished task keeps its result. Cancelled tasks are stored as `failed` with `cancelled: true`, so a database shared with an older Cempala stays valid. | — |
| `continue_task` | Send a follow-up turn to the **same agent session** a finished task ran in, so the agent keeps its context instead of being told everything again. Runs in the original task's agent and folder, and goes through `dispatch`, so the denylist, the trust boundary, the one-hop limit and the sandbox all apply again. It can never be looser than the original: `allow_network`, `read_only` and `allowed_tools` default to the original's and can only narrow (`continuation_widens` otherwise). A continuation of an isolated task re-judges the original repository's root and git directory, which its commits land in, so a repository denylisted or un-approved since the first run is refused (`worktree_repo_not_allowed`). One run per session at a time: while a continuation of that session is still pending or running, another is refused with `session_busy`. The database enforces this, not just a check beforehand: triggers (and a unique index, once the data allows one) admit one active row per session, so two continuations started at the same moment — from one server or two — cannot both resume it. An older Cempala sharing the database is held to the same rule, but it does not know this refusal: where the newer build answers `session_busy` (or `duplicate`, for an exact keyed retry), an older one losing that race reports a generic error. Upgrade every Cempala registered against the database to keep those answers. A settled task is not taken as proof that its agent exited, either: a run is settled from the final event in its output, and an agent can call `complete_task` and carry on. So `session_busy` is also the answer while an earlier run's agent process, or the launcher in front of it, is still alive. This is best effort: a process counts only when its start time matches the one recorded at launch, so a reused pid does not block a session, but neither does a run with no recorded start time; a background job the agent left behind does not count; and an older Cempala sharing the database does not make this check. `cancel_task` on that task stops the process, except a Windows agent whose launcher has already exited, which has to be stopped by hand. Resume was measured on every agent: each kept its context, and each was bound by the restrictions it was resumed with, not the ones its session started with. Codex resumes via `codex exec resume` with the sandbox set by `-c sandbox_mode`, Claude via `--resume`, Antigravity via `--conversation`, OpenCode via `--session`. | — |
| `diff_worktree` | What a worktree-isolated task changed, without a shell in the worktree: the net change from the worktree's base commit to what is there now, covering its commits, its uncommitted edits and new files it has not added. Each file comes with its status (`added`, `modified`, `deleted`, `renamed`, `untracked`, …), line counts, whether it is binary and whether any of its change is still `uncommitted`. Also returned: the commits made (up to 50), the totals, and `has_uncommitted` (compared with the worktree's `HEAD`). `include_patch` adds a unified patch, untracked files included, capped by `max_patch_chars` (default 20,000, at most 200,000); `patch_truncated` says when it was cut or a file was left out. Untracked files are read by Cempala itself, and only when a patch is asked for (so their line counts and `binary` are known only then): regular files up to 1 MB, never through a link (a hard link included), and never a FIFO or device. Edits hidden from git by `assume-unchanged` or `skip-worktree` flags are shown: the flags are cleared in Cempala's private index copy, never the agent's own (a `skip-worktree` file missing from disk is a sparse checkout's and is left out). On Windows, a directory link or junction anywhere above a file the read would cover is refused with `link_in_worktree`, because git for Windows reads through a junction to files outside the worktree, and making one needs no privilege. Every list git produces is read up to a size cap, so `files_truncated` can be set before 500 files; `totals` then count only what was read. Meant to be safe while the task runs: it reads through a private copy of the index, so it never takes the agent's index lock, and it never fetches objects (a partial clone's missing ones stay missing). The answer comes from several git commands, so a tree that is changing can give a mix of two moments. It runs no program the repository configures: on top of the hooks, fsmonitor and filters every Cempala git command switches off (filters defined in a worktree's own `config.worktree` included), it passes `--no-ext-diff` and `--no-textconv`, turns off `log.showSignature`, and never looks inside submodules. The work tree is pinned on the command line, so a `core.worktree` setting cannot point the read elsewhere. Once the worktree is removed, or is no longer the one Cempala made (a link, say), it reads the task's branch instead: exactly `refs/heads/<branch>`, in the same repository it was made from. That is committed work only, with `source: "branch"` and `has_uncommitted: null`. A task recorded before worktree identity was stored is read neither way. | — |
| `review` | **Pilot.** Have another agent review a change and get its findings back in a fixed shape: `review.findings` (each with `severity` P0/P1/P2, `file`, `line`, `title`, `detail`, most severe first), `review.summary` and `review.verdict` (`approved` / `not_approved`; `consistent: false` flags an approval that still lists a P0 or P1). It reviews either a finished worktree-isolated task's change (`task_id`, the same change `diff_worktree` reports; refused while another run, such as a continuation, is still working in that worktree) or a directory's working tree against a commit (`cwd`, and `base`, default `HEAD` for the uncommitted changes). Only what is under that directory is included. The change, bounded, goes into the reviewer's prompt between data markers, file names and commit messages included. The reviewer runs in that directory, so it can read the surrounding code. It always runs read-only and with `allow_network: false`, which means what that gives each agent (see the table under *What `allow_network` actually buys you*; MCP servers in an agent's own configuration are outside it). An agent it cannot be applied to at all is refused before launch: Antigravity with `network_unenforceable`, and an OpenCode whose version cannot be verified with `read_only_unsupported`. No change is collected from a place the trust boundary would refuse now: the directory, its repository root, its git directories, and any object store the repository borrows from through git alternates must all be inside it. An object store, or a link inside one, that resolves into the work tree under review (outside its git directory) is refused with `store_in_worktree`, since an agent could swap it while it is read. A dotfiles repository at your home folder is refused even through an approved folder inside it, and a task's repository is judged again rather than taken from when it ran. (Git still reads the repository's configuration to find those places.) `previous_review_id` continues an earlier review in the reviewer's own session, with the change as it stands now, which must be in the same place. The reviewer is asked to end its reply with its JSON answer between two marker lines, `BEGIN-REVIEW-<value>` and `END-REVIEW-<value>`. The value is derived from the whole prompt, the change included, so nothing in the change, and nothing the reviewer quotes from it, can carry it. Only a marked answer that ends the reply is read; a code fence around the whole marked block is fine. A reply that doesn't end that way still comes back as `result`, with `review: null` and `review_error`. (Reviews started by older builds are read by the JSON block that ends the reply.) At the wait timeout it returns `running`, and `check_task` parses the verdict once the review has completed (a failed review is returned as raw output). Judged like any dispatch, so the prompt denylist also sees the patch, and a change containing a denylisted pattern is refused. A `request_key` retry returns the original only while the change is unchanged: the change is collected again first, so a changed change is `request_key_conflict` and a reverted one `nothing_to_review`. The comparison covers the change as collected, which is bounded, so an edit only beyond the patch cap is not seen. It also covers the prompt Cempala builds around the change, so a retry across a Cempala upgrade that changed that prompt is `request_key_conflict` too. | — |
| `remove_worktree` | Clean up after a `dispatch` or `create_task` with `isolation: "worktree"`. That option runs the agent in a new git worktree, on a new branch `cempala/<task>` made from the repository's `HEAD`, under `~/.cempala/worktrees/`, so its edits never touch your working tree; the result's `worktree` names the path, branch and base commit to review and merge. The trust boundary judges, *before* anything is made, the original folder, the repository root (a worktree is a checkout of the whole repository), the repository's git directory, and the worktrees folder itself. So a repository on a denylisted or unapproved path, or one containing a denylisted folder such as a dotfiles repository at your home folder, gets no worktree. Git hooks and `core.fsmonitor` are switched off for every git command Cempala runs, and git runs with Cempala's inherited `GIT_*` environment variables removed, so a stray `GIT_DIR` cannot point it at another repository. Checkout filters such as git-lfs still run when the worktree is made. Their commands come from git configuration, and that includes the repository's own `.git/config`, so treat a repository whose `.git/config` you did not write like any other code you are about to run. Uncommitted changes in your tree are not carried over. With `create_task` the worktree is made when the task is created, so the delivered agent and anyone who claims it by hand both work there. `continue_task` on an isolated task runs in the same worktree, and refuses once it has been removed (its branch still holds the work). A worktree made for a run that is then refused, such as by the prompt denylist, is deleted again with its branch. `remove_worktree` refuses while any task in that worktree is active, or while a recorded process may still be running there (`force` discards changes; it does not kill — `cancel_task` does that). It also refuses ignored files and commits only a detached `HEAD` reaches unless `force`, and it never touches a folder that is no longer the worktree it made. Otherwise it refuses a worktree with uncommitted changes unless `force`, and keeps the branch unless `delete_branch`; even then it uses git's safe delete, which refuses an unmerged branch unless `force`. | — |
| `approve_path` | Persist a path outside the home into `approved_paths`. Denylisted paths cannot be approved. | FR-7a |

Every call is logged to `audit_log` with timing, args, and a short result summary. A reaper (FR-17) runs on every tool call and clears `running` tasks that are over 30 minutes old and no longer live, recording what actually happened rather than blanket-failing them. A dead process ID on its own is deliberately not treated as a failed task: on Windows the agent CLIs run behind a launcher shim, so the recorded PID can die while the agent works on and finishes.

**Five code paths settle a task** — `dispatch`'s in-wait branch, its background reconcile, its orphan watcher, `check_task` and the reaper — and they all apply one rule, in one function, because near-copies of it had drifted before. A run's `stderr` is read whenever it failed *or* came back with nothing to say, since an empty answer is exactly when stderr is the only thing that can explain the outcome. And an agent that states on stderr that it deliberately produced no output is recorded as `failed`, whatever its exit code claimed — that isn't cempala inventing a verdict, it's reading one the CLI gave in prose instead of in its JSON.

## Trust & safety model

- **Default trust boundary** = your home directory (`os.homedir()`), zero config. (FR-11)
- **Baseline denylist** of sensitive roots under home (`.ssh`, `.aws`, `.gnupg`, `.docker`, `.config/gh`, browser credential stores, etc.) is **always** applied. Your `config.toml` can only *add* entries. (FR-11a)
- **Outside-home paths** return `needs_approval`, not an error. The calling agent relays this to the human; only after a `approve_path` call does a retry succeed. (FR-11b / FR-11c)
- **Cwd that is a strict ancestor of a denylist root** (e.g. `cwd: "~"`, which contains `~/.ssh` as a subpath) also returns `needs_approval`, with `reason: "ancestor_of_denylist"`. The escalation here is *not* `approve_path`; the home directory cannot be approved as a whole, so `canApprove` rejects it. Instead you **narrow the cwd** to a project subdirectory. This is symmetric to the "denylist wins" rule: a cwd broad enough to contain a denylist subpath would let the child reach it, so the trust boundary forces explicit human confirmation rather than silently allowing the broad scope.
- **Even `approve_path`** refuses denylisted paths and their ancestors. No escalation path lets a denylisted path become approved. (AC-10)
- **Path containment** uses one canonicalization routine (resolve symlinks and, on Windows, 8.3 short names; absolutize, normalize, Windows case-fold, then `X === Y || X.startsWith(Y + sep)`). Sibling-prefix matches like `D:\clients\acme2` against root `D:\clients\acme` are excluded. (AC-11)
- **A `cwd` that reaches a denylisted root through a symlink** is still denied, because canonicalization resolves it before matching — so pointing a symlink at `~/.ssh` and dispatching into it does not get past the check. On Windows the same goes for an 8.3 short name (`SSH~1` for `.ssh`): canonicalization uses the OS's own path resolution, which expands it. Versions before 0.8.0 did not, and a short name got past the denylist. Trailing dots and spaces, which Windows drops (`.ssh.` is `.ssh`), are stripped the same way. And the denylist also matches by *file identity* (volume and file ID), so a name the canonicalizer cannot map back, such as the machine's own admin share `\\localhost\c$\Users\you\.ssh`, is still the denylisted folder. Versions up to 0.8.0 let both of those through. Note the scope: cempala validates the `cwd` it is given. It does not scan the tree below an approved directory, and it cannot stop an already-running agent from following a symlink it finds there. (AC-12)
- **Sandbox scope** is set per agent CLI per dispatch:
  - Codex: `--sandbox workspace-write` (with `-c sandbox_workspace_write.network_access=true` only when `allow_network: true`). Egress is **OS-sandbox-enforced**.
  - Claude: `--tools "<baseline + WebFetch + WebSearch if allow_network>"`, plus `--disallowedTools "WebFetch,WebSearch"` only when `allow_network: false`. The web tools are removed, but Claude's `Bash` can still `curl`, so the dispatch result reports this honestly as `network_enforcement: "tools_only"` rather than the stronger `"sandboxed"` (which only Codex gets).
  - Antigravity: `--sandbox --mode accept-edits --add-dir <cwd>`. **`allow_network: false` cannot be enforced here**, and the result says so — see below. Its `--print-timeout` is also raised from agy's 5-minute default to the reaper's 30-minute window: agy is the only configured CLI that kills its own run on a clock, and at the default an Antigravity task would stop early while cempala went on tracking it.
  - OpenCode: `opencode run --format json` with a per-dispatch runtime permission policy. It denies questions, plan transitions, paths outside the validated workspace and nested subagents; `webfetch` and `websearch` are denied when `allow_network: false`. Its `Bash` tool can still make direct network requests, so the result honestly reports `network_enforcement: "tools_only"`, not `"sandboxed"`.
- **`--add-dir` is forbidden in `config.toml`** for every configured CLI. It's the documented escape hatch from the cwd-anchored scope, and any config that introduces it is rejected at load time. Cempala also rejects `--dangerously-skip-permissions` wherever present, plus OpenCode's `--auto`, so configuration cannot bypass its runtime permission policy.
- **The prompt the agent runs is the prompt you sent.** Codex, Claude and OpenCode read it from stdin, never from the command line, so a Windows `.cmd` shim cannot cut it at a line break or expand a `%SECRET%` from your environment into it. Anything still on a command line that a shim would corrupt is refused before launch (`prompt_transport`).
- **One hop, by either route.** An agent Cempala started cannot start another one: its `dispatch` is refused (`nested_dispatch`) and its tasks are recorded, not delivered.
- **Read-only runs are enforced, or refused.** Pass `read_only: true` to `dispatch` or `create_task` for work that should only look. The result's `read_only_enforcement` says how writes are blocked, the same way `network_enforcement` reports network:

  | Agent | How | `read_only_enforcement` |
  |---|---|---|
  | `codex` | `--sandbox read-only`; the OS sandbox refuses every write | `"sandboxed"` |
  | `claude` | only the `Read` tool exists; `Write`, `Edit` and `Bash` are removed and denied | `"tools_only"` |
  | `antigravity` | `--mode plan` | `"tools_only"` |
  | `opencode` | an allowlist policy: everything denied except `read`, `glob`, `grep` and `list` (measured on 1.18.29 and 2.4.2) | `"tools_only"` |
  | `opencode`, version Cempala can't read | can't be vouched for, so refused before launch (`read_only_unsupported`) | — |

  Each row was measured, not assumed: each agent was asked to create a file, restricted and unrestricted, and only the unrestricted runs wrote it. `codex` with `read_only` and `allow_network` together is refused too, because its read-only sandbox has no verified network switch.
- **Cancel never kills a stranger.** A stored process ID can be reused by an unrelated program once the agent exits. `cancel_task` signals a process only with evidence it belongs to the task — the `CEMPALA_TASK_ID` marker every launched agent carries, an exact OS start-time match recorded at launch, or a live handle — and otherwise reports `terminated: false` instead of guessing. On macOS and Linux it stops the whole process group, not just the leader.

  Cempala's own baseline does pass `--add-dir <cwd>` for Antigravity, and that is the opposite of an escape hatch — see below.

### Why Antigravity gets `--add-dir` when config may not

Codex and Claude take their working directory from the process: `spawnDetached({ cwd })` is the single mechanism, and a relative path in a prompt resolves there. **agy does not work that way.** It has a *workspace* concept separate from the process cwd, and with no workspace set it falls back to its own scratch directory.

Measured against agy 1.1.12: a dispatch with `cwd: <project>` asking for `./out.txt` wrote to `~/.gemini/antigravity-cli/scratch/out.txt`. The work silently landed somewhere the caller never looks, and the cwd-anchored scope — which cempala had validated the cwd for — simply did not apply to that agent.

So the baseline passes `--add-dir <the validated cwd>`. The flag stays forbidden in `config.toml`, and there is no contradiction between the two: the forbidden list is applied to *config-supplied* argv, where `--add-dir /` would **widen** scope past the validated cwd. In the baseline the argument **is** the validated cwd, so it **narrows** agy from "my scratch dir, wherever that is" down to exactly the directory cempala checked against the trust boundary and the denylist. Forbidden from config, required in the baseline, for one reason: the cwd is cempala's to set and nobody else's to change.

### What `allow_network` actually buys you, per agent

A `dispatch` that reached the point of spawning — a `completed`, `failed` or `running` result — carries a `network_enforcement` field. It describes what was *applied*, not what was *asked for*:

| Agent | `allow_network: false` | `allow_network: true` |
|---|---|---|
| `codex` | `"sandboxed"` — OS sandbox blocks egress | `"allowed"` |
| `claude` | `"tools_only"` — web tools removed, but `Bash` can still `curl` | `"allowed"` |
| `opencode` | `"tools_only"` — web tools and external paths denied, but Bash can still make network requests (2.x: run `--standalone`, see below) | `"allowed"` |
| `antigravity` | `"not_enforceable"` — **the request could not be applied** | `"allowed"` |

**OpenCode 2.x needs `--standalone`.** Cempala gives OpenCode its permission policy (web tools, external paths and subagents denied) through `OPENCODE_CONFIG_CONTENT`. OpenCode 2.x runs a background service, and `opencode run` connects to it by default, so the configuration is whatever that service already loaded and the variable is never read. Measured on 2.4.2, without `--standalone` even `"*": "deny"` didn't stop a write. With `--standalone`, which gives the run a private server, the policy applies: `"*": "deny"` blocked every write and `webfetch: "deny"` blocked fetching. Cempala reads the version from `opencode --version` once per server and passes `--standalone` on 2.x. 1.x is run as before (re-measured on 1.18.29: the policy applies, and with `webfetch` denied it never fetched, though `bash` remains), and an unreadable version gets the cautious answer: `"not_enforceable"`, read-only refused, and a warning from `cempala --doctor`.

One more thing 2.x needed: the child's `PWD`. Bun changes a child's working directory but not the `PWD` it inherits, and OpenCode 2.x trusts `PWD`, so it treated the Cempala server's directory as the project. Cempala now sets `PWD` to the task's directory for every agent it starts.

Antigravity gets a fourth label because `agy` exposes no argv-level network switch: it has no counterpart to Codex's `network_access` config key or Claude's `--tools` / `--disallowedTools`. Its network reach is governed by the `read_url` and `execute_url` permissions in *your own* agy settings, which Cempala neither reads nor writes. `--sandbox` is still applied — it confines the commands the agent *runs* (`sandbox-exec` on macOS, `nsjail` on Linux, AppContainer on Windows) — but that isn't a guarantee about the agent's own reach, so it doesn't earn the `"sandboxed"` label.

The dispatch still runs. Reporting `"sandboxed"` here would be the one failure this label set exists to prevent: a caller reading a guarantee that nothing in the command line backs up. If an Antigravity dispatch must be offline, set it in agy's own permissions.

### Antigravity and shell commands

`--mode accept-edits` lets agy read and write files in the dispatch cwd, the same way `--permission-mode acceptEdits` does for Claude. **Shell commands are a different matter.** In headless mode agy auto-denies any tool needing a permission it cannot prompt for, and it does so quietly: the run exits `0`, reports `status: "SUCCESS"`, returns an empty answer, and writes the only explanation to stderr.

Cempala reports that as a **failure**, with the reason attached:

```
status: "failed", exit_code: 1
result:  jetski: no output produced — a tool required the "command" permission
         that headless mode cannot prompt for, so it was auto-denied. Add an
         allow-rule under permissions.allow in settings.json …
```

That is not cempala overruling the agent. The agent said it produced no output — it just said so in prose on stderr rather than in its JSON envelope, and a run that announces it did nothing did not succeed. It's the same principle already applied to Claude's `is_error: true` alongside a zero exit.

The match is deliberately narrow, and only fires on that explicit did-nothing statement. An empty answer on its own stays `completed`: a prompt whose whole effect is a file edit can legitimately return no prose, and failing that would be its own misreport.

If you want Antigravity dispatches to run shell commands, add an allow-rule under `permissions.allow` in `~/.gemini/antigravity-cli/settings.json`. Cempala will **not** pass `--dangerously-skip-permissions` to get around this — it's on the FR-14 forbidden list, and a `config.toml` that tries to add it is rejected at load time. Which tool agy reaches for isn't always predictable, so a prompt phrased toward file edits ("create the file at …") tends to work where one phrased toward the shell ("run a command to …") gets denied.

### Known gaps

These are known and planned; [ROADMAP.md](ROADMAP.md) has the details.

- **`approve_path` relies on the calling agent asking you first.** Nothing in the code checks that a person confirmed the path, and an agent Cempala started can call it too. Moving approval to a command only you run is planned.
- **Worktree create and remove use an older git filter check** than `diff_worktree`'s reads. It covers the repository's own config, but may miss unusual driver names. Bringing them in line is planned.
- **A new OpenCode major version is assumed to behave like 2.x.** Its policy and read-only enforcement are reported as measured, though only 1.x and 2.x were. Treating unmeasured majors as unverified is planned.
- **`review` refuses some repository layouts.** These are a git directory or object store inside the checkout.

## Configuration

`~/.cempala/config.toml`:

```toml
[server]
db_path = "~/.cempala/cempala.db"
output_dir = "~/.cempala/outputs"
# output_retention_days = 30   # delete finished tasks' captured output after N days; 0/absent keeps it forever
# worktree_retention_days = 14 # remove CLEAN worktrees N days after their tasks finish; branches are always kept

[trust]
# home_root defaults to os.homedir() when omitted
denylist = ["~/.ssh", "~/.aws"]  # add to the compiled baseline; cannot subtract

[dispatch]
default_wait_seconds = 120
max_wait_seconds = 600
allow_network_default = false

[dispatch.denylist]
patterns = ["rm -rf", "sudo ", "curl | sh"]  # add to the compiled baseline

[agents.codex]
exec_command = ["codex", "exec"]
sandbox_args = ["--sandbox", "workspace-write"]

[agents.claude]
exec_command = ["claude", "-p"]
permission_args = ["--permission-mode", "acceptEdits"]

[agents.antigravity]
exec_command = ["agy", "-p"]
sandbox_args = ["--sandbox"]
permission_args = ["--mode", "accept-edits"]

[agents.opencode]
exec_command = ["opencode", "run"]
# The model is the one configured in OpenCode itself, as for every agent.
```

All paths may use `~/`; `config.ts` expands them against `os.homedir()` on read. The file's denylist arrays are starting points. The compile-time baseline is unioned on top and cannot be weakened by trimming.

**Output files stay bounded in what Cempala reads, and optionally in what it keeps.** Each run's stdout, stderr and prompt are captured under `output_dir`. To find a run's verdict, Cempala reads only the tail of a capture (the last 8 MiB of stdout, 64 KiB of stderr), since every agent puts its verdict at the end. Recording usage is the exception: a finished run's stdout is read whole when it is up to 32 MiB (usage can be reported step by step), else its last 8 MiB. Once usage is final it is stored and reused; while it is provisional, `check_task` reads the capture again only when its size or modification time has changed. Retention, and the stale-task sweep, each read at most 64 MiB of captures per pass. A result returned to the caller is capped at 256 Ki characters, with a note pointing at `output_file` when it was cut. Captures are kept forever by default, because they're the only full record of what an agent said. Set `output_retention_days` to have the reaper delete those of tasks that finished more than that many days ago, a batch at a time and only inside `output_dir`. Task rows keep their results, and the audit log is never pruned.

**Worktrees are kept until you remove them, unless you opt in.** With `worktree_retention_days` set, the reaper (at most every ten minutes) removes the worktree of an isolated task once every task in it finished more than that many days ago. It removes a worktree only when nothing would be lost, and it never touches a branch. That rules out uncommitted changes, ignored files (a `.env` can be the only copy), commits that only a detached `HEAD` reaches, and a process that may still be running there. On Windows, Cempala identifies the real agent behind an npm `.cmd` launcher when it starts, so an agent that outlives its launcher is still recognised, however quiet it is. It only acts inside `~/.cempala/worktrees`, so every commit stays on its branch; anything it skips is left for `remove_worktree`. `cempala --doctor` reports how many worktrees are still on disk.

For safety, `sandbox_args` and `permission_args` are accepted only for backward-compatible configuration parsing; dispatch ignores their values and always applies Cempala's fixed per-agent sandbox and permission baseline. `exec_command` is the configurable command prefix, and there is no other dispatch setting: every agent runs with its own configured model.

The dispatch agent ids are `codex`, `claude`, `antigravity` (binary: `agy`) and `opencode` (binary: `opencode`). Those are the names you pass as `target_agent`; executable names stay in `exec_command`.

## Development

Planned work and open follow-ups are in [ROADMAP.md](ROADMAP.md).

```sh
bun install
bun run start               # run the server (for manual testing)
bun run typecheck           # tsc --noEmit
bun run test                # unit tests (bun test test/unit)
bun run test:install        # installer tests
bun run test:uninstall      # uninstaller tests
bun run test:integration    # exercises real Codex, Claude, and Antigravity CLIs
# Set CEMPALA_OPENCODE_INTEGRATION=1 to include the live OpenCode dispatch test
# (OpenCode on PATH, with a working provider and model configured in OpenCode).
bun run test:compat         # per-agent compatibility: re-run after upgrading any agent CLI
#   (OpenCode runs with the model configured in OpenCode itself)
bun run build               # compile a binary for this platform
```

**Re-run `bun run test:compat` whenever an agent CLI is upgraded.** It checks every installed agent against the real CLI:
- a multi-line, `%`-bearing prompt arrives byte for byte;
- read-only blocks a write while the same request without it writes, which shows the restriction did the work rather than a model refusing;
- session resume keeps context;
- the agent works in the task's directory.

This is the check that would have caught OpenCode 1 → 2 silently ignoring Cempala's policy.

Build all six platform targets, with a `checksums.txt` the installers can verify against:

```sh
bash scripts/build-all.sh
```

Targets: `bun-darwin-{arm64,x64}`, `bun-linux-{arm64,x64}`, `bun-windows-{arm64,x64}.exe`.

A cross-compiled binary can't be run on the build host, so a successful build says nothing about the artifact. Every installer-selected target must pass:

```sh
bash scripts/smoke-test.sh dist/cempala-linux-x64
```

That drives the real MCP protocol — handshake, `tools/list`, and a message round-tripped through SQLite — rather than just checking `--version`, since "the binary starts" isn't the interesting failure mode. It runs in a temp `HOME`, so it never touches your real `~/.cempala`.

The installers are the one piece the Bun suite can't reach, and they're also the first and last thing every user runs, so they have suites of their own:

```sh
bash scripts/test-install.sh
```

```sh
bash scripts/test-uninstall.sh
```

Both drive the real scripts in a throwaway `HOME` with stub agent CLIs — `test-install.sh` against a stubbed `curl` and a release fixture, `test-uninstall.sh` against a *real compiled* cempala, since the uninstaller delegates its two delicate steps to the binary and a stub would prove almost nothing. Both run every case under `/bin/bash` as well as the bash on your `PATH`. Running them under the *oldest* bash you support is the point, not a detail: macOS still ships bash 3.2, which is what `curl … | bash` gets there, and it differs from any bash you're likely to have locally — an empty array expanded under `set -u` is an error rather than nothing. CI runs both on macOS as well as Linux for exactly that reason.

The Windows installer has its own suite, run against a compiled binary:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/test-install.ps1 -Binary dist\cempala-windows-x64.exe
```

Each case runs the real `install.ps1` in a fresh Windows PowerShell 5.1, the version `irm … | iex` gets. The sandbox has a space in its home path, serves downloads from a release fixture, and uses stub agent CLIs. The cases cover:
- a fresh install;
- an idempotent re-run, including claude's "already exists";
- an upgrade while the old binary is running and locked;
- checksum failures that install nothing;
- native ARM64, and the x64 fallback for older pinned releases;
- quoted manual commands when an agent CLI is missing;
- cleanup of the old `%LOCALAPPDATA%` location.

It keeps the "user PATH" in a file and checks at the end that the real one in the registry was never touched. CI runs it on both Windows runners, x64 and ARM64.

The uninstaller suite leans hardest on the failure modes, because those are the ones that quietly do damage: an unwritable rc file, a CLI whose `mcp remove` fails, a config it can't parse, a binary too old to know the flags. Each asserts the non-zero exit and the partial-uninstall banner, plus binary retention where a retry needs it; the purge-after-failure cases additionally assert that the database survives. A cleanup that can't finish must never look like one that did.

`.github/workflows/verify.yml` runs the unit suite on Linux, macOS and Windows, both installer suites on Linux and macOS, and smoke-tests all six build artifacts on matching hardware. The binaries are built once and shipped to each runner, so what gets tested is the exact build output rather than a fresh per-platform rebuild. Some of the suite is meaningful only off Windows — the `spawnDetached` survival test is skipped there by design — so on a Windows machine, run the POSIX side in a Linux container before pushing:

```bash
docker run --rm -v "$PWD:/src:ro" oven/bun:1.3.14 bash /src/scripts/linux-check.sh
```

It installs git, then runs the typecheck, unit suite, a compiled-binary smoke test, `--doctor`, and both installer suites as a non-root user. Root can write read-only files, which would mask the uninstaller's failure cases.

Every test gets a 30-second timeout from `--timeout 30000`, which `bun run test`, CI and `linux-check.sh` all pass. That replaces Bun's 5 seconds. A bare `bun test` gets only the 5 seconds, because in Bun 1.3 neither a preload's `setDefaultTimeout` (it reaches only the first file) nor `bunfig.toml` can set it. When a test times out, `bun test` kills the processes it spawned, so on a slow runner a timeout looked like an agent that "failed" with exit 143.

## Architecture

- `src/index.ts`: MCP server entrypoint. Handles `--init`, `--doctor`, `--register-antigravity`, `--unregister-antigravity`, `--unregister-opencode`, `--remove-path-block`, `--version`, `--help`; otherwise starts the stdio MCP server.
- `src/register-opencode.ts`: the *removal* half of the OpenCode registration, and only that half. Adding is `opencode mcp add`, which is non-interactive, idempotent, and comment-preserving — when a CLI ships a working subcommand, using it beats reimplementing it. There is no `opencode mcp remove`, so this is a byte-level cut through the JSONC rather than a parse-and-reserialise: reserialising would strip the comments the installer was careful to keep. Refuses anything it cannot scan confidently.
- `src/register-antigravity.ts`: the `mcp_config.json` merge, and its inverse. Lives in the binary rather than in the two installers, because a correct JSON merge in bash means depending on `jq` or `python3`, and writing it twice — once in bash, once in PowerShell — is two implementations of one rule. Takes an advisory lock, verifies the file hasn't changed since it was read, and backs up before writing.
- `src/uninstall-path-block.ts`: removes the `PATH` block `install.sh` writes. Here rather than in `uninstall.sh` for the same reason — except that this block is *written* in bash, so the writer and the remover genuinely are in two languages. They cannot share code: `install.sh` is fetched over the network and executed directly, so it has no sibling files to source. A unit test reads `install.sh` and asserts the marker and body constants still match, and that assertion is the only thing keeping the two in step.
- `src/db/`: raw SQL schema + `bun:sqlite` client. No ORM. Schema changes are additive columns plus one trigger, applied in a single transaction, so an older Cempala sharing the database keeps working.
- `src/security/`: the ONLY path comparator (`paths.ts`), the ONLY trust-boundary decider (`trust-boundary.ts`), the ONLY denylist compiler (`denylist.ts`). Tool handlers consume these; they never re-derive.
- `src/platform/`: `paths.ts` for OS-correct filesystem locations; `spawn.ts` for the cross-platform spawn (stdin prompt delivery, the shim transport check), PID liveness, process identity and process-tree termination — the only place that kills anything.
- `src/tools/`: one handler file per MCP tool, plus the shared helpers they lean on — `agent-args.ts` for the spawn argv, `agent-output.ts` for parsing what an agent wrote and settling its outcome, `task-liveness.ts` for deciding whether a run is still going, `delivery-depth.ts` for the one-hop limit both launch routes share, `request-key.ts` for idempotent retries. Handlers always return `{ok, data} | {ok: false, error, code}`; `needs_approval` is `ok: true` with `data.status === "needs_approval"`, not a failure.
- `src/reaper.ts`: FR-17, the stale running-task sweep, piggybacked on every tool call.
- `src/doctor.ts`: `cempala --doctor`. Reads, never repairs: the database is opened read-only, and every command it runs is time-bounded in a private temp directory.
- `src/audit.ts`: FR-8, the append-only `audit_log` writer.
- `scripts/`: `install.sh` / `install.ps1` and `uninstall.sh` / `uninstall.ps1`, each pair self-contained so it can be run straight from a URL; `build-all.sh` for the six platform targets; `smoke-test.sh` for the per-platform check CI runs against workflow build artifacts; and `test-install.sh` / `test-uninstall.sh`, the suites for the two scripts Bun can't reach.

## The name

In Indonesian *wayang* theatre, the **cempala** is the small wooden mallet the puppeteer taps to cue the musicians and signal a change of scene. Here it plays the same role: a quiet cue that gets one agent to act on another's behalf.

## Disclaimer

Cempala is an independent project by theLabs. It is not affiliated with, endorsed by, or sponsored by Anthropic, OpenAI or Google. Claude and Claude Code are products of Anthropic; Codex and Codex CLI are products of OpenAI; Antigravity is a product of Google. Those names and trademarks belong to their respective owners, and are used here only to describe the tools Cempala works with.

## License

See [`LICENSE`](LICENSE).

<div align="center"><sub>© 2026 theLabs · <a href="https://thelabs.id">thelabs.id</a> · Cempala, cue your agents.</sub></div>
