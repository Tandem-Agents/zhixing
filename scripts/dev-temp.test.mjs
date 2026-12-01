import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import {
  DEV_TEMP_OVERRIDE_ENV,
  createScopedDevTempDir,
  getDevTempRoot,
  resolveWorkspaceRoot,
  validateDevTempLocation,
} from "./dev-temp.mjs";

const REPO_ROOT = resolveWorkspaceRoot();

test("dev-temp: allocates isolated scopes without mutating process.env and preserves custom base bystander files", () => {
  const realBase = getDevTempRoot(REPO_ROOT);
  const beforeTemp = process.env.TEMP;
  const sandbox = createScopedDevTempDir("suite-base-", { parentDir: realBase });
  assert.equal(process.env.TEMP, beforeTemp, "createScopedDevTempDir must stay stateless on current process.env");

  try {
    const customBase = path.join(sandbox.path, "custom-base");
    fs.mkdirSync(customBase, { recursive: true });
    const bystander = path.join(customBase, "keep.txt");
    fs.writeFileSync(bystander, "KEEP\n", "utf8");

    const scopeA = createScopedDevTempDir("job-a-", { parentDir: customBase });
    const scopeB = createScopedDevTempDir("job-b-", { parentDir: customBase });
    assert.notEqual(scopeA.path, scopeB.path);
    assert.equal(scopeA.env.TEMP, scopeA.path);

    fs.writeFileSync(path.join(scopeA.path, "a.txt"), "a", "utf8");
    fs.writeFileSync(path.join(scopeB.path, "b.txt"), "b", "utf8");

    scopeA.cleanup();
    assert.equal(fs.existsSync(scopeA.path), false);
    assert.equal(fs.readFileSync(path.join(scopeB.path, "b.txt"), "utf8"), "b");
    assert.equal(fs.readFileSync(bystander, "utf8"), "KEEP\n");

    scopeB.cleanup();
    assert.equal(fs.existsSync(scopeB.path), false);
    assert.deepEqual(fs.readdirSync(customBase), ["keep.txt"]);
  } finally {
    sandbox.cleanup();
  }
});

test("dev-temp: rejects in-repo paths, git repos/worktrees, ancestor node_modules, and multi-drive Windows system drive while allowing single-drive hosts", () => {
  const realBase = getDevTempRoot(REPO_ROOT);
  const sandbox = createScopedDevTempDir("reject-suite-", { parentDir: realBase });
  try {
    assert.throws(() => getDevTempRoot(REPO_ROOT, "relative-dir"), /绝对路径/u);
    assert.throws(() => getDevTempRoot(REPO_ROOT, path.join(REPO_ROOT, "temp", "inside")), /不得位于工作树内部/u);

    const hasNm = path.join(sandbox.path, "with-nm");
    fs.mkdirSync(path.join(hasNm, "node_modules"), { recursive: true });
    assert.throws(() => getDevTempRoot(REPO_ROOT, path.join(hasNm, "sub")), /node_modules/u);

    const extGit = path.join(sandbox.path, "ext-git");
    const extWt = path.join(sandbox.path, "ext-wt");
    fs.mkdirSync(extGit, { recursive: true });
    fs.writeFileSync(path.join(extGit, "f.txt"), "1\n", "utf8");
    execFileSync("git", ["init"], { cwd: extGit, stdio: "ignore", windowsHide: true });
    execFileSync("git", ["config", "user.email", "t@example.invalid"], { cwd: extGit, stdio: "ignore", windowsHide: true });
    execFileSync("git", ["config", "user.name", "t"], { cwd: extGit, stdio: "ignore", windowsHide: true });
    execFileSync("git", ["add", "."], { cwd: extGit, stdio: "ignore", windowsHide: true });
    execFileSync("git", ["commit", "-m", "init"], { cwd: extGit, stdio: "ignore", windowsHide: true });
    execFileSync("git", ["worktree", "add", "-b", "wt", extWt], { cwd: extGit, stdio: "ignore", windowsHide: true });

    assert.throws(() => getDevTempRoot(REPO_ROOT, path.join(extGit, "sub")), /Git 工作树标记/u);
    assert.throws(() => getDevTempRoot(REPO_ROOT, path.join(extWt, "sub")), /Git 工作树标记/u);

    if (process.platform === "win32") {
      const sysDrive = (process.env.SystemDrive || "C:").replace(/[\\/]+$/u, "");
      const repoDrive = path.parse(REPO_ROOT).root.replace(/[\\/]+$/u, "");
      if (repoDrive.toLowerCase() !== sysDrive.toLowerCase()) {
        assert.throws(() => validateDevTempLocation(`${sysDrive}\\zx-temp`, REPO_ROOT), /拒绝将开发临时目录放到 Windows 系统盘/u);
        const junc = path.join(sandbox.path, "junc-c");
        fs.symlinkSync(`${sysDrive}\\`, junc, "junction");
        const child = spawnSync(
          process.execPath,
          ["--input-type=module", "-e", 'import { getDevTempRoot } from "./scripts/dev-temp.mjs"; getDevTempRoot();'],
          {
            cwd: REPO_ROOT,
            env: { ...process.env, [DEV_TEMP_OVERRIDE_ENV]: path.join(junc, "never") },
            encoding: "utf8",
            windowsHide: true,
          },
        );
        assert.notEqual(child.status, 0);
      }
      assert.doesNotThrow(() =>
        validateDevTempLocation(`${sysDrive}\\zx-nonexistent-temp`, `${sysDrive}\\zx-nonexistent-repo`),
      );
    }
  } finally {
    sandbox.cleanup();
  }
});

test("dev-temp: cleanup unlocks DENY ACL subtrees while preserving external junctions and hardlinked file modes", () => {
  const realBase = getDevTempRoot(REPO_ROOT);
  const sandbox = createScopedDevTempDir("acl-suite-", { parentDir: realBase });
  try {
    const extDir = path.join(sandbox.path, "ext");
    fs.mkdirSync(extDir, { recursive: true });
    const cachedFile = path.join(extDir, "ro.txt");
    fs.writeFileSync(cachedFile, "RO\n", "utf8");
    fs.chmodSync(cachedFile, 0o444);

    const leaf = createScopedDevTempDir("leaf-", { parentDir: sandbox.path });
    const locked = path.join(leaf.path, "vault");
    fs.mkdirSync(locked, { recursive: true });
    fs.linkSync(cachedFile, path.join(locked, "linked-ro.txt"));
    fs.symlinkSync(extDir, path.join(leaf.path, "junc"), process.platform === "win32" ? "junction" : "dir");

    if (process.platform === "win32") {
      const me = execFileSync("whoami.exe", [], { encoding: "utf8", windowsHide: true }).trim();
      execFileSync(
        "icacls.exe",
        [locked, "/inheritance:r", "/grant:r", `${me}:(RC,WDAC,X)`, "/deny", "*S-1-1-0:(RD,WD,AD,DC,DE)"],
        { stdio: "ignore", windowsHide: true },
      );
    } else {
      fs.chmodSync(locked, 0o500);
    }

    leaf.cleanup();
    assert.equal(fs.existsSync(leaf.path), false);
    assert.equal(fs.readFileSync(cachedFile, "utf8"), "RO\n");
    assert.equal(fs.statSync(cachedFile).mode & 0o222, 0);
    fs.chmodSync(cachedFile, 0o666);
  } finally {
    sandbox.cleanup();
  }
});
