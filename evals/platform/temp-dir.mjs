import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Single authoritative temporary directory allocator for `evals/` (`biome.json` override boundary).
 * Ensures every disposable scratch root has deterministic cleanup and never scatters raw `os.tmpdir` / `mkdtempSync`.
 */

/**
 * @param {string} prefix
 * @param {{ parentDir?: string }} [options]
 * @returns {{ path: string, cleanup: () => void }}
 */
export function createScopedTempDir(prefix = "zx-eval-", options = {}) {
  const base = options.parentDir ? path.resolve(options.parentDir) : os.tmpdir();
  fs.mkdirSync(base, { recursive: true });
  const dirPath = fs.mkdtempSync(path.join(base, prefix));
  let cleaned = false;
  return {
    path: dirPath,
    cleanup() {
      if (cleaned) return;
      cleaned = true;
      try {
        fs.rmSync(dirPath, { recursive: true, force: true });
      } catch {
        // Best-effort temp cleanup on Windows handle release lag.
      }
    },
  };
}

/**
 * Run an async callback with a guaranteed-cleaned temporary directory.
 * @template T
 * @param {string} prefix
 * @param {(dirPath: string) => Promise<T> | T} fn
 * @param {{ parentDir?: string }} [options]
 * @returns {Promise<T>}
 */
export async function withScopedTempDir(prefix, fn, options = {}) {
  const scope = createScopedTempDir(prefix, options);
  try {
    return await fn(scope.path);
  } finally {
    scope.cleanup();
  }
}
