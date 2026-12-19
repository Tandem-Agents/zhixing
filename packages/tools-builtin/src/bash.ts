/**
 * Bash 工具 — 在受管 OS 进程树（Unix 进程组 / Windows 挂起创建绑定的 Job Object）内执行 Shell 命令
 *
 * 设计要点：
 * - 跨平台：Windows 经挂起创建绑定 Win32 Job Object（无 post-spawn 竞态），Unix 用独立进程组 `-pid`
 * - 超时 / 中止 / 输出超限时升级终止并独立核验三项证据：根进程退出、受管后代退出、标准流管道关闭
 * - 未证实三项净退者不伪报安全，附带 `writerStopped: false` 证据由引擎转入冲突域隔离
 * - 超大输出流式哈希与有界截断，不将无限字节拼入堆内
 */

import {
  UnverifiedProcessTerminationError,
  Win32JobBindFailedError,
  execManagedCommand,
  type ProcessTreeExitProof,
} from "@zhixing-ai/core/interrupt";
import { type ToolDefinition, type ToolResult } from "@zhixing-ai/core";
import type { ArtifactSpillPort } from "@zhixing-ai/agent-engine/contracts";
import { BoundedStreamCollector, decodeUtf8BoundarySafe } from "./streaming-output.js";

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_RESULT_CHARS = 30_000;
const MAX_OUTPUT_BUFFER_BYTES = 10 * 1024 * 1024;
const BASH_SYSTEM_PROMPT_HINTS: readonly string[] = [
  "- Use `bash` for system commands, package management, git operations, and tasks not covered by other tools",
];

export interface CreateBashToolOptions {
  /** Optional test hook to simulate unverified descendant/pipe termination proofs. */
  readonly overrideExitProofForTest?: (proof: ProcessTreeExitProof) => ProcessTreeExitProof;
}

export function createBashTool(options: CreateBashToolOptions = {}): ToolDefinition {
  return {
    name: "bash",
    description:
      "Execute a shell command and return its output (stdout + stderr). " +
      "Commands run in the working directory. " +
      "Use for: running scripts, installing packages, git operations, " +
      "listing files, searching code, and any other system operation. " +
      "Long-running commands have a 30-second timeout by default.",
    inputSchema: {
      type: "object",
      properties: {
        command: {
          type: "string",
          description: "The shell command to execute",
        },
        timeout: {
          type: "number",
          description: "Timeout in milliseconds. Default: 30000 (30 seconds)",
        },
      },
      required: ["command"],
    },

    isReadOnly: false,
    isParallelSafe: false,
    needsPermission: true,
    effectClass: "external",
    conflictDomain: "*",
    interruptBehavior: "grace",
    permissionArgumentKey: "command",
    systemPromptHints: BASH_SYSTEM_PROMPT_HINTS,
    maxResultChars: MAX_RESULT_CHARS,

    async call(input, context): Promise<ToolResult> {
      const command = input.command as string;
      const timeout = typeof input.timeout === "number" ? input.timeout : DEFAULT_TIMEOUT_MS;

      if (!command || typeof command !== "string") {
        return { content: 'Parameter "command" must be a non-empty string.', isError: true };
      }

      if (context.abortSignal?.aborted) {
        return {
          content: "Command was aborted.",
          isError: true,
          executionEvidence: {
            writerStopped: true,
            effectNotStarted: true,
            effectFailedCleanly: true,
            noExternalJob: true,
          },
        };
      }

      // Reserve both stream labels and the exit status before accepting the raw prefix.
      const effectiveInlineBytes = Math.max(0,
        Math.min(MAX_RESULT_CHARS, context.maxInlineOutputBytes ?? Infinity) - 512);
      const stdout: Buffer[] = [], stderr: Buffer[] = [];
      const rawCombinedCollector = new BoundedStreamCollector({
        maxTotalBytes: MAX_OUTPUT_BUFFER_BYTES,
        maxInlineBytes: effectiveInlineBytes,
        ...(context.spillPort ? { spillPort: context.spillPort as ArtifactSpillPort } : {}),
        ...(context.maxSpillCaptureBytes !== undefined
          ? { maxSpillCaptureBytes: context.maxSpillCaptureBytes }
          : {}),
      });

      function receive(output: Buffer[], chunk: Uint8Array) {
        const remaining = effectiveInlineBytes - rawCombinedCollector.currentTotalBytes;
        if (!rawCombinedCollector.push(chunk)) return false;
        if (remaining > 0) output.push(Buffer.from(chunk.subarray(0, remaining)));
        return true;
      }

      try {
        const res = await execManagedCommand(command, {
          cwd: context.workingDirectory,
          timeoutMs: timeout,
          signal: context.abortSignal,
          records: context.processRecords,
          ...(options.overrideExitProofForTest
            ? { overrideExitProofForTest: options.overrideExitProofForTest }
            : {}),
          onStdoutChunk: chunk => receive(stdout, chunk),
          onStderrChunk: chunk => receive(stderr, chunk),
        });

        if (res.terminatedBy === "timeout" || res.terminatedBy === "abort") {
          const clean = res.proof.effectNotStarted === true;
          return {
            content: res.terminatedBy === "abort"
              ? "Command was aborted."
              : `Command timed out after ${timeout}ms: ${command}`,
            isError: true,
            executionEvidence: {
              writerStopped: res.proof.writerStopped,
              effectNotStarted: clean,
              effectFailedCleanly: clean,
              noExternalJob: true,
              processProof: res.proof,
            },
          };
        }

        if (res.terminatedBy === "output_limit") {
          return {
            content: `Command output exceeded ${MAX_OUTPUT_BUFFER_BYTES} bytes: ${command}`,
            isError: true,
            executionEvidence: {
              writerStopped: res.proof.writerStopped,
              effectNotStarted: false,
              effectFailedCleanly: false,
              noExternalJob: true,
              processProof: res.proof,
            },
          };
        }

        const rawCombinedRes = await rawCombinedCollector.finalize();
        const parts: string[] = [];
        const stdoutText = decodeUtf8BoundarySafe(Buffer.concat(stdout), rawCombinedRes.outputTruncated);
        const stderrText = decodeUtf8BoundarySafe(Buffer.concat(stderr), rawCombinedRes.outputTruncated);
        if (stdoutText) parts.push(stdoutText);
        if (stderrText) parts.push(`[stderr]\n${stderrText}`);
        if (rawCombinedRes.outputTruncated)
          parts.push("[output_truncated: totalBytes=" + rawCombinedRes.totalBytes + ", sha256=" + rawCombinedRes.sha256 + "]");
        if (parts.length === 0) parts.push("(no output)");
        parts.push(`\n[exit code: ${res.exitCode}]`);

        if (!res.proof.writerStopped) {
          return {
            content: `Command exited (code ${res.exitCode}) without verified 3-proof process tree shutdown (rootExited=${res.proof.rootExited}, descendantsExited=${res.proof.descendantsExited}, pipesClosed=${res.proof.pipesClosed}).`,
            isError: true,
            executionEvidence: {
              writerStopped: false,
              effectNotStarted: false,
              effectFailedCleanly: false,
              noExternalJob: true,
              processProof: res.proof,
            },
          };
        }


        return {
          content: parts.filter(Boolean).join("\n"),
          isError: res.exitCode !== 0,
          ...(rawCombinedRes.outputTruncated ? { outputTruncated: true } : {}),
          outputSha256: rawCombinedRes.sha256,
          totalOutputBytes: rawCombinedRes.totalBytes,
          ...(rawCombinedRes.spillRef ? { spillRef: rawCombinedRes.spillRef } : {}),
          ...(rawCombinedRes.spillStatus ? { spillStatus: rawCombinedRes.spillStatus } : {}),
          ...(rawCombinedRes.spillError ? { spillError: rawCombinedRes.spillError } : {}),
          executionEvidence: {
            writerStopped: res.proof.writerStopped,
            effectFailedCleanly: true,
            noExternalJob: true,
            processProof: res.proof,
          },
        };
      } catch (err) {
        if (err instanceof Win32JobBindFailedError) {
          return {
            content: `Command refused before start because Win32 Job Object binding failed while suspended: ${err.message}`,
            isError: true,
            executionEvidence: {
              writerStopped: true,
              effectNotStarted: true,
              effectFailedCleanly: true,
              noExternalJob: true,
              processProof: err.proof,
            },
          };
        }
        if (err instanceof UnverifiedProcessTerminationError) {
          const baseMsg =
            err.stopReason === "timeout"
              ? `Command timed out after ${timeout}ms and failed 3-proof process tree verification: ${err.message}`
              : err.stopReason === "output_limit"
                ? `Command output exceeded ${MAX_OUTPUT_BUFFER_BYTES} bytes and failed 3-proof process tree verification: ${err.message}`
                : err.stopReason === "natural_exit"
                  ? `Command exited without verified 3-proof process tree shutdown: ${err.message}`
                  : `Command was aborted and failed 3-proof process tree verification: ${err.message}`;
          return {
            content: baseMsg,
            isError: true,
            executionEvidence: {
              writerStopped: false,
              effectNotStarted: false,
              effectFailedCleanly: false,
              noExternalJob: true,
              processProof: err.proof,
            },
          };
        }

        const message = err instanceof Error ? err.message : String(err);
        return { content: `Command execution failed: ${message}`, isError: true };
      } finally {
        await rawCombinedCollector.abort();
      }
    },
  };
}
