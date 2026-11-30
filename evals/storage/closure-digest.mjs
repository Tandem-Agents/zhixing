import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/**
 * Versioned Runtime Closure Digest & Worktree Input Hashers (`3.2 §1.3`).
 * Pure read-only filesystem hashing — never creates or mutates directories.
 */

const GLOBAL_FROZEN_FILE_SHA_CACHE = new Map();
export const DEFAULT_CLOSURE_DIGEST_SCHEME = "canonical-graph-v2";

/**
 * @param {string} str
 * @returns {string}
 */
export function sha256String(str) {
  return createHash("sha256").update(str, "utf8").digest("hex");
}

/**
 * @param {string[]} paths
 * @returns {string}
 */
export function sha256Files(paths) {
  const h = createHash("sha256");
  for (const p of paths) {
    h.update(fs.readFileSync(p));
    h.update("\0");
  }
  return h.digest("hex");
}

/**
 * @param {string} dir
 * @param {string[]} out
 * @param {{ mode: "source" | "dist" }} options
 */
export function collectRuntimeInputFiles(dir, out, { mode }) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ent.name === "node_modules" || ent.name === ".turbo" || ent.name === "__tests__") continue;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      if (mode === "source" && (ent.name === "dist" || ent.name === "build")) continue;
      collectRuntimeInputFiles(full, out, { mode });
    } else if (ent.isFile()) {
      const rel = full.replaceAll("\\", "/");
      if (mode === "dist") {
        if (rel.includes("/dist/") && /\.(?:c?m?js|node|json)$/i.test(ent.name)) out.push(full);
      } else if (/\.(?:ts|tsx|c?m?js|json|cs|cc|h|gyp)$/i.test(ent.name)) {
        out.push(full);
      }
    }
  }
}

/**
 * @param {string} baseDir
 * @param {string[]} absFiles
 * @returns {string}
 */
export function hashRelativeFileList(baseDir, absFiles) {
  const sorted = absFiles
    .map((f) => ({ rel: path.relative(baseDir, f).replaceAll("\\", "/"), full: f }))
    .sort((a, b) => a.rel.localeCompare(b.rel));
  const h = createHash("sha256");
  for (const item of sorted) {
    h.update(item.rel, "utf8");
    h.update("\0");
    h.update(fs.readFileSync(item.full));
    h.update("\0");
  }
  return h.digest("hex");
}

/**
 * @param {Map<string, string>} fileShaMemo
 * @param {bigint} nowMsBig
 * @param {(p: string) => string} normPath
 * @returns {(realFilePath: string) => string}
 */
function makeCachedFileHasher(fileShaMemo, nowMsBig, normPath) {
  return (realFilePath) => {
    const k = normPath(realFilePath);
    const hit = fileShaMemo.get(k);
    if (hit) return hit;
    const st = fs.statSync(realFilePath, { bigint: true });
    const ageMsBig = nowMsBig - st.mtimeNs / 1_000_000n;
    if (ageMsBig > 5_000n) {
      const gHit = GLOBAL_FROZEN_FILE_SHA_CACHE.get(k);
      if (gHit && gHit.size === st.size && gHit.mtimeNs === st.mtimeNs && gHit.ctimeNs === st.ctimeNs) {
        fileShaMemo.set(k, gHit.digest);
        return gHit.digest;
      }
    }
    const digest = createHash("sha256").update(fs.readFileSync(realFilePath)).digest("hex");
    fileShaMemo.set(k, digest);
    if (ageMsBig > 5_000n) {
      GLOBAL_FROZEN_FILE_SHA_CACHE.set(k, {
        size: st.size,
        mtimeNs: st.mtimeNs,
        ctimeNs: st.ctimeNs,
        digest,
      });
    } else {
      GLOBAL_FROZEN_FILE_SHA_CACHE.delete(k);
    }
    return digest;
  };
}

/**
 * Compute cryptographic Merkle-DAG digest across the ENTIRE deployed runtime closure (`closure/**`),
 * supporting both current `"canonical-graph-v2"` and preserved historical `"merkle-tree-v1"`.
 * @param {string} closureDir
 * @param {{ scheme?: string }} [options]
 * @returns {string}
 */
export function computeClosureDigest(closureDir, { scheme = DEFAULT_CLOSURE_DIGEST_SCHEME } = {}) {
  if (scheme === "merkle-tree-v1") {
    return computeClosureDigestLegacyTreeV1(closureDir);
  }
  if (scheme !== "canonical-graph-v2") {
    throw new Error(`Unsupported closureDigestScheme "${String(scheme)}"`);
  }

  const resolvedClosure = path.resolve(closureDir);
  if (!fs.existsSync(resolvedClosure)) {
    throw new Error(`Closure directory does not exist: ${resolvedClosure}`);
  }
  const rootReal = fs.realpathSync.native(resolvedClosure);
  const normPath = (/** @type {string} */ p) => (process.platform === "win32" ? p.toLowerCase() : p);
  const normRoot = normPath(rootReal);
  const rootPrefix = normRoot.endsWith(path.sep) ? normRoot : `${normRoot}${path.sep}`;

  /** @type {Map<string, string>} */
  const fileShaMemo = new Map();
  /** @type {Map<string, string>} */
  const visitedDirNodeId = new Map();
  /** @type {Array<{ realDir: string, nodeId: string }>} */
  const dirQueue = [];
  /** @type {Map<string, string>} */
  const nodeDigests = new Map();
  const hashSingleFileCached = makeCachedFileHasher(fileShaMemo, BigInt(Date.now()), normPath);

  /**
   * @param {string} realDir
   * @param {string} fallbackLogicalLabel
   */
  const registerDirNode = (realDir, fallbackLogicalLabel) => {
    const k = normPath(realDir);
    const existing = visitedDirNodeId.get(k);
    if (existing) return existing;
    let nodeId;
    if (k === normRoot) {
      nodeId = "root:.";
    } else if (k.startsWith(rootPrefix)) {
      nodeId = `root:${path.relative(rootReal, realDir).replaceAll("\\", "/")}`;
    } else {
      nodeId = `ext:${fallbackLogicalLabel}`;
    }
    visitedDirNodeId.set(k, nodeId);
    dirQueue.push({ realDir, nodeId });
    return nodeId;
  };

  registerDirNode(rootReal, ".");

  for (let qIdx = 0; qIdx < dirQueue.length; qIdx++) {
    const { realDir, nodeId } = dirQueue[qIdx];
    const entries = fs
      .readdirSync(realDir, { withFileTypes: true })
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    const h = createHash("sha256");

    for (const ent of entries) {
      if (ent.name === ".DS_Store") continue;
      const full = path.join(realDir, ent.name);
      const childLogical = `${nodeId}/${ent.name}`;

      if (ent.isSymbolicLink()) {
        let realTarget;
        try {
          realTarget = fs.realpathSync.native(full);
        } catch {
          let linkTarget = "broken";
          try {
            linkTarget = fs.readlinkSync(full);
          } catch {
            // Broken link fallback label.
          }
          h.update(`LB:${ent.name}\0${linkTarget}\n`, "utf8");
          continue;
        }
        const st = fs.statSync(realTarget);
        if (st.isDirectory()) {
          const targetId = registerDirNode(realTarget, childLogical);
          h.update(`LD:${ent.name}\0${targetId}\n`, "utf8");
        } else if (st.isFile()) {
          h.update(`LF:${ent.name}\0${hashSingleFileCached(realTarget)}\n`, "utf8");
        }
      } else if (ent.isDirectory()) {
        const childReal = path.join(realDir, ent.name);
        const childId = registerDirNode(childReal, childLogical);
        h.update(`D:${ent.name}\0${childId}\n`, "utf8");
      } else if (ent.isFile()) {
        h.update(`F:${ent.name}\0${hashSingleFileCached(full)}\n`, "utf8");
      }
    }

    nodeDigests.set(nodeId, h.digest("hex"));
  }

  const graphHasher = createHash("sha256");
  for (const [nodeId, digest] of [...nodeDigests.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))) {
    graphHasher.update(`N:${nodeId}\0${digest}\n`, "utf8");
  }
  return graphHasher.digest("hex");
}

/**
 * Preserved `merkle-tree-v1` closure digest (`Round 6 Item 3`).
 * @param {string} closureDir
 * @returns {string}
 */
function computeClosureDigestLegacyTreeV1(closureDir) {
  const resolvedClosure = path.resolve(closureDir);
  if (!fs.existsSync(resolvedClosure)) {
    throw new Error(`Closure directory does not exist: ${resolvedClosure}`);
  }
  const rootReal = fs.realpathSync(resolvedClosure);
  const normPath = (/** @type {string} */ p) => (process.platform === "win32" ? p.toLowerCase() : p);
  /** @type {Map<string, string>} */
  const fileShaMemo = new Map();
  /** @type {Map<string, string>} */
  const dirSubtreeMemo = new Map();
  const hashSingleFileCached = makeCachedFileHasher(fileShaMemo, BigInt(Date.now()), normPath);

  /** @type {Map<string, Array<any> | null>} */
  const dirItemsMap = new Map();
  /** @type {Map<string, string[]>} */
  const dirEdgesMap = new Map();
  const bfsQueue = [rootReal];
  dirItemsMap.set(normPath(rootReal), null);

  while (bfsQueue.length > 0) {
    const curReal = /** @type {string} */ (bfsQueue.shift());
    const normCur = normPath(curReal);
    const entries = fs.readdirSync(curReal, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    const items = [];
    const outDirs = [];

    for (const ent of entries) {
      if (ent.name === ".DS_Store") continue;
      const full = path.join(curReal, ent.name);
      if (ent.isSymbolicLink()) {
        let real;
        try {
          real = fs.realpathSync.native(full);
        } catch {
          let linkTarget = "broken";
          try {
            linkTarget = fs.readlinkSync(full);
          } catch {
            // Broken link fallback.
          }
          items.push({ kind: "broken", line: `L:${ent.name}\0${linkTarget}\n` });
          continue;
        }
        const st = fs.statSync(real);
        if (st.isDirectory()) {
          const normTarget = normPath(real);
          const relCycle = path.relative(rootReal, real).replaceAll("\\", "/");
          items.push({ kind: "dir", name: ent.name, normDir: normTarget, cycleLine: `C:${ent.name}\0${relCycle}\n` });
          outDirs.push(normTarget);
          if (!dirItemsMap.has(normTarget)) {
            dirItemsMap.set(normTarget, null);
            bfsQueue.push(real);
          }
        } else if (st.isFile()) {
          items.push({ kind: "file", line: `F:${ent.name}\0${hashSingleFileCached(real)}\n` });
        }
      } else if (ent.isDirectory()) {
        const realChild = path.join(curReal, ent.name);
        const normChild = normPath(realChild);
        const relCycle = path.relative(rootReal, realChild).replaceAll("\\", "/");
        items.push({ kind: "dir", name: ent.name, normDir: normChild, cycleLine: `C:${ent.name}\0${relCycle}\n` });
        outDirs.push(normChild);
        if (!dirItemsMap.has(normChild)) {
          dirItemsMap.set(normChild, null);
          bfsQueue.push(realChild);
        }
      } else if (ent.isFile()) {
        items.push({ kind: "file", line: `F:${ent.name}\0${hashSingleFileCached(full)}\n` });
      }
    }
    dirItemsMap.set(normCur, items);
    dirEdgesMap.set(normCur, outDirs);
  }

  /** @type {Map<string, Set<string>>} */
  const reachMap = new Map();
  for (const startNorm of dirItemsMap.keys()) {
    /** @type {Set<string>} */
    const reached = new Set();
    const stack = [...(dirEdgesMap.get(startNorm) ?? [])];
    while (stack.length > 0) {
      const nxt = /** @type {string} */ (stack.pop());
      if (reached.has(nxt)) continue;
      reached.add(nxt);
      const children = dirEdgesMap.get(nxt);
      if (children) {
        for (const c of children) {
          if (!reached.has(c)) stack.push(c);
        }
      }
    }
    reachMap.set(startNorm, reached);
  }

  /**
   * @param {string} normSelf
   * @param {Set<string>} ancestorRealDirs
   * @returns {string}
   */
  const computeSubtree = (normSelf, ancestorRealDirs) => {
    const reach = reachMap.get(normSelf);
    let memoKey = normSelf;
    if (reach && reach.size > 0) {
      /** @type {string[] | null} */
      let relevant = null;
      for (const anc of ancestorRealDirs) {
        if (anc !== normSelf && reach.has(anc)) {
          if (!relevant) relevant = [];
          relevant.push(anc);
        }
      }
      if (relevant) {
        if (relevant.length > 1) relevant.sort();
        memoKey = `${normSelf}\0${relevant.join("\0")}`;
      }
    }
    const hit = dirSubtreeMemo.get(memoKey);
    if (hit) return hit;

    const h = createHash("sha256");
    const items = dirItemsMap.get(normSelf) ?? [];
    for (const item of items) {
      if (item.kind === "file" || item.kind === "broken") {
        h.update(item.line, "utf8");
      } else if (ancestorRealDirs.has(item.normDir)) {
        h.update(item.cycleLine, "utf8");
      } else {
        ancestorRealDirs.add(item.normDir);
        const childSha = computeSubtree(item.normDir, ancestorRealDirs);
        ancestorRealDirs.delete(item.normDir);
        h.update(`D:${item.name}\0${childSha}\n`, "utf8");
      }
    }
    const sha = h.digest("hex");
    dirSubtreeMemo.set(memoKey, sha);
    return sha;
  };

  return computeSubtree(normPath(rootReal), new Set([normPath(rootReal)]));
}
