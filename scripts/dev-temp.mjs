import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export const DEV_TEMP_CONTAINER_NAME = ".zhixing-temp";
export const DEV_TEMP_OVERRIDE_ENV = "ZHIXING_DEV_TMPDIR";

/** @param {string} p */
function normalizePathKey(p) {
  const resolved = path.resolve(p);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/**
 * @param {string} parentPath
 * @param {string} childPath
 */
function isStrictChildPath(parentPath, childPath) {
  const rel = path.relative(normalizePathKey(parentPath), normalizePathKey(childPath));
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

/**
 * Locate enclosing workspace root (`pnpm-workspace.yaml`) or `<scriptDir>/..`.
 * @param {string} [explicitRepoRoot]
 * @returns {string}
 */
export function resolveWorkspaceRoot(explicitRepoRoot) {
  if (explicitRepoRoot) {
    const abs = path.resolve(explicitRepoRoot);
    return fs.existsSync(abs) ? fs.realpathSync.native(abs) : abs;
  }
  for (let cur = path.resolve(import.meta.dirname); ; cur = path.dirname(cur)) {
    if (fs.existsSync(path.join(cur, "pnpm-workspace.yaml"))) {
      return fs.realpathSync.native(cur);
    }
    if (path.dirname(cur) === cur) break;
  }
  const fallback = path.resolve(import.meta.dirname, "..");
  return fs.existsSync(fallback) ? fs.realpathSync.native(fallback) : fallback;
}

/**
 * Validate physical location invariants: outside any Git worktree, no ancestor `node_modules`,
 * and on multi-drive Windows never on `%SystemDrive%` when the repository lives on another drive.
 * @param {string} physicalDir
 * @param {string} realRepoRoot
 */
export function validateDevTempLocation(physicalDir, realRepoRoot) {
  const relToRepo = path.relative(normalizePathKey(realRepoRoot), normalizePathKey(physicalDir));
  if (relToRepo === "" || (!relToRepo.startsWith("..") && !path.isAbsolute(relToRepo))) {
    throw new Error(`[dev-temp] 开发临时目录不得位于工作树内部：${physicalDir}`);
  }
  if (process.platform === "win32") {
    const sysDrive = (process.env.SystemDrive || "C:").replace(/[\\/]+$/u, "").toLowerCase();
    const repoDrive = path.parse(realRepoRoot).root.replace(/[\\/]+$/u, "").toLowerCase();
    const targetDrive = path.parse(physicalDir).root.replace(/[\\/]+$/u, "").toLowerCase();
    if (repoDrive !== sysDrive && targetDrive === sysDrive) {
      throw new Error(`[dev-temp] 拒绝将开发临时目录放到 Windows 系统盘（${sysDrive}）：${physicalDir}`);
    }
  }
  for (let cur = physicalDir; ; cur = path.dirname(cur)) {
    if (fs.existsSync(path.join(cur, "node_modules"))) {
      throw new Error(`[dev-temp] 开发临时目录的上级路径包含 node_modules：${cur}`);
    }
    if (fs.existsSync(path.join(cur, ".git"))) {
      throw new Error(`[dev-temp] 开发临时目录的上级路径包含 Git 工作树标记：${cur}`);
    }
    if (path.dirname(cur) === cur) break;
  }
}

/**
 * Resolve and validate a target development temp root without mutating `process.env`.
 * @param {string} [explicitDir]
 * @param {string} [repoRoot]
 * @returns {string}
 */
export function getDevTempRoot(repoRoot = undefined, explicitDir = undefined) {
  const realRepoRoot = resolveWorkspaceRoot(repoRoot);
  const rawOverride = explicitDir ?? process.env[DEV_TEMP_OVERRIDE_ENV]?.trim();
  if (rawOverride !== undefined && rawOverride !== "" && !path.isAbsolute(rawOverride)) {
    throw new Error(`[dev-temp] 临时目录覆盖路径必须是绝对路径：${rawOverride}`);
  }
  const candidate = rawOverride
    ? path.resolve(rawOverride)
    : path.join(path.dirname(realRepoRoot), DEV_TEMP_CONTAINER_NAME);

  let probe = candidate;
  while (!fs.existsSync(probe) && path.dirname(probe) !== probe) probe = path.dirname(probe);
  const realProbe = fs.existsSync(probe) ? fs.realpathSync.native(probe) : probe;
  const projected = path.relative(probe, candidate)
    ? path.join(realProbe, path.relative(probe, candidate))
    : realProbe;
  validateDevTempLocation(projected, realRepoRoot);

  fs.mkdirSync(candidate, { recursive: true });
  const realDir = fs.realpathSync.native(candidate);
  validateDevTempLocation(realDir, realRepoRoot);
  if (!rawOverride && fs.existsSync(realRepoRoot) && fs.statSync(realRepoRoot).dev !== fs.statSync(realDir).dev) {
    throw new Error(`[dev-temp] 默认开发临时目录与工作树不在同一磁盘卷：${realDir}`);
  }
  return realDir;
}

/**
 * Return a cloned env object with `TEMP`, `TMP`, and `TMPDIR` set to `tempDir` (for child processes).
 * @param {string} tempDir
 * @param {NodeJS.ProcessEnv} [baseEnv]
 * @returns {NodeJS.ProcessEnv}
 */
export function withDevTempEnv(tempDir, baseEnv = process.env) {
  const resolved = path.resolve(tempDir);
  /** @type {NodeJS.ProcessEnv} */
  const env = {};
  for (const [key, val] of Object.entries(baseEnv)) {
    if (/^(?:temp|tmp|tmpdir)$/iu.test(key)) continue;
    env[key] = val;
  }
  env.TEMP = resolved;
  env.TMP = resolved;
  env.TMPDIR = resolved;
  return env;
}

/** @param {string} targetPath */
function unlockRestrictedSubtree(targetPath) {
  let stat;
  try {
    stat = fs.lstatSync(targetPath);
  } catch {
    return;
  }
  if (stat.isSymbolicLink() || (!stat.isDirectory() && stat.nlink > 1)) return;
  if (process.platform === "win32") {
    try {
      execFileSync("icacls.exe", [targetPath, "/reset", "/c", "/q"], { stdio: "ignore", windowsHide: true });
    } catch {
      try {
        execFileSync("icacls.exe", [targetPath, "/remove:d", "*S-1-1-0", "/c", "/q"], {
          stdio: "ignore",
          windowsHide: true,
        });
      } catch {}
    }
  } else {
    try {
      fs.chmodSync(targetPath, stat.isDirectory() ? 0o700 : 0o600);
    } catch {}
  }
  if (!stat.isDirectory()) return;
  let entries;
  try {
    entries = fs.readdirSync(targetPath);
  } catch {
    return;
  }
  for (const name of entries) unlockRestrictedSubtree(path.join(targetPath, name));
}

/**
 * Create an isolated disposable directory under `.zhixing-temp` with deterministic ACL-safe cleanup.
 * Stateless: never mutates the current process's `process.env`.
 * @param {string} [prefix]
 * @param {{ parentDir?: string, repoRoot?: string, label?: string }} [options]
 */
export function createScopedDevTempDir(prefix = "zx-tmp-", options = {}) {
  const base = getDevTempRoot(options.repoRoot, options.parentDir);
  const dirPath = fs.realpathSync.native(fs.mkdtempSync(path.join(base, prefix)));
  const createdStat = fs.lstatSync(dirPath, { bigint: true });
  const label = options.label ?? "dev-temp";
  let cleaned = false;

  return {
    path: dirPath,
    env: withDevTempEnv(dirPath),
    cleanup() {
      if (cleaned) return;
      cleaned = true;
      if (!isStrictChildPath(base, dirPath)) return;
      let curStat;
      try {
        curStat = fs.lstatSync(dirPath, { bigint: true });
      } catch {
        return;
      }
      if (curStat.isSymbolicLink() || !curStat.isDirectory()) return;
      if (createdStat.ino !== 0n && (curStat.dev !== createdStat.dev || curStat.ino !== createdStat.ino)) return;
      try {
        fs.rmSync(dirPath, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
      } catch {
        if (!fs.existsSync(dirPath)) return;
        try {
          unlockRestrictedSubtree(dirPath);
          fs.rmSync(dirPath, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
        } catch (err) {
          console.warn(`[${label}] 清理临时目录失败: ${dirPath} —— ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    },
  };
}

// Root `pnpm test` helper (`node scripts/dev-temp.mjs --pnpm <pnpmArgs...>`): runs pnpm with an isolated dev-temp env.
if (import.meta.main && process.argv[2] === "--pnpm") {
  const pnpmArgs = process.argv.slice(3);
  const scope = createScopedDevTempDir("zhixing-pnpm-test-");
  try {
    const pnpmJs = process.env.npm_execpath;
    const res = pnpmJs
      ? spawnSync(process.execPath, [pnpmJs, ...pnpmArgs], { cwd: process.cwd(), stdio: "inherit", env: scope.env })
      : spawnSync(process.platform === "win32" ? "pnpm.cmd" : "pnpm", pnpmArgs, {
          cwd: process.cwd(),
          stdio: "inherit",
          env: scope.env,
          shell: process.platform === "win32",
        });
    process.exitCode = res.status ?? 1;
  } finally {
    scope.cleanup();
  }
}
