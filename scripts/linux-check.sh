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
bun install --frozen-lockfile >/dev/null 2>&1 && echo "install ok"
echo "== typecheck"; bun run typecheck 2>&1 | tail -3
echo "== unit"; bun test test/unit 2>&1 | grep -E "^\(fail\)|^ +[0-9]+ (pass|fail|skip)"
echo "== build + smoke"
bun build --compile src/index.ts --outfile /tmp/cempala-linux >/dev/null 2>&1 && bash scripts/smoke-test.sh /tmp/cempala-linux 2>&1 | tail -8
echo "== doctor"; HOME=$(mktemp -d) /tmp/cempala-linux --doctor | tail -12
echo "== test-install"; bash scripts/test-install.sh 2>&1 | tail -4
echo "== test-uninstall"; bash scripts/test-uninstall.sh 2>&1 | tail -4
