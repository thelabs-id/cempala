#!/bin/bash
# scripts/linux-check.sh — the full POSIX verification, in a Linux container.
#
# For checking the POSIX branches from a Windows (or macOS) machine before
# pushing, rather than only in CI. From the repository root:
#
#   docker run --rm -v "$PWD:/src:ro" oven/bun:1.3.14 bash /src/scripts/linux-check.sh
#
# (Git Bash on Windows: prefix with MSYS_NO_PATHCONV=1, and pass the
# repository as a Windows path, e.g. -v "C:/path/to/cempala:/src:ro".)
#
# Started as root, it installs git (the image has none, and the worktree
# tests need it), then re-runs itself as the image's NON-root `bun` user:
# root can write read-only files, which masks the uninstaller's failure
# cases. The tree is copied out of the read-only mount, without
# node_modules, dist or .git, and shell scripts are converted back to LF —
# git stores LF; a Windows checkout with core.autocrlf has CRLF.
#
# Exits non-zero if any check failed, so it can gate a push.

set -u

if [ "$(id -u)" = 0 ]; then
  if ! command -v git >/dev/null 2>&1; then
    echo "== installing git"
    (apt-get update -qq && apt-get install -y -qq --no-install-recommends git ca-certificates) >/dev/null 2>&1 \
      || echo "   could not install git; the worktree tests will be skipped"
  fi
  exec su bun -s /bin/bash -c "HOME=/home/bun bash /src/scripts/linux-check.sh"
fi

w=$(mktemp -d)
cd /src && tar --exclude=./node_modules --exclude=./dist --exclude=./.git -cf - . | (cd "$w" && tar -xf -)
cd "$w" || exit 1
find . -name "*.sh" -exec sed -i 's/\r$//' {} +

echo "== $(uname -sm) as $(id -un), bun $(bun --version), $(git --version 2>/dev/null || echo 'no git')"

# pipefail: the filters that trim each check's output must not hide its
# exit status.
set -o pipefail
failed=()
check() {
  local name=$1; shift
  echo "== $name"
  "$@" || failed+=("$name")
}

step_install()   { bun install --frozen-lockfile >/dev/null 2>&1; }
step_typecheck() { bun run typecheck 2>&1 | tail -3; }
step_unit() {
  local log rc
  log=$(mktemp)
  # The 30s per-test timeout must be a flag: in Bun 1.3, setDefaultTimeout
  # from a preload reaches only the first test file (measured).
  bun test test/unit --timeout 30000 >"$log" 2>&1; rc=$?
  grep -E '^\(fail\)|^ +[0-9]+ (pass|fail|skip)' "$log"
  return $rc
}
step_smoke() {
  bun build --compile src/index.ts --outfile /tmp/cempala-linux >/dev/null 2>&1 \
    && bash scripts/smoke-test.sh /tmp/cempala-linux 2>&1 | tail -8
}
step_doctor()    { HOME=$(mktemp -d) /tmp/cempala-linux --doctor | tail -12; }
step_install_suite()   { bash scripts/test-install.sh 2>&1 | tail -4; }
step_uninstall_suite() { bash scripts/test-uninstall.sh 2>&1 | tail -4; }

check install step_install
check typecheck step_typecheck
check unit step_unit
check "build + smoke" step_smoke
check doctor step_doctor
check test-install step_install_suite
check test-uninstall step_uninstall_suite

if [ ${#failed[@]} -gt 0 ]; then
  echo "== FAILED: ${failed[*]}"
  exit 1
fi
echo "== all checks passed"
