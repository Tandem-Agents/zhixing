import type { ArtifactRef } from "../contracts/index.js";
import { waitForRead } from "../interrupt/stream-race.js";
import { parseFrontmatter } from "../frontmatter.js";
import {
  ADMISSION_MAX_MEMBER_BYTES,
  ADMISSION_MAX_TOTAL_BYTES,
  ADMISSION_TOKEN_TTL_MS,
  assessSkillPackage,
  type AdmissionLlm,
  type AdmissionVerdict,
} from "./admission.js";
import {
  SKILL_PACKAGE_MAX_MEMBERS,
  SKILL_PACKAGE_ROOT_PATH,
  assertValidSkillPackageText,
  encodeSkillPackageArchive,
  normalizeSkillPackagePath,
} from "./archive.js";
import { scanHighConfidenceSecrets, type ContentThreat } from "./content-scan.js";
import { skillNameToId } from "./id.js";
import type {
  SkillCatalogSaveRecord,
  SkillCatalogSaveRecordV2,
} from "./catalog-save-service.js";
import {
  DEFAULT_SKILL_VISIBILITY,
  parseSkillVisibilityFromFrontmatter,
  type SkillMode,
} from "./types.js";

/** Skill-owned request for the skill_admit / admit_skill lifecycle. */
export interface SkillCatalogAdmissionRequest {
  readonly abortSignal?: AbortSignal;
  readonly source?: {
    readonly kind: "local-path";
    readonly path: string;
  };
  readonly admissionToken?: string;
  readonly mode: SkillMode;
  readonly toolName?: "skill_admit" | "admit_skill";
  readonly operationId?: string;
  readonly authorizeMemberRead?: (realMemberPath: string) => Promise<void>;
}

export interface SkillAdmissionAuthorizationDecision {
  readonly reviewerAuthorized: boolean;
  readonly callerReceiptContentAuthorized: boolean;
  readonly publishAuthorized: boolean;
}

export interface SkillAdmissionReviewReport {
  readonly candidateDigest: string;
  readonly admissionToken?: string;
  readonly verdict: AdmissionVerdict;
  readonly threats: readonly ContentThreat[];
}

export type SkillCatalogAdmissionOutcome =
  | { readonly kind: "missing-input" }
  | { readonly kind: "missing-name" }
  | {
      readonly kind: "forbidden";
      readonly code: "unattended-skill-mutation-forbidden";
      readonly reason: string;
    }
  | {
      readonly kind: "blocked-secret";
      readonly categories: readonly string[];
      readonly reason: string;
    }
  | {
      readonly kind: "review-declined";
      readonly reason: string;
    }
  | {
      readonly kind: "publish-not-authorized";
      readonly verdict: "safe" | "needs-confirm";
      readonly reason: string;
      readonly admissionToken?: string;
    }
  | {
      readonly kind: "escalated";
      readonly reason: string;
      readonly threats: readonly ContentThreat[];
    }
  | {
      readonly kind: "needs-confirm";
      readonly admissionToken: string;
      readonly reason: string;
      readonly threats: readonly ContentThreat[];
    }
  | { readonly kind: "confirmation-expired" }
  | { readonly kind: "candidate-changed" }
  | {
      readonly kind: "admitted";
      readonly id: string;
      readonly name: string;
    };

export interface SkillCatalogAdmissionApplication {
  admit(request: SkillCatalogAdmissionRequest): Promise<SkillCatalogAdmissionOutcome>;
}

/** Opaque, path-free snapshot owned by the Infrastructure adapter. */
export interface SkillCatalogAdmissionCandidate {
  readonly candidateId: string;
  readonly document: string;
  readonly digest: string;
  readonly members?: readonly {
    readonly path: string;
    readonly content: string;
    readonly bytes?: number;
  }[];
  readonly totalBytes?: number;
}

export interface SkillCatalogAdmissionMutation {
  readonly kind: "skill-admit";
  readonly record: SkillCatalogSaveRecord;
  readonly mode: SkillMode;
}

export interface SkillCatalogAdmissionMutationV2 {
  readonly kind: "skill-admit-v2";
  readonly record: SkillCatalogSaveRecordV2;
  readonly mode: SkillMode;
}

/**
 * Path-free adapter for candidate storage, independent review, CAS and the
 * assignment mutation ledger. The Skill application owns every admission rule.
 */
export interface SkillCatalogAdmissionCorrectnessPort {
  acquireLocalCandidate(
    sourcePath: string,
    options?: Pick<SkillCatalogAdmissionRequest, "authorizeMemberRead" | "abortSignal">,
  ): Promise<SkillCatalogAdmissionCandidate>;
  readCandidate(candidateId: string, abortSignal?: AbortSignal): Promise<SkillCatalogAdmissionCandidate>;
  discardCandidate(candidateId: string): Promise<void>;
  holdCandidateUntil?(candidateId: string, expiresAt: number): void;
  sweepStaleCandidates(maxAgeMs: number): Promise<number>;
  putContent(document: string): Promise<ArtifactRef>;
  putBytes?(bytes: Uint8Array): Promise<ArtifactRef>;
  stage(operationId: string, mutation: SkillCatalogAdmissionMutation): Promise<void>;
  stageV2?(operationId: string, mutation: SkillCatalogAdmissionMutationV2): Promise<void>;
  allowGlobalSkillMutation?(): boolean;
  authorizeCandidateHandling?(input: {
    readonly candidateDigest: string;
    readonly memberPaths: readonly string[];
    readonly totalBytes: number;
    readonly toolName?: "skill_admit" | "admit_skill";
    readonly abortSignal?: AbortSignal;
  }): Promise<SkillAdmissionAuthorizationDecision>;
  verifyNeedsConfirmReportApproval?(input: SkillAdmissionReviewReport & {
    readonly admissionToken: string;
    readonly toolName?: "skill_admit" | "admit_skill";
    readonly abortSignal?: AbortSignal;
  }): Promise<boolean>;
  onReviewReport?(report: SkillAdmissionReviewReport): Promise<void> | void;
  admissionLlm: AdmissionLlm;
  now(): number;
  newToken(): string;
}

interface PendingSkillAdmission {
  readonly candidateId: string;
  readonly report: SkillAdmissionReviewReport & { readonly admissionToken: string };
  readonly mode: SkillMode;
  readonly expiresAt: number;
}

const REDACTED_NEEDS_CONFIRM_REASON =
  "需要本人在宿主确认表面审阅完整审查报告并明确批准发布（调用方未获候选原文回执授权）";
const REDACTED_ESCALATED_REASON =
  "外部技能安全审查未通过，已阻断入库（详情已转宿主确认表面，调用方未获候选原文回执授权）";

/** Skill-owned two-stage admission state machine over path-free adapters. */
export class SkillCatalogAdmissionApplicationService
  implements SkillCatalogAdmissionApplication
{
  readonly #pending = new Map<string, PendingSkillAdmission>();

  constructor(private readonly correctness: SkillCatalogAdmissionCorrectnessPort) {}

  async admit(
    request: SkillCatalogAdmissionRequest,
  ): Promise<SkillCatalogAdmissionOutcome> {
    if (this.correctness.allowGlobalSkillMutation?.() === false) {
      return {
        kind: "forbidden",
        code: "unattended-skill-mutation-forbidden",
        reason: "无值守运行禁止向全局技能库准入外部技能",
      };
    }

    request.abortSignal?.throwIfAborted();
    await this.correctness.sweepStaleCandidates(ADMISSION_TOKEN_TTL_MS).catch(() => {});
    const now = this.correctness.now();
    for (const [token, pending] of this.#pending) {
      if (pending.expiresAt <= now) await this.#dropPending(token);
    }

    const token = request.admissionToken?.trim() ?? "";
    request.abortSignal?.throwIfAborted();
    if (token) return this.#confirm(token, request);

    const sourcePath = request.source?.kind === "local-path"
      ? request.source.path.trim()
      : "";
    if (!sourcePath) return { kind: "missing-input" };
    if (request.mode !== "main" && request.mode !== "work") {
      throw new Error("Skill admission mode is invalid");
    }
    return this.#reviewLocal(sourcePath, request);
  }

  async #reviewLocal(sourcePath: string, request: SkillCatalogAdmissionRequest): Promise<SkillCatalogAdmissionOutcome> {
    const { mode, operationId, toolName, abortSignal, authorizeMemberRead } = request;
    let candidate: SkillCatalogAdmissionCandidate | undefined;
    try {
      candidate = await this.correctness.acquireLocalCandidate(
        sourcePath, authorizeMemberRead || abortSignal ? { authorizeMemberRead, abortSignal } : undefined,
      );
      abortSignal?.throwIfAborted();
      const members = resolveAndValidateCandidateMembers(candidate);

      // 本地前置高置信凭据与敏感文件名硬阻断（在向任何模型或回执表面暴露之前止步）
      const secretCheck = scanHighConfidenceSecrets(members);
      if (secretCheck.blocked) {
        return {
          kind: "blocked-secret",
          categories: secretCheck.categories,
          reason: `本地凭据硬阻断命中敏感凭据类型: ${secretCheck.categories.join(", ")}`,
        };
      }

      const { data } = parseFrontmatter(candidate.document);
      const name = typeof data.name === "string" ? data.name.trim() : "";
      if (!name) {
        return { kind: "missing-name" };
      }

      const memberPaths = members.map((m) => m.path);
      const totalBytes =
        candidate.totalBytes ??
        members.reduce((sum, m) => sum + Buffer.byteLength(m.content, "utf8"), 0);

      // 三向授权核验（缺省端口或明确拒绝审阅时一律 fail-closed，0 模型调用）
      const auth = this.correctness.authorizeCandidateHandling
        ? await waitForRead(abortSignal, () => this.correctness.authorizeCandidateHandling!({
            candidateDigest: candidate!.digest,
            memberPaths,
            totalBytes,
            ...(toolName ? { toolName } : {}), abortSignal,
          }))
        : {
            reviewerAuthorized: false,
            callerReceiptContentAuthorized: false,
            publishAuthorized: false,
          };

      if (!auth.reviewerAuthorized) {
        return {
          kind: "review-declined",
          reason: "尚未获得向安全裁判送审该候选包的授权",
        };
      }

      // 整包全部可读成员送交 AdmissionLlm（绝不只送根文档）
      abortSignal?.throwIfAborted();
      const assessment = await assessSkillPackage(
        { llm: prompt => waitForRead(abortSignal, () => this.correctness.admissionLlm(prompt, abortSignal)) },
        { name, members },
      );

      abortSignal?.throwIfAborted();
      if (assessment.verdict.decision === "escalate") {
        await waitForRead(abortSignal, () => this.correctness.onReviewReport?.({
          candidateDigest: candidate!.digest,
          verdict: assessment.verdict,
          threats: assessment.threats,
        }));
        return auth.callerReceiptContentAuthorized
          ? {
              kind: "escalated",
              reason: assessment.verdict.reason,
              threats: assessment.threats,
            }
          : {
              kind: "escalated",
              reason: REDACTED_ESCALATED_REASON,
              threats: [],
            };
      }

      if (assessment.verdict.decision === "safe") {
        if (!auth.publishAuthorized) {
          return {
            kind: "publish-not-authorized",
            verdict: "safe",
            reason: "候选包通过安全审查，但本人未授权发布入常规技能库",
          };
        }
        return await this.#stageCandidate(candidate, members, mode, operationId, abortSignal);
      }

      const token = this.correctness.newToken();
      if (!token || this.#pending.has(token)) {
        throw new Error("Skill admission token generator returned a duplicate token");
      }
      const report = { candidateDigest: candidate.digest, admissionToken: token,
        verdict: assessment.verdict, threats: assessment.threats };
      await waitForRead(abortSignal, () => this.correctness.onReviewReport?.(report));
      abortSignal?.throwIfAborted();
      const expiresAt = this.correctness.now() + ADMISSION_TOKEN_TTL_MS;
      this.correctness.holdCandidateUntil?.(candidate.candidateId, expiresAt);
      this.#pending.set(token, { candidateId: candidate.candidateId, report, mode, expiresAt });
      candidate = undefined;

      return auth.callerReceiptContentAuthorized
        ? {
            kind: "needs-confirm",
            admissionToken: token,
            reason: assessment.verdict.reason,
            threats: assessment.threats,
          }
        : {
            kind: "needs-confirm",
            admissionToken: token,
            reason: REDACTED_NEEDS_CONFIRM_REASON,
            threats: [],
          };
    } finally {
      if (candidate) await this.correctness.discardCandidate(candidate.candidateId).catch(() => {});
    }
  }

  async #confirm(token: string, request: SkillCatalogAdmissionRequest): Promise<SkillCatalogAdmissionOutcome> {
    const { operationId, toolName, abortSignal } = request;
    const pending = this.#pending.get(token);
    if (!pending || pending.expiresAt <= this.correctness.now()) {
      await this.#dropPending(token);
      return { kind: "confirmation-expired" };
    }
    // Reserve this one-shot confirmation before any asynchronous review.
    this.#pending.delete(token);
    try {
      const candidate = await this.correctness.readCandidate(pending.candidateId, abortSignal);
      abortSignal?.throwIfAborted();
      if (candidate.digest !== pending.report.candidateDigest) {
        return { kind: "candidate-changed" };
      }

      const members = resolveAndValidateCandidateMembers(candidate);
      const reportApproved = this.correctness.verifyNeedsConfirmReportApproval
        ? await waitForRead(abortSignal, () => this.correctness.verifyNeedsConfirmReportApproval!({
            ...pending.report,
            ...(toolName ? { toolName } : {}), abortSignal,
          }))
        : false;
      if (this.correctness.now() >= pending.expiresAt) return { kind: "confirmation-expired" };
      if (!reportApproved) {
        return {
          kind: "publish-not-authorized",
          verdict: "needs-confirm",
          admissionToken: token,
          reason: "缺少本人针对审查报告的发布批准授权，禁止仅凭 admissionToken 入库",
        };
      }

      return await this.#stageCandidate(candidate, members, pending.mode, operationId, abortSignal, pending.expiresAt);
    } finally {
      await this.correctness.discardCandidate(pending.candidateId).catch(() => {});
    }
  }

  async #stageCandidate(
    candidate: SkillCatalogAdmissionCandidate,
    members: readonly { readonly path: string; readonly content: string }[],
    mode: SkillMode,
    operationId: string | undefined,
    abortSignal?: AbortSignal,
    expiresAt = Infinity,
  ): Promise<Extract<SkillCatalogAdmissionOutcome, { kind: "admitted" | "confirmation-expired" }>> {
    const parsed = parseFrontmatter(candidate.document);
    const name = typeof parsed.data.name === "string" ? parsed.data.name.trim() : "";
    const description = typeof parsed.data.description === "string"
      ? parsed.data.description.trim()
      : "";
    const id = skillNameToId(name);
    if (!id || !description) {
      throw new Error("Skill frontmatter requires name and description");
    }
    if (!operationId) throw new Error("Skill mutation requires a durable tool operation id");
    abortSignal?.throwIfAborted();
    const content = await this.correctness.putContent(candidate.document);
    abortSignal?.throwIfAborted();

    const visibility = parseSkillVisibilityFromFrontmatter(
      parsed.data,
      DEFAULT_SKILL_VISIBILITY,
    );
    const hasSubMembers = members.some((m) => m.path !== SKILL_PACKAGE_ROOT_PATH);

    if (
      this.correctness.stageV2 &&
      (hasSubMembers || !visibility.modelAutoIndex || !visibility.userSlashCommand)
    ) {
      let packageRef: ArtifactRef | undefined;
      if (hasSubMembers) {
        if (!this.correctness.putBytes) {
          throw new Error("Multi-member skill admission requires binary artifact storage");
        }
        const encoded = encodeSkillPackageArchive(
          members.map((m) => ({
            path: m.path,
            content: m.content,
            kind: m.path === SKILL_PACKAGE_ROOT_PATH ? ("root" as const) : ("resource" as const),
          })),
        );
        packageRef = await this.correctness.putBytes(encoded.bytes);
        abortSignal?.throwIfAborted();
      }
      if (this.correctness.now() >= expiresAt) return { kind: "confirmation-expired" };
      await this.correctness.stageV2(`${operationId}:admit`, {
        kind: "skill-admit-v2",
        record: {
          name,
          description,
          content,
          visibility,
          ...(packageRef ? { packageRef } : {}),
        },
        mode,
      });
    } else {
      if (hasSubMembers) {
        throw new Error("Multi-member skill admission requires v2 staging support");
      }
      if (this.correctness.now() >= expiresAt) return { kind: "confirmation-expired" };
      await this.correctness.stage(`${operationId}:admit`, {
        kind: "skill-admit",
        record: { name, description, content },
        mode,
      });
    }

    return { kind: "admitted", id, name };
  }

  async #dropPending(token: string): Promise<void> {
    const pending = this.#pending.get(token);
    this.#pending.delete(token);
    if (pending) {
      await this.correctness.discardCandidate(pending.candidateId).catch(() => {});
    }
  }
}

export function resolveAndValidateCandidateMembers(
  candidate: SkillCatalogAdmissionCandidate,
): Array<{ readonly path: string; readonly content: string }> {
  const rawMembers =
    candidate.members && candidate.members.length > 0
      ? candidate.members
      : [{ path: SKILL_PACKAGE_ROOT_PATH, content: candidate.document }];
  if (rawMembers.length > SKILL_PACKAGE_MAX_MEMBERS) throw new Error(`技能包最多允许 ${SKILL_PACKAGE_MAX_MEMBERS} 个成员`);
  let totalBytes = 0;
  const validated: Array<{ readonly path: string; readonly content: string }> = [];
  for (const m of rawMembers) {
    const normalizedPath = normalizeSkillPackagePath(m.path);
    const bytes = Buffer.from(m.content, "utf8");
    if (bytes.byteLength > ADMISSION_MAX_MEMBER_BYTES) {
      throw new Error(
        `成员 ${normalizedPath} (${bytes.byteLength} B) 超过单文件准入上限 ${ADMISSION_MAX_MEMBER_BYTES} B`,
      );
    }
    totalBytes += bytes.byteLength;
    if (totalBytes > ADMISSION_MAX_TOTAL_BYTES) {
      throw new Error(
        `外部技能包可读文本总量 (${totalBytes} B) 超过准入上限 ${ADMISSION_MAX_TOTAL_BYTES} B`,
      );
    }
    assertValidSkillPackageText(bytes, normalizedPath);
    validated.push({ path: normalizedPath, content: m.content });
  }
  return validated;
}
