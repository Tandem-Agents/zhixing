import { createHash } from "node:crypto";
import type { ArtifactSpillPort, ArtifactSpillRef, ArtifactSpillStreamWriter, InputPart, ToolSettlementItem } from "./contracts.js";

// The quota follows the physical operation, including after the caller has stopped waiting.
const pending = new WeakMap<ArtifactSpillPort, { count: number; bytes: number }>();
const MAX_PENDING_BYTES = 128 * 1024 * 1024;
const MAX_PENDING = 4;
const SPILL_TIMEOUT_MS = 5_000;

function reserve(port: ArtifactSpillPort, bytes: number, count = 1) {
  const used = pending.get(port) ?? { count: 0, bytes: 0 };
  if (used.count + count > MAX_PENDING || used.bytes + bytes > MAX_PENDING_BYTES)
    throw new Error("Artifact storage is busy.");
  pending.set(port, used);
  used.count += count;
  used.bytes += bytes;
  return () => {
    used.count -= count;
    used.bytes -= bytes;
  };
}

function verified(ref: ArtifactSpillRef, expected: Pick<ArtifactSpillRef, "sha256" | "totalBytes">) {
  if (!ref.spillId || ref.sha256 !== expected.sha256 || ref.totalBytes !== expected.totalBytes)
    throw new Error("Stored artifact does not match the tool output.");
  return { spillId: ref.spillId, sha256: expected.sha256, totalBytes: expected.totalBytes, inlineBytes: ref.inlineBytes };
}

/** One tool may produce a stream before it completes. Bound each backpressured operation
 * independently, but never extend the tool's own deadline or an interrupted run. */
export function boundedSpillPort(port: ArtifactSpillPort, signal: AbortSignal, deadline = Infinity): ArtifactSpillPort {
  function remaining() {
    signal.throwIfAborted();
    const ms = Math.min(SPILL_TIMEOUT_MS, deadline - Date.now());
    if (ms <= 0) throw new Error("Artifact storage timed out.");
    return ms;
  }
  async function wait<T>(operation: Promise<T>): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stop!: () => void;
    const interrupted = new Promise<never>((_, reject) => {
      stop = () => reject(signal.reason);
      timer = setTimeout(() => reject(new Error("Artifact storage timed out.")), remaining());
      signal.addEventListener("abort", stop, { once: true });
    });
    try {
      return await Promise.race([operation, interrupted]);
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", stop);
    }
  }
  async function open(): Promise<ArtifactSpillStreamWriter> {
    remaining();
    const release = reserve(port, 0);
    let writer: ArtifactSpillStreamWriter | undefined;
    let closed = false;
    let busy = false;
    // Retire an abandoned stream only after its last physical operation has stopped.
    let tail: Promise<unknown> = Promise.resolve();
    const abort = async () => {
      if (closed) return;
      closed = true;
      signal.removeEventListener("abort", abandon);
      // A pending write may itself require abort to exit. An open still needs to return its handle.
      const stop = (writer ? Promise.resolve() : tail).then(() => writer?.abort?.());
      const cleanup = Promise.allSettled([tail, stop]).finally(release);
      await wait(cleanup).catch(() => undefined);
    };
    const abandon = () => { void abort(); };
    async function run<T>(bytes: number, action: () => T | Promise<T>): Promise<T> {
      if (closed || busy) throw new Error("Spill stream unavailable.");
      busy = true;
      try {
        remaining();
        const done = reserve(port, bytes, 0);
        const work = Promise.resolve().then(action).finally(done);
        tail = work;
        return await wait(work);
      } catch (error) {
        abandon();
        throw error;
      } finally {
        busy = false;
      }
    }
    signal.addEventListener("abort", abandon, { once: true });
    await run(0, async () => { writer = await port.openSpillStream!(); });
    return {
      abort,
      write: chunk => run(chunk.byteLength, () => writer!.write(chunk)),
      async finish(meta) {
        const ref = await run(0, async () => verified(await writer!.finish({ ...meta }), meta));
        if (!closed) {
          closed = true;
          signal.removeEventListener("abort", abandon);
          release();
        }
        return ref;
      },
    };
  }
  return {
    readPage: (...args) => port.readPage(...args),
    ...(port.openSpillStream ? { openSpillStream: open } : {}),
    async writeSpill(input) {
      remaining();
      const bytes = input.chunks.reduce((n, chunk) => n + chunk.byteLength, 0);
      if (bytes !== input.totalBytes) throw new Error("Incomplete artifact.");
      const release = reserve(port, bytes);
      const work = Promise.resolve().then(() => port.writeSpill({ ...input })).finally(release);
      return verified(await wait(work), input);
    },
  };
}

function* utf8(text: string) {
  for (let start = 0; start < text.length;) {
    let end = Math.min(start + 32_768, text.length);
    if (end < text.length && (text.charCodeAt(end - 1) & 0xfc00) === 0xd800) end--;
    yield Buffer.from(text.slice(start, end));
    start = end;
  }
}

interface PreparedOutput {
  readonly snapshot: ToolSettlementItem;
  readonly spill?: () => Promise<ToolSettlementItem>;
}

/** Only the bounded snapshot crosses the journal boundary. The original lives solely
 * in the optional delivery closure, which is invoked after the execution segment ends. */
export function prepareToolOutput(
  result: ToolSettlementItem, limit: number | undefined, port?: ArtifactSpillPort,
  signal?: AbortSignal, deadline?: number,
): PreparedOutput {
  const cap = limit === undefined || !Number.isFinite(limit) ? 128 * 1024 : Math.max(0, Math.floor(limit));
  const texts = result.content.flatMap(p => p.type === "text" ? [p.text] : []);
  const totalBytes = texts.reduce((n, text) => n + Buffer.byteLength(text), 0);
  if (totalBytes <= cap) return { snapshot: result };
  let remaining = cap;
  let inlineBytes = 0;
  const content = result.content.map((part): InputPart => {
    if (part.type !== "text") return part;
    const bytes = Buffer.byteLength(part.text);
    if (bytes <= remaining) {
      remaining -= bytes;
      inlineBytes += bytes;
      return part;
    }
    const text = remaining ? new TextDecoder("utf-8", { ignoreBOM: true }).decode(
      Buffer.from(part.text.slice(0, remaining)).subarray(0, remaining), { stream: true },
    ) : "";
    remaining = 0;
    inlineBytes += Buffer.byteLength(text);
    return { type: "text", text };
  });
  const clipped = { ...result, content, outputTruncated: true };
  if (result.outputTruncated || result.spillRef || result.spillStatus) return { snapshot: clipped };
  function* chunks() { for (const text of texts) yield* utf8(text); }
  const hash = createHash("sha256");
  for (const chunk of chunks()) hash.update(chunk);
  const sha256 = hash.digest("hex");
  const bounded = { ...clipped, outputSha256: sha256, totalOutputBytes: totalBytes };
  if (!port) return { snapshot: bounded };
  const snapshot = { ...bounded, spillStatus: "spill_incomplete" as const };
  return {
    snapshot,
    async spill() {
      try {
        const target = boundedSpillPort(port, signal ?? new AbortController().signal,
          Math.min(deadline ?? Infinity, Date.now() + SPILL_TIMEOUT_MS));
        let spillRef: ArtifactSpillRef;
        if (target.openSpillStream) {
          const writer = await target.openSpillStream();
          for (const chunk of chunks()) await writer.write(chunk);
          spillRef = await writer.finish({ totalBytes, sha256, inlineBytes });
        } else {
          const used = pending.get(port);
          signal?.throwIfAborted();
          if ((used?.count ?? 0) >= MAX_PENDING || totalBytes > MAX_PENDING_BYTES - (used?.bytes ?? 0))
            throw new Error("Artifact storage is busy.");
          spillRef = await target.writeSpill({ chunks: [...chunks()], totalBytes, sha256 });
        }
        return { ...bounded, spillRef, spillStatus: "spilled" };
      } catch (error) {
        const spillError = error instanceof Error ? error.message : "Artifact storage failed.";
        return { ...bounded, spillStatus: "spill_failed", spillError: spillError.slice(0, 512) };
      }
    },
  };
}

/** Persist the execution decision once. Delivery may only replace its output metadata. */
export async function finishToolOutput(result: ToolSettlementItem, options: {
  readonly limit?: number;
  readonly port?: ArtifactSpillPort;
  readonly signal: AbortSignal;
  readonly deadline?: number;
  readonly persist?: (snapshot: ToolSettlementItem, spilling: boolean) => Promise<void | false> | void;
  readonly release?: (snapshot: ToolSettlementItem, acknowledged: boolean) => Promise<void> | void;
  readonly attach?: (snapshot: ToolSettlementItem) => Promise<void | false> | void;
}): Promise<ToolSettlementItem> {
  const { snapshot, spill } = prepareToolOutput(result, options.limit, options.port, options.signal, options.deadline);
  const acknowledged = !options.persist || await options.persist(snapshot, !!spill) !== false;
  await options.release?.(snapshot, acknowledged);
  if (!spill || !acknowledged) return snapshot;
  const delivered = await spill();
  await options.attach?.(delivered);
  return delivered;
}
