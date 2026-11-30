# scripts/install.ps1 -- cempala installer for Windows
#
# Per FR-18..FR-22. Non-interactive, idempotent, designed to be piped from
# `irm https://raw.githubusercontent.com/thelabs-id/cempala/main/scripts/install.ps1 | iex`.
#
# Steps:
#   1. $env:PROCESSOR_ARCHITECTURE -> maps to cempala-windows-{x64,arm64}.exe.
#   2. Invoke-WebRequest to download, Get-FileHash to verify checksum.
#   3. Install to %USERPROFILE%\.cempala\bin -- NOT AppData, see step 3 below.
#   4. $env:Path = "$env:USERPROFILE\.cempala\bin;$env:Path" in this session
#      AND [Environment]::SetEnvironmentVariable("PATH", ..., "User") for
#      persistence across future sessions.
#   5. Run cempala --init to write the default config if absent.
#   6. Detect claude / codex / opencode, run matching mcp add for each; print
#      the manual command for each not found. Antigravity has no `mcp add`, so
#      `cempala --register-antigravity` merges the entry into
#      %USERPROFILE%\.gemini\config\mcp_config.json instead.

$ErrorActionPreference = "Stop"

# --- 1. Detect architecture ---
#
# Windows on ARM gets the native windows-arm64 build: it is smoke-tested on
# a real windows-11-arm runner in CI, like every other installer-selected
# asset.
#
# The OS architecture is asked for, not the shell's: an x64 PowerShell
# running under emulation on an ARM64 machine reports PROCESSOR_ARCHITECTURE
# = AMD64. That would only mean the (working, emulated) x64 build, so when
# the OS cannot be asked the environment variable is the fallback.
#
# $env:CEMPALA_INSTALL_ARCH (x64 or arm64) overrides the detection: to install
# the x64 build on an ARM64 machine on purpose, and for scripts/test-install.ps1.
$osArch = $env:CEMPALA_INSTALL_ARCH
if (-not $osArch) {
  try { $osArch = [string][System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture } catch { }
}
if (-not $osArch) { $osArch = $env:PROCESSOR_ARCHITECTURE }
switch ($osArch) {
  "X64"    { $arch = "x64"; break }
  "AMD64"  { $arch = "x64"; break }
  "Arm64"  { $arch = "arm64"; break }
  default {
    Write-Error "error: unsupported architecture: $osArch"
    exit 1
  }
}
$asset = "cempala-windows-${arch}.exe"
Write-Host "-> detected platform: windows-${arch}"

# --- 2. Locate the GitHub release tag ---
if (-not $env:CEMPALA_VERSION) { $env:CEMPALA_VERSION = "latest" }
$repo = "thelabs-id/cempala"
if ($env:CEMPALA_VERSION -eq "latest") {
  $releaseUrl = "https://github.com/${repo}/releases/latest/download"
} else {
  $releaseUrl = "https://github.com/${repo}/releases/download/${env:CEMPALA_VERSION}"
}

$tmpdir = Join-Path $env:TEMP ("cempala-install-" + [Guid]::NewGuid().ToString("N").Substring(0, 8))
New-Item -ItemType Directory -Path $tmpdir -Force | Out-Null

try {
  # checksums.txt first: it lists what this release actually ships. Releases
  # before v0.4.0 (reachable with CEMPALA_VERSION) have no native ARM64
  # build, so an ARM64 machine pinned to one gets the x64 build instead,
  # which Windows on ARM runs under emulation.
  Invoke-WebRequest -Uri "${releaseUrl}/checksums.txt" -OutFile "${tmpdir}\checksums.txt" -UseBasicParsing
  $checksumLines = Get-Content "${tmpdir}\checksums.txt"
  if ($arch -eq "arm64" -and -not ($checksumLines | Where-Object { $_ -match "\s\*?cempala-windows-arm64\.exe$" })) {
    $arch = "x64"
    $asset = "cempala-windows-x64.exe"
    Write-Host "-> $env:CEMPALA_VERSION has no native windows-arm64 build; installing the x64 build (runs under emulation)"
  }
  Write-Host "-> downloading $asset ($env:CEMPALA_VERSION)"
  Invoke-WebRequest -Uri "${releaseUrl}/${asset}" -OutFile "${tmpdir}\${asset}" -UseBasicParsing

  # --- Verify the binary against checksums.txt BEFORE doing anything with it. ---
  Write-Host "-> verifying sha-256"
  $expected = $null
  foreach ($line in $checksumLines) {
    if ($line -match "^[a-f0-9]+\s+\*?${asset}$") {
      $expected = ($line -split '\s+')[0]
      break
    }
  }
  if (-not $expected) {
    Write-Error "error: no checksum found for ${asset} in checksums.txt"
    exit 1
  }
  $actual = (Get-FileHash -Path "${tmpdir}\${asset}" -Algorithm SHA256).Hash.ToLower()
  if ($expected -ne $actual) {
    Write-Error "error: sha-256 mismatch for ${asset}`n  expected: $expected`n  actual:   $actual"
    exit 1
  }
  Write-Host "  [ok] checksum verified"

  # --- 3. Install to %USERPROFILE%\.cempala\bin ---
  #
  # NOT %LOCALAPPDATA%. That was the original location and it is actively
  # broken for the thing cempala exists to do: some agent clients run their
  # MCP child processes with a redirected view of AppData\Local, so a binary
  # installed there is INVISIBLE to them. The symptom is baffling from the
  # outside -- the client reports the server as "failed", every manual check
  # passes, and the file is plainly on disk. What settles it is asking the
  # child itself: a `cmd /c if exist ...` inside the spawned process reports
  # NO for a path that unquestionably exists, and the launcher exits 3
  # (ERROR_PATH_NOT_FOUND).
  #
  # %USERPROFILE%\.cempala\bin is outside AppData and visible to those
  # children, and it matches what install.sh already uses on macOS and Linux,
  # so both installers now agree on where cempala lives.
  $binDir = Join-Path $env:USERPROFILE ".cempala\bin"
  New-Item -ItemType Directory -Path $binDir -Force | Out-Null
  $dest = Join-Path $binDir "cempala.exe"

  # Windows locks a running executable: it can be neither deleted nor
  # overwritten. Any agent currently holding cempala open as an MCP server owns
  # that lock -- which is the NORMAL case when upgrading, so a plain
  # `Move-Item -Force` fails with "Cannot create a file when that file already
  # exists" and takes the whole install with it. FR-22 says re-running has to
  # be safe, and that has to hold while cempala is in use, not only when it is
  # idle.
  #
  # A locked exe can still be RENAMED, so move the old one aside and drop the
  # new one into place. The running server keeps using the renamed file until
  # it exits, which is exactly what we want -- no need to kill anyone's session
  # to upgrade.
  if (Test-Path $dest) {
    $stale = "cempala.exe.old-" + [Guid]::NewGuid().ToString("N").Substring(0, 8)
    try {
      Rename-Item -Path $dest -NewName $stale -ErrorAction Stop
    } catch {
      Write-Error "error: could not replace $dest (in use and not renamable): $_"
      exit 1
    }
  }
  Move-Item -Path "${tmpdir}\${asset}" -Destination $dest -Force
  Write-Host "-> installed to $dest"

  # Sweep any superseded binaries left by earlier upgrades. They unlock once
  # the agent session holding them exits, so this is best-effort by design:
  # whatever is still in use simply gets cleaned up by the next run.
  Get-ChildItem -Path $binDir -Filter "cempala.exe.old-*" -ErrorAction SilentlyContinue | ForEach-Object {
    try { Remove-Item $_.FullName -Force -ErrorAction Stop } catch { }
  }

  # Clean up an install left by an earlier version in the old location, so a
  # stale binary can't shadow this one on PATH or linger as dead weight.
  $legacyBin = Join-Path $env:LOCALAPPDATA "Cempala\bin"
  if (Test-Path $legacyBin) {
    try {
      Remove-Item -Path (Join-Path $env:LOCALAPPDATA "Cempala") -Recurse -Force -ErrorAction Stop
      Write-Host "-> removed the previous install from $legacyBin"
    } catch {
      Write-Host "  ! could not remove the old install at $legacyBin (in use?); safe to delete by hand"
    }
  }

  # --- 4. PATH for this session AND future sessions ---
  $env:Path = "$binDir;$env:Path"

  # Read the current user PATH, drop any entry pointing at the old AppData
  # location, then prepend our bin dir and persist.
  #
  # $env:CEMPALA_INSTALL_USER_PATH_FILE is for scripts/test-install.ps1 ONLY:
  # it keeps the "user PATH" in a file, so the test suite never writes the
  # real one in the registry of whoever runs it.
  function Get-UserPath {
    if ($env:CEMPALA_INSTALL_USER_PATH_FILE) {
      if (Test-Path $env:CEMPALA_INSTALL_USER_PATH_FILE) { return [string](Get-Content -Raw $env:CEMPALA_INSTALL_USER_PATH_FILE).Trim() }
      return ""
    }
    return [Environment]::GetEnvironmentVariable("Path", "User")
  }
  function Set-UserPath([string]$value) {
    if ($env:CEMPALA_INSTALL_USER_PATH_FILE) { Set-Content -Path $env:CEMPALA_INSTALL_USER_PATH_FILE -Value $value -Encoding utf8; return }
    [Environment]::SetEnvironmentVariable("Path", $value, "User")
  }
  $userPath = Get-UserPath
  if (-not $userPath) { $userPath = "" }
  $entries = @($userPath -split ';' | Where-Object { $_ -ne "" -and $_ -ne $legacyBin })
  if ($entries -notcontains $binDir) {
    $newUserPath = (@($binDir) + $entries) -join ';'
    Set-UserPath $newUserPath
    Write-Host "-> added $binDir to user PATH (restart shells to take effect)"
  } elseif (($entries -join ';') -ne $userPath) {
    Set-UserPath ($entries -join ';')
    Write-Host "-> user PATH already contains $binDir (removed the stale entry)"
  } else {
    Write-Host "-> user PATH already contains $binDir"
  }

  # --- 5. cempala --init ---
  Write-Host "-> running cempala --init"
  & $dest --init

  # --- 6. Auto-register with claude / codex where present ---

  # Run a CLI and return its exit code + merged output.
  #
  # Takes the RESOLVED executable and a real argument array, rather than a
  # command string handed to cmd.exe. That matters now that we register an
  # absolute path: the install dir sits under the user's profile, so any
  # account with a space in its name produces a path that a hand-built
  # cmd.exe string would split in two. Passing an array lets PowerShell do
  # the quoting, which it gets right.
  #
  # Resolving the name first (Get-Command) also keeps the npm shims working:
  # `codex` is a .cmd, and calling its resolved path with & runs it correctly
  # without needing cmd.exe to walk PATHEXT for us.
  #
  # $ErrorActionPreference is dropped to Continue around the call. Redirecting
  # a native command's stderr wraps each line in a NativeCommandError, which
  # under the script-wide "Stop" is terminating -- so a CLI that merely prints
  # a warning to stderr would abort the whole installer instead of reaching
  # the error branch below. We need stderr, because that is where the CLIs
  # write "already exists".
  # Render an argument array as a copy-pasteable command line. The binary path
  # is absolute and may contain spaces, so any argument containing one has to
  # come back quoted or the printed fallback command would not work.
  function Format-CliHint {
    param([string[]]$CliArgs)
    ($CliArgs | ForEach-Object { if ($_ -match '\s') { '"' + $_ + '"' } else { $_ } }) -join ' '
  }

  # -NoStdin closes the child's input immediately. A cempala older than the
  # --register-antigravity flag does not reject it -- it falls through to
  # starting the stdio MCP server and reads stdin, which with a console
  # attached means waiting forever. Reachable whenever the newest release
  # predates the flag, and permanently for anyone pinning an old build with
  # $env:CEMPALA_VERSION. An empty pipeline gives it EOF at once.
  function Invoke-Cli {
    param([string]$Exe, [string[]]$CliArgs, [switch]$NoStdin)
    $prevEAP = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    try {
      if ($NoStdin) {
        $out = $null | & $Exe @CliArgs 2>&1
      } else {
        $out = & $Exe @CliArgs 2>&1
      }
      return [pscustomobject]@{ ExitCode = $LASTEXITCODE; Output = (($out | Out-String).Trim()) }
    } finally {
      $ErrorActionPreference = $prevEAP
    }
  }

  function Register-Agent {
    param([string]$Name, [string[]]$AddArgs, [string[]]$RemoveArgs)
    $cmd = Get-Command $Name -ErrorAction SilentlyContinue
    if (-not $cmd) {
      Write-Host "  ! $Name not found on PATH. To register cempala manually once $Name is installed, run:"
      Write-Host "      $Name $(Format-CliHint $AddArgs)"
      return
    }
    $exe = $cmd.Source

    Write-Host "-> $Name found, registering cempala as an MCP server"
    $r = Invoke-Cli -Exe $exe -CliArgs $AddArgs

    # FR-22: re-running the installer must be safe. Not every CLI's
    # `mcp add` is idempotent -- `codex mcp add` updates in place and
    # exits 0, but `claude mcp add` exits 1 with "already exists" and has
    # no --force/--update flag. So for THAT failure specifically, remove the
    # existing registration and add it again. That also picks up a changed
    # command line on upgrade, which "already exists, skipping" would not.
    #
    # The match on the CLI's message is deliberately narrow. Reacting to any
    # non-zero exit would mean a transient failure (a locked config, a
    # permissions problem) causes us to DELETE a perfectly good registration
    # and then possibly fail to re-add it -- turning a working install into a
    # broken one. Leaving an existing registration untouched is always the
    # safe direction when we cannot identify the failure.
    if ($r.ExitCode -ne 0 -and $RemoveArgs -and $r.Output -match "already exists") {
      Invoke-Cli -Exe $exe -CliArgs $RemoveArgs | Out-Null
      $r = Invoke-Cli -Exe $exe -CliArgs $AddArgs
    }

    if ($r.ExitCode -eq 0) {
      Write-Host "  [ok] $Name mcp add succeeded"
    } else {
      Write-Host "  ! $Name mcp add failed (exit=$($r.ExitCode)) -- you may need to re-run it manually:"
      Write-Host "      $Name $(Format-CliHint $AddArgs)"
      if ($r.Output) { Write-Host "      $($r.Output)" }
    }
  }

  # Register the ABSOLUTE path, not the bare name `cempala`.
  #
  # A bare name makes the agent CLI resolve it through PATH at launch, and on
  # Windows a process gets a COPY of the environment when it starts. Install
  # cempala while Claude Code is already running and that process's PATH
  # predates the bin directory, so it cannot find the executable and shows the
  # server as "failed" -- with a working binary sitting on disk and a correct
  # registration. Nothing is wrong except where the client is looking.
  #
  # We know exactly where the binary was just placed, so there is no reason to
  # make the client rediscover it. An absolute path works regardless of PATH,
  # in any already-running client, forever.
  Register-Agent -Name "claude" -AddArgs @("mcp", "add", "cempala", "--scope", "user", "--", $dest) `
                                -RemoveArgs @("mcp", "remove", "cempala", "--scope", "user")
  Register-Agent -Name "codex"  -AddArgs @("mcp", "add", "cempala", "--", $dest) `
                                -RemoveArgs @("mcp", "remove", "cempala")

  # OpenCode's `mcp add` takes the same form and is idempotent -- it updates
  # an existing entry in place and exits 0, so the "already exists" retry
  # inside Register-Agent never fires for it. -RemoveArgs is passed only to
  # satisfy that retry path; `opencode mcp remove` does not exist, which is
  # also why the uninstaller calls `cempala --unregister-opencode` instead.
  #
  # Letting the CLI write the file is the point: OpenCode's config is JSONC,
  # and `opencode mcp add` keeps its comments and other servers intact.
  # OpenCode 2.x's `mcp add` writes a PROJECT config (an opencode.json in
  # the current directory) unless given --global; 1.x has no such flag and
  # always wrote the global config. Pass it only where OpenCode offers it.
  $ocAdd = @("mcp", "add", "cempala")
  if (Get-Command opencode -ErrorAction SilentlyContinue) {
    # Continue, not Stop, around a native call that may write to stderr --
    # the same reason Register-Agent relaxes it. A help probe must never be
    # what aborts the install.
    $prevEAP = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    try { $ocHelp = (& opencode mcp add --help 2>&1 | Out-String) } catch { $ocHelp = "" }
    finally { $ErrorActionPreference = $prevEAP }
    if ($ocHelp -match '--global') { $ocAdd += "--global" }
  }
  $ocAdd += @("--", $dest)
  Register-Agent -Name "opencode" -AddArgs $ocAdd `
                                  -RemoveArgs @("mcp", "remove", "cempala")
  # After upgrading on OpenCode 2.x, an older install's 1.x-layout entry
  # (mcp.cempala) sits beside the new mcp.servers.cempala; drop the stale one.
  # Never fatal: 2.x reads either layout.
  if ($ocAdd -contains "--global") {
    $pruneResult = Invoke-Cli -Exe $dest -CliArgs @("--prune-opencode-legacy") -NoStdin
    if ($pruneResult.Output) { Write-Host $pruneResult.Output }
  }

  # Antigravity has no `mcp add` subcommand -- `agy --help` lists agent,
  # changelog, help, install, models, plugin and update, and the docs say to
  # edit %USERPROFILE%\.gemini\config\mcp_config.json directly. cempala does
  # that merge itself so this script and install.sh do not each carry their
  # own copy of the rule; it preserves any servers already registered and
  # refuses to touch a config it cannot parse.
  #
  # Run unconditionally rather than only when `agy` is on PATH: the same file
  # is read by the Antigravity IDE, which many people install without the CLI.
  Write-Host "-> registering cempala with Antigravity"
  $agResult = Invoke-Cli -Exe $dest -CliArgs @("--register-antigravity", $dest) -NoStdin
  if ($agResult.Output) { Write-Host $agResult.Output }
  if ($agResult.ExitCode -ne 0) {
    Write-Host "  ! antigravity registration step failed; cempala is otherwise installed"
  }

  Write-Host ""
  Write-Host "[ok] cempala installed."
  Write-Host ""
  Write-Host "Next steps:"
  Write-Host "  - RESTART any Claude Code, Codex, Antigravity or OpenCode session that is"
  Write-Host "    already open, so it picks up the registration. Until you do, it will"
  Write-Host "    show cempala as failed."
  Write-Host "  - Then run '<cli> mcp list' to confirm cempala is connected (in"
  Write-Host "    Antigravity, type '/mcp' in the prompt, or check Settings ->"
  Write-Host "    Installed MCP Servers)."
  Write-Host "  - From any project under your home directory, dispatch or message the other agent."
  Write-Host "  - For paths outside your home, call approve_path after the human confirms."
  Write-Host ""
  Write-Host "  (cempala is on your PATH for new shells too, but the MCP registration"
  Write-Host "   points at the binary directly, so it does not depend on that.)"
  Write-Host ""
  Write-Host "To re-run this installer (e.g. to upgrade), it's safe -- the binary is"
  Write-Host "overwritten in place and the MCP registrations are idempotent."
} finally {
  if (Test-Path $tmpdir) {
    Remove-Item -Path $tmpdir -Recurse -Force -ErrorAction SilentlyContinue
  }
}
