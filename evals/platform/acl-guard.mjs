import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { sha256Hex } from "../storage/canonical.mjs";

/**
 * Windows NTFS Kernel ACL & Source-Bound Restricted-Token Probe (`36b` Major #7).
 *
 * The C# helper source lives in `assets/restricted-dev-exec.cs` and its compiled binary
 * cache name is cryptographically bound to `sha256Hex(source + recipe)` so updating the
 * helper source NEVER reuses an outdated `.exe`.
 */

const HELPER_RECIPE_TAG = "restricted-dev-exec-recipe-v2";
const HELPER_CS_ASSET_PATH = path.resolve(import.meta.dirname, "assets/restricted-dev-exec.cs");

const CSC_CANDIDATES = [
  path.join(process.env.WINDIR || "C:\\Windows", "Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe"),
  path.join(process.env.WINDIR || "C:\\Windows", "Microsoft.NET\\Framework\\v4.0.30319\\csc.exe"),
];

export function currentWindowsPrincipal() {
  return execFileSync("whoami.exe", [], { encoding: "utf8", windowsHide: true }).trim();
}

/**
 * @param {string} targetDir
 * @param {{ allowReadControlForAudit?: boolean }} [options]
 */
export function applyRefereeExclusiveAcl(targetDir, { allowReadControlForAudit = true } = {}) {
  const resolved = path.resolve(targetDir);
  fs.mkdirSync(resolved, { recursive: true });
  if (process.platform !== "win32") {
    fs.chmodSync(resolved, 0o700);
    return { targetDir: resolved, mode: "posix-0700", refereePrincipal: null, aclDump: "0700" };
  }

  const refereePrincipal = currentWindowsPrincipal();
  const args = [resolved, "/inheritance:r", "/grant:r", `${refereePrincipal}:(OI)(CI)(F)`];
  if (allowReadControlForAudit) {
    args.push("/grant", "*S-1-5-11:(OI)(CI)(RC)");
  }
  execFileSync("icacls.exe", args, {
    encoding: "utf8",
    windowsHide: true,
    timeout: 15_000,
  });
  try {
    execFileSync("icacls.exe", [path.join(resolved, "*"), "/reset", "/t", "/c", "/q"], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 15_000,
    });
  } catch {
    // Empty target directory has no child entries to reset.
  }

  const aclDump = execFileSync("icacls.exe", [resolved], { encoding: "utf8", windowsHide: true }).trim();
  return { targetDir: resolved, mode: "win32-dacl", refereePrincipal, aclDump };
}

/**
 * Compile `restricted-dev-exec-<sourceSha12>.exe` bound to current C# source + compiler recipe.
 * @param {string} binDir
 * @returns {string}
 */
export function ensureRestrictedDevHelper(binDir) {
  fs.mkdirSync(binDir, { recursive: true });
  const csc = CSC_CANDIDATES.find((p) => fs.existsSync(p));
  if (!csc) {
    throw new Error("Windows .NET csc.exe not found for building restricted-dev-exec helper");
  }
  const csSource = fs.readFileSync(HELPER_CS_ASSET_PATH, "utf8");
  const sourceRecipeDigest = sha256Hex(`${HELPER_RECIPE_TAG}\n${csc.toLowerCase()}\n${csSource}`).slice(0, 16);
  const exePath = path.join(binDir, `restricted-dev-exec-${sourceRecipeDigest}.exe`);
  if (fs.existsSync(exePath)) return exePath;

  const stagedCsPath = path.join(binDir, `restricted-dev-exec-${sourceRecipeDigest}.cs`);
  fs.writeFileSync(stagedCsPath, csSource, "utf8");
  execFileSync(csc, ["/nologo", "/target:exe", `/out:${exePath}`, stagedCsPath], {
    encoding: "utf8",
    windowsHide: true,
    timeout: 30_000,
  });
  return exePath;
}

/**
 * Non-secret ACL sentinel probe (`<EVAL_ROOT>/acl-sentinel-demo`).
 * Note: This verifies restricted-token NT DACL enforcement on non-secret sentinel data;
 * single-user Windows NTFS Owner `WDAC` boundary remains separately disclosed per Todo 3.
 * @param {string} evalRoot
 */
export function setupAndVerifyAclSentinelDemo(evalRoot) {
  const demoRoot = path.join(path.resolve(evalRoot), "acl-sentinel-demo");
  const vaultDir = path.join(demoRoot, "vault");
  const summaryDir = path.join(demoRoot, "dev-summary");
  if (fs.existsSync(demoRoot)) {
    fs.rmSync(demoRoot, { recursive: true, force: true });
  }
  fs.mkdirSync(vaultDir, { recursive: true });
  fs.mkdirSync(summaryDir, { recursive: true });

  const keyPath = path.join(vaultDir, "sentinel.key");
  const sealedPath = path.join(vaultDir, "sentinel.sealed.json");
  const summaryPath = path.join(summaryDir, "summary.json");

  const demoKey = randomBytes(32);
  fs.writeFileSync(keyPath, `${demoKey.toString("hex")}\n`, "utf8");
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", demoKey, iv);
  const nonSecretPayload = {
    sentinel_id: "SENTINEL-NON-SECRET-001",
    note: "This is a public non-secret sentinel proving OS kernel ACL separation.",
    syntheticCheckValue: 42,
  };
  const enc = Buffer.concat([cipher.update(Buffer.from(JSON.stringify(nonSecretPayload), "utf8")), cipher.final()]);
  const tag = cipher.getAuthTag();
  fs.writeFileSync(
    sealedPath,
    `${JSON.stringify(
      {
        schema: "sentinel-sealed-v1",
        sentinel_id: "SENTINEL-NON-SECRET-001",
        ivHex: iv.toString("hex"),
        tagHex: tag.toString("hex"),
        ciphertextHex: enc.toString("hex"),
      },
      null,
      2,
    )}\n`,
    "utf8",
  );

  const aclInfo = applyRefereeExclusiveAcl(vaultDir, { allowReadControlForAudit: true });

  const refereeKey = Buffer.from(fs.readFileSync(keyPath, "utf8").trim(), "hex");
  const sealedEnv = JSON.parse(fs.readFileSync(sealedPath, "utf8"));
  const decipher = createDecipheriv("aes-256-gcm", refereeKey, Buffer.from(sealedEnv.ivHex, "hex"));
  decipher.setAuthTag(Buffer.from(sealedEnv.tagHex, "hex"));
  const unsealedObj = JSON.parse(
    Buffer.concat([decipher.update(Buffer.from(sealedEnv.ciphertextHex, "hex")), decipher.final()]).toString("utf8"),
  );
  const refereeUnsealSucceeded = unsealedObj.syntheticCheckValue === 42;

  fs.writeFileSync(
    summaryPath,
    `${JSON.stringify(
      {
        sentinel_id: sealedEnv.sentinel_id,
        verdict: refereeUnsealSucceeded ? "verified_pass" : "verified_fail",
        promptOrKeyExported: false,
        evaluatedBy: aclInfo.refereePrincipal,
        evaluatedAt: new Date().toISOString(),
      },
      null,
      2,
    )}\n`,
    "utf8",
  );

  const exePath = ensureRestrictedDevHelper(path.join(path.resolve(evalRoot), "bin"));
  const probeRaw = execFileSync(exePath, ["probe-sentinel", keyPath, sealedPath, summaryPath], {
    encoding: "utf8",
    windowsHide: true,
    timeout: 15_000,
  }).trim();
  const restrictedTokenProbe = JSON.parse(probeRaw);

  const keyAclDump = execFileSync("icacls.exe", [keyPath], { encoding: "utf8", windowsHide: true }).trim();
  const sealedAclDump = execFileSync("icacls.exe", [sealedPath], { encoding: "utf8", windowsHide: true }).trim();

  return {
    ok:
      refereeUnsealSucceeded &&
      restrictedTokenProbe.readKeyDenied &&
      restrictedTokenProbe.writeKeyDenied &&
      restrictedTokenProbe.readSealedDenied &&
      restrictedTokenProbe.writeSealedDenied &&
      restrictedTokenProbe.summaryReadable,
    demoRoot,
    vaultDir,
    keyPath,
    sealedPath,
    summaryPath,
    helperExePath: exePath,
    refereeUnsealSucceeded,
    restrictedTokenProbe,
    vaultAclDump: aclInfo.aclDump,
    keyAclDump,
    sealedAclDump,
  };
}
