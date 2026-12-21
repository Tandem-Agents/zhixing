/**
 * Bridges `@zhixing-ai/core` `ToolDefinition` instances into `@zhixing-ai/agent-engine` `EngineToolSpec`s
 * with fail-closed effect classes, validated schemas, canonical file resource keys, bounded output spilling,
 * writerEpoch/dispatchPermit fencing, file CAS precondition enforcement, durable receipt reconciliation,
 * and structured 3-axis writer-evidence / write-receipt propagation.
 */

import { createHash } from "node:crypto";
import { assertSupportedToolSchema } from "@zhixing-ai/agent-engine/schema";
import {
  type DispatchFenceVerifier,
  ExecutionStartRefusedError,
  type EngineToolSpec,
  type JsonSchemaObject,
  type ThrownToolExecutionEvidence,
  type ToolCompletedOutcome,
  type ToolEffectClass,
  toolOperation,
} from "@zhixing-ai/agent-engine/contracts";
import type { ToolDefinition, ToolExecutionContext } from "@zhixing-ai/core";
import {
  ABSENT_FILE_VERSION, canGuaranteeFileCasForTarget,
  claimLocalPermitFile,
  computeFileResourceVersion,
  reconcileDurableWriteReceipt,
  type UnmanagedWriterProtectionMode,
} from "./file-cas.js";
import { resolveCanonicalFileResourceKeys } from "./file-identity.js";
import { BoundedStreamCollector, DEFAULT_MAX_SPILL_CAPTURE_BYTES, finalizeToolOutputWithReceipt } from "./streaming-output.js";
import { materializationTarget } from "./skill-materialize-fs.js";
import { resolveToolPath } from "./utils.js";

export interface CreateBuiltinToolPortOptions {
  readonly workingDirectory: string;
  readonly defaultMaxOutputBytes?: number;
  readonly maxSpillCaptureBytes?: number;
  /** Optional durable write-receipt directory enabling crash-recovery `reconcile` and idempotent file writes. */
  readonly durableReceiptDir?: string;
  /** Optional writerEpoch / dispatchPermit fence verifier (e.g. `journal.createFenceVerifier()`). */
  readonly fenceVerifier?: DispatchFenceVerifier;
  /** Controls whether file CAS claims protection against unmanaged external writers (default: `"os_mandatory_or_absent"`). */
  readonly unmanagedWriterProtection?: UnmanagedWriterProtectionMode;
  /** Optional per-target predicate returning false for unguarded targets (e.g. shared network drives). */
  readonly supportsCasForTarget?: (resolvedPath: string) => boolean;
  /** Optional platform override for deterministic cross-platform CAS contract verification. */
  readonly platformOverrideForTest?: NodeJS.Platform;
  readonly extraContext?: Omit<
    Partial<ToolExecutionContext>,
    "workingDirectory" | "abortSignal" | "toolCallId"
  >;
}

const DEFAULT_MAX_OUTPUT_BYTES = 128 * 1024;
// Local ports retain spent permits only for their lifetime. Evicting the
// oldest key would silently turn an old dispatch into a new permission.
const MAX_LOCAL_PERMITS = 65_536;

class ToolPortEvidenceError extends Error implements ThrownToolExecutionEvidence {
  readonly effectNotStarted?: boolean;
  readonly effectFailedCleanly?: boolean;
  readonly writerStopped?: boolean;
  readonly finalCommitEpochFenced?: boolean;
  readonly noExternalJob?: boolean;

  constructor(message: string, evidence: ThrownToolExecutionEvidence) {
    super(message);
    this.name = "ToolPortEvidenceError";
    this.effectNotStarted = evidence.effectNotStarted;
    this.effectFailedCleanly = evidence.effectFailedCleanly;
    this.writerStopped = evidence.writerStopped;
    this.finalCommitEpochFenced = evidence.finalCommitEpochFenced;
    this.noExternalJob = evidence.noExternalJob;
  }
}

/**
 * Adapt a single `@zhixing-ai/core` `ToolDefinition` to `@zhixing-ai/agent-engine` `EngineToolSpec`.
 */
export function adaptToolDefinitionToEngineSpec(
  tool: ToolDefinition,
  options: CreateBuiltinToolPortOptions,
  localClaims = new Set<string>(),
): EngineToolSpec {
  const schema = tool.inputSchema as unknown as JsonSchemaObject;
  assertSupportedToolSchema(schema);

  // Fail-closed default: only tools explicitly declaring `effectClass` opt out of `"external"`.
  const effectClass: ToolEffectClass = tool.effectClass ?? "external";
  const conflictDomain = tool.conflictDomain ?? "*";
  const operations = tool.operations && structuredClone(tool.operations);
  const maxOutputBytes =
    tool.maxResultChars !== undefined
      ? Math.max(1024, tool.maxResultChars * 4)
      : (options.defaultMaxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES);
  const unmanagedProtection: UnmanagedWriterProtectionMode =
    options.unmanagedWriterProtection ?? "os_mandatory_or_absent";
  const effectivePlatform = options.platformOverrideForTest ?? process.platform;
  const isFileCasTool = !!tool.fileCommit;
  const supportsCasPrecondition = isFileCasTool && unmanagedProtection !== "none";
  const fileTarget = async (rawPath: string) => tool.fileCommit === "materialize"
    ? (await materializationTarget(options.workingDirectory, rawPath.trim())).candidateTarget
    : resolveToolPath(rawPath, options.workingDirectory);

  const formatDomainWildcard = (domain: string): string =>
    domain === "*" ? "domain:*:*" : `domain:${domain}:*`;

  const resolveResources =
    tool.resolveResourceKeys || (tool.filePathArgumentKeys && tool.filePathArgumentKeys.length > 0)
      ? async (args: Readonly<Record<string, unknown>>): Promise<readonly string[]> => {
          const keySet = new Set<string>();
          if (tool.resolveResourceKeys) {
            const resolved = await tool.resolveResourceKeys(
              args as Record<string, unknown>,
              options.workingDirectory,
            );
            for (const r of resolved) keySet.add(r);
          } else {
            for (const key of tool.filePathArgumentKeys ?? []) {
              const val = args[key];
              if (typeof val === "string" && val.trim().length > 0) {
                const resolved = await resolveCanonicalFileResourceKeys(
                  val,
                  options.workingDirectory,
                );
                for (const r of resolved) keySet.add(r);
              }
            }
          }
          // Preserve non-workspace conflict domains (e.g. `skill_admit` has `conflictDomain: "skill-catalog"`
          // + `filePathArgumentKeys: ["path"]`) so both file keys AND domain locks are acquired in total order!
          if (
            conflictDomain !== "workspace" &&
            conflictDomain !== "*" &&
            ![...keySet].some(
              (k) => k.startsWith(`${conflictDomain}:`) || k.startsWith(`domain:${conflictDomain}:`),
            )
          ) {
            keySet.add(formatDomainWildcard(conflictDomain));
          }
          if (keySet.size === 0) {
            keySet.add(formatDomainWildcard(conflictDomain));
          }
          return [...keySet].sort();
        }
      : undefined;

  const canEnforceCasPrecondition = async (
    args: Readonly<Record<string, unknown>>,
    expectedResourceVersion: string,
  ): Promise<{ readonly supported: boolean; readonly reason?: string }> => {
    if (!supportsCasPrecondition || (tool.fileCommit === "create" && expectedResourceVersion !== ABSENT_FILE_VERSION)) {
      return {
        supported: false,
        reason: `Tool "${tool.name}" does not support expectedResourceVersion CAS or unmanaged-writer exclusion.`,
      };
    }
    const rawPath = typeof args["path"] === "string" ? args["path"] : undefined;
    if (!rawPath) {
      return {
        supported: false,
        reason: `Tool "${tool.name}" requires a valid "path" argument to enforce CAS precondition.`,
      };
    }
    const resolved = await fileTarget(rawPath);
    return canGuaranteeFileCasForTarget({
      targetPath: resolved,
      expectedResourceVersion,
      unmanagedWriterProtection: unmanagedProtection,
      supportsCasForTarget: options.supportsCasForTarget,
      platform: effectivePlatform,
    });
  };

  const inspectResourceVersion = isFileCasTool
    ? async (args: Readonly<Record<string, unknown>>): Promise<string | null | undefined> => {
        const rawPath = typeof args["path"] === "string" ? args["path"] : undefined;
        if (!rawPath) return undefined;
        if (tool.fileCommit === "create") return ABSENT_FILE_VERSION;
        const version = await computeFileResourceVersion(await fileTarget(rawPath));
        // A normal edit on POSIX checks its own read snapshot. A ticket or
        // argument that requires strong exclusion is still enforced separately.
        if (tool.fileCommit === "edit" && version !== ABSENT_FILE_VERSION && effectivePlatform !== "win32" &&
            unmanagedProtection === "os_mandatory_or_absent") return null;
        return version;
      }
    : undefined;

  const reconcile: EngineToolSpec["reconcile"] =
    isFileCasTool && options.durableReceiptDir
      ? (key) => reconcileDurableWriteReceipt(options.durableReceiptDir!, key)
      : tool.readReceipt ? async (toolCallId, args) => {
          const content = args && await tool.readReceipt!(args, { toolCallId, turnId: options.extraContext?.turnId });
          return content === undefined ? { state: "unknown" } :
            { state: "committed", writerStopped: true, outcome: { kind: "completed", content } };
        } : undefined;

  return {
    name: tool.name,
    description: tool.description,
    schema,
    effectClass,
    ...(operations && { operations: structuredClone(operations) }),
    conflictDomain,
    maxOutputBytes,
    ...(supportsCasPrecondition ? { supportsCasPrecondition: true } : {}),
    ...(resolveResources ? { resolveResources } : {}),
    ...(inspectResourceVersion ? { inspectResourceVersion } : {}),
    canEnforceCasPrecondition,
    ...(reconcile ? { reconcile } : {}),
    async execute(args, ctx): Promise<ToolCompletedOutcome> {
      const verifyDispatchFence = async <T = void>(opts?: {
        readonly consumePermit?: boolean;
        readonly executeUnderFence?: (fenceCtx?: {
          readonly setLockAuxPid?: (auxPid: number | undefined) => Promise<void>;
        }) => Promise<T>;
      }): Promise<T> => {
        if (options.fenceVerifier) {
          return await options.fenceVerifier.verify({
            runId: ctx.runId,
            callKey: ctx.callKey,
            writerEpoch: ctx.writerEpoch,
            dispatchPermit: ctx.dispatchPermit,
            ...(opts?.consumePermit !== undefined ? { consumePermit: opts.consumePermit } : {}),
            ...(opts?.executeUnderFence ? { executeUnderFence: opts.executeUnderFence } : {}),
          });
        }
        if (opts?.executeUnderFence) {
          return await opts.executeUnderFence();
        }
        return undefined as T;
      };

      // Pre-effect writerEpoch + single-use dispatchPermit fence for mutating tools (§4.2 1.3).
      const writer = toolOperation({ effectClass, operations }, args).effectClass !== "pure_read";
      if (writer) {
        // §4.2 3.2: Explicitly refuse strong-precondition writes on targets/tools that lack CAS guarantee BEFORE effect!
        if (ctx.expectedResourceVersion !== undefined) {
          if (!supportsCasPrecondition) {
            return {
              kind: "completed",
              content: `Refused strong-precondition write on tool "${tool.name}": target does not support expectedResourceVersion CAS or unmanaged-writer exclusion.`,
              isError: true,
              writeReceipt: {
                committed: false,
                target: tool.name,
                effectIdempotencyKey: ctx.effectIdempotencyKey,
              },
            };
          }
          const cap = await canEnforceCasPrecondition(args, ctx.expectedResourceVersion);
          if (!cap.supported) return {
            kind: "completed", isError: true, content: cap.reason ?? "Strong file precondition unavailable.",
            writeReceipt: { committed: false, target: tool.name, effectIdempotencyKey: ctx.effectIdempotencyKey },
          };
        }

        // Local admission is synchronous and shared across this port's tools.
        // A durable verifier or receipt directory owns its own final claim.
        try {
          if (!ctx.dispatchPermit?.trim()) throw new Error("Missing dispatchPermit for this invocation.");
          if (options.fenceVerifier) {
            await verifyDispatchFence({ consumePermit: !isFileCasTool });
          } else if (options.durableReceiptDir) {
            // File CAS checks an existing receipt first and claims here only
            // at commitment. Every other mutation must use that same directory.
            if (!isFileCasTool) await claimLocalPermitFile(options.durableReceiptDir, ctx.dispatchPermit);
          } else {
            const key = createHash("sha256").update(JSON.stringify([ctx.runId, ctx.dispatchPermit])).digest("base64");
            if (localClaims.has(key)) {
              throw new Error("Missing or reused dispatchPermit for this invocation.");
            }
            if (localClaims.size >= MAX_LOCAL_PERMITS) {
              throw new Error("Local dispatch capacity exhausted. A long-lived port needs a dispatch fence verifier.");
            }
            localClaims.add(key);
          }
        } catch (error) {
          throw Object.assign(new ExecutionStartRefusedError(
            "dispatch_failed", "denied", error instanceof Error ? error.message : String(error),
          ), { effectFailedCleanly: true, finalCommitEpochFenced: true });
        }
      }

      const execContext: ToolExecutionContext = {
        ...options.extraContext,
        workingDirectory: options.workingDirectory,
        abortSignal: ctx.abortSignal,
        targetResources: ctx.targetResources,
        toolCallId: ctx.callKey,
        ...(ctx.spillPort ? { spillPort: ctx.spillPort } : {}),
        maxInlineOutputBytes: Math.min(maxOutputBytes, ctx.maxInlineOutputBytes ?? Infinity),
        ...(options.maxSpillCaptureBytes !== undefined
          ? { maxSpillCaptureBytes: options.maxSpillCaptureBytes }
          : {}),
        ...(ctx.expectedResourceVersion !== undefined
          ? { expectedResourceVersion: ctx.expectedResourceVersion }
          : {}),
        effectIdempotencyKey: ctx.effectIdempotencyKey,
        writerEpoch: ctx.writerEpoch,
        dispatchPermit: ctx.dispatchPermit,
        atStart: ctx.atStart,
        ...(options.fenceVerifier ? { verifyDispatchFence } : {}),
        ...(options.durableReceiptDir ? { durableReceiptDir: options.durableReceiptDir } : {}),
        unmanagedWriterProtection: unmanagedProtection,
        ...(options.supportsCasForTarget
          ? { supportsCasForTarget: options.supportsCasForTarget }
          : {}),
        ...(options.platformOverrideForTest
          ? { platformOverrideForTest: options.platformOverrideForTest }
          : {}),
      };

      let result;
      try {
        if (ctx.abortSignal.aborted) throw new ExecutionStartRefusedError(
          "cancelled_before_dispatch", "cancelled", "Tool cancelled before entry.");
        const invoke = () => tool.call({ ...args }, execContext);
        // Reads have had no asynchronous preparation here. Mutations may
        // have waited for a receipt or a permit since the port was entered.
        result = await (ctx.atStart && writer ? ctx.atStart(invoke) : invoke());
      } catch (err) {
        if ((err as { code?: unknown })?.code === "stale_writer_epoch") {
          const msg = err instanceof Error ? err.message : String(err);
          throw new ToolPortEvidenceError(msg, {
            writerStopped: true,
            effectNotStarted: true,
            effectFailedCleanly: true,
            finalCommitEpochFenced: true,
            noExternalJob: true,
          });
        }
        throw err;
      }

      // Propagate interrupted/unverified writer evidence UNCONDITIONALLY (including exit code 0 with
      // `writerStopped === false` or post-mutation receipt persistence failure!) via 3-axis error contract!
      if (result.executionEvidence) {
        const ev = result.executionEvidence;
        if (ev.permissionDenied && ev.effectNotStarted && ev.writerStopped && !result.writeReceipt?.committed)
          throw new ExecutionStartRefusedError("permission_denied", "denied", result.content);
        if (ev.writerStopped === false || (!ev.casMismatch && ev.effectFailedCleanly === false)) {
          throw new ToolPortEvidenceError(result.content, {
            writerStopped: ev.writerStopped,
            effectNotStarted: ev.effectNotStarted,
            effectFailedCleanly: ev.effectFailedCleanly,
            finalCommitEpochFenced: ev.finalCommitEpochFenced,
            noExternalJob: ev.noExternalJob,
          });
        }
      }

      const writeReceipt = result.writeReceipt
        ? {
            ...result.writeReceipt,
            effectIdempotencyKey: result.writeReceipt.effectIdempotencyKey ?? ctx.effectIdempotencyKey,
          }
        : undefined;

      // R3-#7 / R4-#4: Strict single-byte-sequence reconciliation across (outputSha256, totalOutputBytes, spillRef):
      const hasReconciledToolSourceIdentity =
        typeof result.outputSha256 === "string" &&
        result.outputSha256.length > 0 &&
        typeof result.totalOutputBytes === "number" &&
        Number.isFinite(result.totalOutputBytes) &&
        result.totalOutputBytes >= 0;
      const toolOwnsSourceIdentityOrSpill =
        hasReconciledToolSourceIdentity ||
        result.outputTruncated === true ||
        result.spillRef !== undefined ||
        result.spillStatus !== undefined;

      // The engine first records the bounded result and releases execution
      // resources. Do not make a confirmed effect wait for a second spill here.
      const overCaptureLimit = ctx.spillPort && !ctx.spillPort.openSpillStream &&
        Buffer.byteLength(result.content) > (options.maxSpillCaptureBytes ?? DEFAULT_MAX_SPILL_CAPTURE_BYTES);
      const maxChars = tool.maxResultChars;
      const limited = !result.isError && maxChars !== undefined && result.content.length > maxChars;
      if (!limited && ctx.deferOutput && !overCaptureLimit && !toolOwnsSourceIdentityOrSpill && Buffer.byteLength(result.content) > maxOutputBytes) {
        return finalizeToolOutputWithReceipt({
          content: result.content, isError: result.isError === true,
          ...(writeReceipt ? { writeReceipt } : {}),
        });
      }

      // Retain a valid UTF-8 prefix, but hash and spill the original bytes even at a smaller character limit.
      let inlineBytes = maxOutputBytes;
      if (limited && maxChars < maxOutputBytes) {
        const end = Math.max(0,Math.floor(maxChars));
        const splitPair = end > 0 && /[\uD800-\uDBFF]/u.test(result.content.charAt(end-1));
        inlineBytes = Math.min(inlineBytes,Buffer.byteLength(result.content.slice(0,splitPair ? end-1 : end)));
      }
      const collector = new BoundedStreamCollector({
        maxInlineBytes: inlineBytes,
        maxSpillCaptureBytes: options.maxSpillCaptureBytes,
        ...(toolOwnsSourceIdentityOrSpill ? {} : { spillPort: ctx.spillPort }),
      });
      await collector.pushAsync(result.content);
      const collected = await collector.finalize();

      const outputTruncated = result.outputTruncated === true || collected.outputTruncated;

      const outputSha256 = hasReconciledToolSourceIdentity
        ? result.outputSha256
        : result.outputTruncated === true
          ? undefined
          : collected.sha256;
      const totalOutputBytes = hasReconciledToolSourceIdentity
        ? result.totalOutputBytes
        : result.outputTruncated === true
          ? undefined
          : collected.totalBytes;

      let spillRef = toolOwnsSourceIdentityOrSpill ? result.spillRef : collected.spillRef;
      let spillStatus = toolOwnsSourceIdentityOrSpill ? result.spillStatus : collected.spillStatus;
      let spillError = toolOwnsSourceIdentityOrSpill ? result.spillError : collected.spillError;

      // Integrity guard: NEVER emit a spillRef whose (sha256, totalBytes) disagrees with (outputSha256, totalOutputBytes)!
      if (
        spillRef &&
        ((outputSha256 !== undefined && spillRef.sha256 !== outputSha256) ||
          (totalOutputBytes !== undefined && spillRef.totalBytes !== totalOutputBytes))
      ) {
        spillRef = undefined;
        spillStatus = "spill_incomplete";
        spillError =
          "Spill artifact identity did not match raw source identity; omitted mismatched spill reference.";
      } else if (
        toolOwnsSourceIdentityOrSpill &&
        outputTruncated &&
        ctx.spillPort &&
        !spillRef &&
        !spillStatus
      ) {
        spillStatus = "spill_incomplete";
        spillError =
          "Original raw byte stream is not retrievable for spilling because the tool pre-truncated or reformatted its output without a raw spill.";
      }

      return finalizeToolOutputWithReceipt({
        content: collected.text,
        isError: result.isError === true,
        ...(writeReceipt ? { writeReceipt } : {}),
        ...(outputTruncated ? { outputTruncated: true } : {}),
        ...(outputSha256 ? { outputSha256 } : {}),
        ...(totalOutputBytes !== undefined ? { totalOutputBytes } : {}),
        ...(spillRef ? { spillRef } : {}),
        ...(spillStatus ? { spillStatus } : {}),
        ...(spillError ? { spillError } : {}),
      });
    },
  };
}

/**
 * Adapt a list of `@zhixing-ai/core` `ToolDefinition`s into `EngineToolSpec[]`.
 * Without a durable authority the port retains up to 65,536 one-use permits,
 * then refuses further mutations. Use fenceVerifier for persistent ownership.
 */
export function createBuiltinToolPort(
  tools: readonly ToolDefinition[],
  options: CreateBuiltinToolPortOptions,
): readonly EngineToolSpec[] {
  const localClaims = new Set<string>();
  return tools.map((tool) => adaptToolDefinitionToEngineSpec(tool, options, localClaims));
}
