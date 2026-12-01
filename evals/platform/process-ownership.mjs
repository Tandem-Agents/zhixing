import { createHash, randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { getDevTempRoot } from "../../scripts/dev-temp.mjs";

/**
 * Host process birth-identity verification, clean trial environment builder,
 * collision-free port planning (without premature directory creation), and safe path containment.
 *
 * Note: `os.homedir()` is imported ONLY here (`biome.json` explicit override) solely to compute
 * the daily `~/.zhixing` port so evaluation trials NEVER collide with the user's daily host instance.
 */

export function generateTrialMachineId() {
  return randomBytes(16).toString("hex");
}

/**
 * Compute deterministic Zhixing loopback port for a target `ZHIXING_HOME`, resolving existing
 * parent realpath even BEFORE `zhixingHomePath` itself is created on disk!
 * @param {string} zhixingHomePath
 * @returns {number}
 */
export function computeZhixingHomePort(zhixingHomePath) {
  const abs = path.resolve(zhixingHomePath);
  let canonical = abs;
  try {
    canonical = fs.realpathSync.native(abs);
  } catch {
    const parent = path.dirname(abs);
    if (fs.existsSync(parent)) {
      try {
        canonical = path.join(fs.realpathSync.native(parent), path.basename(abs));
      } catch {
        canonical = abs;
      }
    }
  }
  if (process.platform === "win32") canonical = canonical.toLowerCase();
  const digest = createHash("sha256").update(canonical, "utf8").digest();
  return 18900 + (digest.readUInt16BE(0) % 1000);
}

/**
 * @param {number} port
 * @param {string} [host]
 * @returns {Promise<boolean>}
 */
export async function isTcpPortFree(port, host = "127.0.0.1") {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once("error", () => resolve(false));
    server.listen(port, host, () => {
      server.close(() => resolve(true));
    });
  });
}

/**
 * Plan a collision-free `(trialHome, hostPort)` pair WITHOUT creating `trialHome` on disk yet,
 * so `ledger.reserveAttempt` commits BEFORE any trial directory is materialized (`36b` Major #5)!
 * @param {string} baseDir
 * @param {string} attemptId
 * @returns {Promise<{ trialHome: string, hostPort: number, dailyPort: number }>}
 */
export async function planCollisionFreeTrialHome(baseDir, attemptId) {
  const dailyHome = path.join(os.homedir(), ".zhixing");
  const dailyPort = computeZhixingHomePort(dailyHome);

  for (let nonce = 0; nonce < 200; nonce++) {
    const candidateHome = path.resolve(baseDir, nonce === 0 ? `${attemptId}-home` : `${attemptId}-home-${nonce}`);
    const port = computeZhixingHomePort(candidateHome);
    if (port !== dailyPort && (await isTcpPortFree(port))) {
      return { trialHome: candidateHome, hostPort: port, dailyPort };
    }
  }
  throw new Error(`Unable to allocate collision-free Zhixing home port after 200 attempts under ${baseDir}`);
}

/**
 * Materialize a collision-free trialHome directory (for callers that have already reserved the attempt).
 * @param {string} baseDir
 * @param {string} attemptId
 */
export async function allocateCollisionFreeTrialHome(baseDir, attemptId) {
  const planned = await planCollisionFreeTrialHome(baseDir, attemptId);
  fs.mkdirSync(planned.trialHome, { recursive: true });
  return planned;
}

/**
 * @param {number} pid
 * @returns {boolean}
 */
export function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    if (err && typeof err === "object" && "code" in err && err.code === "EPERM") return true;
    return false;
  }
}

/**
 * @param {string} relUnderSystem32
 * @param {string} bareFallback
 * @returns {string}
 */
function resolveWindowsSystemBinary(relUnderSystem32, bareFallback) {
  if (process.env.ZX_EVAL_DISABLE_SYSTEMROOT_FALLBACK === "1") return bareFallback;
  const sysRoot = process.env.SystemRoot || process.env.WINDIR || "C:\\Windows";
  const candidate = path.join(sysRoot, "System32", relUnderSystem32);
  if (fs.existsSync(candidate)) return candidate;
  return bareFallback;
}

/**
 * Query genuine OS kernel process birth identity (`36b` Major #5: NEVER fake `pid:<pid>` as verified birth identity!).
 *   - Windows: WMI `Win32_Process.CreationDate` ISO UTC timestamp
 *   - Linux: `/proc/<pid>/stat` field 22 (`starttime` kernel clock ticks)
 *   - macOS / BSD: `ps -p <pid> -o lstart=`
 *   - Otherwise: returns `null` so unverified PIDs are quarantined rather than blindly killed!
 * @param {number} pid
 * @returns {string | null}
 */
export function getProcessBirthIdentity(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  if (process.platform === "win32") {
    const psExe = resolveWindowsSystemBinary(path.join("WindowsPowerShell", "v1.0", "powershell.exe"), "powershell.exe");
    try {
      const out = execFileSync(
        psExe,
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          `$p = Get-CimInstance Win32_Process -Filter "ProcessId = ${pid}" -ErrorAction SilentlyContinue; if ($p) { $p.CreationDate.ToUniversalTime().ToString('o') }`,
        ],
        { encoding: "utf8", timeout: 5000, windowsHide: true },
      ).trim();
      return out || null;
    } catch {
      return null;
    }
  }

  if (process.platform === "linux") {
    try {
      const statText = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
      const closeParen = statText.lastIndexOf(")");
      if (closeParen > 0) {
        const restFields = statText.slice(closeParen + 2).trim().split(/\s+/);
        const startTicks = restFields[19]; // field 22 (1-based) = index 19 after `(comm) `
        if (startTicks && /^\d+$/.test(startTicks)) {
          return `linux-proc-starttime:${startTicks}`;
        }
      }
    } catch {
      return null;
    }
    return null;
  }

  if (process.platform === "darwin") {
    try {
      const out = execFileSync("ps", ["-p", String(pid), "-o", "lstart="], {
        encoding: "utf8",
        timeout: 3000,
      }).trim();
      return out ? `darwin-lstart:${out}` : null;
    } catch {
      return null;
    }
  }

  return null;
}

/**
 * @param {number} pid
 * @param {string | null | undefined} expectedBirthIdentity
 * @param {{ isAliveFn?: (p: number) => boolean, birthQueryFn?: (p: number) => string | null }} [opts]
 */
export function terminateOwnedProcessVerified(pid, expectedBirthIdentity, opts = {}) {
  if (!Number.isInteger(pid) || pid <= 0 || !expectedBirthIdentity) {
    return { terminated: false, reason: "missing_pid_or_birth_identity" };
  }
  // Reject synthetic legacy `pid:<n>` placeholders that lack real birth-timestamp proof!
  if (String(expectedBirthIdentity).startsWith("pid:")) {
    return { terminated: false, reason: "unverified_pid_only_identity" };
  }

  const aliveCheck = typeof opts.isAliveFn === "function" ? opts.isAliveFn : isProcessAlive;
  const birthQuery = typeof opts.birthQueryFn === "function" ? opts.birthQueryFn : getProcessBirthIdentity;

  if (!aliveCheck(pid)) {
    return { terminated: true, reason: "already_exited" };
  }

  const currentBirth = birthQuery(pid);
  if (!currentBirth) {
    if (!aliveCheck(pid)) {
      return { terminated: true, reason: "already_exited" };
    }
    return {
      terminated: false,
      reason: "identity_query_unavailable_process_still_alive",
    };
  }
  if (currentBirth !== expectedBirthIdentity) {
    return {
      terminated: false,
      reason: `pid_reused_birth_mismatch:expected=${expectedBirthIdentity}:actual=${currentBirth}`,
    };
  }
  try {
    if (process.platform === "win32") {
      const taskkillExe = resolveWindowsSystemBinary("taskkill.exe", "taskkill.exe");
      execFileSync(taskkillExe, ["/PID", String(pid), "/T", "/F"], {
        encoding: "utf8",
        timeout: 5000,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } else {
      process.kill(pid, "SIGKILL");
    }
    return { terminated: true, reason: "killed_verified_owner" };
  } catch {
    if (!aliveCheck(pid)) {
      return { terminated: true, reason: "exited_concurrently" };
    }
    return { terminated: false, reason: "kill_failed" };
  }
}

const HOST_SECRET_ENV_BLACKLIST = [
  /^OPENAI_/i,
  /^ANTHROPIC_/i,
  /^GEMINI_/i,
  /^GOOGLE_/i,
  /^DEEPSEEK_/i,
  /^DASHSCOPE_/i,
  /^FEISHU_/i,
  /^GITHUB_TOKEN$/i,
  /^GH_TOKEN$/i,
  /^AWS_/i,
  /^AZURE_/i,
  /^CURSOR_/i,
  /^CLAUDE_/i,
  /^CODEX_/i,
  /^OPENCODE_/i,
  /^ZHIXING_/i,
  /^DISPLAY$/i,
  /^WAYLAND_DISPLAY$/i,
  /^XDG_CURRENT_DESKTOP$/i,
];

/**
 * @param {Record<string, string | undefined>} [explicitEnv]
 * @param {string} [trialTempDir]
 * @returns {Record<string, string>}
 */
export function buildCleanTrialEnv(explicitEnv = {}, trialTempDir = undefined) {
  /** @type {Record<string, string>} */
  const clean = {};
  const safePassthroughKeys = [
    "PATH",
    "Path",
    "SYSTEMROOT",
    "SystemRoot",
    "COMSPEC",
    "ComSpec",
    "WINDIR",
    "windir",
    "PATHEXT",
    "NUMBER_OF_PROCESSORS",
    "PROCESSOR_ARCHITECTURE",
    "OS",
    "LOCALAPPDATA",
    "APPDATA",
    "ProgramData",
    "ProgramFiles",
    "SystemDrive",
  ];
  for (const key of safePassthroughKeys) {
    const val = process.env[key];
    if (val !== undefined) {
      clean[key] = val;
    }
  }
  for (const k of Object.keys(clean)) {
    if (HOST_SECRET_ENV_BLACKLIST.some((rx) => rx.test(k))) {
      delete clean[k];
    }
  }
  if (trialTempDir) {
    fs.mkdirSync(trialTempDir, { recursive: true });
    clean.TEMP = trialTempDir;
    clean.TMP = trialTempDir;
    clean.TMPDIR = trialTempDir;
  } else {
    const fallbackTmp = getDevTempRoot();
    clean.TEMP = fallbackTmp;
    clean.TMP = fallbackTmp;
    clean.TMPDIR = fallbackTmp;
  }
  for (const [k, v] of Object.entries(explicitEnv)) {
    if (v !== undefined) {
      clean[k] = v;
    }
  }
  return clean;
}

/**
 * Verify `candidateDir` is a strict, non-symlink descendant of `allowedParentDir` before deletion (`3.2 §4.2`).
 * @param {string | null | undefined} candidateDir
 * @param {string | null | undefined} allowedParentDir
 * @returns {boolean}
 */
export function isSafeOwnedSubdirectory(candidateDir, allowedParentDir) {
  if (!candidateDir || !allowedParentDir) return false;
  const resolvedParent = path.resolve(allowedParentDir);
  const resolvedTarget = path.resolve(candidateDir);
  if (resolvedTarget === resolvedParent) return false;
  const rel = path.relative(resolvedParent, resolvedTarget);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return false;

  if (fs.existsSync(resolvedTarget)) {
    const lstat = fs.lstatSync(resolvedTarget);
    if (lstat.isSymbolicLink()) return false;
    if (fs.existsSync(resolvedParent)) {
      const realParent = fs.realpathSync.native(resolvedParent);
      const realTarget = fs.realpathSync.native(resolvedTarget);
      const realRel = path.relative(realParent, realTarget);
      if (!realRel || realRel.startsWith("..") || path.isAbsolute(realRel)) return false;
    }
  }
  return true;
}
