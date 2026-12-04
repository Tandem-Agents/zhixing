/**
 * Canonical filesystem resource identity resolver (§4.2 3.1).
 *
 * Maps any path (relative, absolute, symlink, hardlink, or not-yet-created path)
 * into a deterministic sorted set of normalized resource keys so read/write locks
 * detect aliasing across:
 *   - hardlinks (`fs:id:<dev>:<ino>`),
 *   - symlinks (`fs:id:<dev>:<ino>` + resolved real parent entry),
 *   - atomic-rename inode replacements (`fs:entry:<parentDev>:<parentIno>:<normName>`),
 *   - not-yet-created files (`fs:entry:<nearestAncestorDev>:<nearestAncestorIno>:<normRelTail>`).
 */

import * as fs from "node:fs/promises";
import * as path from "node:path";
import { resolveToolPath } from "./utils.js";

const CASE_INSENSITIVE_FS =
  process.platform === "win32" || process.platform === "darwin";

function normalizeComponent(value: string): string {
  const posix = value.replace(/\\/gu, "/");
  return CASE_INSENSITIVE_FS ? posix.toLowerCase() : posix;
}

async function resolveDirectoryEntryKey(absPath: string): Promise<string> {
  const keys = await resolveAncestryEntryKeys(absPath);
  return keys;
}

async function resolveAncestryEntryKeys(absPath: string): Promise<string> {
  const segments: string[] = [];
  let cursor = absPath;

  while (true) {
    const parent = path.dirname(cursor);
    const base = path.basename(cursor);

    if (parent === cursor) {
      // Reached filesystem root without finding an existing ancestor with non-zero inode.
      const tail = segments.length > 0 ? `/${segments.reverse().join("/")}` : "";
      return `fs:path:${normalizeComponent(`${cursor}${tail}`)}`;
    }

    segments.push(normalizeComponent(base));
    try {
      const parentStat = await fs.stat(parent, { bigint: true });
      if (parentStat.ino !== 0n) {
        const relTail = segments.reverse().join("/");
        return `fs:entry:${parentStat.dev.toString()}:${parentStat.ino.toString()}:${relTail}`;
      }
    } catch {
      // Parent does not exist yet; keep climbing to nearest existing ancestor.
    }

    cursor = parent;
  }
}

/**
 * Resolve canonical underlying resource keys for a filesystem path.
 */
export async function resolveCanonicalFileResourceKeys(
  rawPath: string,
  workingDirectory: string,
): Promise<readonly string[]> {
  const absPath = resolveToolPath(rawPath, workingDirectory);
  const keySet = new Set<string>();

  // Always include lexical entry identity anchored at nearest existing ancestor dir.
  keySet.add(await resolveDirectoryEntryKey(absPath));

  // Follow symlinks to capture canonical underlying file identity (dev + ino).
  try {
    const targetStat = await fs.stat(absPath, { bigint: true });
    if (targetStat.ino !== 0n) {
      keySet.add(`fs:id:${targetStat.dev.toString()}:${targetStat.ino.toString()}`);
    }
    try {
      const realPath = await fs.realpath(absPath);
      if (normalizeComponent(realPath) !== normalizeComponent(absPath)) {
        keySet.add(await resolveDirectoryEntryKey(realPath));
      }
    } catch {
      // Ignore realpath failures when stat succeeded (e.g., restricted ancestor traversal).
    }
  } catch {
    // Target does not exist yet (ENOENT) or is a dangling symlink.
    try {
      const lstat = await fs.lstat(absPath, { bigint: true });
      if (lstat.isSymbolicLink()) {
        const linkTarget = await fs.readlink(absPath);
        const resolvedTarget = path.resolve(path.dirname(absPath), linkTarget);
        keySet.add(await resolveDirectoryEntryKey(resolvedTarget));
      }
    } catch {
      // Regular non-existent path; ancestor entry key is already recorded.
    }
  }

  return [...keySet].sort((a, b) => a.localeCompare(b, "en-US"));
}

/**
 * Resolve canonical resource keys from a tool's path argument with fail-closed fallback.
 */
export async function resolvePathArgResourceKeys(
  input: Record<string, unknown>,
  workingDirectory: string,
  argKey = "path",
): Promise<readonly string[]> {
  const raw = input[argKey];
  if (typeof raw !== "string" || raw.trim().length === 0) {
    return ["domain:workspace:*"];
  }
  return resolveCanonicalFileResourceKeys(raw, workingDirectory);
}
