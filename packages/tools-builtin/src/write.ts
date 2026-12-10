/**
 * Write 工具 — 创建或覆盖文件
 *
 * 智能体最基础的行动能力：产生实际输出。
 *
 * 设计要点：
 * - 自动创建父目录（mkdir -p 语义）
 * - 覆盖写入，不是追加
 * - needsPermission: true — 写入操作默认需要确认
 */

import * as fs from "node:fs/promises";
import type { ToolDefinition, ToolResult } from "@zhixing-ai/core";
import {
  CasGuaranteeUnsupportedError,
  FileSharingViolationError,
  PostCommitReceiptPersistenceError,
  PreCommitReceiptUnavailableError,
  writeFileWithCas,
} from "./file-cas.js";
import { buildFileDiffArtifact } from "./file-diff.js";
import { resolvePathArgResourceKeys } from "./file-identity.js";
import { resolveToolPath } from "./utils.js";

const WRITE_SYSTEM_PROMPT_HINTS: readonly string[] = [
  "- Use `write` to create files or overwrite entire content",
];

export function createWriteTool(): ToolDefinition {
  return {
    name: "write",
    description:
      "Create or overwrite a file with the given content. " +
      "Parent directories are created automatically if they don't exist. " +
      "IMPORTANT: This completely replaces the file content. For targeted edits, use the edit tool instead.",
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "File path to write (relative to working directory or absolute)",
        },
        content: {
          type: "string",
          description: "The full content to write to the file",
        },
        expectedResourceVersion: {
          type: "string",
          description:
            "Optional optimistic concurrency version token (`absent` or `sha256:<hex>`); write is refused without overwriting if target version differs.",
        },
      },
      required: ["path", "content"],
    },

    isReadOnly: false,
    isParallelSafe: false,
    needsPermission: true,
    effectClass: "stateful_local",
    conflictDomain: "workspace",
    permissionArgumentKey: "path",
    filePathArgumentKeys: ["path"],
    resolveResourceKeys: (input, cwd) => resolvePathArgResourceKeys(input, cwd, "path"),
    systemPromptHints: WRITE_SYSTEM_PROMPT_HINTS,
    maxResultChars: 1_000,

    async call(input, context): Promise<ToolResult> {
      const filePath = resolveToolPath(input.path as string, context.workingDirectory);
      const content = input.content as string;

      if (typeof content !== "string") {
        return { content: 'Parameter "content" must be a string.', isError: true };
      }

      const existing = await readExistingText(filePath);
      const argExpected =
        typeof input.expectedResourceVersion === "string"
          ? input.expectedResourceVersion
          : undefined;
      if (
        context.expectedResourceVersion !== undefined &&
        argExpected !== undefined &&
        argExpected !== context.expectedResourceVersion
      ) {
        return {
          content: `Trusted expectedResourceVersion "${context.expectedResourceVersion}" conflicts with tool argument "${argExpected}" for ${filePath}; refused before write.`,
          isError: true,
          writeReceipt: {
            committed: false,
            target: filePath,
          },
          executionEvidence: {
            writerStopped: true,
            effectNotStarted: true,
            effectFailedCleanly: true,
            noExternalJob: true,
            casMismatch: true,
          },
        };
      }
      const expectedVersion = context.expectedResourceVersion ?? argExpected;

      try {
        const lineCount = content.split("\n").length;
        const summaryText = `Successfully wrote ${content.length} chars (${lineCount} lines) to ${filePath}`;
        const casRes = await writeFileWithCas({
          filePath,
          content,
          ...(expectedVersion !== undefined ? { expectedResourceVersion: expectedVersion } : {}),
          ...(context.toolCallId ? { callKey: context.toolCallId } : {}),
          ...(context.effectIdempotencyKey ?? context.toolCallId
            ? { effectIdempotencyKey: context.effectIdempotencyKey ?? context.toolCallId }
            : {}),
          ...(context.writerEpoch !== undefined ? { writerEpoch: context.writerEpoch } : {}),
          ...(context.dispatchPermit ? { dispatchPermit: context.dispatchPermit } : {}),
          ...(context.verifyDispatchFence
            ? { verifyDispatchFence: context.verifyDispatchFence }
            : {}),
          ...(context.durableReceiptDir ? { durableReceiptDir: context.durableReceiptDir } : {}),
          ...(context.unmanagedWriterProtection
            ? { unmanagedWriterProtection: context.unmanagedWriterProtection }
            : {}),
          ...(context.supportsCasForTarget
            ? { supportsCasForTarget: context.supportsCasForTarget }
            : {}),
          ...(context.platformOverrideForTest
            ? { platformOverrideForTest: context.platformOverrideForTest }
            : {}),
          contentSummary: summaryText,
        });

        if (!casRes.ok) {
          return {
            content: `CAS version mismatch for ${filePath}: expected "${casRes.expectedResourceVersion}", actual "${casRes.actualResourceVersion}". Refused without overwriting external changes.`,
            isError: true,
            writeReceipt: {
              committed: false,
              target: filePath,
              resourceVersionBefore: casRes.actualResourceVersion,
            },
            executionEvidence: {
              writerStopped: true,
              effectNotStarted: true,
              effectFailedCleanly: true,
              noExternalJob: true,
              casMismatch: true,
            },
          };
        }

        return {
          content: summaryText,
          writeReceipt: {
            committed: true,
            target: filePath,
            ...(casRes.effectIdempotencyKey
              ? { effectIdempotencyKey: casRes.effectIdempotencyKey }
              : {}),
            resourceVersionBefore: casRes.resourceVersionBefore,
            resourceVersionAfter: casRes.resourceVersionAfter,
          },
          ...(existing.readable
            ? {
                presentation: buildFileDiffArtifact({
                  path: filePath,
                  operation: existing.exists ? "overwritten" : "created",
                  beforeText: existing.content,
                  afterText: content,
                }),
              }
            : {}),
        };
      } catch (err) {
        if ((err as { code?: unknown })?.code === "stale_writer_epoch") {
          throw err;
        }
        if (err instanceof PostCommitReceiptPersistenceError) {
          return {
            content: err.message,
            isError: true,
            executionEvidence: {
              writerStopped: err.writerStopped,
              effectNotStarted: false,
              effectFailedCleanly: false,
              noExternalJob: true,
            },
          };
        }
        if (
          err instanceof CasGuaranteeUnsupportedError ||
          err instanceof PreCommitReceiptUnavailableError ||
          err instanceof FileSharingViolationError
        ) {
          return {
            content: err.message,
            isError: true,
            writeReceipt: {
              committed: false,
              target: filePath,
            },
            executionEvidence: {
              writerStopped: true,
              effectNotStarted: true,
              effectFailedCleanly: true,
              noExternalJob: true,
              casMismatch: err instanceof CasGuaranteeUnsupportedError,
            },
          };
        }
        const message = err instanceof Error ? err.message : String(err);

        if ((err as NodeJS.ErrnoException).code === "EACCES") {
          return { content: `Permission denied: ${filePath}`, isError: true };
        }

        return { content: `Failed to write file: ${message}`, isError: true };
      }
    },
  };
}

type ExistingText =
  | { readable: true; exists: boolean; content: string }
  | { readable: false };

async function readExistingText(filePath: string): Promise<ExistingText> {
  try {
    return {
      readable: true,
      exists: true,
      content: await fs.readFile(filePath, "utf-8"),
    };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return { readable: true, exists: false, content: "" };
    }
    return { readable: false };
  }
}
