// src/security/paths.ts
//
// The ONLY path comparator. Every path comparison in the codebase — trust
// boundary, denylist, approved-root lookup — goes through this file.
// One canonicalization routine, in security/paths.ts, used by everything.
//
// Two things go wrong the moment someone hand-rolls a second comparison:
//   1. A bare startsWith matches `D:\clients\acme2` against `D:\clients\acme`.
//   2. Skipping realpath lets a symlink inside an approved directory point
//      at `~/.ssh` and escape the check. AC-12 covers this exact case.

import { realpathSync, existsSync, statSync } from "node:fs";
import { isAbsolute, sep, normalize, dirname } from "node:path";
import { platform } from "node:process";
import { ensureAbsolute, expandHome } from "../platform/paths.ts";

/**
 * Canonical form of a path:
 *   1. expand leading `~` against os.homedir() (so `~/.ssh` and
 *      `$HOME/.ssh` compare equal — without this, a caller passing the
 *      documented AC-3 example `cwd: "~/.ssh"` ends up at
 *      `<cwd>/~/.ssh` after ensureAbsolute, which the trust boundary
 *      then fails to match against the `.ssh` denylist root.)
 *   2. absolute (no leading `~`)
 *   3. symlink-resolved (realpath) — on Windows also 8.3-expanded (realpathOf)
 *   4. `.`/`..` collapsed (normalize)
 *   5. separators normalized to platform's
 *   6. on Windows only: case-folded and drive-letter uppercased
 *
 * For paths that do not exist yet, canonicalize against the nearest existing
 * ancestor and append the unresolved tail. This is the documented fallback
 * for "not-yet-created" paths; the spec says an approved root can be a path
 * that does not exist yet.
 */
export function canonicalize(p: string): string {
  if (!p) return p;
  let abs = expandHome(p);
  abs = ensureAbsolute(abs);
  abs = normalize(abs);
  if (platform === "win32") abs = normalize(stripWin32Trailing(abs));

  // Walk up until we find a real path; canonicalize the prefix and tack
  // the unresolved tail back on. Avoids realpathSync throwing for not-yet-
  // existing files.
  let head = abs;
  let tail: string[] = [];
  while (head !== "/" && head !== "." && !exists(head)) {
    const parent = dirname(head);
    if (parent === head) break; // reached root
    tail.unshift(basenamePrivate(head));
    head = parent;
  }

  let resolved: string;
  if (exists(head)) {
    try {
      resolved = realpathOf(head);
    } catch {
      resolved = normalize(head);
    }
  } else {
    resolved = normalize(head);
  }
  if (tail.length > 0) resolved = joinPrivate(resolved, ...tail);
  resolved = normalize(resolved);

  if (platform === "win32") {
    // Windows-only: case-fold, drive-letter uppercase. Posix stays
    // case-sensitive (AC-12 is the unix-friendly path comparison test).
    resolved = resolved.toLowerCase();
    // Drive letter: "c:\foo" -> "c:" uppercase
    if (/^[a-z]:[\\\/]/.test(resolved)) {
      resolved = resolved[0]!.toUpperCase() + resolved.slice(1);
    }
  }
  return resolved;
}

/**
 * Containment: `X` is inside root `Y` iff `X === Y` or `X` starts with
 * `Y + sep` (or `Y` itself, when `Y` already ends with a separator
 * like a filesystem root such as `D:\` or `/`). The trailing separator
 * is what makes this correct: without it, `D:\clients\acme2` would
 * match the root `D:\clients\acme`. AC-11 is the test that proves this.
 *
 * CRITICAL: only the platform's actual separator counts. On POSIX
 * `\` is a legal filename character (not a separator), so a path like
 * `/tmp/acme\evil` is a sibling of `/tmp/acme`, not a descendant.
 * Similarly on Windows, `/` is not a separator (we always normalize to
 * `\` on Windows in `canonicalize`). If we accepted both `\` and `/` on
 * POSIX, the cross-platform containment check would silently cover paths
 * that are not actually descendants on macOS/Linux.
 *
 * CRITICAL: when `Y` is already a filesystem root (ends with a
 * separator), the comparison is `cx === cy || cx.startsWith(cy)` —
 * appending another separator would yield `D:\\` or `//`, which no
 * path starts with, and the whole approval would silently fail.
 */
export function isInside(X: string, Y: string): boolean {
  const cx = canonicalize(X);
  const cy = canonicalize(Y);
  if (cx === cy) return true;
  // `sep`, not "either slash": on POSIX a trailing `\` is part of the
  // directory's NAME, so treating it as a separator would make a root
  // literally named `acme\` contain its sibling `acme\evil`.
  if (cy.endsWith(sep)) {
    return cx.startsWith(cy);
  }
  return cx.startsWith(cy + sep);
}

/**
 * Reverse containment: are X and Y the same canonical location, or are they
 * nested under each other? Used when we need to know "is X covered by Y?"
 * regardless of which is the parent. (Not currently used; included for
 * symmetry / future callers.)
 */
export function isSameOrUnder(X: string, Y: string): boolean {
  return isInside(X, Y) || isInside(Y, X);
}

/**
 * Strict ancestor: `Y` is a strict descendant of `X` — i.e. `Y` is inside
 * `X`, but `X ≠ Y`. Used to detect "X is a broad scope that contains a
 * sensitive subpath". The strictness matters: a cwd that IS a denylist
 * root is caught by the containment check (returns `denied`); this helper
 * is for cwds that CONTAIN a denylist root as a subpath, which containment
 * alone misses (a bare `isInside(denylist, cwd)` would return true, but
 * `isInside(denylist, denylist)` would also return true — collapsing two
 * different cases into one).
 */
export function isStrictAncestorOf(X: string, Y: string): boolean {
  const cx = canonicalize(X);
  const cy = canonicalize(Y);
  if (cx === cy) return false; // not strict
  return isInside(cy, cx);
}

/**
 * Windows drops trailing dots and spaces from path components when it opens
 * a path: `…\.ssh.` and `…\.ssh ` ARE `…\.ssh` to it (measured: an agent
 * started there lands inside). The filesystem calls here do not strip them,
 * so such a path looked like a not-yet-existing sibling and was not a
 * denylist hit — and, sitting inside the home directory, was allowed
 * outright. Measured on 0.8.0.
 *
 * Windows strips every trailing dot and space from the LAST component and
 * one trailing dot from the others. All of them are stripped from every
 * component here, a superset: it can only make more paths match, never
 * fewer. A component made only of dots and spaces is dropped — read as
 * "stay here", which is the safe reading whichever way Windows takes it.
 * The UNC host and share names, and `.`/`..`, are left alone.
 */
function stripWin32Trailing(p: string): string {
  const parts = p.split("\\");
  const first = p.startsWith("\\\\") ? 4 : 1; // "", "", host, share — or the drive
  for (let i = first; i < parts.length; i++) {
    const part = parts[i]!;
    if (part === "." || part === "..") continue;
    parts[i] = part.replace(/[. ]+$/, "");
  }
  return parts.join("\\");
}

/**
 * The file's identity — volume and file ID — or null when it cannot be
 * read or carries none. Two names for one directory (an admin share such as
 * `\\localhost\c$\…`, a mount, any alias still to be discovered) have the
 * same identity: measured identical through every local share form, any
 * host name or case. A file ID of 0 (some filesystems) identifies nothing.
 */
function identityOf(p: string): string | null {
  try {
    const s = statSync(p, { bigint: true });
    return s.ino === 0n ? null : `${s.dev}:${s.ino}`;
  } catch { return null; }
}

/** The identities of `p` and every existing ancestor, nearest first. */
function identityChain(p: string): string[] {
  const out: string[] = [];
  let cur = p;
  for (let i = 0; i < 256; i++) {
    const id = identityOf(cur);
    if (id) out.push(id);
    const up = dirname(cur);
    if (up === cur) break;
    cur = up;
  }
  return out;
}

/**
 * Containment by IDENTITY: `X` is inside `Y` when `X` or one of its
 * ancestors is the same directory as `Y`, whatever either is called.
 * Used alongside the name-based `isInside` by the denylist, so that no
 * alias of a denylisted root — however it is spelled — gets past it.
 * False when `Y` does not exist (a root that is not there has no alias).
 */
export function isInsideByIdentity(X: string, Y: string): boolean {
  const root = identityOf(Y);
  if (!root) return false;
  return identityChain(X).includes(root);
}

/** The identity counterpart of `isStrictAncestorOf`: `X` contains `Y`. */
export function isStrictAncestorByIdentity(X: string, Y: string): boolean {
  const self = identityOf(X);
  if (!self) return false;
  const chain = identityChain(Y);
  return chain.length > 1 && chain.slice(1).includes(self);
}

/**
 * Resolve an existing path to the one name the OS gives it.
 *
 * On Windows that has to be the OS's own resolution (`realpathSync.native`,
 * GetFinalPathNameByHandle): the JavaScript walk resolves symlinks but keeps
 * an 8.3 short name as written, and every directory with a long name can
 * have one — `.ssh` is `SSH~1`, `.aws` is `AWS~1`. Unexpanded, a cwd of
 * `C:\Users\me\SSH~1` was not a denylist hit and an agent could be started
 * with write access inside ~/.ssh (measured on 0.7.0). It is the same class
 * of alias as a symlink (AC-12), and is resolved for the same reason.
 * Consequences of resolving like the OS: a `subst` or mapped drive resolves
 * to what it points at — on both sides of every comparison, since all of
 * them come through here.
 *
 * POSIX keeps the JavaScript walk it always used.
 */
function realpathOf(p: string): string {
  if (platform === "win32") {
    try { return realpathSync.native(p); } catch { /* fall back to the walk */ }
  }
  return realpathSync(p);
}

function exists(p: string): boolean {
  try {
    statSync(p);
    return true;
  } catch {
    return existsSync(p);
  }
}

// Local re-exports of node:path helpers so callers don't have to import both.
import { basename as basenamePrivate, join as joinPrivate } from "node:path";
