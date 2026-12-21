/**
 * Bounded streaming output collector and orthogonal write-receipt / output-truncation finalizer (§4.2 3.1).
 */

import crypto from "node:crypto";
import type {
  ArtifactSpillPort,
  ArtifactSpillRef,
  ArtifactSpillStatus,
  ArtifactSpillStreamWriter,
  ToolCompletedOutcome,
  ToolWriteReceipt,
} from "@zhixing-ai/agent-engine/contracts";

export interface BoundedStreamCollectorOptions {
  /** Maximum inline UTF-8 bytes retained in memory for model-facing text. */
  readonly maxInlineBytes: number;
  /** Optional hard total byte limit; when exceeded, caller may terminate the producer. */
  readonly maxTotalBytes?: number;
  /** Optional spill port; when provided, spilled output can be paged without blowing V8 heap. */
  readonly spillPort?: ArtifactSpillPort;
  /**
   * Maximum bytes buffered in memory for non-streaming `spillPort.writeSpill` fallback (default 64 MiB).
   * Ignored when `spillPort.openSpillStream` is implemented (streaming spills use O(1) memory).
   * When exceeded without `openSpillStream`, no dishonest partial `spillRef` is emitted (`spillIncomplete: true`).
   */
  readonly maxSpillCaptureBytes?: number;
}

export interface BoundedStreamCollectionResult {
  readonly text: string;
  readonly totalBytes: number;
  readonly inlineBytes: number;
  readonly sha256: string;
  readonly outputTruncated: boolean;
  readonly spillRef?: ArtifactSpillRef;
  readonly spillIncomplete?: boolean;
  readonly spillStatus?: ArtifactSpillStatus;
  readonly spillError?: string;
  readonly exceededHardLimit: boolean;
}

export const DEFAULT_MAX_SPILL_CAPTURE_BYTES = 64 * 1024 * 1024;

/**
 * Incrementally hashes every byte passing through while capping in-memory inline retention to `maxInlineBytes`.
 *
 * Integrity invariants:
 *   - When `spillPort.openSpillStream` is available, streams 100% of bytes (starting from byte 0) directly
 *     to the spill writer in O(1) memory without any 4 MiB truncation ceiling;
 *   - When only `spillPort.writeSpill` is available, NEVER invokes `writeSpill` with truncated bytes while
 *     claiming full `totalBytes` / `sha256` (`spillCapturedBytes === totalBytes` is strictly verified,
 *     otherwise `spillIncomplete: true` and `spillRef` is omitted).
 */
export class BoundedStreamCollector {
  private readonly maxInlineBytes: number;
  private readonly maxTotalBytes: number | undefined;
  private readonly spillPort: ArtifactSpillPort | undefined;
  private readonly maxSpillCaptureBytes: number;
  private readonly hasher = crypto.createHash("sha256");
  private readonly inlineChunks: Buffer[] = [];
  private readonly spillChunks: Uint8Array[] = [];
  private inlineBytes = 0;
  private spillCapturedBytes = 0;
  private spillCaptureTruncated = false;
  private totalBytes = 0;
  private exceededHardLimit = false;
  private spillStreamWriter: ArtifactSpillStreamWriter | undefined;
  private spillStreamStarted = false;
  private spillStreamFinalized = false;
  private spillStreamError: Error | undefined;
  private spillWriteChain: Promise<void> = Promise.resolve();
  private pendingWrite = false;

  constructor(options: BoundedStreamCollectorOptions) {
    this.maxInlineBytes = Math.max(0, Math.floor(options.maxInlineBytes));
    this.maxTotalBytes =
      options.maxTotalBytes !== undefined ? Math.max(0, Math.floor(options.maxTotalBytes)) : undefined;
    this.spillPort = options.spillPort;
    this.maxSpillCaptureBytes = Math.max(
      this.maxInlineBytes,
      Math.floor(options.maxSpillCaptureBytes ?? DEFAULT_MAX_SPILL_CAPTURE_BYTES),
    );
  }

  get currentTotalBytes(): number {
    return this.totalBytes;
  }

  get isTruncated(): boolean {
    return this.totalBytes > this.maxInlineBytes;
  }

  get hardLimitExceeded(): boolean {
    return this.exceededHardLimit;
  }

  /**
   * Append a chunk synchronously (chaining streaming spill writes sequentially).
   * A synchronous producer must declare its total byte cap or allow a
   * streaming write to drain before the next push. False rejects this chunk
   * before accounting. Unbounded producers should await pushAsync.
   */
  push(chunk: Buffer | Uint8Array | string): boolean {
    if (this.spillStreamFinalized || this.exceededHardLimit) return false;
    if (!chunk.length) return true;
    if (this.pendingWrite && this.maxTotalBytes === undefined) {
      this.exceededHardLimit = true;
      return false;
    }
    const buf = toBuffer(chunk);

    if (this.maxTotalBytes !== undefined && this.totalBytes + buf.length > this.maxTotalBytes) {
      this.exceededHardLimit = true;
      return false;
    }

    const prevTotal = this.totalBytes;
    this.totalBytes += buf.length;
    this.hasher.update(buf);

    if (this.inlineBytes < this.maxInlineBytes) {
      const remaining = this.maxInlineBytes - this.inlineBytes;
      const slice = buf.length <= remaining ? buf : buf.subarray(0, remaining);
      this.inlineChunks.push(Buffer.from(slice));
      this.inlineBytes += slice.length;
    }

    if (this.spillPort) {
      if (this.spillPort.openSpillStream) {
        if (this.totalBytes > this.maxInlineBytes) {
          this.enqueueStreamingSpill(buf, prevTotal);
        }
      } else if (!this.spillCaptureTruncated) {
        if (this.spillCapturedBytes + buf.length <= this.maxSpillCaptureBytes) {
          this.spillChunks.push(new Uint8Array(Buffer.from(buf)));
          this.spillCapturedBytes += buf.length;
        } else {
          this.stopCapture();
        }
      }
    }

    return true;
  }

  /**
   * Backpressure-aware async push for large streams (e.g. 100 MiB+ files/pipes):
   * awaits streaming spill writes per chunk so V8 heap stays O(1) flat.
   */
  async pushAsync(chunk: Buffer | Uint8Array | string): Promise<boolean> {
    if (typeof chunk === "string" && chunk.length > 32_768) {
      const bytes = Buffer.byteLength(chunk);
      if (this.maxTotalBytes !== undefined && this.totalBytes + bytes > this.maxTotalBytes) {
        this.exceededHardLimit = true;
        return false;
      }
      // A complete string has a known size. Avoid retaining even a partial
      // spill when it cannot fit, and never split a UTF-16 surrogate pair.
      if (this.spillPort && !this.spillPort.openSpillStream && this.spillCapturedBytes + bytes > this.maxSpillCaptureBytes)
        this.stopCapture();
      for (let start = 0; start < chunk.length;) {
        let end = Math.min(start + 32_768, chunk.length);
        if (end < chunk.length && (chunk.charCodeAt(end - 1) & 0xfc00) === 0xd800) end--;
        if (!this.push(chunk.slice(start, end))) return false;
        if (this.spillStreamStarted) await this.spillWriteChain;
        start = end;
      }
      return true;
    }
    const ok = this.push(chunk);
    if (this.spillStreamStarted) {
      await this.spillWriteChain;
    }
    return ok;
  }

  /**
   * Stream all chunks from an AsyncIterable into this collector with backpressure.
   */
  async pipeAsyncIterable(source: AsyncIterable<Buffer | Uint8Array | string>): Promise<boolean> {
    for await (const chunk of source) {
      const ok = await this.pushAsync(chunk);
      if (!ok) return false;
    }
    return true;
  }

  private stopCapture(): void {
    this.spillCaptureTruncated = true;
    this.spillChunks.length = 0;
    this.spillCapturedBytes = 0;
  }

  private enqueueStreamingSpill(currentChunk: Buffer, prevTotalBytes: number): void {
    const openSpillStream = this.spillPort?.openSpillStream;
    if (!openSpillStream) return;

    // Copy current chunk so caller buffer reuse (e.g. fs.read reusable Buffer) cannot overwrite queued writes!
    const chunkCopy = Buffer.from(currentChunk);

    const first = !this.spillStreamStarted;
    this.spillStreamStarted = true;
    if (this.maxTotalBytes === undefined) this.pendingWrite = true;
    this.spillWriteChain = this.spillWriteChain.then(async () => {
      try {
        if (this.spillStreamError) return;
        if (first) {
          this.spillStreamWriter = await openSpillStream.call(this.spillPort);
          let remaining = prevTotalBytes;
          for (const chunk of this.inlineChunks) {
            if (!remaining) break;
            const prefix = chunk.subarray(0, remaining);
            await this.spillStreamWriter.write(prefix);
            remaining -= prefix.length;
          }
        }
        await this.spillStreamWriter!.write(chunkCopy);
      } catch (err) {
        this.spillStreamError = err instanceof Error ? err : new Error(String(err));
      } finally {
        this.pendingWrite = false;
      }
    });
  }

  async abort(): Promise<void> {
    if (!this.spillStreamStarted || this.spillStreamFinalized) return;
    this.spillStreamFinalized = true;
    await this.spillWriteChain.catch(() => undefined);
    await Promise.resolve(this.spillStreamWriter?.abort?.()).catch(() => undefined);
  }

  async finalize(): Promise<BoundedStreamCollectionResult> {
    this.spillStreamFinalized = true;
    const sha256 = this.hasher.digest("hex");
    const outputTruncated = this.totalBytes > this.maxInlineBytes;
    const rawInline = Buffer.concat(this.inlineChunks, this.inlineBytes);
    const text = decodeUtf8BoundarySafe(rawInline, outputTruncated);
    const decodedInlineBytes = text.includes("\uFFFD") && !Buffer.from(text).equals(rawInline)
      ? 0 : Buffer.byteLength(text, "utf8");

    let spillRef: ArtifactSpillRef | undefined;
    let spillIncomplete = false;
    let spillStatus: ArtifactSpillStatus | undefined;
    let spillError: string | undefined;

    const recordSpillFailure = (err: unknown): void => {
      spillRef = undefined;
      spillIncomplete = true;
      spillStatus = "spill_failed";
      spillError = err instanceof Error ? err.message : String(err);
    };

    if (outputTruncated && this.spillPort) {
      if (this.spillStreamStarted) {
        await this.spillWriteChain;
        if (this.spillStreamError || !this.spillStreamWriter) {
          await Promise.resolve(this.spillStreamWriter?.abort?.()).catch(() => undefined);
          recordSpillFailure(
            this.spillStreamError ?? new Error("Spill stream writer failed to initialize."),
          );
        } else {
          try {
            const candidate = await this.spillStreamWriter.finish({
              totalBytes: this.totalBytes,
              sha256,
              inlineBytes: decodedInlineBytes,
            });
            if (candidate.totalBytes !== this.totalBytes || candidate.sha256 !== sha256) {
              await Promise.resolve(this.spillStreamWriter.abort?.()).catch(() => undefined);
              recordSpillFailure(
                new Error(
                  `Spill integrity mismatch: expected totalBytes=${this.totalBytes} sha256=${sha256}, got totalBytes=${candidate.totalBytes} sha256=${candidate.sha256}.`,
                ),
              );
            } else {
              spillRef = candidate;
              spillStatus = "spilled";
            }
          } catch (err) {
            await Promise.resolve(this.spillStreamWriter.abort?.()).catch(() => undefined);
            recordSpillFailure(err);
          }
        }
      } else if (!this.spillCaptureTruncated && this.spillCapturedBytes === this.totalBytes) {
        try {
          const candidate = await this.spillPort.writeSpill({
            chunks: this.spillChunks,
            totalBytes: this.totalBytes,
            sha256,
          });
          if (candidate.totalBytes !== this.totalBytes || candidate.sha256 !== sha256) {
            recordSpillFailure(
              new Error(
                `Spill integrity mismatch: expected totalBytes=${this.totalBytes} sha256=${sha256}, got totalBytes=${candidate.totalBytes} sha256=${candidate.sha256}.`,
              ),
            );
          } else {
            spillRef = candidate;
            spillStatus = "spilled";
          }
        } catch (err) {
          recordSpillFailure(err);
        }
      } else {
        spillIncomplete = true;
        spillStatus = "spill_incomplete";
      }
    }

    return {
      text,
      totalBytes: this.totalBytes,
      inlineBytes: decodedInlineBytes,
      sha256,
      outputTruncated,
      ...(spillRef ? { spillRef } : {}),
      ...(spillIncomplete ? { spillIncomplete: true } : {}),
      ...(spillStatus ? { spillStatus } : {}),
      ...(spillError ? { spillError } : {}),
      exceededHardLimit: this.exceededHardLimit,
    };
  }
}

function toBuffer(chunk: Buffer | Uint8Array | string): Buffer {
  if (typeof chunk === "string") {
    return Buffer.from(chunk, "utf8");
  }
  if (Buffer.isBuffer(chunk)) {
    return chunk;
  }
  return Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
}

/**
 * Trim any incomplete trailing UTF-8 multi-byte sequence when truncated mid-character.
 */
export function decodeUtf8BoundarySafe(buf: Buffer, truncated: boolean): string {
  if (!truncated || buf.length === 0) {
    return buf.toString("utf8");
  }
  let end = buf.length;
  let back = 0;
  while (back < 3 && end - 1 - back >= 0 && (buf[end - 1 - back]! & 0xc0) === 0x80) {
    back += 1;
  }
  const leadIdx = end - 1 - back;
  if (leadIdx >= 0) {
    const lead = buf[leadIdx]!;
    let expectedLen = 1;
    if ((lead & 0xe0) === 0xc0) expectedLen = 2;
    else if ((lead & 0xf0) === 0xe0) expectedLen = 3;
    else if ((lead & 0xf8) === 0xf0) expectedLen = 4;
    if (back + 1 < expectedLen) {
      end = leadIdx;
    }
  }
  return buf.subarray(0, end).toString("utf8");
}

/**
 * Build a `ToolCompletedOutcome` that keeps committed write receipts strictly orthogonal
 * to `outputTruncated` (§4.2 3.1 / Todo 5 ④):
 *   - Truncating a large output NEVER mutates `isError` to `true` or erases `writeReceipt`.
 */
export function finalizeToolOutputWithReceipt(input: {
  readonly content: string;
  readonly isError?: boolean;
  readonly writeReceipt?: ToolWriteReceipt;
  readonly outputTruncated?: boolean;
  readonly outputSha256?: string;
  readonly totalOutputBytes?: number;
  readonly spillRef?: ArtifactSpillRef;
  readonly spillStatus?: ArtifactSpillStatus;
  readonly spillError?: string;
}): ToolCompletedOutcome {
  const alreadyHasBanner = input.content.includes("[output_truncated");
  const details: string[] = [];
  if (input.spillRef) {
    details.push(
      `spillId=${input.spillRef.spillId}`,
      `totalBytes=${input.spillRef.totalBytes}`,
      `sha256=${input.spillRef.sha256}`,
    );
  } else if (input.outputTruncated === true) {
    if (input.spillStatus) details.push(`spillStatus=${input.spillStatus}`);
    if (input.totalOutputBytes !== undefined) details.push(`totalBytes=${input.totalOutputBytes}`);
    if (input.outputSha256) details.push(`sha256=${input.outputSha256}`);
  }
  const note =
    input.outputTruncated === true &&
    (!alreadyHasBanner || input.spillRef !== undefined || input.spillStatus === "spill_failed")
      ? `\n\n[output_truncated${details.length > 0 ? `: ${details.join(", ")}` : ""}]`
      : "";

  return {
    kind: "completed",
    content: note ? `${input.content}${note}` : input.content,
    isError: input.isError === true,
    ...(input.writeReceipt ? { writeReceipt: input.writeReceipt } : {}),
    ...(input.outputTruncated ? { outputTruncated: true } : {}),
    ...(input.outputSha256 ? { outputSha256: input.outputSha256 } : {}),
    ...(input.totalOutputBytes !== undefined ? { totalOutputBytes: input.totalOutputBytes } : {}),
    ...(input.spillRef ? { spillRef: input.spillRef } : {}),
    ...(input.spillStatus ? { spillStatus: input.spillStatus } : {}),
    ...(input.spillError ? { spillError: input.spillError } : {}),
  };
}
