import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { runCommandSync, runPortableNpm, runPortablePnpm } from "../platform/toolchain.mjs";
import { sortDeep } from "./canonical.mjs";
import {
  collectRuntimeInputFiles,
  computeClosureDigest,
  DEFAULT_CLOSURE_DIGEST_SCHEME,
  hashRelativeFileList,
  sha256Files,
  sha256String,
} from "./closure-digest.mjs";
import {
  assertNoAncestorNodeModules,
  copyDirPreservingJunctions,
  hermeticizeDeployedClosure,
  repointStageJunctionsRecursive,
} from "./closure-hermeticizer.mjs";

export { assertNoAncestorNodeModules, DEFAULT_CLOSURE_DIGEST_SCHEME };

const BUILD_RECIPE_VERSION = "zhixing-eval-cache-recipe-v2";

/**
 * @param {string} tgzFilename
 * @returns {string}
 */
function inferPackageNameFromTgzName(tgzFilename) {
  const withoutExt = tgzFilename.replace(/-\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?\.tgz$/u, "");
  if (withoutExt === "zhixing") return "zhixing";
  if (withoutExt.startsWith("zhixing-ai-")) {
    return `@zhixing-ai/${withoutExt.slice("zhixing-ai-".length)}`;
  }
  throw new Error(`Unexpected tarball filename: ${tgzFilename}`);
}

/**
 * `CandidateManifest` & Dual-Mode Read-Only Artifact Cache Publisher (`3.2 §1.3 & §7 Scenario 1`).
 *
 * Constructor and read queries (`loadManifest`, `listManifests`, `computeClosureRuntimeSha256`)
 * perform ZERO `mkdirSync` or disk writes. Staging/stamp directories are created ONLY inside publish methods.
 */
export class ArtifactCacheManager {
  /**
   * @param {string} evalRoot
   * @param {{ readOnly?: boolean }} [options]
   */
  constructor(evalRoot, options = {}) {
    this.evalRoot = path.resolve(evalRoot);
    this.readOnly = Boolean(options.readOnly);
    this.cacheBase = path.join(this.evalRoot, "artifact-cache");
    this.stagingBase = path.join(this.cacheBase, ".staging");
    this.stampsBase = path.join(this.cacheBase, ".build-stamps");
  }

  #ensureWriteDirs() {
    if (this.readOnly) {
      throw new Error(`ArtifactCacheManager is opened in readOnly mode: ${this.evalRoot}`);
    }
    fs.mkdirSync(this.cacheBase, { recursive: true });
    fs.mkdirSync(this.stagingBase, { recursive: true });
    fs.mkdirSync(this.stampsBase, { recursive: true });
  }

  getPlatformArch() {
    return `${process.platform}-${process.arch}`;
  }

  /**
   * @param {string} worktreeOrMeshPkgRoot
   * @param {string} [platformArch]
   */
  computeMeshNativeQuadruple(worktreeOrMeshPkgRoot, platformArch = this.getPlatformArch()) {
    const isWindowsTarget = String(platformArch).startsWith("win32-");
    const meshRoot = fs.existsSync(path.join(worktreeOrMeshPkgRoot, "packages/mesh"))
      ? path.join(worktreeOrMeshPkgRoot, "packages/mesh")
      : worktreeOrMeshPkgRoot;

    const buildScriptPath = path.join(meshRoot, "scripts/build-checkpoint-child-bridge.mjs");
    const csSourcePath = path.join(meshRoot, "native/checkpoint_child_bridge.cs");
    const ccSourcePath = path.join(meshRoot, "native/checkpoint_child_bridge.cc");
    const bindingGypPath = path.join(meshRoot, "binding.gyp");
    const prebuiltDescriptorPath = path.join(meshRoot, "build/prebuilt", platformArch, "descriptor.json");

    let meshNativeSourceSha256 = "unknown";
    if (isWindowsTarget) {
      if (fs.existsSync(csSourcePath) && fs.existsSync(buildScriptPath)) {
        meshNativeSourceSha256 = sha256Files([csSourcePath, buildScriptPath]);
      } else if (fs.existsSync(prebuiltDescriptorPath)) {
        const desc = JSON.parse(fs.readFileSync(prebuiltDescriptorPath, "utf8"));
        meshNativeSourceSha256 = desc.sourceSha256 ?? sha256Files([prebuiltDescriptorPath]);
      }
    } else if (fs.existsSync(ccSourcePath) && fs.existsSync(bindingGypPath) && fs.existsSync(buildScriptPath)) {
      meshNativeSourceSha256 = sha256Files([ccSourcePath, bindingGypPath, buildScriptPath]);
    } else if (fs.existsSync(prebuiltDescriptorPath)) {
      const desc = JSON.parse(fs.readFileSync(prebuiltDescriptorPath, "utf8"));
      meshNativeSourceSha256 = desc.sourceSha256 ?? sha256Files([prebuiltDescriptorPath]);
    }

    const buildRecipeSha256 = sha256String(`${BUILD_RECIPE_VERSION}:${platformArch}:${process.versions.modules}`);
    return {
      platformArch,
      nodeAbi: process.versions.modules,
      buildRecipeSha256,
      meshNativeSourceSha256,
    };
  }

  /**
   * @param {string} worktreeDir
   * @returns {string}
   */
  computeWorktreeSourceSha256(worktreeDir) {
    const pkgsDir = path.join(worktreeDir, "packages");
    const lockPath = path.join(worktreeDir, "pnpm-lock.yaml");
    /** @type {string[]} */
    const files = [];
    if (fs.existsSync(lockPath)) files.push(lockPath);
    if (fs.existsSync(pkgsDir)) {
      collectRuntimeInputFiles(pkgsDir, files, { mode: "source" });
    }
    return hashRelativeFileList(worktreeDir, files);
  }

  /**
   * @param {string} worktreeDir
   * @returns {string | null}
   */
  computeWorktreeDistSha256(worktreeDir) {
    const pkgsDir = path.join(worktreeDir, "packages");
    /** @type {string[]} */
    const files = [];
    if (fs.existsSync(pkgsDir)) {
      collectRuntimeInputFiles(pkgsDir, files, { mode: "dist" });
    }
    return files.length > 0 ? hashRelativeFileList(worktreeDir, files) : null;
  }

  /**
   * @param {string} closureDir
   * @param {{ scheme?: string }} [options]
   * @returns {string}
   */
  computeClosureRuntimeSha256(closureDir, options = {}) {
    return computeClosureDigest(closureDir, options);
  }

  /**
   * Shared verified atomic manifest publication step used by both `headless-runtime` and `release-tarballs`.
   * @param {{
   *   stageDir: string,
   *   identityCore: Record<string, any>,
   *   candidateId: string,
   *   label?: string,
   *   sourceInputSha256?: string | null,
   *   cliEntryRelFromManifestDir: string,
   *   prebuiltClosureDir?: string | null
   * }} params
   */
  #commitStageToCache({
    stageDir,
    identityCore,
    candidateId,
    label,
    sourceInputSha256 = null,
    cliEntryRelFromManifestDir,
    prebuiltClosureDir = null,
  }) {
    const artifactSha256 = sha256String(JSON.stringify(sortDeep(identityCore)));
    const finalDir = path.join(this.cacheBase, identityCore.platformArch, artifactSha256);
    const cacheHit = fs.existsSync(path.join(finalDir, "candidate-manifest.json"));

    if (!cacheHit) {
      const fullManifest = {
        ...identityCore,
        candidateId,
        label: label ?? candidateId,
        ...(sourceInputSha256 !== null ? { sourceInputSha256 } : {}),
        artifactSha256,
        cacheDir: finalDir,
        cliEntryPath: path.join(finalDir, cliEntryRelFromManifestDir),
        publishedAt: new Date().toISOString(),
      };
      fs.mkdirSync(path.dirname(finalDir), { recursive: true });
      const stageManifestPath = path.join(stageDir, "candidate-manifest.json");
      fs.writeFileSync(stageManifestPath, `${JSON.stringify(fullManifest, null, 2)}\n`, "utf8");
      const readback = JSON.parse(fs.readFileSync(stageManifestPath, "utf8"));
      if (readback.artifactSha256 !== artifactSha256) {
        throw new Error(`Staging manifest readback verification failed for ${artifactSha256}`);
      }
      fs.renameSync(stageDir, finalDir);
      repointStageJunctionsRecursive(path.join(finalDir, "closure"), stageDir, finalDir);
      if (prebuiltClosureDir) {
        repointStageJunctionsRecursive(
          path.join(finalDir, "closure"),
          path.resolve(prebuiltClosureDir),
          path.join(finalDir, "closure"),
        );
      }
    }

    return { artifactSha256, cacheHit };
  }

  /**
   * @param {{
   *   candidateId: string,
   *   label?: string,
   *   commit: string,
   *   worktreeDir?: string | null,
   *   prebuiltClosureDir?: string | null,
   *   lockfileSha256?: string | null,
   *   contractVersion?: string,
   *   forceRebuild?: boolean,
   *   verifiedProvenanceManifest?: Record<string, any> | null,
   *   buildRunner?: ((wt: string) => void) | null
   * }} params
   */
  publishHeadlessRuntime({
    candidateId,
    label = candidateId,
    commit,
    worktreeDir = null,
    prebuiltClosureDir = null,
    lockfileSha256 = null,
    contractVersion = "2026-11",
    forceRebuild = false,
    verifiedProvenanceManifest = null,
    buildRunner = null,
  }) {
    this.#ensureWriteDirs();
    const t0 = Date.now();
    const platformArch = this.getPlatformArch();

    /** @type {string | null} */
    let sourceInputSha256 = null;
    if (worktreeDir && !prebuiltClosureDir) {
      sourceInputSha256 = this.computeWorktreeSourceSha256(worktreeDir);
      const entryJs = path.join(worktreeDir, "packages/cli/dist/index.js");
      const stampPath = path.join(this.stampsBase, `src-${sourceInputSha256}.json`);
      const currentDistSha256 = fs.existsSync(entryJs) ? this.computeWorktreeDistSha256(worktreeDir) : null;

      let distMatchesSource = false;
      if (currentDistSha256 && fs.existsSync(stampPath) && !forceRebuild) {
        try {
          const stamp = JSON.parse(fs.readFileSync(stampPath, "utf8"));
          distMatchesSource =
            stamp.commit === commit &&
            stamp.sourceInputSha256 === sourceInputSha256 &&
            typeof stamp.distSha256 === "string" &&
            stamp.distSha256.length === 64 &&
            stamp.distSha256 === currentDistSha256;
        } catch {
          distMatchesSource = false;
        }
      }

      if (
        !distMatchesSource &&
        currentDistSha256 &&
        !forceRebuild &&
        verifiedProvenanceManifest &&
        verifiedProvenanceManifest.commit === commit &&
        verifiedProvenanceManifest.sourceInputSha256 === sourceInputSha256 &&
        typeof verifiedProvenanceManifest.distSha256 === "string" &&
        verifiedProvenanceManifest.distSha256.length === 64 &&
        verifiedProvenanceManifest.distSha256 === currentDistSha256
      ) {
        fs.writeFileSync(
          stampPath,
          JSON.stringify({
            sourceInputSha256,
            distSha256: currentDistSha256,
            commit,
            provenance: "verified_commit_bound_manifest",
            stampedAt: new Date().toISOString(),
          }),
          "utf8",
        );
        distMatchesSource = true;
      }

      if (!distMatchesSource || forceRebuild) {
        if (typeof buildRunner === "function") {
          buildRunner(worktreeDir);
        } else {
          runCommandSync(process.execPath, ["packages/terminal-ui/scripts/build-shared.mjs"], worktreeDir);
          runPortablePnpm(["-r", "--filter", "!@zhixing-ai/terminal-ui", "run", "build"], worktreeDir);
        }
        const rebuiltDistSha256 = this.computeWorktreeDistSha256(worktreeDir);
        if (!rebuiltDistSha256) {
          throw new Error(`Worktree build produced empty distSha256 in ${worktreeDir}`);
        }
        fs.writeFileSync(
          stampPath,
          JSON.stringify({
            sourceInputSha256,
            distSha256: rebuiltDistSha256,
            commit,
            provenance: "built_by_artifact_cache",
            stampedAt: new Date().toISOString(),
          }),
          "utf8",
        );
      }

      const verifiedDistSha256 = this.computeWorktreeDistSha256(worktreeDir);
      const stampCheck = JSON.parse(fs.readFileSync(stampPath, "utf8"));
      if (stampCheck.distSha256 !== verifiedDistSha256 || stampCheck.sourceInputSha256 !== sourceInputSha256) {
        throw new Error(`Worktree dist provenance mismatch: expected ${stampCheck.distSha256}, got ${verifiedDistSha256}`);
      }
      const lookupPath = path.join(
        this.stampsBase,
        `lookup-${sha256String(`${platformArch}|${commit}|${contractVersion}|${sourceInputSha256}|${verifiedDistSha256}`)}.json`,
      );
      if (fs.existsSync(lookupPath)) {
        try {
          const { artifactSha256 } = JSON.parse(fs.readFileSync(lookupPath, "utf8"));
          const verifiedManifest = this.loadManifest(artifactSha256, platformArch);
          return {
            manifest: verifiedManifest,
            cacheHit: true,
            elapsedMs: Date.now() - t0,
          };
        } catch {
          // Re-stage if lookup target is missing or invalid.
        }
      }
    } else if (prebuiltClosureDir) {
      const cliEntry = path.join(prebuiltClosureDir, "dist/index.js");
      if (!fs.existsSync(cliEntry)) {
        throw new Error(`Prebuilt closure missing dist/index.js: ${cliEntry}`);
      }
    }

    const stageId = `headless-${candidateId}-${randomUUID().slice(0, 8)}`;
    const stageDir = path.join(this.stagingBase, stageId);
    const closureStage = path.join(stageDir, "closure");

    try {
      fs.mkdirSync(stageDir, { recursive: true });
      if (prebuiltClosureDir) {
        copyDirPreservingJunctions(prebuiltClosureDir, closureStage, path.resolve(prebuiltClosureDir), path.resolve(closureStage));
      } else {
        if (!worktreeDir) throw new Error("publishHeadlessRuntime requires worktreeDir or prebuiltClosureDir");
        const wtRoot = path.parse(path.resolve(worktreeDir)).root.toLowerCase();
        const stRoot = path.parse(path.resolve(closureStage)).root.toLowerCase();
        if (process.platform === "win32" && wtRoot !== stRoot) {
          const sameDriveTmp = path.join(path.dirname(path.resolve(worktreeDir)), `.zx-deploy-stage-${stageId}`);
          try {
            runPortablePnpm(["--filter", "zhixing", "deploy", "--prod", "--legacy", sameDriveTmp], worktreeDir);
            copyDirPreservingJunctions(sameDriveTmp, closureStage, path.resolve(sameDriveTmp), path.resolve(closureStage));
          } finally {
            try {
              fs.rmSync(sameDriveTmp, { recursive: true, force: true });
            } catch {
              // Best-effort same-drive staging cleanup.
            }
          }
        } else {
          runPortablePnpm(["--filter", "zhixing", "deploy", "--prod", "--legacy", closureStage], worktreeDir);
        }
      }
      hermeticizeDeployedClosure(closureStage);

      const cliEntry = path.join(closureStage, "dist/index.js");
      if (!fs.existsSync(cliEntry)) {
        throw new Error(`Headless closure missing dist/index.js at ${cliEntry}`);
      }

      const meshRoot = worktreeDir ?? path.join(closureStage, "node_modules/@zhixing-ai/mesh");
      const meshQuadruple = this.computeMeshNativeQuadruple(meshRoot, platformArch);
      const entrySha256 = sha256Files([cliEntry]);
      const closureRuntimeSha256 = this.computeClosureRuntimeSha256(closureStage);
      const resolvedLockSha =
        lockfileSha256 ?? (worktreeDir ? sha256Files([path.join(worktreeDir, "pnpm-lock.yaml")]) : closureRuntimeSha256);

      const identityCore = {
        schemaVersion: 2,
        closureDigestScheme: DEFAULT_CLOSURE_DIGEST_SCHEME,
        commit,
        contractVersion,
        supplyMode: "headless-runtime",
        platformArch,
        nodeVersion: process.version,
        nodeAbi: process.versions.modules,
        lockfileSha256: resolvedLockSha,
        meshNativeQuadruple: meshQuadruple,
        cliEntryRelativePath: "closure/dist/index.js",
        cliEntrySha256: entrySha256,
        closureRuntimeSha256,
      };

      const { artifactSha256, cacheHit } = this.#commitStageToCache({
        stageDir,
        identityCore,
        candidateId,
        label,
        sourceInputSha256,
        cliEntryRelFromManifestDir: "closure/dist/index.js",
        prebuiltClosureDir,
      });

      if (worktreeDir && sourceInputSha256) {
        const distSha256 = this.computeWorktreeDistSha256(worktreeDir);
        const lookupPath = path.join(
          this.stampsBase,
          `lookup-${sha256String(`${platformArch}|${commit}|${contractVersion}|${sourceInputSha256}|${distSha256}`)}.json`,
        );
        fs.writeFileSync(lookupPath, JSON.stringify({ artifactSha256 }), "utf8");
      }

      return {
        manifest: this.loadManifest(artifactSha256, platformArch),
        cacheHit,
        elapsedMs: Date.now() - t0,
      };
    } finally {
      if (fs.existsSync(stageDir)) {
        fs.rmSync(stageDir, { recursive: true, force: true });
      }
    }
  }

  /**
   * @param {{
   *   candidateId: string,
   *   label?: string,
   *   commit: string,
   *   worktreeDir?: string | null,
   *   tarballDir?: string | null,
   *   lockfileSha256?: string | null,
   *   contractVersion?: string,
   *   runPackageCheck?: boolean
   * }} params
   */
  publishReleaseTarballs({
    candidateId,
    label = candidateId,
    commit,
    worktreeDir = null,
    tarballDir = null,
    lockfileSha256 = null,
    contractVersion = "2026-11",
    runPackageCheck = true,
  }) {
    this.#ensureWriteDirs();
    const t0 = Date.now();
    const platformArch = this.getPlatformArch();
    assertNoAncestorNodeModules(this.stagingBase);

    /** @type {string | null} */
    let tempPackDir = null;
    try {
      let resolvedTarballDir;
      if (tarballDir) {
        resolvedTarballDir = path.resolve(tarballDir);
      } else {
        if (!worktreeDir) {
          throw new Error("publishReleaseTarballs requires either tarballDir or worktreeDir");
        }
        tempPackDir = path.join(this.stagingBase, `pack-${candidateId}-${randomUUID().slice(0, 8)}`);
        fs.mkdirSync(tempPackDir, { recursive: true });
        const packOutSubdir = path.join(tempPackDir, "tarballs");
        runCommandSync(
          process.execPath,
          ["scripts/package-check.mjs", "--skip-build", "--pack-only", packOutSubdir],
          worktreeDir,
          600_000,
        );
        resolvedTarballDir = packOutSubdir;
      }

      const tgzFiles = fs.readdirSync(resolvedTarballDir).filter((f) => f.endsWith(".tgz")).sort();
    if (tgzFiles.length !== 16) {
      throw new Error(`Expected 16 public tarballs in ${resolvedTarballDir}, found ${tgzFiles.length}`);
    }
    const tarballEntries = tgzFiles.map((name) => ({
      name,
      fullPath: path.join(resolvedTarballDir, name),
      sha256: sha256Files([path.join(resolvedTarballDir, name)]),
    }));
    const canonicalTarballSetSha256 = sha256String(tarballEntries.map((e) => `${e.name}:${e.sha256}`).join("\n"));

    const lookupPath = path.join(
      this.stampsBase,
      `tarballs-${sha256String(`${platformArch}|${commit}|${contractVersion}|${canonicalTarballSetSha256}`)}.json`,
    );
    if (!runPackageCheck && fs.existsSync(lookupPath)) {
      try {
        const { artifactSha256 } = JSON.parse(fs.readFileSync(lookupPath, "utf8"));
        return {
          manifest: this.loadManifest(artifactSha256, platformArch),
          cacheHit: true,
          elapsedMs: Date.now() - t0,
        };
      } catch {
        // Re-stage if lookup target is missing or invalid.
      }
    }

    if (runPackageCheck) {
      if (!worktreeDir) throw new Error("runPackageCheck=true requires worktreeDir to invoke scripts/package-check.mjs");
      runCommandSync(process.execPath, ["scripts/package-check.mjs", "--skip-build", "--tarballs", resolvedTarballDir], worktreeDir, 600_000);
    }

    const meshQuadruple = worktreeDir
      ? this.computeMeshNativeQuadruple(worktreeDir, platformArch)
      : {
          platformArch,
          nodeAbi: process.versions.modules,
          buildRecipeSha256: BUILD_RECIPE_VERSION,
          meshNativeSourceSha256: canonicalTarballSetSha256,
        };
    const resolvedLockSha =
      lockfileSha256 ?? (worktreeDir ? sha256Files([path.join(worktreeDir, "pnpm-lock.yaml")]) : canonicalTarballSetSha256);

    const stageId = `tarballs-${candidateId}-${randomUUID().slice(0, 8)}`;
    const stageDir = path.join(this.stagingBase, stageId);
    const closureStage = path.join(stageDir, "closure");
    const npmCacheStage = path.join(stageDir, "npm-cache");
    const emptyNpmrc = path.join(stageDir, "empty-npmrc");

    try {
      fs.mkdirSync(closureStage, { recursive: true });
      fs.mkdirSync(npmCacheStage, { recursive: true });
      fs.writeFileSync(emptyNpmrc, "", "utf8");

      /** @type {Record<string, string>} */
      const dependencies = {};
      for (const item of tarballEntries) {
        const pkgName = inferPackageNameFromTgzName(item.name);
        dependencies[pkgName] = `file:${item.fullPath}`;
      }
      fs.writeFileSync(
        path.join(closureStage, "package.json"),
        `${JSON.stringify({ name: "zhixing-eval-cached-tarball-closure", version: "1.0.0", private: true, type: "module", dependencies }, null, 2)}\n`,
        "utf8",
      );

      runPortableNpm(
        ["install", "--ignore-scripts", "--no-audit", "--no-fund", "--package-lock=false"],
        closureStage,
        300_000,
        {
          npm_config_cache: npmCacheStage,
          npm_config_userconfig: emptyNpmrc,
        },
      );
      fs.rmSync(npmCacheStage, { recursive: true, force: true });
      fs.rmSync(emptyNpmrc, { force: true });

      const cliEntry = path.join(closureStage, "node_modules/zhixing/dist/index.js");
      if (!fs.existsSync(cliEntry)) {
        throw new Error(`Clean-installed tarball closure missing ${cliEntry}`);
      }
      const entrySha256 = sha256Files([cliEntry]);
      const closureRuntimeSha256 = this.computeClosureRuntimeSha256(closureStage);

      const identityCore = {
        schemaVersion: 2,
        closureDigestScheme: DEFAULT_CLOSURE_DIGEST_SCHEME,
        commit,
        contractVersion,
        supplyMode: "release-tarballs",
        platformArch,
        nodeVersion: process.version,
        nodeAbi: process.versions.modules,
        lockfileSha256: resolvedLockSha,
        canonicalTarballSetSha256,
        meshNativeQuadruple: meshQuadruple,
        cliEntryRelativePath: "closure/node_modules/zhixing/dist/index.js",
        cliEntrySha256: entrySha256,
        closureRuntimeSha256,
      };

      const { artifactSha256, cacheHit } = this.#commitStageToCache({
        stageDir,
        identityCore,
        candidateId,
        label,
        cliEntryRelFromManifestDir: "closure/node_modules/zhixing/dist/index.js",
      });

      fs.writeFileSync(lookupPath, JSON.stringify({ artifactSha256 }), "utf8");

      return {
        manifest: this.loadManifest(artifactSha256, platformArch),
        cacheHit,
        elapsedMs: Date.now() - t0,
      };
    } finally {
      if (fs.existsSync(stageDir)) {
        fs.rmSync(stageDir, { recursive: true, force: true });
      }
    }
    } finally {
      if (tempPackDir && fs.existsSync(tempPackDir)) {
        fs.rmSync(tempPackDir, { recursive: true, force: true });
      }
    }
  }

  /**
   * Load and cryptographically verify `CandidateManifest` + entry + full runtime chunk closure on disk.
   * Zero-write operation.
   * @param {string} artifactSha256
   * @param {string} [platformArch]
   * @returns {import("../contracts/types.js").CachedArtifactManifest}
   */
  loadManifest(artifactSha256, platformArch = this.getPlatformArch()) {
    const p = path.join(this.cacheBase, platformArch, artifactSha256, "candidate-manifest.json");
    if (!fs.existsSync(p)) throw new Error(`Cached CandidateManifest not found: ${p}`);
    const manifest = /** @type {import("../contracts/types.js").CachedArtifactManifest} */ (
      JSON.parse(fs.readFileSync(p, "utf8"))
    );
    if (manifest.artifactSha256 !== artifactSha256) {
      throw new Error(`Manifest artifactSha256 mismatch: expected ${artifactSha256}, got ${manifest.artifactSha256}`);
    }
    if (!manifest.cliEntryPath || !fs.existsSync(manifest.cliEntryPath)) {
      throw new Error(`Manifest cliEntryPath missing on disk: ${manifest.cliEntryPath}`);
    }
    if (manifest.cliEntrySha256) {
      const actualEntrySha = sha256Files([manifest.cliEntryPath]);
      if (actualEntrySha !== manifest.cliEntrySha256) {
        throw new Error(`Manifest cliEntrySha256 integrity failure: expected ${manifest.cliEntrySha256}, got ${actualEntrySha}`);
      }
    }
    if (manifest.closureRuntimeSha256) {
      const closureDir = path.join(manifest.cacheDir, "closure");
      if (typeof manifest.closureDigestScheme === "string" && manifest.closureDigestScheme.length > 0) {
        const scheme = manifest.closureDigestScheme;
        const actualClosureSha = this.computeClosureRuntimeSha256(closureDir, { scheme });
        if (actualClosureSha !== manifest.closureRuntimeSha256) {
          throw new Error(
            `Manifest closureRuntimeSha256 integrity failure (scheme=${scheme}, chunk tampered or mismatched): expected ${manifest.closureRuntimeSha256}, got ${actualClosureSha}`,
          );
        }
      } else {
        const graphSha = this.computeClosureRuntimeSha256(closureDir, { scheme: "canonical-graph-v2" });
        if (graphSha !== manifest.closureRuntimeSha256) {
          const treeSha = this.computeClosureRuntimeSha256(closureDir, { scheme: "merkle-tree-v1" });
          if (treeSha !== manifest.closureRuntimeSha256) {
            throw new Error(
              `Manifest closureRuntimeSha256 integrity failure (unlabeled schemaVersion=2, chunk tampered or mismatched): expected ${manifest.closureRuntimeSha256}, got canonical-graph-v2=${graphSha}, merkle-tree-v1=${treeSha}`,
            );
          }
        }
      }
    }
    return manifest;
  }

  /**
   * @param {string} [platformArch]
   */
  listManifests(platformArch = this.getPlatformArch()) {
    const dir = path.join(this.cacheBase, platformArch);
    if (!fs.existsSync(dir)) return [];
    const out = [];
    for (const entry of fs.readdirSync(dir)) {
      const mPath = path.join(dir, entry, "candidate-manifest.json");
      if (fs.existsSync(mPath)) {
        out.push(JSON.parse(fs.readFileSync(mPath, "utf8")));
      }
    }
    return out;
  }
}
