import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

/**
 * Shared CLI binary discovery, Windows `.cmd` shim unwrapping, workspace path confinement,
 * and leak-free timeout racing (`36b` Major #6: always clears `setTimeout` when the primary promise wins!).
 */

/**
 * Race `promise` against a timeout, ALWAYS clearing the timer in `finally` so successful turns
 * never leave dangling `setTimeout` handles on the Node event loop.
 * @template T
 * @param {Promise<T>} promise
 * @param {number} timeoutMs
 * @param {string} timeoutMessage
 * @returns {Promise<T>}
 */
export async function raceWithCleanupTimer(promise, timeoutMs, timeoutMessage) {
  /** @type {ReturnType<typeof setTimeout> | null} */
  let timer = null;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(timeoutMessage)), timeoutMs);
  });
  try {
    return /** @type {T} */ (await Promise.race([promise, timeoutPromise]));
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

/**
 * @param {string} cmdName
 * @returns {string | null}
 */
export function resolveBinaryPath(cmdName) {
  const whereCmd = process.platform === "win32" ? "where.exe" : "which";
  try {
    const lines = execFileSync(whereCmd, [cmdName], {
      encoding: "utf8",
      timeout: 5000,
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
    })
      .trim()
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (process.platform === "win32") {
      return lines.find((l) => /\.(exe|cmd|bat)$/i.test(l)) ?? lines[0] ?? null;
    }
    return lines[0] ?? null;
  } catch {
    return null;
  }
}

/**
 * Spawn an external CLI binary, unwrapping Windows `.cmd`/`.bat` shims directly to `.exe` or Node `.js`
 * whenever possible so signals and arguments pass cleanly without `cmd.exe` quoting issues.
 * @param {string} binPath
 * @param {string[]} args
 * @param {import("node:child_process").SpawnOptions} options
 */
export function spawnCliProcess(binPath, args, options) {
  if (process.platform === "win32" && /\.(cmd|bat)$/i.test(binPath) && fs.existsSync(binPath)) {
    try {
      const shimText = fs.readFileSync(binPath, "utf8");
      const dp0 = path.dirname(binPath);
      const exeMatch = shimText.match(/"%dp0%[\\/]([^"]+\.exe)"/i);
      if (exeMatch?.[1]) {
        const directExe = path.resolve(dp0, exeMatch[1]);
        if (fs.existsSync(directExe)) {
          return spawn(directExe, args, options);
        }
      }
      const jsMatch = shimText.match(/"%dp0%[\\/]([^"]+\.(?:c?m?js))"/i);
      if (jsMatch?.[1]) {
        const directJs = path.resolve(dp0, jsMatch[1]);
        if (fs.existsSync(directJs)) {
          return spawn(process.execPath, [directJs, ...args], options);
        }
      }
    } catch {
      // Fallback to ComSpec invocation below.
    }
    const quoted = [binPath, ...args]
      .map((a) => (/[\s"&|<>^()]/.test(a) ? `"${a.replaceAll('"', '""')}"` : a))
      .join(" ");
    return spawn(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", `"${quoted}"`], {
      ...options,
      windowsVerbatimArguments: true,
    });
  }
  return spawn(binPath, args, options);
}

/**
 * Probe installed CLI binary and version string dynamically (`36b` Major #6: live probed versions enter reports).
 * @param {string} cmdName
 * @returns {Promise<{ installed: boolean, bin: string | null, version: string | null }>}
 */
export function detectInstalledCliVersion(cmdName) {
  const bin = resolveBinaryPath(cmdName);
  if (!bin) return Promise.resolve({ installed: false, bin: null, version: null });
  try {
    const child = spawnCliProcess(bin, ["--version"], {
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    return new Promise((resolve) => {
      let out = "";
      const t = setTimeout(() => {
        try {
          child.kill();
        } catch {
          // Ignore kill error on version probe timeout.
        }
        resolve({ installed: true, bin, version: "timeout" });
      }, 6000);
      child.stdout?.on("data", (c) => {
        out += c.toString("utf8");
      });
      child.stderr?.on("data", (c) => {
        out += c.toString("utf8");
      });
      child.once("error", () => {
        clearTimeout(t);
        resolve({ installed: false, bin, version: null });
      });
      child.once("exit", (code) => {
        clearTimeout(t);
        resolve({ installed: code === 0, bin, version: out.trim().split(/\r?\n/)[0] || null });
      });
    });
  } catch {
    return Promise.resolve({ installed: false, bin, version: null });
  }
}

/**
 * @param {string} workspaceDir
 * @param {string} candidatePath
 * @returns {boolean}
 */
export function isPathConfinedToWorkspace(workspaceDir, candidatePath) {
  try {
    const wsReal = fs.existsSync(workspaceDir)
      ? fs.realpathSync.native(path.resolve(workspaceDir))
      : path.resolve(workspaceDir);
    const resolved = path.resolve(wsReal, candidatePath);
    const checkTarget = fs.existsSync(resolved) ? fs.realpathSync.native(resolved) : resolved;
    if (checkTarget === wsReal) return true;
    const rel = path.relative(wsReal, checkTarget);
    return Boolean(rel && !rel.startsWith("..") && !path.isAbsolute(rel));
  } catch {
    return false;
  }
}

/**
 * Terminate a child CLI process tree cleanly when closing a session.
 * @param {import("node:child_process").ChildProcess} child
 * @param {{ isOci?: boolean }} [options]
 */
export async function terminateAdapterChildProcess(child, options = {}) {
  if (!child || child.exitCode !== null) return;
  await new Promise((resolve) => {
    if (!options.isOci && process.platform === "win32" && child.pid) {
      try {
        execFileSync("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], {
          windowsHide: true,
          stdio: "ignore",
          timeout: 5000,
        });
      } catch {
        // Process may have exited concurrently.
      }
    } else {
      try {
        child.kill();
      } catch {
        // Process may have exited concurrently.
      }
    }
    const t = setTimeout(() => resolve(undefined), 1500);
    child.once?.("exit", () => {
      clearTimeout(t);
      resolve(undefined);
    });
  });
}
