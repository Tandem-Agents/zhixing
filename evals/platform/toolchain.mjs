import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

/**
 * Portable toolchain & CLI executable resolution (`36b` Major #6).
 *
 * Eliminates machine-specific hardcoded paths (such as `E:\studyapp\...`):
 *   1. Explicit `ZHIXING_EVAL_PNPM_JS` override (verified existing file)
 *   2. Active `npm_execpath` when invoked via `pnpm`
 *   3. Unwrapping `pnpm.cmd` / `pnpm` located on `PATH` or `PNPM_HOME` to its Node entrypoint
 *   4. Corepack / `pnpm` executable fallback with clear actionable error on missing toolchain
 */

/**
 * @param {string} cmdName
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string | null}
 */
export function resolveExecutableOnPath(cmdName, env = process.env) {
  const pathVal = env.PATH ?? env.Path ?? "";
  if (!pathVal) return null;
  const dirs = pathVal.split(path.delimiter).filter(Boolean);
  const exts =
    process.platform === "win32"
      ? /\.[A-Za-z0-9]+$/.test(cmdName)
        ? [""]
        : [".cmd", ".exe", ".bat", ""]
      : [""];

  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, `${cmdName}${ext}`);
      if (fs.existsSync(candidate)) {
        try {
          if (fs.statSync(candidate).isFile()) return candidate;
        } catch {
          // Ignore unreadable path entries.
        }
      }
    }
  }
  return null;
}

/**
 * Resolve a `.cmd` wrapper (npm/pnpm global shim on Windows) to `(nodeExe, jsEntry)` when possible,
 * avoiding `cmd.exe /c` shell-quoting hazards.
 * @param {string} cmdShimPath
 * @returns {{ command: string, prefixArgs: string[], shell: boolean }}
 */
export function unwrapWindowsCmdShim(cmdShimPath) {
  if (process.platform !== "win32" || !cmdShimPath.toLowerCase().endsWith(".cmd")) {
    return { command: cmdShimPath, prefixArgs: [], shell: false };
  }
  try {
    const baseDir = path.dirname(cmdShimPath);
    const stem = path.basename(cmdShimPath, ".cmd").toLowerCase();
    if (stem === "npm") {
      const npmCliJs = path.join(baseDir, "node_modules/npm/bin/npm-cli.js");
      if (fs.existsSync(npmCliJs)) {
        return { command: process.execPath, prefixArgs: [npmCliJs], shell: false };
      }
    }
    const content = fs.readFileSync(cmdShimPath, "utf8");
    const allMatches = [
      ...content.matchAll(/"%~dp0\\([^"]+\.(?:c?m?js))"/gi),
      ...content.matchAll(/%~dp0\\([^\s"]+\.(?:c?m?js))/gi),
    ]
      .map((m) => m[1])
      .filter((rel) => Boolean(rel) && !rel.toLowerCase().endsWith("npm-prefix.js"));
    const preferred =
      allMatches.find((rel) => /(?:cli|pnpm|corepack)\.(?:c?m?js)$/i.test(rel)) ?? allMatches[allMatches.length - 1];
    if (preferred) {
      const jsPath = path.resolve(baseDir, preferred);
      if (fs.existsSync(jsPath)) {
        return { command: process.execPath, prefixArgs: [jsPath], shell: false };
      }
    }
  } catch {
    // Fall back to direct invocation if shim cannot be inspected.
  }
  return { command: cmdShimPath, prefixArgs: [], shell: true };
}

/**
 * Resolve portable `pnpm` invocation specification.
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {{ command: string, prefixArgs: string[], shell: boolean }}
 */
export function resolvePnpmInvocation(env = process.env) {
  if (env.ZHIXING_EVAL_PNPM_JS) {
    const explicitJs = path.resolve(env.ZHIXING_EVAL_PNPM_JS);
    if (!fs.existsSync(explicitJs)) {
      throw new Error(`Configured ZHIXING_EVAL_PNPM_JS does not exist: ${explicitJs}`);
    }
    return { command: process.execPath, prefixArgs: [explicitJs], shell: false };
  }

  if (env.npm_execpath && /pnpm(?:\.c?js)?$/i.test(env.npm_execpath) && fs.existsSync(env.npm_execpath)) {
    return { command: process.execPath, prefixArgs: [path.resolve(env.npm_execpath)], shell: false };
  }

  const found = resolveExecutableOnPath("pnpm", env);
  if (found) {
    return unwrapWindowsCmdShim(found);
  }

  const corepack = resolveExecutableOnPath("corepack", env);
  if (corepack) {
    const unwrapped = unwrapWindowsCmdShim(corepack);
    return {
      command: unwrapped.command,
      prefixArgs: [...unwrapped.prefixArgs, "pnpm"],
      shell: unwrapped.shell,
    };
  }

  throw new Error(
    "Unable to locate 'pnpm' toolchain on PATH or npm_execpath; install pnpm or set ZHIXING_EVAL_PNPM_JS",
  );
}

/**
 * Execute `pnpm` deterministically without machine-local hardcoded paths.
 * @param {string[]} args
 * @param {string} cwd
 * @param {number} [timeout]
 * @param {Record<string, string>} [extraEnv]
 * @returns {string}
 */
export function runPortablePnpm(args, cwd, timeout = 600_000, extraEnv = {}) {
  const mergedEnv = /** @type {NodeJS.ProcessEnv} */ ({ ...process.env, ...extraEnv });
  const spec = resolvePnpmInvocation(mergedEnv);
  return execFileSync(spec.command, [...spec.prefixArgs, ...args], {
    cwd,
    env: mergedEnv,
    encoding: "utf8",
    timeout,
    windowsHide: true,
    shell: spec.shell,
    maxBuffer: 64 * 1024 * 1024,
  });
}

/**
 * Execute `npm` portably across Windows and POSIX without `cmd.exe` hardcoding.
 * @param {string[]} args
 * @param {string} cwd
 * @param {number} [timeout]
 * @param {Record<string, string>} [extraEnv]
 * @returns {string}
 */
export function runPortableNpm(args, cwd, timeout = 300_000, extraEnv = {}) {
  const mergedEnv = /** @type {NodeJS.ProcessEnv} */ ({ ...process.env, ...extraEnv });
  const found = resolveExecutableOnPath("npm", mergedEnv);
  if (!found) {
    throw new Error("Unable to locate 'npm' executable on PATH");
  }
  const spec = unwrapWindowsCmdShim(found);
  return execFileSync(spec.command, [...spec.prefixArgs, ...args], {
    cwd,
    env: mergedEnv,
    encoding: "utf8",
    timeout,
    windowsHide: true,
    shell: spec.shell,
    maxBuffer: 64 * 1024 * 1024,
  });
}

/**
 * Execute a binary command deterministically.
 * @param {string} cmd
 * @param {string[]} args
 * @param {string} cwd
 * @param {number} [timeout]
 * @param {Record<string, string>} [extraEnv]
 * @returns {string}
 */
export function runCommandSync(cmd, args, cwd, timeout = 600_000, extraEnv = {}) {
  return execFileSync(cmd, args, {
    cwd,
    env: { ...process.env, ...extraEnv },
    encoding: "utf8",
    timeout,
    windowsHide: true,
    maxBuffer: 64 * 1024 * 1024,
  });
}
