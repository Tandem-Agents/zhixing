import fs from "node:fs";
import path from "node:path";

/**
 * Self-contained closure materialization & junction rewriting (`Round 8 Item 2`).
 * Guarantees published runtime closures have zero broken symlinks and zero external links outside `closureDir`.
 */

/**
 * @param {string} p
 * @returns {string}
 */
function stripWinDevicePrefix(p) {
  return String(p).replace(/^\\\\\?\\/, "");
}

/**
 * @param {string} srcDir
 * @param {string} dstDir
 * @param {string} origRoot
 * @param {string} newRoot
 */
export function copyDirPreservingJunctions(srcDir, dstDir, origRoot, newRoot) {
  fs.mkdirSync(dstDir, { recursive: true });
  const normOrig = path.resolve(stripWinDevicePrefix(origRoot));
  const normNew = path.resolve(stripWinDevicePrefix(newRoot));
  for (const ent of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const srcFull = path.join(srcDir, ent.name);
    const dstFull = path.join(dstDir, ent.name);
    const lstat = fs.lstatSync(srcFull);
    if (lstat.isSymbolicLink()) {
      const rawTarget = stripWinDevicePrefix(fs.readlinkSync(srcFull));
      const absTarget = path.resolve(path.dirname(srcFull), rawTarget);
      const isUnderOrig =
        absTarget.toLowerCase() === normOrig.toLowerCase() ||
        absTarget.toLowerCase().startsWith((normOrig + path.sep).toLowerCase());
      const mappedTarget = isUnderOrig ? normNew + absTarget.slice(normOrig.length) : absTarget;
      fs.symlinkSync(mappedTarget, dstFull, "junction");
    } else if (lstat.isDirectory()) {
      copyDirPreservingJunctions(srcFull, dstFull, normOrig, normNew);
    } else {
      fs.copyFileSync(srcFull, dstFull);
    }
  }
}

/**
 * @param {string} pkgDir
 * @returns {{ name: string | null, deps: string[] }}
 */
function readPkgJsonNameAndDeps(pkgDir) {
  const p = path.join(pkgDir, "package.json");
  if (!fs.existsSync(p)) return { name: null, deps: [] };
  try {
    const obj = JSON.parse(fs.readFileSync(p, "utf8"));
    const deps = [
      ...Object.keys(obj.dependencies ?? {}),
      ...Object.keys(obj.optionalDependencies ?? {}),
    ];
    return { name: typeof obj.name === "string" ? obj.name : null, deps };
  } catch {
    return { name: null, deps: [] };
  }
}

/**
 * @param {string} nmDir
 * @param {Set<string>} outSet
 */
function collectNodeModulesEntryNames(nmDir, outSet) {
  if (!fs.existsSync(nmDir) || fs.lstatSync(nmDir).isSymbolicLink()) return;
  for (const ent of fs.readdirSync(nmDir, { withFileTypes: true })) {
    if (ent.name.startsWith(".")) continue;
    if (ent.name.startsWith("@")) {
      const scopeDir = path.join(nmDir, ent.name);
      if (!fs.lstatSync(scopeDir).isSymbolicLink() && ent.isDirectory()) {
        for (const sub of fs.readdirSync(scopeDir, { withFileTypes: true })) {
          outSet.add(`${ent.name}/${sub.name}`);
        }
      }
    } else {
      outSet.add(ent.name);
    }
  }
}

/**
 * @param {string} closureDir
 * @param {string[]} rootDeps
 * @returns {Set<string>}
 */
function collectReferencedPackagesInClosure(closureDir, rootDeps) {
  const referenced = new Set(rootDeps);
  const topNm = path.join(closureDir, "node_modules");
  collectNodeModulesEntryNames(topNm, referenced);
  const pnpmDir = path.join(topNm, ".pnpm");
  if (fs.existsSync(pnpmDir) && !fs.lstatSync(pnpmDir).isSymbolicLink()) {
    for (const ent of fs.readdirSync(pnpmDir, { withFileTypes: true })) {
      if (ent.name === "node_modules" || !ent.isDirectory()) continue;
      collectNodeModulesEntryNames(path.join(pnpmDir, ent.name, "node_modules"), referenced);
    }
  }
  return referenced;
}

/**
 * @param {string} closureDir
 */
export function hermeticizeDeployedClosure(closureDir) {
  const resolvedRoot = path.resolve(closureDir);
  const normRoot = process.platform === "win32" ? resolvedRoot.toLowerCase() : resolvedRoot;
  const rootMeta = readPkgJsonNameAndDeps(resolvedRoot);
  /** @type {Set<string> | null} */
  let referencedPkgs = null;

  /**
   * @param {string} absPath
   * @returns {boolean}
   */
  const isInsideClosure = (absPath) => {
    const resolved = path.resolve(absPath);
    const n = process.platform === "win32" ? resolved.toLowerCase() : resolved;
    return n === normRoot || n.startsWith(normRoot + path.sep);
  };

  /**
   * @param {string} dir
   * @param {Set<string>} [activeMaterializing]
   */
  const walk = (dir, activeMaterializing = new Set()) => {
    if (!fs.existsSync(dir) || fs.lstatSync(dir).isSymbolicLink()) return;
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      const lstat = fs.lstatSync(full);
      if (lstat.isSymbolicLink()) {
        const rawTarget = fs.readlinkSync(full);
        let realTarget;
        try {
          realTarget = path.resolve(fs.realpathSync.native(full));
        } catch {
          throw new Error(`Broken symlink in headless closure cannot be published: ${full} -> ${rawTarget}`);
        }
        if (isInsideClosure(realTarget)) {
          continue;
        }

        const relPosix = path.relative(resolvedRoot, full).replaceAll("\\", "/");
        const targetStat = fs.statSync(realTarget);

        if (targetStat.isDirectory() && relPosix.startsWith("node_modules/.pnpm/node_modules/")) {
          const { name: targetPkgName } = readPkgJsonNameAndDeps(realTarget);
          if (targetPkgName && rootMeta.name && targetPkgName === rootMeta.name) {
            fs.unlinkSync(full);
            fs.symlinkSync(resolvedRoot, full, "junction");
            continue;
          }
          if (targetPkgName) {
            const inClosureCandidate = path.join(resolvedRoot, "node_modules", ...targetPkgName.split("/"));
            if (fs.existsSync(inClosureCandidate)) {
              const candReal = path.resolve(fs.realpathSync.native(inClosureCandidate));
              if (isInsideClosure(candReal)) {
                fs.unlinkSync(full);
                fs.symlinkSync(candReal, full, "junction");
                continue;
              }
            }
            if (!referencedPkgs) {
              referencedPkgs = collectReferencedPackagesInClosure(resolvedRoot, rootMeta.deps);
            }
            const looksLikeWorkspaceSourcePkg =
              fs.existsSync(path.join(realTarget, "tsconfig.json")) || fs.existsSync(path.join(realTarget, "src"));
            if (!referencedPkgs.has(targetPkgName) && looksLikeWorkspaceSourcePkg) {
              fs.unlinkSync(full);
              continue;
            }
          }
        }

        fs.unlinkSync(full);
        if (targetStat.isDirectory()) {
          const normRealTarget = process.platform === "win32" ? realTarget.toLowerCase() : realTarget;
          if (activeMaterializing.has(normRealTarget)) {
            throw new Error(`External directory symlink cycle cannot be materialized into closure: ${full} -> ${realTarget}`);
          }
          const nextActive = new Set(activeMaterializing);
          nextActive.add(normRealTarget);
          copyDirPreservingJunctions(realTarget, full, realTarget, path.resolve(full));
          referencedPkgs = null;
          walk(full, nextActive);
        } else if (targetStat.isFile()) {
          fs.copyFileSync(realTarget, full);
        } else {
          throw new Error(`Unsupported external symlink target type in closure: ${full} -> ${realTarget}`);
        }
      } else if (lstat.isDirectory()) {
        walk(full, activeMaterializing);
      }
    }
  };

  walk(resolvedRoot);
  assertHermeticClosure(resolvedRoot, isInsideClosure);
}

/**
 * @param {string} resolvedRoot
 * @param {(absPath: string) => boolean} isInsideClosure
 */
function assertHermeticClosure(resolvedRoot, isInsideClosure) {
  /** @param {string} dir */
  const verify = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      const lstat = fs.lstatSync(full);
      if (lstat.isSymbolicLink()) {
        let realTarget;
        try {
          realTarget = path.resolve(fs.realpathSync.native(full));
        } catch {
          throw new Error(`Post-hermeticize broken symlink detected in closure: ${full}`);
        }
        if (!isInsideClosure(realTarget)) {
          throw new Error(`Post-hermeticize external symlink leak detected in closure: ${full} -> ${realTarget}`);
        }
      } else if (lstat.isDirectory()) {
        verify(full);
      }
    }
  };
  verify(resolvedRoot);
}

/**
 * @param {string} rootDir
 * @param {string} oldPrefix
 * @param {string} newPrefix
 */
export function repointStageJunctionsRecursive(rootDir, oldPrefix, newPrefix) {
  if (!fs.existsSync(rootDir) || fs.lstatSync(rootDir).isSymbolicLink()) return;
  const normOld = path.resolve(stripWinDevicePrefix(oldPrefix));
  const normNew = path.resolve(stripWinDevicePrefix(newPrefix));
  for (const ent of fs.readdirSync(rootDir, { withFileTypes: true })) {
    const full = path.join(rootDir, ent.name);
    const lstat = fs.lstatSync(full);
    if (lstat.isSymbolicLink()) {
      const target = stripWinDevicePrefix(fs.readlinkSync(full));
      const absTarget = path.resolve(path.dirname(full), target);
      const isUnderOld =
        absTarget.toLowerCase() === normOld.toLowerCase() ||
        absTarget.toLowerCase().startsWith((normOld + path.sep).toLowerCase());
      if (isUnderOld) {
        const rewritten = normNew + absTarget.slice(normOld.length);
        fs.unlinkSync(full);
        fs.symlinkSync(rewritten, full, "junction");
      }
    } else if (lstat.isDirectory()) {
      repointStageJunctionsRecursive(full, normOld, normNew);
    }
  }
}

/**
 * @param {string} targetPath
 */
export function assertNoAncestorNodeModules(targetPath) {
  let cur = path.resolve(targetPath);
  while (true) {
    if (fs.existsSync(path.join(cur, "node_modules"))) {
      throw new Error(`Ancestor directory contains node_modules (${cur}), violating clean closure isolation!`);
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
}
