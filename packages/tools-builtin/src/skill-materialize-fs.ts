import { ExecutionStartRefusedError } from "@zhixing-ai/agent-engine/contracts";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { waitForRead } from "@zhixing-ai/core/interrupt";
import type { ToolExecutionContext } from "@zhixing-ai/core";
import { ABSENT_FILE_VERSION, fileWriteOptions, writeFileWithCas } from "./file-cas.js";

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

export async function materializationTarget(workingDirectory: string, rawPath: string, abortSignal?: AbortSignal) {
  abortSignal?.throwIfAborted();
  const rawWs = workingDirectory.trim();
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

  const candidateTarget = path.resolve(workspaceRoot, rawPath);
  if (escapesRoot(workspaceRoot, candidateTarget)) {
    throw new SkillMaterializeBoundaryError(
      "workspace-escape",
      "skill_materialize 目标路径必须位于当前已授权工作区内。",
    );
  }

  const checkPath = async (realWriteTarget = candidateTarget) => {
    if (path.relative(candidateTarget, realWriteTarget) !== "")
      throw new SkillMaterializeBoundaryError("workspace-escape", "技能导出目标已变更。");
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
  return { candidateTarget, checkPath };
}

export async function writeMaterializedSkillFile(input: {
  readonly context: ToolExecutionContext;
  readonly rawPath: string;
  readonly content: string;
  readonly overwrite: boolean;
  readonly summary: string;
}) {
  const { context, rawPath, content } = input;
  const { abortSignal, targetResources, workingDirectory, expectedResourceVersion } = context;
  const { candidateTarget, checkPath } = await materializationTarget(workingDirectory, rawPath, abortSignal);
  try {
    await waitForRead(abortSignal, () => context.authorizeFileAccess?.({ path: candidateTarget, access: "write" }));
  } catch (error) {
    abortSignal?.throwIfAborted();
    throw new ExecutionStartRefusedError("permission_denied", "denied",
      error instanceof Error ? error.message : "File authorization denied.");
  }
  // A non-overwrite request can only commit through an exclusive creation.
  if (!input.overwrite && expectedResourceVersion !== undefined && expectedResourceVersion !== ABSENT_FILE_VERSION)
    throw Object.assign(new Error("Target exists."), { code: "EEXIST" });
  return writeFileWithCas({
    ...fileWriteOptions(context),
    filePath: path.resolve(workingDirectory.trim(), rawPath), content, contentSummary: input.summary,
    targetResources: targetResources?.filter(key => key !== "domain:skill-catalog:*"),
    expectedResourceVersion: input.overwrite ? expectedResourceVersion : ABSENT_FILE_VERSION,
    checkReplacement: checkPath,
  });
}
