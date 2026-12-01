import path from "node:path";
import { createScopedDevTempDir } from "../../scripts/dev-temp.mjs";

/**
 * Single authoritative temporary directory allocator for `evals/` (`biome.json` override boundary).
 */

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");

/**
 * @param {string} prefix
 * @param {{ parentDir?: string }} [options]
 * @returns {{ path: string, cleanup: () => void }}
 */
export function createScopedTempDir(prefix = "zx-eval-", options = {}) {
  const scope = createScopedDevTempDir(prefix, {
    parentDir: options.parentDir,
    label: "evals/temp-dir",
    repoRoot: REPO_ROOT,
  });
  return { path: scope.path, cleanup: scope.cleanup };
}

/**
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
