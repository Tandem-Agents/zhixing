import * as fs from "node:fs/promises";
import * as path from "node:path";
import { resolveToolPath } from "./utils.js";

function normalize(value: string): string {
  if (process.platform === "win32") return value.replace(/\\/gu, "/").toLowerCase();
  return process.platform === "darwin" ? value.toLowerCase() : value;
}

const missing = (err: unknown) => (err as NodeJS.ErrnoException).code === "ENOENT";

async function resolveTarget(requested: string): Promise<string> {
  let cursor = requested;
  const tail: string[] = [];
  const followed = new Set<string>();
  for (;;) {
    try {
      return path.join(await fs.realpath(cursor), ...tail.reverse());
    } catch (err) {
      if (!missing(err)) throw err;
    }
    // realpath also returns ENOENT for dangling links, including an intermediate
    // link whose destination directory has not been created yet.
    const st = await fs.lstat(cursor).catch(err => {
      if (!missing(err)) throw err;
      return undefined;
    });
    const parent = path.dirname(cursor);
    if (st?.isSymbolicLink()) {
      if (followed.has(cursor) || followed.size >= 40) throw new Error("Unresolvable file link.");
      followed.add(cursor);
      cursor = path.resolve(parent, await fs.readlink(cursor));
    } else {
      if (parent === cursor) throw new Error("Cannot resolve the filesystem root.");
      tail.push(path.basename(cursor));
      cursor = parent;
    }
  }
}

async function directoryEntry(file: string): Promise<string> {
  let cursor = path.dirname(file);
  for (;;) {
    const st = await fs.stat(cursor, { bigint: true }).catch(err => {
      if (!missing(err)) throw err;
      return undefined;
    });
    if (st?.ino) return `fs:entry:${st.dev}:${st.ino}:${normalize(path.relative(cursor, file))}`;
    if (cursor === path.dirname(cursor)) return `fs:path:${normalize(file)}`;
    cursor = path.dirname(cursor);
  }
}

/** The same path survives mkdir and replacement. Entries cover directory aliases,
 * and the physical file id covers hard links. Keep all three for dispatch and CAS. */
export async function resolveFileIdentity(requested: string, kind: "target" | "entry" = "target") {
  // An entry replacement forbids a final symlink. Resolve the parent and
  // inspect the entry itself, even while NTFS excludes a second target open.
  const realWriteTarget = kind === "entry"
    ? path.join(await resolveTarget(path.dirname(requested)), path.basename(requested))
    : await resolveTarget(requested);
  const [entry, lexical, target] = await Promise.all([
    directoryEntry(realWriteTarget),
    requested === realWriteTarget ? undefined : directoryEntry(requested),
    fs.stat(realWriteTarget, { bigint: true }).catch(err => {
      if (!missing(err)) throw err;
      return undefined;
    }),
  ]);
  const keys = new Set([`fs:path:${normalize(realWriteTarget)}`, entry]);
  if (lexical) keys.add(lexical);
  if (target?.ino) keys.add(`fs:id:${target.dev}:${target.ino}`);
  return { realWriteTarget, keys: [...keys].sort() };
}

export async function resolveCanonicalFileResourceKeys(
  rawPath: string,
  workingDirectory: string,
): Promise<readonly string[]> {
  return (await resolveFileIdentity(resolveToolPath(rawPath, workingDirectory))).keys;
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
