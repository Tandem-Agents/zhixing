import { ExecutionStartRefusedError } from "@zhixing-ai/agent-engine/contracts";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { waitForRead } from "@zhixing-ai/core/interrupt";
import type { ToolExecutionContext } from "@zhixing-ai/core";
import { verifyTarget } from "./file-cas.js";
import { resolveFileIdentity } from "./file-identity.js";

export class SkillMaterializeBoundaryError extends Error {
  constructor(
    readonly code: "workspace-required" | "workspace-escape",
    message: string,
  ) {
    super(message);
    this.name = "SkillMaterializeBoundaryError";
  }
}

function escapesRoot(rootDir: string, targetPath: string): boolean {
  const rel = path.relative(rootDir, targetPath);
  return !rel || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel);
}

/**
 * 在写入任何目录或字节之前校验 `skill_materialize` 的授权工作区实路径边界、
 * 逐级重解析点/符号链接与 `authorizeFileAccess` 权限，并在落盘后按原子策略写入。
 */
export async function writeMaterializedSkillFile(input: {
  readonly context: ToolExecutionContext;
  readonly rawPath: string;
  readonly content: string;
  readonly overwrite: boolean;
}): Promise<string> {
  const { context } = input;
  const { abortSignal, targetResources, verifyDispatchFence } = context;
  abortSignal?.throwIfAborted();
  const rawWs = context.workingDirectory.trim();
  if (!rawWs) {
    throw new SkillMaterializeBoundaryError(
      "workspace-required",
      "skill_materialize 需要当前运行具备已授权的工作区目录。",
    );
  }
  const workspaceRoot = await fs.realpath(rawWs);
  const wsStat = await fs.stat(workspaceRoot);
  if (!wsStat.isDirectory()) {
    throw new SkillMaterializeBoundaryError(
      "workspace-required",
      "skill_materialize 工作区根目录无效。",
    );
  }

  const candidateTarget = path.resolve(workspaceRoot, input.rawPath);
  if (escapesRoot(workspaceRoot, candidateTarget)) {
    throw new SkillMaterializeBoundaryError(
      "workspace-escape",
      "skill_materialize 目标路径必须位于当前已授权工作区内。",
    );
  }

  const checkPath = async () => {
    const relToWs = path.relative(workspaceRoot, candidateTarget);
    const segments = relToWs.split(path.sep);
    let walk = workspaceRoot;
    for (let i = 0; i < segments.length - 1; i += 1) {
      walk = path.join(walk, segments[i]!);
      try {
        const st = await fs.lstat(walk);
        if (st.isSymbolicLink() || !st.isDirectory()) {
          throw new SkillMaterializeBoundaryError(
            "workspace-escape",
            "拒绝通过符号链接或重解析点目录写入文件。",
          );
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") break;
        throw err;
      }
    }

    try {
      const targetLstat = await fs.lstat(candidateTarget);
      if (targetLstat.isSymbolicLink()) {
        throw new SkillMaterializeBoundaryError(
          "workspace-escape",
          "拒绝覆盖符号链接目标文件。",
        );
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
    abortSignal?.throwIfAborted();
  };

  await checkPath();
  try {
    await waitForRead(abortSignal, () => context.authorizeFileAccess?.({ path: candidateTarget, access: "write" }));
  } catch (error) {
    abortSignal?.throwIfAborted();
    throw new ExecutionStartRefusedError("permission_denied", "denied",
      error instanceof Error ? error.message : "File authorization denied.");
  }
  const commit = async () => {
    // Recheck after authorization. Creating missing directories changes entry
    // keys, so bind the resulting parent again before publishing the file.
    await checkPath();
    const requested = path.resolve(rawWs, input.rawPath);
    const current = await resolveFileIdentity(requested);
    if (targetResources) verifyTarget(requested, targetResources.filter(key => key !== "domain:skill-catalog:*"), current.keys);
    if (path.relative(candidateTarget, current.realWriteTarget) !== "") {
      throw new SkillMaterializeBoundaryError("workspace-escape", "技能导出目标已变更。");
    }
    const parent = path.dirname(candidateTarget);
    abortSignal?.throwIfAborted();
    await fs.mkdir(parent, { recursive: true });
    await checkPath();
    const bound = await resolveFileIdentity(requested);
    if (path.relative(candidateTarget, bound.realWriteTarget) !== "" ||
        bound.keys.find(k => k.startsWith("fs:id:")) !== current.keys.find(k => k.startsWith("fs:id:"))) {
      throw new SkillMaterializeBoundaryError("workspace-escape", "技能导出目标已变更。");
    }
    abortSignal?.throwIfAborted();
    if (!input.overwrite) {
      await fs.writeFile(candidateTarget, input.content, { encoding: "utf8", flag: "wx" });
    } else {
      const tmp = path.join(parent, `.skill-materialize-${process.pid}-${randomUUID()}.tmp`);
      try {
        await fs.writeFile(tmp, input.content, { encoding: "utf8", flag: "wx" });
        await checkPath();
        verifyTarget(requested, bound.keys, (await resolveFileIdentity(requested)).keys);
        abortSignal?.throwIfAborted();
        await fs.rename(tmp, candidateTarget);
      } catch (err) {
        await fs.unlink(tmp).catch(() => {});
        throw err;
      }
    }
    return candidateTarget;
  };
  return verifyDispatchFence
    ? verifyDispatchFence({ consumePermit: true, executeUnderFence: commit })
    : commit();
}
