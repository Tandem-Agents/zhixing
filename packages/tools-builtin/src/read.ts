/**
 * Read 工具 — 读取文件内容
 *
 * 智能体最基础的感知能力：理解代码和文档的前提。
 *
 * 设计要点：
 * - 输出带行号，方便 LLM 引用具体行
 * - 支持 offset/limit 做分段读取（大文件友好）
 * - 二进制文件检测，避免返回乱码
 * - isReadOnly + isParallelSafe + effectClass="pure_read"：安全且可流中无冲突早发
 * - 分块流式有界读取：防止大文件一次性灌入 V8 堆内存
 */

import crypto from "node:crypto";
import * as fs from "node:fs/promises";
import { StringDecoder } from "node:string_decoder";
import type {
  ToolArtifactSpillPort,
  ToolArtifactSpillRef,
  ToolArtifactSpillStatus,
  ToolArtifactSpillStreamWriter,
  ToolDefinition,
  ToolResult,
} from "@zhixing-ai/core";
import { resolvePathArgResourceKeys } from "./file-identity.js";
import { decodeUtf8BoundarySafe } from "./streaming-output.js";
import { addLineNumbers, isBinaryContent, resolveToolPath } from "./utils.js";

const MAX_RESULT_CHARS = 50_000;
const CHUNK_SIZE_BYTES = 64 * 1024;
const MAX_LINE_COUNT_SCAN_BYTES = 2 * 1024 * 1024;
const MAX_BUFFERED_CHARS = MAX_RESULT_CHARS + 2_048;
const MAX_BATCH_SPILL_CAPTURE_BYTES = 64 * 1024 * 1024;
const READ_SYSTEM_PROMPT_HINTS: readonly string[] = [
  "- Use `read` to view file contents, not bash cat/head/tail",
];

export function createReadTool(): ToolDefinition {
  return {
    name: "read",
    description:
      "Read the contents of a file. Output includes line numbers for reference. " +
      "Use `offset` and `limit` for partial reads of large files.",
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "File path to read (relative to working directory or absolute)",
        },
        offset: {
          type: "number",
          description: "Start reading from this line number (1-based). Default: 1",
        },
        limit: {
          type: "number",
          description: "Maximum number of lines to read. Default: all lines",
        },
      },
      required: ["path"],
    },

    isReadOnly: true,
    isParallelSafe: true,
    needsPermission: false,
    effectClass: "pure_read",
    conflictDomain: "workspace",
    filePathArgumentKeys: ["path"],
    resolveResourceKeys: (input, cwd) => resolvePathArgResourceKeys(input, cwd, "path"),
    systemPromptHints: READ_SYSTEM_PROMPT_HINTS,
    maxResultChars: MAX_RESULT_CHARS,

    async call(input, context): Promise<ToolResult> {
      const filePath = resolveToolPath(input.path as string, context.workingDirectory);
      const offset = typeof input.offset === "number" ? Math.max(1, Math.floor(input.offset)) : 1;
      const limit =
        typeof input.limit === "number" ? Math.max(1, Math.floor(input.limit)) : undefined;

      try {
        const stat = await fs.stat(filePath);
        if (stat.isDirectory()) {
          return { content: `"${filePath}" is a directory, not a file.`, isError: true };
        }

        const handle = await fs.open(filePath, "r");
        try {
          const streamed = await readBoundedLinesFromHandle(
            handle,
            stat.size,
            offset,
            limit,
            context.abortSignal,
          );
          if (streamed.aborted) {
            return { content: `Read aborted: ${filePath}`, isError: true };
          }
          if (streamed.isBinary) {
            return {
              content: `File "${filePath}" appears to be binary (${stat.size} bytes). Cannot display binary content.`,
              isError: true,
            };
          }

          const numbered = addLineNumbers(streamed.selectedLines.join("\n"), offset);
          const meta: string[] = [];
          if (offset > 1 || limit !== undefined) {
            const shownEnd = offset - 1 + streamed.selectedLines.length;
            if (streamed.totalLinesExact !== undefined) {
              meta.push(`Showing lines ${offset}-${shownEnd} of ${streamed.totalLinesExact} total`);
            } else {
              meta.push(`Showing lines ${offset}-${shownEnd} (file size: ${stat.size} bytes)`);
            }
          }

          const header = meta.length ? meta.join(" | ") + "\n\n" : "";
          const display = header + numbered;
          const cap = Math.max(0, Math.floor(context.maxInlineOutputBytes ?? MAX_RESULT_CHARS * 4));
          const isTruncated = streamed.outputTruncated || display.length > MAX_RESULT_CHARS ||
            Buffer.byteLength(display) > cap;
          const marker = isTruncated
            ? ("\n\n[output_truncated: file size " + stat.size + " bytes exceeded bounded read window; pass offset and limit to read further lines]").slice(0, cap)
            : "";
          // Leave room for the adapter's digest and paging reference only on the spill path.
          const reserve = isTruncated && context.spillPort ? 256 : 0;
          const preview = !isTruncated ? display : decodeUtf8BoundarySafe(
            Buffer.from(display.slice(0, MAX_RESULT_CHARS - marker.length - reserve).replace(/[\uD800-\uDBFF]$/u, ""))
              .subarray(0, Math.max(0, cap - marker.length - reserve)), true);
          const content = preview + marker;
          const isFullFileRead = offset <= 1 && limit === undefined;
          let spillRef: ToolArtifactSpillRef | undefined;
          let spillStatus: ToolArtifactSpillStatus | undefined;
          let spillError: string | undefined;

          if (
            isTruncated &&
            context.spillPort &&
            streamed.rawSourceSha256 &&
            streamed.rawSourceBytes !== undefined
          ) {
            const spilled = await spillSelectedRawRangeFromHandle({
              handle,
              isFullFileRead,
              offset,
              limit,
              expectedSha256: streamed.rawSourceSha256,
              expectedBytes: streamed.rawSourceBytes,
              // Count the represented source prefix, excluding line labels and display metadata.
              inlineBytes: rawPrefixBytes(preview.slice(header.length), streamed.rawSourceBytes),
              spillPort: context.spillPort,
              maxBatchSpillBytes:
                context.maxSpillCaptureBytes !== undefined
                  ? Math.max(0, Math.floor(context.maxSpillCaptureBytes))
                  : MAX_BATCH_SPILL_CAPTURE_BYTES,
              abortSignal: context.abortSignal,
            });
            spillRef = spilled.spillRef;
            spillStatus = spilled.spillStatus;
            spillError = spilled.spillError;
          }

          return {
            content,
            ...(isTruncated ? { outputTruncated: true } : {}),
            ...(isFullFileRead || isTruncated
              ? {
                  outputSha256: streamed.rawSourceSha256,
                  totalOutputBytes: streamed.rawSourceBytes,
                }
              : {}),
            ...(spillRef ? { spillRef } : {}),
            ...(spillStatus ? { spillStatus } : {}),
            ...(spillError ? { spillError } : {}),
          };
        } finally {
          await handle.close();
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);

        if ((err as NodeJS.ErrnoException).code === "ENOENT") {
          return { content: `File not found: ${filePath}`, isError: true };
        }
        if ((err as NodeJS.ErrnoException).code === "EISDIR") {
          return { content: `"${filePath}" is a directory, not a file.`, isError: true };
        }
        if ((err as NodeJS.ErrnoException).code === "EACCES") {
          return { content: `Permission denied: ${filePath}`, isError: true };
        }

        return { content: `Failed to read file: ${message}`, isError: true };
      }
    },
  };
}

interface BoundedReadResult {
  readonly isBinary: boolean;
  readonly aborted: boolean;
  readonly selectedLines: string[];
  readonly totalLinesExact?: number;
  readonly outputTruncated: boolean;
  readonly rawSourceSha256?: string;
  readonly rawSourceBytes?: number;
}

const LF_BYTE_BUF = Buffer.from([0x0a]);

function emitSelectedRawSlices(
  view: Buffer,
  isFullFileRead: boolean,
  offset: number,
  targetEndLine: number,
  lineState: { rawByteLineNum: number },
  onSlice: (slice: Buffer) => void,
): void {
  if (isFullFileRead) {
    if (view.length > 0) onSlice(view);
    return;
  }
  let pos = 0;
  while (pos < view.length && lineState.rawByteLineNum <= targetEndLine) {
    const nlIdx = view.indexOf(0x0a, pos);
    if (nlIdx === -1) {
      if (lineState.rawByteLineNum >= offset && lineState.rawByteLineNum <= targetEndLine) {
        const slice = view.subarray(pos);
        if (slice.length > 0) onSlice(slice);
      }
      break;
    }
    if (lineState.rawByteLineNum >= offset && lineState.rawByteLineNum <= targetEndLine) {
      const slice = view.subarray(pos, nlIdx);
      if (slice.length > 0) onSlice(slice);
      if (lineState.rawByteLineNum < targetEndLine) {
        onSlice(LF_BYTE_BUF);
      }
    }
    lineState.rawByteLineNum += 1;
    pos = nlIdx + 1;
  }
}

async function spillSelectedRawRangeFromHandle(input: {
  readonly handle: fs.FileHandle;
  readonly isFullFileRead: boolean;
  readonly offset: number;
  readonly limit: number | undefined;
  readonly expectedSha256: string;
  readonly expectedBytes: number;
  readonly inlineBytes: number;
  readonly spillPort: ToolArtifactSpillPort;
  readonly maxBatchSpillBytes: number;
  readonly abortSignal?: AbortSignal;
}): Promise<{
  readonly spillRef?: ToolArtifactSpillRef;
  readonly spillStatus?: ToolArtifactSpillStatus;
  readonly spillError?: string;
}> {
  const {
    handle,
    isFullFileRead,
    offset,
    limit,
    expectedSha256,
    expectedBytes,
    inlineBytes,
    spillPort,
    maxBatchSpillBytes,
  } = input;
  const targetEndLine = limit !== undefined ? offset + limit - 1 : Number.MAX_SAFE_INTEGER;
  const chunkBuf = Buffer.allocUnsafe(CHUNK_SIZE_BYTES);
  const lineState = { rawByteLineNum: 1 };
  const verifyHasher = crypto.createHash("sha256");
  let verifyBytes = 0;
  let filePos = 0;

  let streamWriter: ToolArtifactSpillStreamWriter | undefined;
  const batchChunks: Uint8Array[] = [];
  const useStream = typeof spillPort.openSpillStream === "function";

  if (!useStream && expectedBytes > maxBatchSpillBytes) {
    return {
      spillStatus: "spill_incomplete",
      spillError: `Raw source size (${expectedBytes} bytes) exceeds non-streaming spill capture ceiling (${maxBatchSpillBytes} bytes).`,
    };
  }

  try {
    if (useStream) {
      streamWriter = await spillPort.openSpillStream!();
    }

    while (true) {
      if (input.abortSignal?.aborted) {
        batchChunks.length = 0;
        await Promise.resolve(streamWriter?.abort?.()).catch(() => undefined);
        return { spillStatus: "spill_failed", spillError: "Raw source spill aborted." };
      }
      const { bytesRead } = await handle.read(chunkBuf, 0, CHUNK_SIZE_BYTES, filePos);
      if (bytesRead === 0) break;
      filePos += bytesRead;

      const view = chunkBuf.subarray(0, bytesRead);
      const chunkSlices: Buffer[] = [];
      let limitFailure: "mutated" | "cap" | undefined;
      emitSelectedRawSlices(view, isFullFileRead, offset, targetEndLine, lineState, (slice) => {
        if (limitFailure !== undefined) return;
        if (verifyBytes + slice.length > expectedBytes) {
          limitFailure = "mutated";
          return;
        }
        if (!useStream && verifyBytes + slice.length > maxBatchSpillBytes) {
          limitFailure = "cap";
          return;
        }
        verifyHasher.update(slice);
        verifyBytes += slice.length;
        chunkSlices.push(slice);
      });

      if (limitFailure === "mutated") {
        batchChunks.length = 0;
        await Promise.resolve(streamWriter?.abort?.()).catch(() => undefined);
        return {
          spillStatus: "spill_failed",
          spillError: `Raw source grew past expected size (${expectedBytes} bytes) during spill.`,
        };
      }
      if (limitFailure === "cap") {
        batchChunks.length = 0;
        return {
          spillStatus: "spill_incomplete",
          spillError: `Raw source exceeded non-streaming spill capture ceiling (${maxBatchSpillBytes} bytes) during spill.`,
        };
      }

      if (chunkSlices.length > 0) {
        const coalesced =
          chunkSlices.length === 1
            ? new Uint8Array(Buffer.from(chunkSlices[0]!))
            : new Uint8Array(Buffer.concat(chunkSlices));
        if (useStream && streamWriter) {
          await streamWriter.write(coalesced);
        } else {
          batchChunks.push(coalesced);
        }
      }

      if (!isFullFileRead && lineState.rawByteLineNum > targetEndLine) {
        break;
      }
    }

    const actualSha = verifyHasher.digest("hex");
    if (verifyBytes !== expectedBytes || actualSha !== expectedSha256) {
      batchChunks.length = 0;
      await Promise.resolve(streamWriter?.abort?.()).catch(() => undefined);
      return {
        spillStatus: "spill_failed",
        spillError: `Raw source changed during spill: expected ${expectedBytes} bytes (${expectedSha256}), got ${verifyBytes} bytes (${actualSha}).`,
      };
    }

    const candidate =
      useStream && streamWriter
        ? await streamWriter.finish({
            totalBytes: expectedBytes,
            sha256: expectedSha256,
            inlineBytes,
          })
        : await spillPort.writeSpill({
            chunks: batchChunks,
            totalBytes: expectedBytes,
            sha256: expectedSha256,
          });

    if (candidate.totalBytes !== expectedBytes || candidate.sha256 !== expectedSha256) {
      await Promise.resolve(streamWriter?.abort?.()).catch(() => undefined);
      return {
        spillStatus: "spill_failed",
        spillError: `Spill integrity mismatch: expected totalBytes=${expectedBytes} sha256=${expectedSha256}, got totalBytes=${candidate.totalBytes} sha256=${candidate.sha256}.`,
      };
    }
    return {
      spillRef: { ...candidate, inlineBytes },
      spillStatus: "spilled",
    };
  } catch (err) {
    await Promise.resolve(streamWriter?.abort?.()).catch(() => undefined);
    return {
      spillStatus: "spill_failed",
      spillError: err instanceof Error ? err.message : String(err),
    };
  }
}

function rawPrefixBytes(numbered: string, total: number): number {
  // Malformed UTF-8 cannot be mapped back to its exact byte span. Page from byte zero.
  if (numbered.includes("\uFFFD")) return 0;
  const source = numbered.split("\n").map(line => {
    const label = line.indexOf("|");
    return label < 0 ? "" : line.slice(label + 1);
  }).join("\n");
  return Math.min(total, Buffer.byteLength(source));
}

async function readBoundedLinesFromHandle(
  handle: fs.FileHandle,
  fileSize: number,
  offset: number,
  limit: number | undefined,
  abortSignal?: AbortSignal,
): Promise<BoundedReadResult> {
  const chunkBuf = Buffer.allocUnsafe(CHUNK_SIZE_BYTES);
  const decoder = new StringDecoder("utf8");
  const isFullFileRead = offset <= 1 && limit === undefined;
  const targetEndLine = limit !== undefined ? offset + limit - 1 : Number.MAX_SAFE_INTEGER;
  const countAllLines = fileSize <= MAX_LINE_COUNT_SCAN_BYTES;

  const sourceHasher = crypto.createHash("sha256");
  let sourceBytes = 0;
  const rawLineState = { rawByteLineNum: 1 };
  let filePos = 0;

  let checkedBinary = false;
  let currentLineNum = 1;
  let pendingLine = "";
  let collectedChars = 0;
  let outputTruncated = false;
  let displayStopped = false;
  const selectedLines: string[] = [];

  const recordCompletedLine = (line: string): boolean => {
    if (currentLineNum >= offset && currentLineNum <= targetEndLine) {
      if (collectedChars + line.length + 1 > MAX_BUFFERED_CHARS) {
        const remaining = Math.max(0, MAX_BUFFERED_CHARS - collectedChars);
        if (remaining > 0) {
          selectedLines.push(line.slice(0, remaining));
          collectedChars += remaining;
        }
        outputTruncated = true;
        displayStopped = true;
        return false;
      }
      selectedLines.push(line);
      collectedChars += line.length + 1;
    }
    currentLineNum += 1;
    if (currentLineNum > targetEndLine && !countAllLines) {
      displayStopped = true;
      return false;
    }
    return true;
  };

  while (true) {
    if (abortSignal?.aborted) {
      return { isBinary: false, aborted: true, selectedLines: [], outputTruncated: false };
    }
    const { bytesRead } = await handle.read(chunkBuf, 0, CHUNK_SIZE_BYTES, filePos);
    if (bytesRead === 0) break;
    filePos += bytesRead;

    const view = chunkBuf.subarray(0, bytesRead);
    if (!checkedBinary) {
      checkedBinary = true;
      if (isBinaryContent(view)) {
        return { isBinary: true, aborted: false, selectedLines: [], outputTruncated: false };
      }
    }

    emitSelectedRawSlices(view, isFullFileRead, offset, targetEndLine, rawLineState, (slice) => {
      sourceHasher.update(slice);
      sourceBytes += slice.length;
    });

    if (!displayStopped) {
      const decoded = decoder.write(view);
      let start = 0;
      while (true) {
        const nlIdx = decoded.indexOf("\n", start);
        if (nlIdx === -1) {
          const tail = decoded.slice(start);
          if (currentLineNum >= offset && currentLineNum <= targetEndLine) {
            const room = Math.max(0, MAX_BUFFERED_CHARS - collectedChars - pendingLine.length);
            if (tail.length > room) {
              pendingLine += tail.slice(0, room);
              selectedLines.push(pendingLine);
              pendingLine = "";
              outputTruncated = true;
              displayStopped = true;
              break;
            }
            pendingLine += tail;
          }
          break;
        }
        const segment = decoded.slice(start, nlIdx);
        const line =
          currentLineNum >= offset && currentLineNum <= targetEndLine
            ? pendingLine + segment
            : "";
        pendingLine = "";
        start = nlIdx + 1;
        if (!recordCompletedLine(line)) {
          break;
        }
      }
    }

    // Stop reading as soon as BOTH display collection AND raw source hashing for the requested range are complete:
    // - Full-file read continues O(1)-memory chunk hashing through EOF so rawSourceSha256 & rawSourceBytes match stat.size;
    // - Segmented read stops once lines [offset .. targetEndLine] have been read & hashed (and line count if small).
    if (displayStopped && !isFullFileRead && rawLineState.rawByteLineNum > targetEndLine) {
      break;
    }
  }

  if (!displayStopped) {
    const rem = decoder.end();
    const lastLine =
      currentLineNum >= offset && currentLineNum <= targetEndLine
        ? pendingLine + rem
        : "";
    recordCompletedLine(lastLine);
  }

  return {
    isBinary: false,
    aborted: false,
    selectedLines,
    ...(!displayStopped ? { totalLinesExact: currentLineNum - 1 } : {}),
    outputTruncated,
    rawSourceSha256: sourceHasher.digest("hex"),
    rawSourceBytes: sourceBytes,
  };
}
