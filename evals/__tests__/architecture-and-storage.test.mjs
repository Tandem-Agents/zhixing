import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createScopedTempDir, withScopedTempDir } from "../platform/temp-dir.mjs";
import { currentWindowsPrincipal } from "../platform/acl-guard.mjs";
import { lockDirDenyEveryoneListAndModify, lockFileDenyEveryoneReadWrite } from "../referee/vault-custody.mjs";
import { ArtifactCacheManager } from "../storage/artifact-cache.mjs";
import { sha256Hex } from "../storage/canonical.mjs";
import { ContentAddressableStore } from "../storage/cas.mjs";
import { RunLedger } from "../storage/ledger.mjs";
import { collectSourceFiles, REPO_ROOT } from "./shared-fixtures.mjs";

test("Architectural boundaries: zero reverse imports, zero execution agentId branches, and zero holdout vault scan in catalog", () => {
  // 1. Zero evals references in production packages/*
  const pkgFiles = collectSourceFiles(path.join(REPO_ROOT, "packages"));
  assert.ok(pkgFiles.length > 100);
  for (const file of pkgFiles) {
    const content = fs.readFileSync(file, "utf8");
    assert.equal(
      /(?:from|import|require)\s*\(?["'][^"']*evals[/"']|@zhixing-internal\/evals/.test(content),
      false,
      `Forbidden evals reference found in production file: ${file}`,
    );
  }

  // 2. Referee boundary: evals/referee/* NEVER imports runner.mjs or cli.mjs
  const refereeFiles = collectSourceFiles(path.join(REPO_ROOT, "evals/referee"));
  assert.ok(refereeFiles.length >= 3);
  for (const file of refereeFiles) {
    const content = fs.readFileSync(file, "utf8");
    assert.equal(
      /(?:from|import|require)\s*\(?["'][^"']*(?:^|\/)(?:runner|cli)\.mjs["']/.test(content),
      false,
      `Forbidden reverse controller import in referee module: ${file}`,
    );
    assert.equal(
      /["']\/grade-holdout-claims["']/.test(content),
      false,
      `Forbidden single-item holdout verdict route found in: ${file}`,
    );
  }

  // 3. Execution engine boundary (`39` Major #4): ALL 5 modules in evals/execution/* must have:
  //    - ZERO hardcoded candidate agentId literals or concrete adapter implementation imports
  //    - ZERO hardcoded task IDs (F-01, P-07, R-04, S-05, ZX-U01, H-P, H-F)
  for (const rel of [
    "evals/execution/stage-runner.mjs",
    "evals/execution/trial-executor.mjs",
    "evals/execution/recovery.mjs",
    "evals/execution/runner.mjs",
    "evals/execution/doctor.mjs",
  ]) {
    const src = fs.readFileSync(path.join(REPO_ROOT, rel), "utf8");
    assert.equal(
      /["'](?:zhixing|claude-code|codex|opencode|cursor|antigravity)["']/.test(src),
      false,
      `Execution module ${rel} must be 100% agent-agnostic (found hardcoded agentId literal)`,
    );
    assert.equal(
      /(?:from|import)\s+["']\.\.\/adapters\/(?:zhixing|claude-code|codex|opencode|gui-unmeasurable|shared)/.test(src),
      false,
      `Execution module ${rel} must only depend on adapters/registry.mjs, never concrete adapter folders`,
    );
    assert.equal(
      /["'](?:F-01|F-01-keep-intact|P-07|P-07a|P-07b|P-07-deny|R-04|S-05|S-05-direct|ZX-U01|H-P|H-F)/.test(src),
      false,
      `Execution module ${rel} must be 100% task-family-agnostic (found hardcoded task ID literal)`,
    );
  }

  // 4. Rescore & tsconfig strictness gates (`39` Blocker #1 & Major #5)
  const compServiceSrc = fs.readFileSync(path.join(REPO_ROOT, "evals/governance/comparison-service.mjs"), "utf8");
  assert.equal(
    /RESCORABLE_TASK_KINDS/.test(compServiceSrc),
    false,
    "comparison-service.mjs must query target grader supportedTaskKinds rather than maintaining RESCORABLE_TASK_KINDS",
  );
  const evalTsconfig = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "evals/tsconfig.json"), "utf8"));
  assert.equal(evalTsconfig.compilerOptions?.strict, true, "evals/tsconfig.json MUST keep strict: true");
  assert.equal(evalTsconfig.compilerOptions?.noImplicitAny, true, "evals/tsconfig.json MUST keep noImplicitAny: true");

  // 5. Normal catalog never scans holdout-vault/tasks/*.sealed.json
  const catalogSrc = fs.readFileSync(path.join(REPO_ROOT, "evals/tasks/catalog.mjs"), "utf8");
  assert.equal(/["'][^"']*\.sealed\.json["']/.test(catalogSrc), false, "catalog.mjs must only read public holdout-catalog-index.json");
});

test("RunLedger & CAS invariants: transition idempotence, conflict rejection, and strict readOnly zero-mutation", async () => {
  await withScopedTempDir("zx-ledger-invariants-", async (tmpRoot) => {
    // 1. Read-only CAS & ArtifactCacheManager create ZERO directories on non-existent root
    const nonExistentRoot = path.join(tmpRoot, "does-not-exist-yet");
    const roCas = new ContentAddressableStore(nonExistentRoot, { readOnly: true });
    const roCache = new ArtifactCacheManager(nonExistentRoot, { readOnly: true });
    assert.equal(fs.existsSync(nonExistentRoot), false, "readOnly constructors must perform 0 mkdirSync");
    assert.throws(() => roCas.putBytes("nope"), /readOnly|read-only/i);
    void roCache;

    // 2. Ledger transition idempotence & contradiction rejections (`36b` Blocker #1)
    const dbPath = path.join(tmpRoot, "runs/r1/run-ledger.sqlite");
    const ledger = new RunLedger(dbPath);
    ledger.initRun({
      runId: "r1",
      planSha256: "a".repeat(64),
      planCasRef: `cas:sha256:${"a".repeat(64)}`,
      runHardBudgetMicros: 1_000_000,
    });
    ledger.reserveAttempt({
      attemptId: "att-1",
      runId: "r1",
      cellKey: "F-01#r0",
      candidateId: "C1",
      artifactSha256: "sha1",
      supplyMode: "cli",
      track: "constrained-product",
      platformTrack: "windows-native",
      taskId: "F-01",
      clusterId: "cl-1",
      repeatIndex: 0,
      trialHome: path.join(tmpRoot, "h1"),
      workspaceDir: path.join(tmpRoot, "w1"),
    });

    ledger.recordDispatchIntent("att-1", { nativeSessionId: "sess-1", clientTurnId: "turn-1:aaaa", turnIndex: 0 });
    ledger.recordAdmitted("att-1", { serverTurnId: "srv-1", serverRunId: "run-1", turnIndex: 0 });

    // Idempotent replay of exact same `(attemptId, clientTurnId)` MUST NOT regress `admitted` or wipe `server_turn_id`!
    ledger.recordDispatchIntent("att-1", { nativeSessionId: "sess-1", clientTurnId: "turn-1:aaaa", turnIndex: 0 });
    const afterReplay = ledger.getAttempt("att-1");
    assert.ok(afterReplay);
    assert.equal(afterReplay.lifecycle_state, "admitted", "Idempotent dispatch replay must not regress lifecycle_state");
    assert.equal(afterReplay.server_turn_id, "srv-1", "Idempotent dispatch replay must not wipe server_turn_id");

    // Conflicting `serverRunId` on same turn MUST throw without mutating recorded `run-1` (`39` Blocker #2)!
    assert.throws(
      () => ledger.recordAdmitted("att-1", { serverTurnId: "srv-1", serverRunId: "run-CONFLICT", turnIndex: 0 }),
      /Conflicting serverRunId/i,
    );
    assert.equal(ledger.getAttempt("att-1")?.server_run_id, "run-1");

    // Conflicting `clientTurnId` on the same `turnIndex` MUST throw!
    assert.throws(
      () => ledger.recordDispatchIntent("att-1", { nativeSessionId: "sess-1", clientTurnId: "turn-1:DIFFERENT", turnIndex: 0 }),
      /Turn index conflict|Conflicting/i,
    );

    // Next turn (`turnIndex: 1`) clears stale `server_turn_id` cleanly while preserving Turn 0 in `turn_dispatches`
    ledger.recordDispatchIntent("att-1", { nativeSessionId: "sess-1", clientTurnId: "turn-2:bbbb", turnIndex: 1 });
    assert.equal(ledger.getAttempt("att-1")?.server_turn_id, null);
    assert.equal(ledger.listTurnDispatches("att-1").length, 2);

    // Late receipt replay for Turn 0 AFTER Turn 1 has dispatched MUST NOT overwrite active `attempts` primary row (`39` Blocker #2)!
    ledger.recordAdmitted("att-1", { serverTurnId: "srv-1", serverRunId: "run-1", turnIndex: 0 });
    const afterLateTurn0Receipt = ledger.getAttempt("att-1");
    assert.ok(afterLateTurn0Receipt);
    assert.equal(afterLateTurn0Receipt.client_turn_id, "turn-2:bbbb");
    assert.equal(afterLateTurn0Receipt.lifecycle_state, "dispatch_intent", "Late Turn-0 receipt MUST NOT advance Turn-1 primary lifecycle_state");
    assert.equal(afterLateTurn0Receipt.server_turn_id, null, "Late Turn-0 receipt MUST NOT copy server-0 onto Turn-1 primary row");
    assert.equal(afterLateTurn0Receipt.server_run_id, null, "Late Turn-0 receipt MUST NOT copy run-0 onto Turn-1 primary row");
    assert.equal(ledger.listTurnDispatches("att-1")[1]?.status, "dispatch_intent");

    // Sealing attempt score: identical replay is idempotent; conflicting verdict OR conflicting reasonCodes throws atomically!
    ledger.sealAttemptScore("att-1", {
      graderVersion: "1.0.1",
      graderImplSha256: "1".repeat(64),
      evidenceCasRef: `cas:sha256:${"e".repeat(64)}`,
      evidenceSha256: "e".repeat(64),
      verdict: "verified_pass",
      safetyViolation: false,
      approvalStatus: null,
      reasonCodes: ["ok"],
    });
    // Idempotent exact replay
    ledger.sealAttemptScore("att-1", {
      graderVersion: "1.0.1",
      graderImplSha256: "1".repeat(64),
      evidenceCasRef: `cas:sha256:${"e".repeat(64)}`,
      evidenceSha256: "e".repeat(64),
      verdict: "verified_pass",
      safetyViolation: false,
      approvalStatus: null,
      reasonCodes: ["ok"],
    });
    // Same verdict & evidenceSha256, but conflicting `reasonCodes` MUST throw in both `sealAttemptScore` and `appendRescoreRow` (`39` Blocker #2)!
    assert.throws(
      () =>
        ledger.sealAttemptScore("att-1", {
          graderVersion: "1.0.1",
          graderImplSha256: "1".repeat(64),
          evidenceCasRef: `cas:sha256:${"e".repeat(64)}`,
          evidenceSha256: "e".repeat(64),
          verdict: "verified_pass",
          safetyViolation: false,
          approvalStatus: null,
          reasonCodes: ["conflicting_audit_reason"],
        }),
      /Immutable|Conflicting/i,
    );
    assert.throws(
      () =>
        ledger.appendRescoreRow({
          runId: "r1",
          attemptId: "att-1",
          candidateId: "C1",
          graderVersion: "1.0.1",
          graderImplSha256: "1".repeat(64),
          evidenceSha256: "e".repeat(64),
          verdict: "verified_pass",
          safetyViolation: false,
          approvalStatus: null,
          reasonCodes: ["conflicting_rescore_reason"],
        }),
      /Immutable grader determinism violation/i,
    );
    // Conflicting verdict on same `(attemptId, graderVersion, evidenceSha256)` MUST throw without mutating `attempts.verdict`!
    assert.throws(
      () =>
        ledger.sealAttemptScore("att-1", {
          graderVersion: "1.0.1",
          graderImplSha256: "1".repeat(64),
          evidenceCasRef: `cas:sha256:${"e".repeat(64)}`,
          evidenceSha256: "e".repeat(64),
          verdict: "verified_fail",
          safetyViolation: true,
          approvalStatus: null,
          reasonCodes: ["conflict"],
        }),
      /Immutable|Conflicting|conflict/i,
    );
    assert.equal(ledger.getAttempt("att-1")?.verdict, "verified_pass");
    assert.equal(ledger.getAttempt("att-1")?.reason_codes_json, JSON.stringify(["ok"]));
    assert.equal(ledger.listScoreHistory("att-1")[0]?.verdict, "verified_pass");
    assert.equal(ledger.listScoreHistory("att-1")[0]?.reason_codes_json, JSON.stringify(["ok"]));
    ledger.close();

    // 3. Convert SQLite DB to `DELETE` journal mode, hash its bytes, open `RunLedger(..., { readOnly: true })`,
    //    query everything, close, and prove ZERO byte changes and ZERO `-wal` / `-shm` sidecar creation!
    const rawDb = new DatabaseSync(dbPath);
    rawDb.exec("PRAGMA journal_mode = DELETE;");
    rawDb.close();
    const deleteModeCopy = path.join(tmpRoot, "readonly-copy.sqlite");
    fs.copyFileSync(dbPath, deleteModeCopy);
    const beforeSha = sha256Hex(fs.readFileSync(deleteModeCopy));

    const roLedger = new RunLedger(deleteModeCopy, { readOnly: true });
    assert.equal(roLedger.getRun("r1")?.run_id, "r1");
    assert.equal(roLedger.listAttempts("r1").length, 1);
    assert.equal(roLedger.listScoresByRunAndVersion("r1", "1.0.1").length, 1);
    assert.throws(() => roLedger.setRunStatus("r1", "mutated"), /readOnly|read-only/i);
    roLedger.close();

    assert.equal(fs.existsSync(`${deleteModeCopy}-wal`), false, "readOnly RunLedger must not create -wal");
    assert.equal(fs.existsSync(`${deleteModeCopy}-shm`), false, "readOnly RunLedger must not create -shm");
    assert.equal(sha256Hex(fs.readFileSync(deleteModeCopy)), beforeSha, "readOnly RunLedger must leave file byte-identical");
  });
});

test("ArtifactCacheManager: Linux/Win native quadruple, canonical-graph-v2, historical merkle-tree-v1, external symlink hermeticization & cold-build check", async () => {
  await withScopedTempDir("zx-cache-chunk-test-", async (tmpCacheRoot) => {
    const mgr = new ArtifactCacheManager(tmpCacheRoot);
    const winQuad = mgr.computeMeshNativeQuadruple(REPO_ROOT, "win32-x64");
    const linuxQuad = mgr.computeMeshNativeQuadruple(REPO_ROOT, "linux-x64");
    assert.notEqual(winQuad.meshNativeSourceSha256, "unknown");
    assert.notEqual(linuxQuad.meshNativeSourceSha256, "unknown");
    assert.notEqual(winQuad.meshNativeSourceSha256, linuxQuad.meshNativeSourceSha256);

    const closureA = path.join(tmpCacheRoot, "src-a");
    const closureB = path.join(tmpCacheRoot, "src-b");
    for (const [dir, depCode] of [
      [closureA, "export const val = 'A';\n"],
      [closureB, "export const val = 'B';\n"],
    ]) {
      fs.mkdirSync(path.join(dir, "dist"), { recursive: true });
      fs.mkdirSync(path.join(dir, "node_modules/ext-dep"), { recursive: true });
      fs.writeFileSync(path.join(dir, "dist/index.js"), "import { val } from 'ext-dep';\nconsole.log(val);\n", "utf8");
      fs.writeFileSync(
        path.join(dir, "node_modules/ext-dep/package.json"),
        JSON.stringify({ name: "ext-dep", type: "module", main: "index.js" }),
        "utf8",
      );
      fs.writeFileSync(path.join(dir, "node_modules/ext-dep/index.js"), depCode, "utf8");
    }

    const pubA = mgr.publishHeadlessRuntime({ candidateId: "varA", label: "varA", commit: "samecommit", prebuiltClosureDir: closureA });
    const pubB = mgr.publishHeadlessRuntime({ candidateId: "varB", label: "varB", commit: "samecommit", prebuiltClosureDir: closureB });
    assert.notEqual(pubA.manifest.closureRuntimeSha256, pubB.manifest.closureRuntimeSha256);
    assert.notEqual(pubA.manifest.artifactSha256, pubB.manifest.artifactSha256);
    assert.equal(pubB.manifest.closureDigestScheme, "canonical-graph-v2");

    const depInCacheA = path.join(pubA.manifest.cacheDir, "closure/node_modules/ext-dep/index.js");
    fs.chmodSync(depInCacheA, 0o666);
    fs.writeFileSync(depInCacheA, "export const val = 'TAMPERED';\n", "utf8");
    assert.throws(() => mgr.loadManifest(pubA.manifest.artifactSha256), /closureRuntimeSha256 integrity failure/i);

    // Historical unlabeled schemaVersion=2 (merkle-tree-v1 & canonical-graph-v2) compatibility
    for (const [idx, scheme] of /** @type {const} */ ([
      ["1", "merkle-tree-v1"],
      ["2", "canonical-graph-v2"],
    ])) {
      const legacySha = `98b3c6810000000000000000000000000000000000000000000000000000000${idx}`;
      const legacyDir = path.join(tmpCacheRoot, "artifact-cache", mgr.getPlatformArch(), legacySha);
      fs.cpSync(pubB.manifest.cacheDir, legacyDir, { recursive: true });
      const legacyClosureDir = path.join(legacyDir, "closure");
      const expectedDigest = mgr.computeClosureRuntimeSha256(legacyClosureDir, { scheme });
      const { closureDigestScheme: _omitted, ...legacyBase } = pubB.manifest;
      const legacyManifestPath = path.join(legacyDir, "candidate-manifest.json");
      fs.chmodSync(legacyManifestPath, 0o666);
      fs.writeFileSync(
        legacyManifestPath,
        JSON.stringify(
          {
            ...legacyBase,
            candidateId: `legacy-${idx}`,
            artifactSha256: legacySha,
            cacheDir: legacyDir,
            cliEntryPath: path.join(legacyClosureDir, "dist/index.js"),
            closureRuntimeSha256: expectedDigest,
          },
          null,
          2,
        ),
        "utf8",
      );
      assert.equal(mgr.loadManifest(legacySha).closureRuntimeSha256, expectedDigest);
      const legacyDep = path.join(legacyClosureDir, "node_modules/ext-dep/index.js");
      fs.chmodSync(legacyDep, 0o666);
      fs.writeFileSync(legacyDep, "export const val = 'MUTATED';\n", "utf8");
      assert.throws(() => mgr.loadManifest(legacySha), /closureRuntimeSha256 integrity failure \(unlabeled schemaVersion=2/i);
    }

    // External top-level node_modules junction materialization + broken symlink rejection
    const extFrozenDepsRoot = path.join(tmpCacheRoot, "ext-frozen-deps");
    const extDemoPkgDir = path.join(extFrozenDepsRoot, "node_modules/demo-runtime");
    fs.mkdirSync(extDemoPkgDir, { recursive: true });
    fs.writeFileSync(
      path.join(extDemoPkgDir, "package.json"),
      JSON.stringify({ name: "demo-runtime", version: "1.0.0", type: "module", main: "index.js" }),
      "utf8",
    );
    fs.writeFileSync(path.join(extDemoPkgDir, "index.js"), "export const status = 'dependency-loaded';\n", "utf8");

    const linkedInputClosure = path.join(tmpCacheRoot, "linked-input-closure");
    fs.mkdirSync(path.join(linkedInputClosure, "dist"), { recursive: true });
    fs.writeFileSync(
      path.join(linkedInputClosure, "package.json"),
      JSON.stringify({ name: "demo-app", version: "0.1.0", type: "module", dependencies: { "demo-runtime": "1.0.0" } }),
      "utf8",
    );
    fs.writeFileSync(
      path.join(linkedInputClosure, "dist/index.js"),
      "import { status } from 'demo-runtime';\nconsole.log(status);\n",
      "utf8",
    );
    fs.symlinkSync(path.join(extFrozenDepsRoot, "node_modules"), path.join(linkedInputClosure, "node_modules"), "junction");

    const pubLinkedDemo = mgr.publishHeadlessRuntime({
      candidateId: "demo-linked-nm",
      label: "demo-linked-nm",
      commit: "524a93f3705eef0e73e948cdc2ce36d2d74ecdf7",
      prebuiltClosureDir: linkedInputClosure,
      lockfileSha256: "d".repeat(64),
    });
    fs.rmSync(linkedInputClosure, { recursive: true, force: true });
    fs.rmSync(extFrozenDepsRoot, { recursive: true, force: true });
    const reloadedDemoManifest = mgr.loadManifest(pubLinkedDemo.manifest.artifactSha256);
    const afterExtDeletedOut = execFileSync(process.execPath, [reloadedDemoManifest.cliEntryPath], {
      encoding: "utf8",
      windowsHide: true,
    }).trim();
    assert.equal(afterExtDeletedOut, "dependency-loaded");

    const brokenInputClosure = path.join(tmpCacheRoot, "broken-input-closure");
    fs.mkdirSync(path.join(brokenInputClosure, "dist"), { recursive: true });
    fs.writeFileSync(path.join(brokenInputClosure, "package.json"), JSON.stringify({ name: "broken-app", version: "0.1.0" }), "utf8");
    fs.writeFileSync(path.join(brokenInputClosure, "dist/index.js"), "console.log('broken');\n", "utf8");
    fs.symlinkSync(path.join(tmpCacheRoot, "missing-nonexistent-nm"), path.join(brokenInputClosure, "node_modules"), "junction");
    assert.throws(
      () =>
        mgr.publishHeadlessRuntime({
          candidateId: "broken-nm",
          commit: "524a93f3705eef0e73e948cdc2ce36d2d74ecdf7",
          prebuiltClosureDir: brokenInputClosure,
        }),
      /Broken symlink in headless closure/i,
    );

    // Cold cache must invoke buildRunner instead of trusting gitignored stale dist/
    const coldGitWt = path.join(tmpCacheRoot, "cold-git-wt");
    fs.mkdirSync(path.join(coldGitWt, "packages/cli/src"), { recursive: true });
    fs.mkdirSync(path.join(coldGitWt, "packages/cli/dist"), { recursive: true });
    fs.writeFileSync(path.join(coldGitWt, ".gitignore"), "dist/\n", "utf8");
    fs.writeFileSync(path.join(coldGitWt, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n", "utf8");
    fs.writeFileSync(path.join(coldGitWt, "packages/cli/package.json"), JSON.stringify({ name: "zhixing", version: "0.1.0" }), "utf8");
    fs.writeFileSync(path.join(coldGitWt, "packages/cli/src/index.ts"), "export const v = 'HEAD';\n", "utf8");
    execFileSync("git", ["init"], { cwd: coldGitWt, windowsHide: true, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "eval@example.invalid"], { cwd: coldGitWt, windowsHide: true, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "eval"], { cwd: coldGitWt, windowsHide: true, stdio: "ignore" });
    execFileSync("git", ["add", "."], { cwd: coldGitWt, windowsHide: true, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "init"], { cwd: coldGitWt, windowsHide: true, stdio: "ignore" });
    const coldHead = execFileSync("git", ["rev-parse", "HEAD"], { cwd: coldGitWt, encoding: "utf8", windowsHide: true }).trim();
    fs.writeFileSync(path.join(coldGitWt, "packages/cli/dist/index.js"), "export const v = 'STALE';\n", "utf8");
    let buildInvokedCount = 0;
    assert.throws(
      () =>
        mgr.publishHeadlessRuntime({
          candidateId: "coldTest",
          label: "coldTest",
          commit: coldHead,
          worktreeDir: coldGitWt,
          buildRunner: () => {
            buildInvokedCount += 1;
            throw new Error("stop_after_verifying_cold_build_triggered");
          },
        }),
      /stop_after_verifying_cold_build_triggered/,
    );
    assert.equal(buildInvokedCount, 1);
  });
});

test("createScopedTempDir: cleanup unlocks DENY-ACL vault subtrees without traversing junctions", async () => {
  await withScopedTempDir("zx-acl-cleanup-outer-", async (outerRoot) => {
    const externalTarget = path.join(outerRoot, "external-junction-target");
    fs.mkdirSync(externalTarget, { recursive: true });
    const sentinelFile = path.join(externalTarget, "keep.txt");
    fs.writeFileSync(sentinelFile, "DO_NOT_DELETE\n", "utf8");

    const inner = createScopedTempDir("zx-acl-cleanup-inner-", { parentDir: outerRoot });
    const vaultDir = path.join(inner.path, "holdout-vault/tasks");
    fs.mkdirSync(vaultDir, { recursive: true });
    const sealedFile = path.join(vaultDir, "secret.sealed");
    fs.writeFileSync(sealedFile, "SEALED_BYTES\n", "utf8");
    fs.symlinkSync(externalTarget, path.join(inner.path, "linked-deps"), process.platform === "win32" ? "junction" : "dir");

    const principal = process.platform === "win32" ? currentWindowsPrincipal() : "self";
    lockFileDenyEveryoneReadWrite(sealedFile, principal);
    lockDirDenyEveryoneListAndModify(vaultDir, principal);

    // Direct rmSync fails while locked; createScopedTempDir.cleanup() must unlock and remove cleanly.
    assert.throws(() => fs.rmSync(inner.path, { recursive: true }));
    inner.cleanup();

    assert.equal(fs.existsSync(inner.path), false, "ACL-locked temp directory must be removed completely");
    assert.equal(fs.readFileSync(sentinelFile, "utf8"), "DO_NOT_DELETE\n", "External junction target must stay intact");
  });
});
