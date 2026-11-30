# scripts/test-install.ps1 -- test suite for scripts/install.ps1 (Windows)
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts/test-install.ps1 -Binary dist\cempala-windows-x64.exe
#
# The counterpart of test-install.sh. Every case runs the REAL installer in a
# fresh Windows PowerShell 5.1 process (what `irm ... | iex` gets), inside a
# throwaway world:
#   - USERPROFILE, LOCALAPPDATA and TEMP point into a sandbox whose path has
#     a SPACE in it, as a user name can;
#   - downloads are served from a fixture "release" by an Invoke-WebRequest
#     function, which takes precedence over the cmdlet;
#   - claude / codex / opencode are stub .cmd files that log their arguments
#     (and claude answers "already exists" the second time, like the real one);
#   - the binary is a real compiled cempala, since the installer runs its
#     --init and --register-antigravity;
#   - the "user PATH" lives in a file (CEMPALA_INSTALL_USER_PATH_FILE), so
#     the suite NEVER writes the real one in the registry. It checks that too.
#
# Exits non-zero if any check failed.

param([Parameter(Mandatory = $true)][string]$Binary)

$ErrorActionPreference = "Stop"
$installer = Join-Path $PSScriptRoot "install.ps1"
$Binary = (Resolve-Path $Binary).Path
$script:checks = 0
$script:failed = @()
$realUserPathBefore = [Environment]::GetEnvironmentVariable("Path", "User")

function Check([string]$Name, [bool]$Ok, [string]$Detail = "") {
  $script:checks++
  if ($Ok) { Write-Host "  ok    $Name" }
  else { $script:failed += $Name; Write-Host "  FAIL  $Name $Detail" -ForegroundColor Red }
}

function Get-Sha256([string]$Path) { (Get-FileHash -Path $Path -Algorithm SHA256).Hash.ToLower() }

# A fresh world. Options: NoArm64 (release has no arm64 asset), BadSum
# (checksum does not match), NoSumLine (asset missing from checksums.txt),
# OcGlobal (opencode's `mcp add --help` offers --global), NoAgents.
function New-World([hashtable]$o = @{}) {
  $root = Join-Path $env:TEMP ("cempala install test " + [Guid]::NewGuid().ToString("N").Substring(0, 8))
  $w = [pscustomobject]@{
    Root = $root; Home = Join-Path $root "home dir"; Local = Join-Path $root "local"; Tmp = Join-Path $root "tmp"
    Release = Join-Path $root "release"; Stubs = Join-Path $root "stubs"; Log = Join-Path $root "calls.log"
    Urls = Join-Path $root "urls.log"; UserPath = Join-Path $root "userpath.txt"
  }
  foreach ($d in @($w.Home, $w.Local, $w.Tmp, $w.Release, $w.Stubs)) { New-Item -ItemType Directory -Force -Path $d | Out-Null }
  $assets = @("cempala-windows-x64.exe")
  if (-not $o.NoArm64) { $assets += "cempala-windows-arm64.exe" }
  $lines = @()
  foreach ($a in $assets) {
    Copy-Item $Binary (Join-Path $w.Release $a)
    $sum = Get-Sha256 (Join-Path $w.Release $a)
    if ($o.BadSum) { $sum = ("0" * 64) }
    if (-not $o.NoSumLine) { $lines += "$sum  $a" }
  }
  $lines += ("1" * 64) + "  cempala-linux-x64"
  Set-Content -Path (Join-Path $w.Release "checksums.txt") -Value $lines -Encoding ascii
  if (-not $o.NoAgents) {
    $log = $w.Log
    # claude: the second `mcp add` reports "already exists" and exits 1, as the real CLI does.
    Set-Content -Path (Join-Path $w.Stubs "claude.cmd") -Encoding ascii -Value @(
      "@echo off", "echo claude %*>>""$log""",
      "if ""%1 %2""==""mcp add"" if exist ""%~dp0claude.added"" (echo MCP server cempala already exists 1>&2 & exit /b 1)",
      "if ""%1 %2""==""mcp add"" echo.>""%~dp0claude.added""",
      "if ""%1 %2""==""mcp remove"" del ""%~dp0claude.added"" 2>nul",
      "exit /b 0")
    Set-Content -Path (Join-Path $w.Stubs "codex.cmd") -Encoding ascii -Value @("@echo off", "echo codex %*>>""$log""", "exit /b 0")
    $help = if ($o.OcGlobal) { "echo   --global  write the global config" } else { "echo   (no flags)" }
    Set-Content -Path (Join-Path $w.Stubs "opencode.cmd") -Encoding ascii -Value @(
      "@echo off", "if ""%3""==""--help"" ($help & exit /b 0)", "echo opencode %*>>""$log""", "exit /b 0")
  }
  # The runner: downloads come from the fixture release, then the real installer runs.
  $release = $w.Release; $urls = $w.Urls
  Set-Content -Path (Join-Path $root "run.ps1") -Encoding utf8 -Value @"
function Invoke-WebRequest {
  param([string]`$Uri, [string]`$OutFile, [switch]`$UseBasicParsing)
  Add-Content -Path '$urls' -Value `$Uri
  `$src = Join-Path '$release' (Split-Path `$Uri -Leaf)
  if (-not (Test-Path `$src)) { throw "404 Not Found: `$Uri" }
  Copy-Item `$src `$OutFile
}
& '$installer'
exit `$LASTEXITCODE
"@
  return $w
}

# Run the installer in the world; returns exit code and output.
function Invoke-Install($w, [hashtable]$extraEnv = @{}) {
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = Join-Path $env:SystemRoot "System32\WindowsPowerShell\v1.0\powershell.exe"
  $psi.Arguments = "-NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$(Join-Path $w.Root 'run.ps1')`""
  $psi.UseShellExecute = $false
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $psi.RedirectStandardInput = $true
  $vars = @{
    USERPROFILE = $w.Home; LOCALAPPDATA = $w.Local; APPDATA = (Join-Path $w.Home "AppData\Roaming"); TEMP = $w.Tmp; TMP = $w.Tmp
    HOME = $w.Home; CEMPALA_INSTALL_USER_PATH_FILE = $w.UserPath
    Path = "$($w.Stubs);$env:SystemRoot\System32;$env:SystemRoot;$env:SystemRoot\System32\WindowsPowerShell\v1.0"
  }
  foreach ($k in $extraEnv.Keys) { $vars[$k] = $extraEnv[$k] }
  foreach ($k in @("CEMPALA_VERSION", "CEMPALA_INSTALL_ARCH")) { if (-not $vars.ContainsKey($k)) { $psi.EnvironmentVariables.Remove($k) } }
  foreach ($k in $vars.Keys) { $psi.EnvironmentVariables[$k] = [string]$vars[$k] }
  $p = [System.Diagnostics.Process]::Start($psi)
  $p.StandardInput.Close()
  $out = $p.StandardOutput.ReadToEndAsync(); $err = $p.StandardError.ReadToEndAsync()
  if (-not $p.WaitForExit(240000)) { $p.Kill(); return [pscustomobject]@{ Code = -1; Out = "TIMEOUT" } }
  return [pscustomobject]@{ Code = $p.ExitCode; Out = ($out.Result + "`n" + $err.Result) }
}

function Remove-World($w) { Remove-Item -Recurse -Force $w.Root -ErrorAction SilentlyContinue }
function Calls($w) { if (Test-Path $w.Log) { Get-Content $w.Log } else { @() } }
function BinOf($w) { Join-Path $w.Home ".cempala\bin\cempala.exe" }

Write-Host "== fresh install (x64)"
$w = New-World @{ OcGlobal = $true }
$r = Invoke-Install $w @{ CEMPALA_INSTALL_ARCH = "x64" }
$bin = BinOf $w
Check "exits 0" ($r.Code -eq 0) $r.Out
Check "binary installed under %USERPROFILE%\.cempala\bin" (Test-Path $bin)
Check "installed binary is the released one" ((Get-Sha256 $bin) -eq (Get-Sha256 $Binary))
Check "checksum verified before use" ($r.Out -match "checksum verified")
Check "downloaded from releases/latest" (((Get-Content $w.Urls) -join "`n") -match "releases/latest/download/cempala-windows-x64.exe")
Check "config written by cempala --init" (Test-Path (Join-Path $w.Home ".cempala\config.toml"))
$up = (Get-Content -Raw $w.UserPath).Trim()
Check "bin dir prepended to the user PATH" ($up.Split(";")[0] -eq (Join-Path $w.Home ".cempala\bin")) $up
$calls = (Calls $w) -join "`n"
Check "claude registered by absolute path" ($calls -match [regex]::Escape("claude mcp add cempala --scope user -- `"$bin`"")) $calls
Check "codex registered by absolute path" ($calls -match [regex]::Escape("codex mcp add cempala -- `"$bin`"")) $calls
Check "opencode registered with --global when offered" ($calls -match [regex]::Escape("opencode mcp add cempala --global -- `"$bin`"")) $calls
$ag = Join-Path $w.Home ".gemini\config\mcp_config.json"
Check "antigravity config written" ((Test-Path $ag) -and ((Get-Content -Raw $ag) -match [regex]::Escape(($bin -replace '\\', '\\'))))
Check "no download left in TEMP" (-not (Get-ChildItem $w.Tmp -Filter "cempala-install-*" -ErrorAction SilentlyContinue))

Write-Host "== re-run is idempotent (FR-22)"
Set-Content -Path (Join-Path $w.Home ".cempala\config.toml") -Value "# user edits" -Encoding utf8
$r = Invoke-Install $w @{ CEMPALA_INSTALL_ARCH = "x64" }
Check "exits 0" ($r.Code -eq 0) $r.Out
Check "existing config not overwritten" ((Get-Content -Raw (Join-Path $w.Home ".cempala\config.toml")).Trim() -eq "# user edits")
$up = (Get-Content -Raw $w.UserPath).Trim()
Check "bin dir not added twice" (@($up.Split(";") | Where-Object { $_ -eq (Join-Path $w.Home ".cempala\bin") }).Count -eq 1) $up
$calls = (Calls $w) -join "`n"
Check "claude 'already exists' answered by remove + add" ($calls -match "claude mcp remove cempala --scope user" -and $r.Out -match "claude mcp add succeeded") $r.Out
Check "superseded binary swept (not in use)" (-not (Get-ChildItem (Join-Path $w.Home ".cempala\bin") -Filter "cempala.exe.old-*"))

# An install by an older cempala left the 1.x-layout entry (mcp.cempala); on
# OpenCode 2.x the installer registers mcp.servers.cempala and then drops the
# stale one, keeping the file's other content.
$ocDir = Join-Path $w.Home ".config\opencode"
New-Item -ItemType Directory -Force -Path $ocDir | Out-Null
$ocFile = Join-Path $ocDir "opencode.jsonc"
$oldBin = 'C:\\old\\cempala.exe'
Set-Content -Path $ocFile -Encoding utf8 -Value @"
{
  // kept
  "mcp": {
    "cempala": { "type": "local", "command": ["$oldBin"] },
    "servers": { "cempala": { "type": "local", "command": ["C:\\new\\cempala.exe"] } }
  }
}
"@
$r = Invoke-Install $w @{ CEMPALA_INSTALL_ARCH = "x64" }
$oc = Get-Content -Raw $ocFile
Check "upgrade on OpenCode 2.x drops the stale 1.x-layout entry" (($r.Code -eq 0) -and ($oc -notmatch [regex]::Escape("old")) -and ($oc -match "// kept") -and ($oc -match [regex]::Escape("new"))) "$($r.Out)`n$oc"
Remove-World $w

Write-Host "== upgrade while the old binary is running (locked)"
$w = New-World
$r = Invoke-Install $w @{ CEMPALA_INSTALL_ARCH = "x64" }
$bin = BinOf $w
$psi = New-Object System.Diagnostics.ProcessStartInfo
$psi.FileName = $bin; $psi.UseShellExecute = $false; $psi.RedirectStandardInput = $true; $psi.RedirectStandardOutput = $true; $psi.RedirectStandardError = $true
$psi.EnvironmentVariables["USERPROFILE"] = $w.Home; $psi.EnvironmentVariables["HOME"] = $w.Home
$server = [System.Diagnostics.Process]::Start($psi)  # an MCP server waiting on stdin: holds the exe open
Start-Sleep -Milliseconds 800
$r = Invoke-Install $w @{ CEMPALA_INSTALL_ARCH = "x64" }
Check "exits 0 although the exe is in use" ($r.Code -eq 0) $r.Out
Check "new binary in place" ((Test-Path $bin) -and ((Get-Sha256 $bin) -eq (Get-Sha256 $Binary)))
Check "locked binary moved aside, not deleted" (@(Get-ChildItem (Join-Path $w.Home ".cempala\bin") -Filter "cempala.exe.old-*").Count -ge 1)
try { $server.StandardInput.Close(); if (-not $server.WaitForExit(5000)) { $server.Kill() } } catch { }
Start-Sleep -Milliseconds 500
$r = Invoke-Install $w @{ CEMPALA_INSTALL_ARCH = "x64" }
Check "next run sweeps it once unlocked" (-not (Get-ChildItem (Join-Path $w.Home ".cempala\bin") -Filter "cempala.exe.old-*"))
Remove-World $w

Write-Host "== checksum failures install nothing"
foreach ($case in @(@{ BadSum = $true; Name = "mismatch" }, @{ NoSumLine = $true; Name = "no line for the asset" })) {
  $w = New-World $case
  $r = Invoke-Install $w @{ CEMPALA_INSTALL_ARCH = "x64" }
  Check "$($case.Name): exits non-zero" ($r.Code -ne 0) $r.Out
  Check "$($case.Name): nothing installed" (-not (Test-Path (BinOf $w)))
  Check "$($case.Name): no agent touched" (@(Calls $w).Count -eq 0)
  Remove-World $w
}

Write-Host "== Windows on ARM"
$w = New-World
$r = Invoke-Install $w @{ CEMPALA_INSTALL_ARCH = "Arm64" }
Check "arm64: native asset downloaded" (((Get-Content $w.Urls) -join "`n") -match "cempala-windows-arm64.exe") $r.Out
Check "arm64: installed" ($r.Code -eq 0 -and (Test-Path (BinOf $w)))
Remove-World $w
$w = New-World @{ NoArm64 = $true }
$r = Invoke-Install $w @{ CEMPALA_INSTALL_ARCH = "Arm64"; CEMPALA_VERSION = "v0.3.0" }
Check "arm64 pinned to a release without it: falls back to x64" (((Get-Content $w.Urls) -join "`n") -match "cempala-windows-x64.exe" -and $r.Out -match "no native windows-arm64 build") $r.Out
Check "pinned version used in the URL" (((Get-Content $w.Urls) -join "`n") -match "releases/download/v0.3.0/")
Check "fallback install succeeds" ($r.Code -eq 0)
Remove-World $w
$w = New-World
$r = Invoke-Install $w @{ CEMPALA_INSTALL_ARCH = "sparc" }
Check "unsupported architecture refused" ($r.Code -ne 0 -and $r.Out -match "unsupported architecture") $r.Out
Remove-World $w

Write-Host "== agents missing, and opencode without --global"
$w = New-World @{ NoAgents = $true }
$r = Invoke-Install $w @{ CEMPALA_INSTALL_ARCH = "x64" }
$bin = BinOf $w
Check "installs without any agent CLI" ($r.Code -eq 0) $r.Out
Check "prints the manual command, path QUOTED (it has a space)" ($r.Out -match [regex]::Escape("claude mcp add cempala --scope user -- `"$bin`"")) $r.Out
Remove-World $w
$w = New-World
$r = Invoke-Install $w @{ CEMPALA_INSTALL_ARCH = "x64" }
Check "opencode registered without --global when not offered" (((Calls $w) -join "`n") -match [regex]::Escape("opencode mcp add cempala -- `"$(BinOf $w)`""))
Remove-World $w

Write-Host "== an install in the old %LOCALAPPDATA% location is cleaned up"
$w = New-World
$legacy = Join-Path $w.Local "Cempala\bin"
New-Item -ItemType Directory -Force -Path $legacy | Out-Null
Set-Content -Path (Join-Path $legacy "cempala.exe") -Value "old"
Set-Content -Path $w.UserPath -Value "$legacy;C:\keep\me" -Encoding utf8
$r = Invoke-Install $w @{ CEMPALA_INSTALL_ARCH = "x64" }
Check "legacy install removed" (-not (Test-Path (Join-Path $w.Local "Cempala")))
$up = (Get-Content -Raw $w.UserPath).Trim()
Check "legacy PATH entry dropped, others kept" (($up -notmatch [regex]::Escape($legacy)) -and ($up -match [regex]::Escape("C:\keep\me"))) $up
Remove-World $w

Check "the real user PATH in the registry was never touched" ([Environment]::GetEnvironmentVariable("Path", "User") -eq $realUserPathBefore)

Write-Host ""
if ($script:failed.Count -gt 0) {
  Write-Host "FAILED $($script:failed.Count) of $script:checks checks:" -ForegroundColor Red
  $script:failed | ForEach-Object { Write-Host "  - $_" }
  exit 1
}
Write-Host "all install.ps1 checks passed ($script:checks checks)"
