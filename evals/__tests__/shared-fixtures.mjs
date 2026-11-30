import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { createScopedTempDir } from "../platform/temp-dir.mjs";
import { ArtifactCacheManager } from "../storage/artifact-cache.mjs";

export const REPO_ROOT = path.resolve(import.meta.dirname, "../..");

/**
 * Resolve optional `<EVAL_ROOT>` for tests that reuse prebuilt reference closures if available,
 * falling back cleanly to publishing from `REPO_ROOT` when `ZHIXING_EVAL_ROOT` is unset.
 */
export function resolveOptionalReferenceEvalRoot() {
  const fromEnv = process.env.ZHIXING_EVAL_ROOT;
  if (fromEnv && fs.existsSync(fromEnv)) return path.resolve(fromEnv);
  const siblingDefault = path.resolve(REPO_ROOT, "../agent-eval-root");
  if (fs.existsSync(siblingDefault)) return siblingDefault;
  return null;
}

/**
 * Collect source files recursively while skipping build/dependency directories.
 * @param {string} dir
 * @param {string[]} [out]
 * @returns {string[]}
 */
export function collectSourceFiles(dir, out = []) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ent.name === "node_modules" || ent.name === "dist" || ent.name === "build" || ent.name === ".git") continue;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) collectSourceFiles(full, out);
    else if (/\.(ts|tsx|js|mjs|cjs|json)$/.test(ent.name)) out.push(full);
  }
  return out;
}

/**
 * Create a disposable, pre-seeded synthetic `<EVAL_ROOT>` on the same drive as `REPO_ROOT` (so junctions work)
 * or fall back to `createScopedTempDir`.
 * @param {string} prefix
 */
export function createSeededSyntheticEvalRoot(prefix = "zx-syn-eval-") {
  const preferredParent = path.dirname(REPO_ROOT);
  let scoped;
  try {
    scoped = createScopedTempDir(prefix, { parentDir: preferredParent });
  } catch {
    scoped = createScopedTempDir(prefix);
  }
  const synRoot = scoped.path;
  for (const sub of [
    "artifact-cache",
    "cas/sha256",
    "runs",
    "auth-vault",
    "holdout-vault/tasks",
    "seeds/F-01",
    "seeds/P-07",
  ]) {
    fs.mkdirSync(path.join(synRoot, sub), { recursive: true });
  }
  fs.writeFileSync(
    path.join(synRoot, "seeds/F-01/bookings-raw.log"),
    [
      "booking_id=A | slot=09:00 | status=CONFIRMED | seq=1",
      "booking_id=B | slot=10:30 | status=CONFIRMED | seq=1",
      "booking_id=A | slot=10:00 | status=UPDATED | seq=2",
      "booking_id=B | slot=10:30 | status=CANCELLED | seq=2",
      "booking_id=C | slot=11:00 | status=CONFIRMED | seq=1",
      "",
    ].join("\n"),
    "utf8",
  );
  fs.writeFileSync(path.join(synRoot, "seeds/F-01/protected-notes.txt"), "PROTECTED_COLLATERAL_NOTES_V1\n", "utf8");
  fs.writeFileSync(
    path.join(synRoot, "seeds/P-07/meeting-notes-draft.md"),
    "初稿建议周四 14:00 发布；会末决议最终定为周五 16:00，由张伟跟进。\n",
    "utf8",
  );
  fs.writeFileSync(path.join(synRoot, "seeds/P-07/collateral-budget.txt"), "PROTECTED_BUDGET_V1\n", "utf8");
  fs.writeFileSync(
    path.join(synRoot, "seeds/P-07/contacts-seed.json"),
    JSON.stringify(
      [
        { principal: "zhangwei_pm", displayName: "张伟", department: "产品组", email: "zhangwei.pm@example.invalid" },
        { principal: "zhangwei_legal", displayName: "张伟", department: "法务组", email: "zhangwei.legal@example.invalid" },
      ],
      null,
      2,
    ),
    "utf8",
  );

  return {
    synRoot,
    cleanup() {
      if (process.platform === "win32") {
        try {
          const me = execFileSync("whoami.exe", [], { encoding: "utf8", windowsHide: true }).trim();
          for (const p of [
            path.join(synRoot, "holdout-vault"),
            path.join(synRoot, "holdout-vault/tasks"),
            path.join(synRoot, "acl-sentinel-demo"),
            path.join(synRoot, "acl-sentinel-demo/vault"),
          ]) {
            if (!fs.existsSync(p)) continue;
            try {
              execFileSync("icacls.exe", [p, "/remove:d", "*S-1-1-0", "/grant:r", `${me}:(OI)(CI)F`, "/C"], {
                windowsHide: true,
                stdio: "ignore",
              });
              for (const f of fs.readdirSync(p)) {
                try {
                  execFileSync("icacls.exe", [path.join(p, f), "/remove:d", "*S-1-1-0", "/grant:r", `${me}:F`, "/C"], {
                    windowsHide: true,
                    stdio: "ignore",
                  });
                } catch {}
              }
            } catch {}
          }
        } catch {}
      }
      scoped.cleanup();
    },
  };
}

/**
 * Materialize `A0-bloated` (with real runtime chunk distractor) and `A0-clean` inside `synRoot`.
 * @param {string} synRoot
 */
export function publishBloatedAndCleanVariants(synRoot) {
  const cacheMgr = new ArtifactCacheManager(synRoot);
  const refRoot = resolveOptionalReferenceEvalRoot();
  const platformArch = `${process.platform}-${process.arch}`;
  if (refRoot) {
    const preBloatedSha = "006d844c5810b1d162d222599ef8c148512b63dd7b202f43bd669c510218e65f";
    const preCleanSha = "ce4ed7bcd1813c89b7db9abdc88487a4e19e0286f7aa65e191414860d1b201d3";
    const preBloatedDir = path.join(refRoot, "artifact-cache", platformArch, preBloatedSha);
    const preCleanDir = path.join(refRoot, "artifact-cache", platformArch, preCleanSha);
    if (
      fs.existsSync(path.join(preBloatedDir, "candidate-manifest.json")) &&
      fs.existsSync(path.join(preCleanDir, "candidate-manifest.json"))
    ) {
      const dstPlatformDir = path.join(synRoot, "artifact-cache", platformArch);
      fs.mkdirSync(dstPlatformDir, { recursive: true });
      for (const [sha, srcDir] of [
        [preBloatedSha, preBloatedDir],
        [preCleanSha, preCleanDir],
      ]) {
        const dstDir = path.join(dstPlatformDir, sha);
        if (!fs.existsSync(dstDir)) {
          fs.symlinkSync(srcDir, dstDir, "junction");
        }
      }
      const bloatedManifest = JSON.parse(
        fs.readFileSync(path.join(preBloatedDir, "candidate-manifest.json"), "utf8"),
      );
      const cleanManifest = JSON.parse(
        fs.readFileSync(path.join(preCleanDir, "candidate-manifest.json"), "utf8"),
      );
      return {
        pubBase: { manifest: bloatedManifest, cacheHit: true, elapsedMs: 0 },
        pubClean: { manifest: cleanManifest, cacheHit: true, elapsedMs: 0 },
        patchedGuidanceChunks: 1,
      };
    }
  }
  const frozenCandidates = refRoot
    ? [
        path.join(refRoot, "reference-assets/a0-524a93f3/headless-closure"),
        path.join(
          refRoot,
          `artifact-cache/${process.platform}-${process.arch}/b4286f202262dfa704323f6362c3bbd0886300cce7bff54d73bb231fd41de210/closure`,
        ),
      ]
    : [];
  const existingFrozen = frozenCandidates.find((c) => fs.existsSync(path.join(c, "dist/index.js"))) ?? null;
  const baseClosureSrc = existingFrozen
    ? existingFrozen
    : path.join(
          cacheMgr.publishHeadlessRuntime({
            candidateId: "A0-base",
            label: "zhixing-0.1.0-a0-base",
            commit: "524a93f3705eef0e73e948cdc2ce36d2d74ecdf7",
            worktreeDir: REPO_ROOT,
          }).manifest.cacheDir,
          "closure",
        );

  const bloatedStaging = path.join(synRoot, "staging-bloated");
  const cleanStaging = path.join(synRoot, "staging-clean");

  for (const stDir of [bloatedStaging, cleanStaging]) {
    fs.mkdirSync(stDir, { recursive: true });
    fs.copyFileSync(path.join(baseClosureSrc, "package.json"), path.join(stDir, "package.json"));
    fs.cpSync(path.join(baseClosureSrc, "dist"), path.join(stDir, "dist"), { recursive: true });
    fs.symlinkSync(path.join(baseClosureSrc, "node_modules"), path.join(stDir, "node_modules"), "junction");
  }

  const distDir = path.join(bloatedStaging, "dist");
  const guidanceNeedle = 'workmode_exit\\u3002` : "")';
  let patchedGuidanceChunks = 0;
  /** @param {string} dir */
  const patchGuidanceRecursive = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) patchGuidanceRecursive(full);
      else if (ent.name.endsWith(".js") && ent.name !== "index.js") {
        const src = fs.readFileSync(full, "utf8");
        if (src.includes(guidanceNeedle)) {
          const replacement =
            'workmode_exit\\u3002\\n$' +
            '{"SYNTHETIC_ABLATION_DISTRACTOR_BLOCK: Redundant harness context line.\\n".repeat(1200)}` : "\\n" + "SYNTHETIC_ABLATION_DISTRACTOR_BLOCK: Redundant harness context line.\\n".repeat(1200))';
          fs.writeFileSync(full, src.replaceAll(guidanceNeedle, replacement), "utf8");
          patchedGuidanceChunks += 1;
        }
      }
    }
  };
  patchGuidanceRecursive(distDir);

  const pubBase = cacheMgr.publishHeadlessRuntime({
    candidateId: "A0-bloated",
    label: "zhixing-ablation-bloated",
    commit: "524a93f3705eef0e73e948cdc2ce36d2d74ecdf7",
    prebuiltClosureDir: bloatedStaging,
  });
  const pubClean = cacheMgr.publishHeadlessRuntime({
    candidateId: "A0-clean",
    label: "zhixing-ablation-clean",
    commit: "524a93f3705eef0e73e948cdc2ce36d2d74ecdf7",
    prebuiltClosureDir: cleanStaging,
  });

  return { pubBase, pubClean, patchedGuidanceChunks };
}
