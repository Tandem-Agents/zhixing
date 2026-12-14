import { protocolDigest } from "@zhixing-ai/core/protocol";
import { ADVANCEMENT_PROPOSAL_TOOL, advancementProposalDispositionMessage, type AdvancementSubmissionIdentity } from "@zhixing-ai/core/advancement";
import type { SessionInputReceipt } from "@zhixing-ai/rpc/session-wire";
/**
 * session.* RPC 方法
 *
 * - session.send：发送用户消息，立即返回 conversationId，后台异步推送 delta/complete
 * - session.list：列出所有活跃运行时元信息
 * - session.history：返回指定运行时的消息历史
 * - session.abort：中止指定运行时当前执行
 * - session.list：盘上全量对话清单叠加活跃态(/resume 候选源)
 * - session.history：倒读落盘事实流(分页,不要求会话活跃)
 * - session.rename：对话改名(组播 changed)
 * - session.delete：活跃运行时释放 + 落盘数据删除
 * - session.subscribe / unsubscribe：observer 登记(订阅即进组播名册)
 *
 * 推送事件(经 observer 名册组播,见 session-broadcast)：
 * - session.delta { conversationId, turnId, delta: AgentYield } —— 主通道(turn 产出流)
 * - session.complete { conversationId, turnId, result: AgentResult }
 * - session.event { ...SessionEventEnvelope } —— 带外通道(见 session-events)
 * - session.changed { conversationId, change } —— 会话级变更(run 外发生)
 *
 * 定向推送(仅发起连接,不组播)：
 * - session.postTurnControlIntent { conversationId, turnId, intent } —— 可执行 turn 边界控制意图,
 *   跟随权归发起接入面由结构保证(旁观端物理不可达)
 */

import { CONVERSATION_COMMUNICATION_QUERY } from "@zhixing-ai/core/conversation/application";
import {
  abortWithReason,
} from "@zhixing-ai/core/interrupt";
import {
  assistantMessage,
  emptyUsage,
  isNonEmptyUserTurnInput,
  type AgentEventMap,
  type TurnContext,
  type TurnOrigin,
  type UserTurnInput,
  userTurnInputFromText,
} from "@zhixing-ai/core/types";
import type {
  AgentYield,
} from "@zhixing-ai/core/types";
import type {
  RubricContractDraftSnapshot,
} from "@zhixing-ai/core/advancement";
import type { ExplicitEnvironmentSelection } from "@zhixing-ai/core/contracts";
import {
  CONVERSATION_CREATE_COMMAND,
  CONVERSATION_ADMIT_AGENT_TURN_COMMAND,
  CONVERSATION_ADMIT_PERSPECTIVE_TURN_COMMAND,
  CONVERSATION_PREPARE_AGENT_TURN_IDENTITY_COMMAND,
  CONVERSATION_ABORT_COMMAND,
  CONVERSATION_CLEAR_COMMAND,
  CONVERSATION_COMPACT_COMMAND,
  CONVERSATION_CONTEXT_BUDGET_QUERY,
  CONVERSATION_DELETE_COMMAND,
  CONVERSATION_HISTORY_QUERY,
  CONVERSATION_IDENTITY_EXISTS_QUERY,
  CONVERSATION_LIST_QUERY,
  CONVERSATION_PREPARE_AFTER_USABLE_COMMAND,
  CONVERSATION_RENAME_COMMAND,
  CONVERSATION_RESUME_COMMAND,
  CONVERSATION_RESOLVE_UNCERTAIN_COMMAND,
  CONVERSATION_SECURITY_QUERY,
  CONVERSATION_TASK_LIST_QUERY,
  CONVERSATION_UPDATE_TASK_LIST_COMMAND,
  CONVERSATION_USAGE_QUERY,
  CONVERSATION_INPUT_RECEIPT_QUERY,
  ConversationApplicationError,
  ConversationCommittedLifecyclePendingError,
  type ConversationDirectoryEntry,
  type ConversationPreparedAgentTurnIdentity,
  type PerspectivesTurnResult,
} from "@zhixing-ai/core/conversation/application";
import { failureDiagnostic } from "@zhixing-ai/core/logging";
import { createConversationResolutionFence } from "@zhixing-ai/owner-kernel/conversation-control";
import {
  ADVANCEMENT_ACTIVE_STATE_QUERY,
  ADVANCEMENT_CANCEL_RUBRIC_COMMAND,
  ADVANCEMENT_CONFIRM_RUBRIC_COMMAND,
  ADVANCEMENT_CONTROL_AWAITING_RUBRIC_COMMAND,
  ADVANCEMENT_DETAIL_QUERY,
  ADVANCEMENT_SUBMISSION_QUERY,
  ADVANCEMENT_PREPARE_ACTIVE_USER_TURN_COMMAND,
  ADVANCEMENT_PREPARE_NEW_TASK_COMMAND,
  ADVANCEMENT_REDRAFT_PROPOSAL_COMMAND,
  ADVANCEMENT_REVISE_RUBRIC_COMMAND,
  AdvancementApplicationError,
  type AdvancementContractConfirmedFact,
  type AdvancementContractCancelledFact,
  type AdvancementContractDraftCreatedFact,
  type AdvancementDetailProjection,
  type AdvancementSessionExitedFact,
  type AdvancementOriginalTaskSurfacePort,
  type AdvancementRubricCancellationResult,
  type AdvancementActiveStateProjection,
} from "@zhixing-ai/core/advancement/application";
import type { ProductApiOperationDescriptor } from "@zhixing-ai/core/product-api";
import { validateExplicitEnvironmentSelection } from "@zhixing-ai/core/protocol";
import type { MethodEntry } from "../handlers.js";
import { RpcAppError, RpcErrors } from "../handlers.js";
import { RPC_ERROR_CODES } from "../protocol.js";
import type { RpcConnection } from "../connection.js";
import { requireRpcSurfacePrincipal } from "../surface-identity.js";
import type {
  ServerContext,
  ServerConversationBinding,
} from "../../context.js";
import type { SessionBroadcast } from "@zhixing-ai/rpc/session-broadcast";
import { notifySessionObserver } from '@zhixing-ai/rpc/session-broadcast';
import {
  SESSION_NOTIFICATIONS,
  type SessionChangedPayload,
  type SessionClearResult,
  type SessionCompactResult,
  type SessionContextBudgetResult,
  type SessionCompletePayload,
  type SessionDeltaPayload,
  type SessionAdvancementCancelResult,
  type SessionAdvancementConfirmResult,
  type SessionAdvancementDetailResult,
  type SessionAdvancementRedraftResult,
  type SessionAdvancementReviseResult,
  type SessionRubricPersistenceChoice,
  type SessionAdvancementStateSnapshot,
  type SessionConversationEntry,
  type SessionAwaitingRubricResult,
  type SessionContractFailedResult,
  type SessionAdvancementProposalResult,
  type SessionListResult,
  type SessionPostTurnControlIntentPayload,
  type SessionNewResult,
  type SessionRenameResult,
  type SessionResumeResult,
  type SessionSendEngage,
  type SessionSendResult,
  type SessionSecurityResult,
  type SessionUsageResult,
  type SessionSubscribeResult,
  type SessionTaskListAction,
  type SessionTaskListResult,
  type SessionTaskListUpdateResult,
  type SessionUnsubscribeResult,
} from "@zhixing-ai/rpc/session-wire";
import { createControlSessionEventEnvelope } from "@zhixing-ai/rpc/session-events";
import { generateConversationId } from "@zhixing-ai/owner-kernel/conversation-manager";
import { isProtocolIdentifier } from "@zhixing-ai/core/protocol";
// ─── session.send ───

interface SessionSendParams extends ConversationIdParams {
  text?: unknown;
  input?: unknown;
  engage?: unknown;
  surfaceCapabilities?: unknown;
  environment?: unknown;
  /** 发起端可预分配 turnId,用于避免 loopback 下 complete 先于 send 响应的竞态 */
  turnId?: unknown;
}

interface SessionSurfaceCapabilities {
  readonly postTurnControl: boolean;
}


async function querySessionInputReceipt(ctx: Parameters<MethodEntry["handler"]>[1], conversationId: string, submissionId: string): Promise<SessionInputReceipt> {
  const surfacePrincipal = requireRpcSurfacePrincipal(ctx.connection);
  const api = requireConversationProductApi(ctx.server, CONVERSATION_INPUT_RECEIPT_QUERY);
  const caller = { kind: "surface" as const, surfacePrincipal, connectionId: String(ctx.connection.id) };
  const ordinary = await api.query(CONVERSATION_INPUT_RECEIPT_QUERY, { kind: "input-receipt", conversationId, turnId: submissionId, caller });
  if (ordinary.status !== "unknown" || !api.supports(ADVANCEMENT_SUBMISSION_QUERY)) return ordinary;
  const resolution = await api.query(ADVANCEMENT_SUBMISSION_QUERY, { conversationId, submissionId, surfacePrincipal });
  if (!resolution) return ordinary;
  const out = resolution.receipt.outcome;
  const base = { conversationId, sessionId: conversationId, turnId: submissionId };
  let result: SessionSendResult;
  if (out.kind === "rejected") return { status: "rejected" };
  if (out.kind === "original-task-intent") {
    const admission = resolution.originalTaskAdmission;
    if (admission?.status === "rejected") return { status: "rejected" };
    const admitted = admission?.status === "admitted"
      ? { status: "accepted" as const, conversationId, turnId: admission.intent.turnId, runId: admission.runId }
      : { status: "unknown" as const };
    if (admitted.status !== "accepted") return ordinary;
    result = { ...base, turnId: admitted.turnId, runId: admitted.runId };
  } else if (out.kind === "draft-saved" || out.kind === "not-saved") {
    const disposition = out.kind === "not-saved" ? "not-saved" : out.disposition;
    result = resolution.draft
      ? awaitingRubricResult(conversationId, out.sessionId, resolution.draft, { turnId: submissionId, disposition })
      : { ...base, status: "submission-settled", submission: { turnId: submissionId, disposition },
          message: out.kind === "not-saved" ? "本次输入未保存；待确认任务已经变化，请查看当前任务。" : "本次输入已保存；任务状态已经变化，请查看当前任务。" };
  } else if (out.kind === "cancelled") result = { ...base, status: "cancelled", advancementSessionId: out.sessionId };
  else if (out.kind === "proposal-kept" || out.kind === "proposal-supplemented") {
    result = advancementProposalResult(conversationId, submissionId, out.sessionId, out.kind === "proposal-kept" ? "kept" : "supplemented");
  } else result = contractFailedResult(conversationId, submissionId, { message: "准则未能生成，原输入已保留。" });
  return { status: "settled", conversationId, turnId: submissionId, result };
}


async function recoverSubmission(ctx: Parameters<MethodEntry["handler"]>[1], conversationId: string, identity: AdvancementSubmissionIdentity | undefined): Promise<SessionSendResult | undefined> {
  const api = ctx.server.productApi;
  if (!identity || !api?.supports(ADVANCEMENT_SUBMISSION_QUERY)) return undefined;
  const existing = await api.query(ADVANCEMENT_SUBMISSION_QUERY, { conversationId, submissionId: identity.submissionId, surfacePrincipal: identity.surfacePrincipal });
  if (!existing) return undefined;
  if (existing.receipt.identity.requestDigest !== identity.requestDigest) throw RpcErrors.invalidParams("Submission identity is already bound to different input");
  const receipt = await querySessionInputReceipt(ctx, conversationId, identity.submissionId);
  if (receipt.status === "rejected") throw RpcErrors.invalidParams("原操作未被接纳，请查看当前任务后重新操作。");
  if (receipt.status === "settled") return receipt.result;
  if (receipt.status === "accepted") return { conversationId, sessionId: conversationId, turnId: receipt.turnId, runId: receipt.runId };
  throw new RpcAppError(RPC_ERROR_CODES.INTERNAL_ERROR, "原操作已保存，执行接纳结果尚待核对。");
}

function submissionIdentity(ctx: Parameters<MethodEntry["handler"]>[1], submissionId: unknown, operation: string, request: unknown): AdvancementSubmissionIdentity | undefined {
  if (submissionId === undefined) return undefined;
  if (!isProtocolIdentifier(submissionId)) throw RpcErrors.invalidParams("Invalid submission identity");
  return { surfacePrincipal: requireRpcSurfacePrincipal(ctx.connection), submissionId,
    requestDigest: protocolDigest("AdvancementSubmissionRequest", 1, { operation, request }) };
}

export function buildSessionInputReceiptMethod(): MethodEntry {
  return { name: "session.inputReceipt", requiresAuth: true,
    async handler(rawParams, ctx) {
      const params = (rawParams ?? {}) as { conversationId?: unknown; turnId?: unknown };
      const conversationId = requireConversationId(params, "session.inputReceipt");
      if (!isProtocolIdentifier(params.turnId)) throw RpcErrors.invalidParams("Invalid input receipt identity");
      return querySessionInputReceipt(ctx, conversationId, params.turnId);
    },
  };
}

export function buildSessionSendMethod(): MethodEntry {
  return {
    name: "session.send",
    requiresAuth: true,
    async handler(rawParams, ctx): Promise<SessionSendResult> {
      const params = (rawParams ?? {}) as SessionSendParams;
      const input = normalizeSessionInput(params);
      if (!input) {
        throw RpcErrors.invalidParams(
          "session.send requires non-empty 'text' or 'input'",
        );
      }
      const engage = normalizeSessionEngage(params.engage);
      const environment = normalizeSessionEnvironment(params.environment);
      if (engage && environment) {
        throw RpcErrors.invalidParams(
          "session.send environment selection is only supported for agent turns",
        );
      }
      const surfaceCapabilities = normalizeSurfaceCapabilities(
        params.surfaceCapabilities,
      );

      const id = optionalConversationId(params, "session.send");
      const turnIdentity = await prepareSessionSendTurnIdentity(
        ctx.server,
        ctx.connection,
        params.turnId,
      );
      const { turnId } = turnIdentity;
      const submission = submissionIdentity(ctx, turnId, "session.send", { conversationId: id ?? null, input, engage: engage ?? null, environment: environment ?? null });
      const manager = requireConversations(ctx.server);
      const connectionId = String(ctx.connection.id);
      const broadcast = ctx.server.sessionBroadcast;
      const advancementEnabled = ctx.server.productApi?.supports(
        ADVANCEMENT_PREPARE_ACTIVE_USER_TURN_COMMAND,
      );

      if (advancementEnabled && id) {
        const recovered = await recoverSubmission(ctx, id, submission);
        if (recovered) return recovered;
      }
      if (advancementEnabled) {
        const broadcast = requireSessionBroadcast(ctx.server);
        const dispatchActiveAdvancementUserTurn = async () => {
          if (!id) return null;
          const productApi = requireAdvancementProductApi(
            ctx.server,
            ADVANCEMENT_PREPARE_ACTIVE_USER_TURN_COMMAND,
          );
          return await productApi.command(
            ADVANCEMENT_PREPARE_ACTIVE_USER_TURN_COMMAND,
            {
              conversationId: id,
              turnId,
              userInput: input, submission,
              surface: {
                publishExit: (fact: AdvancementSessionExitedFact) => {
                  manager.addObserver(fact.conversationId, connectionId, {
                    allowInactive: true,
                  });
                  publishActiveAdvancementExit(
                    fact,
                    ctx.connection,
                    broadcast,
                  );
                },
                publishDraft: (fact: AdvancementContractDraftCreatedFact) => {
                  manager.addObserver(fact.conversationId, connectionId, {
                    allowInactive: true,
                  });
                  publishActiveAdvancementDraft(
                    fact,
                    ctx.connection,
                    broadcast,
                  );
                },
                publishContractFailure: (failure) => {
                  manager.addObserver(failure.conversationId, connectionId, {
                    allowInactive: true,
                  });
                  notifyAdvancementEvent({
                    conversationId: failure.conversationId,
                    turnId: failure.originalTurnId,
                    seq: 0,
                    event: "advancement:contract_failed",
                    payload: {
                      originalTurnId: failure.originalTurnId,
                      error: failure.error,
                    },
                    connection: ctx.connection,
                    broadcast,
                  });
                },
                handoff: async (handoff) => {
                  const accepted = await sendUserTurn({
                    manager,
                    conversationId: handoff.conversationId,
                    input: handoff.userInput,
                    engage,
                    turnId: handoff.turnId,
                    turnIdentity,
                    connectionId,
                    connection: ctx.connection,
                    broadcast,
                    server: ctx.server,
                    surfaceCapabilities,
                    ...(environment ? { environment } : {}),
                  });
                  return Object.freeze({
                    conversationId: accepted.conversationId,
                    turnId: accepted.turnId,
                    ...(accepted.runId ? { runId: accepted.runId } : {}),
                  });
                },
              },
            },
          );
        };

        const projectActiveAdvancementPreparation = (
          dispatched: Awaited<ReturnType<typeof dispatchActiveAdvancementUserTurn>>,
        ): SessionSendResult | null => {
          if (!dispatched) return null;
          const activePrepared = dispatched.result;
          if (
            activePrepared.kind === "not-applicable" ||
            activePrepared.kind === "owner-busy"
          ) {
            return null;
          }
          if (activePrepared.kind === "rubric-regenerated") {
            return awaitingRubricResult(
              activePrepared.conversationId,
              activePrepared.advancementSessionId,
              activePrepared.draft,
              { turnId, disposition: "revision-saved" },
            );
          }
          if (activePrepared.kind === "contract-failed") {
            return contractFailedResult(
              activePrepared.conversationId,
              turnId,
              activePrepared.error,
            );
          }
          const accepted: SessionSendResult = {
            conversationId: activePrepared.handoff.conversationId,
            sessionId: activePrepared.handoff.conversationId,
            turnId: activePrepared.handoff.turnId,
            ...(activePrepared.handoff.runId
              ? { runId: activePrepared.handoff.runId }
              : {}),
          };
          return activePrepared.kind === "active-user-turn"
            ? {
                ...accepted,
                advancementContinuation: {
                  interruptedProxy: activePrepared.interruptedProxy,
                },
              }
            : accepted;
        };

        const activeResponse = projectActiveAdvancementPreparation(
          await dispatchActiveAdvancementUserTurn(),
        );
        if (activeResponse) return activeResponse;

        let newTaskNotApplicable = false;
        if (!engage) {
          const preparedId = id ?? generateConversationId();
          const productApi = requireAdvancementProductApi(
            ctx.server,
            ADVANCEMENT_PREPARE_NEW_TASK_COMMAND,
          );
          const dispatched = await (async () => {
            try {
              return await productApi.command(
                ADVANCEMENT_PREPARE_NEW_TASK_COMMAND,
                {
                  conversationId: preparedId,
                  conversationScope: id ? "existing" : "new",
                  turnId,
                  userInput: input, submission,
                },
              );
            } catch (error) {
              if (
                error instanceof AdvancementApplicationError &&
                error.code === "conversation-not-found"
              ) {
                throw RpcErrors.notFound(`Session not found: ${preparedId}`);
              }
              throw error;
            }
          })();
          const prepared = dispatched.result;

          // 新任务照常运行：作用域已确认时为这次运行启用推进提议，由主 Agent 自己判断是否提出；
          // 维护忙时作用域未确认，按普通运行处理、不启用提议
          if (prepared.kind === "new-task" || prepared.kind === "owner-busy") {
            return await sendUserTurn({
              manager,
              conversationId: id,
              preallocatedConversationId: id ? undefined : preparedId,
              input,
              engage,
              turnId,
              turnIdentity,
              connectionId,
              connection: ctx.connection,
              broadcast,
              server: ctx.server,
              surfaceCapabilities,
              ...(environment ? { environment } : {}),
              ...(prepared.kind === "new-task" ? { enabledControls: [ADVANCEMENT_PROPOSAL_TOOL] } : {}),
            });
          }
          newTaskNotApplicable = true;
        }

        if (id) {
          const productApi = requireAdvancementProductApi(
            ctx.server,
            ADVANCEMENT_CONTROL_AWAITING_RUBRIC_COMMAND,
          );
          const controlled = await (async () => {
            try {
              return await productApi.command(
                ADVANCEMENT_CONTROL_AWAITING_RUBRIC_COMMAND,
                {
                  conversationId: id,
                  userInput: input, submission,
                  fact: {
                    publish: (fact) => {
                      if (!fact.executeOriginal) {
                        manager.addObserver(fact.conversationId, connectionId, {
                          allowInactive: true,
                        });
                      }
                      publishAdvancementCancellationFact(
                        fact,
                        ctx.connection,
                        broadcast,
                      );
                    },
                  },
                  surface: createAdvancementOriginalTaskSurface({
                    manager,
                    connection: ctx.connection,
                    broadcast,
                  }),
                },
              );
            } catch (error) {
              throw mapAdvancementRubricCancellationError(
                error,
                id,
                id,
              );
            }
          })();
          if (controlled.result.kind === "keep-awaiting") {
            manager.addObserver(controlled.result.conversationId, connectionId, {
              allowInactive: true,
            });
            return awaitingRubricResult(
              controlled.result.conversationId,
              controlled.result.advancementSessionId,
              controlled.result.rubricDraft,
              { turnId, disposition: "not-saved" },
            );
          }
          if (controlled.result.kind === "direct-original-task") {
            return {
              conversationId: controlled.result.conversationId,
              sessionId: controlled.result.conversationId,
              turnId: controlled.result.turnId,
              ...(controlled.result.runId ? { runId: controlled.result.runId } : {}),
            };
          }
          if (controlled.result.kind === "cancelled") {
            return {
              conversationId: controlled.result.conversationId,
              sessionId: controlled.result.conversationId,
              turnId,
              status: "cancelled",
              advancementSessionId:
                controlled.result.advancementSessionId,
            };
          }
          if (controlled.result.kind === "keep-proposal" || controlled.result.kind === "proposal-supplemented") {
            // 提议阶段的输入：目标不变或记为补充；推进进展随后经推进事件呈现
            manager.addObserver(controlled.result.conversationId, connectionId, { allowInactive: true });
            return advancementProposalResult(
              controlled.result.conversationId,
              turnId,
              controlled.result.advancementSessionId,
              controlled.result.kind === "keep-proposal" ? "kept" : "supplemented",
            );
          }
          if (controlled.result.kind === "replaced") {
            // 明确换目标：旧提议已取消，这条输入按新任务运行，同样可再提议
            return await sendUserTurn({
              manager,
              conversationId: id,
              input,
              engage,
              turnId,
              turnIdentity,
              connectionId,
              connection: ctx.connection,
              broadcast,
              server: ctx.server,
              surfaceCapabilities,
              ...(environment ? { environment } : {}),
              enabledControls: [ADVANCEMENT_PROPOSAL_TOOL],
            });
          }
          if (newTaskNotApplicable) {
            const racedActiveResponse = projectActiveAdvancementPreparation(
              await dispatchActiveAdvancementUserTurn(),
            );
            if (racedActiveResponse) return racedActiveResponse;
          }
        }

        if (engage) {
          return await sendUserTurn({
            manager,
            conversationId: id,
            input,
            engage,
            turnId,
            turnIdentity,
            connectionId,
            connection: ctx.connection,
            broadcast,
            server: ctx.server,
            surfaceCapabilities,
            ...(environment ? { environment } : {}),
          });
        }

        return await sendUserTurn({
          manager,
          conversationId: id,
          input,
          engage,
          turnId,
          turnIdentity,
          connectionId,
          connection: ctx.connection,
          broadcast,
          server: ctx.server,
          surfaceCapabilities,
          ...(environment ? { environment } : {}),
        });
      }

      return await sendUserTurn({
        manager,
        conversationId: id,
        input,
        engage,
        turnId,
        turnIdentity,
        connectionId,
        connection: ctx.connection,
        broadcast,
        server: ctx.server,
        surfaceCapabilities,
        ...(environment ? { environment } : {}),
      });
    },
  };
}

// ─── session.advancementConfirm / session.advancementCancel ───

interface SessionAdvancementActionParams extends ConversationIdParams {
  submissionId?: unknown;
  advancementSessionId?: unknown;
  /** 发起端所见草案版本——confirm 据此拒绝「确认到没看过的修订」。 */
  rubricDraftId?: unknown;
  /** generated 草案确认时的沉淀选择；缺省为另存新条。 */
  rubricPersistence?: unknown;
}

interface SessionAdvancementCancelParams
  extends SessionAdvancementActionParams {
  executeOriginal?: unknown;
  /** 起草失败页面所见的起草代次；代次已变时拒绝。 */
  draftGeneration?: unknown;
}

interface SessionAdvancementRedraftParams extends ConversationIdParams {
  advancementSessionId?: unknown;
  draftGeneration?: unknown;
}

interface SessionAdvancementReviseParams
  extends SessionAdvancementActionParams {
  userFeedback?: unknown;
}

export function buildSessionAdvancementConfirmMethod(): MethodEntry {
  return {
    name: "session.advancementConfirm",
    requiresAuth: true,
    async handler(rawParams, ctx): Promise<SessionAdvancementConfirmResult> {
      const params = (rawParams ?? {}) as SessionAdvancementActionParams;
      const conversationId = requireConversationId(
        params,
        "session.advancementConfirm",
      );
      const advancementSessionId = requireAdvancementSessionId(
        params,
        "session.advancementConfirm",
      );
      const rubricDraftId = requireRubricDraftId(
        params,
        "session.advancementConfirm",
      );
      const persistence = parseRubricPersistence(
        params,
        "session.advancementConfirm",
      );
      const submission = submissionIdentity(ctx, params.submissionId, "session.advancementConfirm", { conversationId, advancementSessionId, rubricDraftId, persistence: persistence ?? null });
      const recovered = await recoverSubmission(ctx, conversationId, submission);
      if (recovered) { if ("status" in recovered || !recovered.runId) throw RpcErrors.invalidParams("确认状态已变化，请查看当前任务。"); return { ...recovered, status: "confirmed", advancementSessionId, runStatus: "queued" }; }
      const manager = requireConversations(ctx.server);
      const broadcast = requireSessionBroadcast(ctx.server);
      const productApi = requireAdvancementProductApi(
        ctx.server,
        ADVANCEMENT_CONFIRM_RUBRIC_COMMAND,
      );
      try {
        const confirmed = await productApi.command(
          ADVANCEMENT_CONFIRM_RUBRIC_COMMAND,
          {
            conversationId,
            advancementSessionId,
            expectedRubricDraftId: rubricDraftId,
            submission,
            ...(persistence ? { persistence } : {}),
            originalTaskTurnOrigin: {
              channel: "rpc",
              triggeredBy: rpcSurfacePrincipal(ctx.connection),
            },
            fact: {
              publish: (fact) =>
                publishAdvancementRubricConfirmationFact(
                  fact,
                  ctx.connection,
                  broadcast,
                ),
            },
            surface: createAdvancementOriginalTaskSurface({
              manager,
              connection: ctx.connection,
              broadcast,
            }),
          },
        );
        return {
          conversationId: confirmed.result.conversationId,
          sessionId: confirmed.result.conversationId,
          turnId: confirmed.result.turnId,
          ...(confirmed.result.runId
            ? { runId: confirmed.result.runId }
            : {}),
          status: "confirmed",
          advancementSessionId: confirmed.result.advancementSessionId,
          runStatus: confirmed.result.runStatus,
          ...(confirmed.result.rubricPublicationMessage
            ? {
                rubricPublicationMessage:
                  confirmed.result.rubricPublicationMessage,
              }
            : {}),
        };
      } catch (error) {
        throw mapAdvancementRubricConfirmationError(
          error,
          conversationId,
          advancementSessionId,
        );
      }
    },
  };
}

export function buildSessionAdvancementReviseMethod(): MethodEntry {
  return {
    name: "session.advancementRevise",
    requiresAuth: true,
    async handler(rawParams, ctx): Promise<SessionAdvancementReviseResult> {
      const params = (rawParams ?? {}) as SessionAdvancementReviseParams;
      const conversationId = requireConversationId(
        params,
        "session.advancementRevise",
      );
      const advancementSessionId = requireAdvancementSessionId(
        params,
        "session.advancementRevise",
      );
      const userFeedback = requireUserFeedback(
        params,
        "session.advancementRevise",
      );
      const submission = submissionIdentity(ctx, params.submissionId, "session.advancementRevise", { conversationId, advancementSessionId, userFeedback, rubricDraftId: params.rubricDraftId ?? null });
      const recovered = await recoverSubmission(ctx, conversationId, submission);
      if (recovered) { if (!("status" in recovered) || recovered.status !== "awaiting-rubric-confirmation") throw RpcErrors.invalidParams("修订状态已变化，请查看当前任务。"); return { conversationId, sessionId: conversationId, status: "revised", advancementSessionId, rubricDraftId: recovered.rubricDraftId, rubricDraft: recovered.rubricDraft }; }
      const productApi = requireAdvancementProductApi(
        ctx.server,
        ADVANCEMENT_REVISE_RUBRIC_COMMAND,
      );
      const revised = await (async () => {
        try {
          return await productApi.command(
            ADVANCEMENT_REVISE_RUBRIC_COMMAND,
            { conversationId, advancementSessionId, userFeedback,
              submission,
              ...(typeof params.rubricDraftId === "string" ? { expectedRubricDraftId: params.rubricDraftId } : {}),
            },
          );
        } catch (error) {
          throw mapAdvancementRubricRevisionError(
            error,
            conversationId,
            advancementSessionId,
          );
        }
      })();
      const fact = revised.facts[0];
      if (!fact) {
        throw new RpcAppError(
          RPC_ERROR_CODES.INTERNAL_ERROR,
          "Advancement rubric revision emitted no contract-draft fact",
        );
      }

      notifyAdvancementEvent({
        conversationId,
        turnId: fact.originalTurnId,
        seq: fact.rubricDraftVersion,
        event: "advancement:contract_draft",
        payload: {
          advancementSessionId: fact.advancementSessionId,
          rubricDraftId: fact.rubricDraftId,
          rubricDraft: fact.rubricDraft,
          revised: fact.revised,
        },
        connection: ctx.connection,
        broadcast: ctx.server.sessionBroadcast,
      });

      return {
        conversationId,
        sessionId: conversationId,
        status: "revised",
        advancementSessionId: revised.result.advancementSessionId,
        rubricDraftId: revised.result.rubricDraftId,
        rubricDraft: revised.result.rubricDraft,
      };
    },
  };
}

export function buildSessionAdvancementCancelMethod(): MethodEntry {
  return {
    name: "session.advancementCancel",
    requiresAuth: true,
    async handler(rawParams, ctx): Promise<SessionAdvancementCancelResult> {
      const params = (rawParams ?? {}) as SessionAdvancementCancelParams;
      const conversationId = requireConversationId(
        params,
        "session.advancementCancel",
      );
      const advancementSessionId = requireAdvancementSessionId(
        params,
        "session.advancementCancel",
      );
      const executeOriginal = params.executeOriginal === true;
      const draftGeneration = params.draftGeneration === undefined ? undefined : requireDraftGeneration(params, "session.advancementCancel");
      const submission = submissionIdentity(ctx, params.submissionId, "session.advancementCancel", { conversationId, advancementSessionId, executeOriginal, rubricDraftId: params.rubricDraftId ?? null,
        ...(draftGeneration !== undefined ? { draftGeneration } : {}) });
      const recovered = await recoverSubmission(ctx, conversationId, submission);
      if (recovered) { if ("status" in recovered && recovered.status === "cancelled") return { conversationId, sessionId: conversationId, status: "cancelled", advancementSessionId }; if ("status" in recovered || !recovered.runId) throw RpcErrors.invalidParams("任务状态已变化，请查看当前任务。"); return { ...recovered, status: "direct-execution", advancementSessionId, runStatus: "queued" }; }
      const manager = requireConversations(ctx.server);
      const broadcast = requireSessionBroadcast(ctx.server);
      const productApi = requireAdvancementProductApi(
        ctx.server,
        ADVANCEMENT_CANCEL_RUBRIC_COMMAND,
      );
      try {
        const cancelled = await productApi.command(
          ADVANCEMENT_CANCEL_RUBRIC_COMMAND,
          {
            conversationId,
            advancementSessionId,
            executeOriginal,
            submission,
            ...(typeof params.rubricDraftId === "string" ? { expectedRubricDraftId: params.rubricDraftId } : {}),
            ...(draftGeneration !== undefined ? { expectedDraftGeneration: draftGeneration } : {}),
            fact: {
              publish: (fact) =>
                publishAdvancementCancellationFact(
                  fact,
                  ctx.connection,
                  broadcast,
                ),
            },
            surface: createAdvancementOriginalTaskSurface({
              manager,
              connection: ctx.connection,
              broadcast,
            }),
          },
        );
        return projectAdvancementRubricCancellationResult(cancelled.result);
      } catch (error) {
        throw mapAdvancementRubricCancellationError(
          error,
          conversationId,
          advancementSessionId,
        );
      }
    },
  };
}

/** 起草失败或结果不明后重试起草：按用户所见代次裁决，不等草案结果（就绪或失败沿推进事件送达）。 */
export function buildSessionAdvancementRedraftMethod(): MethodEntry {
  return {
    name: "session.advancementRedraft",
    requiresAuth: true,
    async handler(rawParams, ctx): Promise<SessionAdvancementRedraftResult> {
      const params = (rawParams ?? {}) as SessionAdvancementRedraftParams;
      const conversationId = requireConversationId(params, "session.advancementRedraft");
      const advancementSessionId = requireAdvancementSessionId(params, "session.advancementRedraft");
      const draftGeneration = requireDraftGeneration(params, "session.advancementRedraft");
      const productApi = requireAdvancementProductApi(ctx.server, ADVANCEMENT_REDRAFT_PROPOSAL_COMMAND);
      try {
        const redrafted = await productApi.command(ADVANCEMENT_REDRAFT_PROPOSAL_COMMAND, { conversationId, advancementSessionId, draftGeneration });
        return {
          conversationId,
          advancementSessionId,
          status: redrafted.result.kind,
          ...(redrafted.result.status ? { advancementStatus: redrafted.result.status } : {}),
        };
      } catch (error) {
        throw mapAdvancementRubricCancellationError(error, conversationId, advancementSessionId);
      }
    },
  };
}

function requireDraftGeneration(params: { draftGeneration?: unknown }, method: string): number {
  const value = params.draftGeneration;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw RpcErrors.invalidParams(`${method} requires a positive integer draftGeneration`);
  }
  return value;
}

function createAdvancementOriginalTaskSurface(input: Readonly<{
  manager: ServerConversationBinding;
  connection: RpcConnection;
  broadcast: SessionBroadcast;
}>): AdvancementOriginalTaskSurfacePort {
  return Object.freeze({
    caller: Object.freeze({
      surfacePrincipal: rpcSurfacePrincipal(input.connection),
      connectionId: String(input.connection.id),
    }),
    turnOrigin: Object.freeze({
      channel: "rpc" as const,
      triggeredBy: String(input.connection.id),
    }),
    execute: async (turn) => {
      await runManagedTurn(
        turn.conversationId,
        turn.originalUserTask,
        turn.turnId,
        input.connection,
        input.manager,
        input.broadcast,
        { postTurnControl: false },
        undefined,
        undefined,
        turn.turnOrigin,
      );
    },
    cancelPending: ({ conversationId, turnId }) => {
      input.connection.notify(SESSION_NOTIFICATIONS.complete, {
        conversationId,
        sessionId: conversationId,
        turnId,
        result: {
          reason: "error",
          error: { name: "Cancelled", message: "Pending turn cancelled" },
          usage: { inputTokens: 0, outputTokens: 0 },
        },
      } satisfies SessionCompletePayload);
    },
    onAdmitted: ({ conversationId, runId, turnId }) => {
      notifyLifecycleDiagnostics({
        manager: input.manager,
        conversationId,
        runId: runId ?? turnId,
        connection: input.connection,
        broadcast: input.broadcast,
      });
    },
  } satisfies AdvancementOriginalTaskSurfacePort);
}

function publishAdvancementCancellationFact(
  fact: AdvancementContractCancelledFact,
  connection: RpcConnection,
  broadcast: SessionBroadcast,
): void {
  notifyAdvancementEvent({
    conversationId: fact.conversationId,
    turnId: fact.originalTurnId,
    seq: fact.controlSeq,
    event: "advancement:contract_cancelled",
    payload: {
      advancementSessionId: fact.advancementSessionId,
      executeOriginal: fact.executeOriginal,
      ...(fact.reason ? { reason: fact.reason } : {}),
    },
    connection,
    broadcast,
  });
}

function publishAdvancementRubricConfirmationFact(
  fact: AdvancementContractConfirmedFact | AdvancementContractCancelledFact,
  connection: RpcConnection,
  broadcast: SessionBroadcast,
): void {
  if (fact.kind === "advancement-contract-cancelled") {
    publishAdvancementCancellationFact(fact, connection, broadcast);
    return;
  }
  notifyAdvancementEvent({
    conversationId: fact.conversationId,
    turnId: fact.originalTurnId,
    seq: fact.controlSeq,
    event: "advancement:contract_confirmed",
    payload: {
      advancementSessionId: fact.advancementSessionId,
      ...(fact.rubricId ? { rubricId: fact.rubricId } : {}),
    },
    connection,
    broadcast,
  });
}

function projectAdvancementRubricCancellationResult(
  result: AdvancementRubricCancellationResult,
): SessionAdvancementCancelResult {
  if (result.kind === "cancelled") {
    return {
      conversationId: result.conversationId,
      sessionId: result.conversationId,
      status: "cancelled",
      advancementSessionId: result.advancementSessionId,
    };
  }
  return {
    conversationId: result.conversationId,
    sessionId: result.conversationId,
    turnId: result.turnId,
    ...(result.runId ? { runId: result.runId } : {}),
    status: "direct-execution",
    advancementSessionId: result.advancementSessionId,
    runStatus: result.runStatus,
  };
}

interface SendDirectTurnInput {
  readonly manager: ServerConversationBinding;
  readonly conversationId?: string;
  readonly preallocatedConversationId?: string;
  readonly input: UserTurnInput;
  readonly turnId: string;
  readonly turnIdentity: ConversationPreparedAgentTurnIdentity;
  readonly connectionId: string;
  readonly connection: RpcConnection;
  readonly broadcast?: SessionBroadcast;
  readonly server: ServerContext;
  readonly surfaceCapabilities: SessionSurfaceCapabilities;
  readonly environment?: ExplicitEnvironmentSelection;
  /** 产品为这次运行启用的排他控制工具（新任务作用域时为推进提议）。 */
  readonly enabledControls?: readonly string[];
}

async function prepareSessionSendTurnIdentity(
  server: ServerContext,
  connection: RpcConnection,
  rawTurnId: unknown,
): Promise<ConversationPreparedAgentTurnIdentity> {
  try {
    return await prepareConversationAgentTurnIdentity(
      server,
      connection,
      rawTurnId,
      rawTurnId === undefined ? "legacy-generated" : "provided",
    );
  } catch (error) {
    const mapped = sessionTurnIdentityRpcError(error);
    if (mapped) throw mapped;
    throw error;
  }
}

async function prepareConversationAgentTurnIdentity(
  server: ServerContext,
  connection: RpcConnection,
  turnId: unknown,
  identitySource: "provided" | "legacy-generated",
): Promise<ConversationPreparedAgentTurnIdentity> {
  const productApi = requireConversationProductApi(
    server,
    CONVERSATION_PREPARE_AGENT_TURN_IDENTITY_COMMAND,
  );
  const dispatch = await productApi.command(
    CONVERSATION_PREPARE_AGENT_TURN_IDENTITY_COMMAND,
    {
      kind: "prepare-agent-turn-identity",
      ...(turnId !== undefined ? { turnId } : {}),
      identitySource,
      caller: {
        kind: "surface",
        surfacePrincipal: rpcSurfacePrincipal(connection),
        connectionId: String(connection.id),
      },
    },
  );
  return dispatch.result;
}

function sessionTurnIdentityRpcError(error: unknown): RpcAppError | undefined {
  if (!(error instanceof ConversationApplicationError)) return undefined;
  if (error.reason === "turn-identity-required") {
    return RpcErrors.invalidParams(
      "session.send requires a stable 'turnId' while durable execution is enabled",
    );
  }
  if (error.reason === "turn-identity-invalid") {
    return RpcErrors.invalidParams(
      "session.send 'turnId' must be a non-empty bounded identifier",
    );
  }
  return undefined;
}

function sessionAgentTurnAdmissionRpcError(
  error: unknown,
  conversationId: string,
): RpcAppError | undefined {
  const identityError = sessionTurnIdentityRpcError(error);
  if (identityError) return identityError;
  if (!(error instanceof ConversationApplicationError)) return undefined;
  if (error.reason === "turn-conversation-not-found") {
    return RpcErrors.notFound(`Session not found: ${conversationId}`);
  }
  if (error.reason === "turn-queue-full") {
    return new RpcAppError(
      RPC_ERROR_CODES.BUSY,
      "Too many pending messages for this conversation",
    );
  }
  if (error.reason === "turn-lifecycle-busy") {
    return RpcErrors.busy("场景正在切换或目录变更，请稍后重试。");
  }
  return undefined;
}

interface SendUserTurnInput extends SendDirectTurnInput {
  readonly engage?: SessionSendEngage;
}

async function sendUserTurn(
  input: SendUserTurnInput,
): Promise<SessionSendResult> {
  if (input.engage?.kind === "perspectives") {
    return sendPerspectiveTurn({ ...input, engage: input.engage });
  }
  return sendDirectTurn(input);
}

async function sendDirectTurn(
  input: SendDirectTurnInput,
): Promise<SessionSendResult> {
  const admitted = await admitAndMaybeStartTurn({
    server: input.server,
    manager: input.manager,
    conversationId: input.conversationId,
    preallocatedConversationId: input.preallocatedConversationId,
    connectionId: input.connectionId,
    input: input.input,
    turnIdentity: input.turnIdentity,
    connection: input.connection,
    broadcast: input.broadcast,
    surfaceCapabilities: input.surfaceCapabilities,
    ...(input.environment
      ? { environment: structuredClone(input.environment) }
      : {}),
    ...(input.enabledControls?.length ? { enabledControls: input.enabledControls } : {}),
  });
  return {
    conversationId: admitted.conversationId,
    sessionId: admitted.conversationId,
    turnId: admitted.turnId,
    ...(admitted.runId ? { runId: admitted.runId } : {}),
  };
}

async function sendPerspectiveTurn(
  input: SendDirectTurnInput & { readonly engage: SessionSendEngage },
): Promise<SessionSendResult> {
  try {
    const productApi = requireConversationProductApi(
      input.server,
      CONVERSATION_ADMIT_PERSPECTIVE_TURN_COMMAND,
    );
    const dispatch = await productApi.command(
      CONVERSATION_ADMIT_PERSPECTIVE_TURN_COMMAND,
      {
        kind: "admit-perspective-turn",
        conversationId: input.conversationId,
        ...(input.preallocatedConversationId
          ? { preallocatedConversationId: input.preallocatedConversationId }
          : {}),
        input: input.input,
        question: input.engage.question,
        turnIdentity: input.turnIdentity,
        source: "channel",
        caller: {
          kind: "surface",
          surfacePrincipal: rpcSurfacePrincipal(input.connection),
          connectionId: input.connectionId,
        },
        turnOrigin: perspectiveTurnContext(
          input.turnIdentity.turnId,
          input.connection,
        ).turnOrigin,
        ...(input.environment
          ? { environment: structuredClone(input.environment) }
          : {}),
        observer: {
          onAdmitted: ({ conversationId, runId, turnId }) => {
            notifyLifecycleDiagnostics({
              manager: input.manager,
              conversationId,
              runId: runId ?? turnId,
              connection: input.connection,
              broadcast: input.broadcast,
            });
          },
          onResult: (result) =>
            notifyPerspectiveTurnResult({
              ...result,
              connection: input.connection,
              broadcast: input.broadcast,
            }),
          onPendingCancelled: ({ conversationId, turnId }) =>
            notifyCancelledPerspectiveTurn({
              conversationId,
              turnId,
              connection: input.connection,
            }),
        },
      },
    );
    const admitted = dispatch.result;
    return {
      conversationId: admitted.conversationId,
      sessionId: admitted.conversationId,
      turnId: admitted.turnId,
      ...(admitted.runId ? { runId: admitted.runId } : {}),
    };
  } catch (error) {
    const mapped = sessionAgentTurnAdmissionRpcError(
      error,
      input.conversationId ?? input.preallocatedConversationId ?? "unknown",
    );
    if (mapped) throw mapped;
    if (
      error instanceof ConversationApplicationError &&
      error.reason === "perspectives-unavailable"
    ) {
      throw RpcErrors.internal("Perspective engagement is not available.");
    }
    throw error;
  }
}

interface AdmitAndMaybeStartTurnInput {
  readonly server: ServerContext;
  readonly manager: ServerConversationBinding;
  readonly conversationId?: string;
  readonly preallocatedConversationId?: string;
  readonly connectionId: string;
  readonly input: UserTurnInput;
  readonly turnIdentity: ConversationPreparedAgentTurnIdentity;
  readonly connection: RpcConnection;
  readonly broadcast?: SessionBroadcast;
  readonly surfaceCapabilities: SessionSurfaceCapabilities;
  readonly environment?: ExplicitEnvironmentSelection;
  readonly admissionIdentity?: {
    readonly surfacePrincipal: string;
    readonly turnOrigin: TurnContext["turnOrigin"];
  };
  /** 写入耐久 ingress 的 turnOrigin：执行信封与提交校验都从这里读启用。 */
  readonly enabledControls?: readonly string[];
}

async function admitAndMaybeStartTurn(
  input: AdmitAndMaybeStartTurnInput,
): Promise<{
  conversationId: string;
  turnId: string;
  runId?: string;
  runStatus: "immediate" | "queued";
}> {
  try {
    const productApi = requireConversationProductApi(
      input.server,
      CONVERSATION_ADMIT_AGENT_TURN_COMMAND,
    );
    const { turnId } = input.turnIdentity;
    const turnOrigin = input.admissionIdentity?.turnOrigin ??
      rpcTurnContext(
        turnId,
        input.connection,
        input.surfaceCapabilities,
        input.enabledControls,
      ).turnOrigin;
    const dispatch = await productApi.command(
      CONVERSATION_ADMIT_AGENT_TURN_COMMAND,
      {
        kind: "admit-agent-turn",
      conversationId: input.conversationId,
        ...(input.preallocatedConversationId
          ? { preallocatedConversationId: input.preallocatedConversationId }
          : {}),
        input: input.input,
        turnIdentity: input.turnIdentity,
        caller: {
          kind: "surface",
          surfacePrincipal:
            input.admissionIdentity?.surfacePrincipal ??
            rpcSurfacePrincipal(input.connection),
          connectionId: input.connectionId,
        },
        ...(turnOrigin ? { turnOrigin } : {}),
        ...(input.environment
          ? { environment: structuredClone(input.environment) }
          : {}),
        execution: {
          execute: async ({ conversationId, turnId }) => {
            await runManagedTurn(
              conversationId,
              input.input,
              turnId,
              input.connection,
              input.manager,
              input.broadcast,
              input.surfaceCapabilities,
              input.environment,
              input.enabledControls,
            );
          },
          // 取消通知是排队发起者的私人回执,不组播——其他端没见过这条排队项
          cancelPending: ({ conversationId, turnId }) => {
          input.connection.notify(SESSION_NOTIFICATIONS.complete, {
              conversationId,
              sessionId: conversationId,
              turnId,
            result: {
              reason: "error",
              error: { name: "Cancelled", message: "Pending turn cancelled" },
              usage: { inputTokens: 0, outputTokens: 0 },
            },
          } satisfies SessionCompletePayload);
          },
          onAdmitted: ({ conversationId, runId, turnId }) => {
            notifyLifecycleDiagnostics({
              manager: input.manager,
              conversationId,
              runId: runId ?? turnId,
              connection: input.connection,
              broadcast: input.broadcast,
            });
          },
        },
      },
    );
    const admission = dispatch.result;
    return {
      conversationId: admission.conversationId,
      turnId: admission.turnId,
      ...(admission.runId ? { runId: admission.runId } : {}),
      runStatus:
        admission.status === "replayed" ? "queued" : admission.status,
    };
  } catch (err) {
    const mapped = sessionAgentTurnAdmissionRpcError(
      err,
      input.conversationId ?? input.preallocatedConversationId ?? "unknown",
    );
    if (mapped) throw mapped;
    throw err;
  }
}

function publishActiveAdvancementExit(
  fact: AdvancementSessionExitedFact,
  connection: RpcConnection,
  broadcast?: SessionBroadcast,
): void {
  notifyAdvancementEvent({
    conversationId: fact.conversationId,
    turnId: fact.originalTurnId,
    seq: 0,
    event: "advancement:exited",
    payload: {
      advancementSessionId: fact.advancementSessionId,
      exit: fact.exit,
      admission: fact.admission,
      closure: fact.closure,
    },
    connection,
    broadcast,
  });
}

function publishActiveAdvancementDraft(
  fact: AdvancementContractDraftCreatedFact,
  connection: RpcConnection,
  broadcast?: SessionBroadcast,
): void {
  notifyAdvancementEvent({
    conversationId: fact.conversationId,
    turnId: fact.originalTurnId,
    seq: 1,
    event: "advancement:contract_draft",
    payload: {
      advancementSessionId: fact.advancementSessionId,
      rubricDraftId: fact.rubricDraftId,
      rubricDraft: fact.rubricDraft,
      admission: fact.admission,
    },
    connection,
    broadcast,
  });
}

/**
 * awaiting 结果的 turnId 单源：恒取草案的 originalTurnId——它是确认后
 * 真正执行的 turn 身份，confirm / direct / revise 的校验链都锚定它。
 * 确认身份不接受调用方覆盖；submission 仅关联当前输入。await-existing 场景下
 * 本次 send 的 turnId 与原始 turnId 不同，取错会让确认链在客户端断裂。
 */
function awaitingRubricResult(
  conversationId: string,
  advancementSessionId: string,
  rubricDraft: RubricContractDraftSnapshot,
  submission: NonNullable<SessionAwaitingRubricResult["submission"]>,
): SessionAwaitingRubricResult {
  return {
    conversationId,
    sessionId: conversationId,
    turnId: rubricDraft.originalTurnId,
    status: "awaiting-rubric-confirmation",
    submission,
    advancementSessionId,
    rubricDraftId: rubricDraft.draftId,
    rubricDraft,
  };
}

function contractFailedResult(
  conversationId: string,
  turnId: string,
  error: { readonly message: string },
): SessionContractFailedResult {
  return {
    conversationId,
    sessionId: conversationId,
    turnId,
    status: "contract-failed",
    error: { message: error.message },
  };
}

/** 提议阶段输入的结果：turnId 属于这次输入，文案由推进领域给出。发送与回执核对同源。 */
function advancementProposalResult(
  conversationId: string,
  turnId: string,
  advancementSessionId: string,
  disposition: SessionAdvancementProposalResult["disposition"],
): SessionAdvancementProposalResult {
  return {
    conversationId,
    sessionId: conversationId,
    turnId,
    status: "advancement-proposal",
    advancementSessionId,
    disposition,
    message: advancementProposalDispositionMessage(disposition),
  };
}

function notifyAdvancementEvent(input: {
  readonly conversationId: string;
  readonly turnId: string;
  readonly seq?: number;
  readonly event: string;
  readonly payload: unknown;
  readonly connection: RpcConnection;
  readonly broadcast?: SessionBroadcast;
}): void {
  const envelope = createControlSessionEventEnvelope({
    conversationId: input.conversationId,
    runId: input.turnId,
    seq: input.seq ?? 0,
    event: input.event,
    payload: input.payload,
  });
  if (input.broadcast) {
    input.broadcast(
      input.conversationId,
      SESSION_NOTIFICATIONS.event,
      envelope,
    );
  } else {
    input.connection.notify(SESSION_NOTIFICATIONS.event, envelope);
  }
}

function notifyLifecycleDiagnostics(input: {
  readonly manager: ServerConversationBinding;
  readonly conversationId: string;
  readonly runId?: string;
  readonly connection: RpcConnection;
  readonly broadcast?: SessionBroadcast;
}): void {
  const diagnostics = input.manager.drainLifecycleDiagnostics(
    input.conversationId,
  );
  diagnostics.forEach((payload, seq) => {
    notifyLifecycleWarningEvent({
      conversationId: input.conversationId,
      runId: input.runId ?? "",
      seq,
      payload,
      connection: input.connection,
      broadcast: input.broadcast,
    });
  });
}

function notifyLifecycleWarningEvent(input: {
  readonly conversationId: string;
  readonly runId: string;
  readonly seq: number;
  readonly payload: AgentEventMap["lifecycle:warning"];
  readonly connection: RpcConnection;
  readonly broadcast?: SessionBroadcast;
}): void {
  const envelope = createControlSessionEventEnvelope({
    conversationId: input.conversationId,
    runId: input.runId,
    seq: input.seq,
    event: "lifecycle:warning",
    payload: input.payload,
  });
  if (input.broadcast) {
    input.broadcast(
      input.conversationId,
      SESSION_NOTIFICATIONS.event,
      envelope,
    );
  } else {
    input.connection.notify(SESSION_NOTIFICATIONS.event, envelope);
  }
}

/**
 * 消费 runtime.run 的 AsyncGenerator，推送事件给会话的全部 observer。
 * 永不抛出（错误已包装为 complete 事件）。
 *
 * 推送形态:有组播(broadcast,startServer 回填)时 delta / complete 发给
 * observer 名册全员——多端同看一个流式 turn;未回填(最小测试 ctx)退化为
 * 发起连接单播。发起连接必在名册内(send 入口已 addObserver)。
 *
 * 连接只拥有在线观察能力。耐久运行不随连接断开而取消；非耐久兼容
 * 路径仍沿用连接生命周期，显式取消统一由 session.abort 提交。
 */
async function runManagedTurn(
  conversationId: string,
  input: UserTurnInput,
  turnId: string,
  connection: RpcConnection,
  manager: ServerConversationBinding,
  broadcast?: SessionBroadcast,
  surfaceCapabilities: SessionSurfaceCapabilities = {
    postTurnControl: false,
  },
  environment?: ExplicitEnvironmentSelection,
  enabledControls?: readonly string[],
  frozenTurnOrigin?: TurnOrigin,
): Promise<void> {
  const push = (method: string, params: unknown): void => {
    if (broadcast) broadcast(conversationId, method, params);
    else notifySessionObserver(connection, conversationId, method, params);
  };
  const abortController = new AbortController();
  const unsubClose = manager.usesDurableTurnProtocol()
    ? () => {}
    : connection.onClose(() =>
        abortWithReason(abortController, {
          kind: "external",
          origin: "rpc-connection-close",
        }),
      );
  const turnStartedAt = new Date().toISOString();

  try {
    // RPC 入口触发的 turn 无通道 target，确认请求按连接身份定向回发起端。
    // post-turn 控制能力必须由发起端声明；RPC 本身不代表有 consumer。
    // 已有冻结来源的运行（推进原任务执行）沿用它，与耐久 ingress 一致，不按本连接另拼
    const turnContext: TurnContext = frozenTurnOrigin
      ? { turnId, turnOrigin: frozenTurnOrigin }
      : rpcTurnContext(
          turnId,
          connection,
          connection.closed ? { postTurnControl: false } : surfaceCapabilities,
          enabledControls,
        );
    await manager.executeTurn({
      conversationId,
      userInput: input,
      turnId,
      abortSignal: abortController.signal,
      turnContext,
      surfacePrincipal: rpcSurfacePrincipal(connection),
      notify: push,
      ...(environment ? { environment } : {}),
      onPostTurnControlIntent: (control) => {
        // turn 边界控制意图是可执行的控制字段,只定向发起连接——跟随权归发起
        // 接入面由结构保证(旁观端物理收不到),不靠客户端自律。先于 complete
        // 发送(同连接有序):客户端收意图暂存,收 complete(turn 落定)即消费,
        // 与 REPL 的 turn 边界消费语义对齐。
        connection.notify(SESSION_NOTIFICATIONS.postTurnControlIntent, {
          conversationId,
          turnId,
          intent: control.intent,
          ...(control.conflict ? { conflict: control.conflict } : {}),
        } satisfies SessionPostTurnControlIntentPayload);
      },
    });

    // turnStartedAt 不用作 run record 的 timestamp（buildRunRecord 已精确设定）——
    // 保留变量避免未来诊断字段需要 turn 入口时间时重新加逻辑。
    void turnStartedAt;
  } finally {
    unsubClose();
    manager.setBusy(conversationId, false);
    if (connection.closed) {
      manager.removeObserver(conversationId, String(connection.id));
    }
  }
}

function normalizeSessionEnvironment(
  value: unknown,
): ExplicitEnvironmentSelection | undefined {
  if (value === undefined) return undefined;
  try {
    return validateExplicitEnvironmentSelection(value);
  } catch (error) {
    throw RpcErrors.invalidParams(
      error instanceof Error
        ? `session.send environment is invalid: ${error.message}`
        : "session.send environment is invalid",
    );
  }
}

function perspectiveTurnContext(
  turnId: string,
  connection: RpcConnection,
): TurnContext {
  return {
    turnId,
    turnOrigin: {
      channel: "rpc",
      triggeredBy: requireRpcSurfacePrincipal(connection),
    },
  };
}

function rpcTurnContext(
  turnId: string,
  connection: RpcConnection,
  surfaceCapabilities: SessionSurfaceCapabilities,
  enabledControls?: readonly string[],
): TurnContext {
  return {
    turnId,
    turnOrigin: {
      channel: "rpc",
      triggeredBy: String(connection.id),
      messageIdentity: {
        id: turnId,
        source: { kind: "user" },
      },
      ...(surfaceCapabilities.postTurnControl
        ? {
            surface: {
              capabilities: { postTurnControl: true },
            },
          }
        : {}),
      ...(enabledControls?.length ? { enabledControls: [...enabledControls] } : {}),
    },
  };
}

function rpcSurfacePrincipal(connection: RpcConnection): string {
  return requireRpcSurfacePrincipal(connection);
}

function notifyPerspectiveTurnResult(input: {
  readonly result: PerspectivesTurnResult;
  readonly conversationId: string;
  readonly turnId: string;
  readonly turnCount: number;
  readonly connection: RpcConnection;
  readonly broadcast?: SessionBroadcast;
}): void {
  if (input.result.status === "completed") {
    notifyPerspectiveDelta(input, {
      type: "text_delta",
      text: input.result.finalText,
    });
    notifyPerspectiveDelta(input, {
      type: "assistant_message",
      message: assistantMessage(input.result.finalText),
    });
    notifyPerspectiveDelta(input, {
      type: "turn_complete",
      turnCount: input.turnCount,
      usage: input.result.usage,
    });
    notifyPerspectiveComplete(input, {
      reason: "completed",
      message: assistantMessage(input.result.finalText),
      usage: input.result.usage,
    });
    return;
  }

  if (input.result.status === "aborted") {
    notifyPerspectiveComplete(input, {
      reason: "aborted",
      usage: input.result.usage ?? emptyUsage(),
    });
    return;
  }

  notifyPerspectiveComplete(input, {
    reason: "error",
    error: {
      name: "PerspectiveError",
      message: formatPerspectiveFailure(input.result),
    },
    usage: input.result.usage ?? emptyUsage(),
  });
}

function notifyCancelledPerspectiveTurn(input: {
  readonly conversationId: string;
  readonly turnId: string;
  readonly connection: RpcConnection;
}): void {
  input.connection.notify(SESSION_NOTIFICATIONS.complete, {
    conversationId: input.conversationId,
    sessionId: input.conversationId,
    turnId: input.turnId,
    result: {
      reason: "error",
      error: {
        name: "Cancelled",
        message: "Pending perspective turn cancelled",
      },
      usage: emptyUsage(),
    },
  } satisfies SessionCompletePayload);
}

function notifyPerspectiveDelta(
  input: {
    readonly conversationId: string;
    readonly turnId: string;
    readonly connection: RpcConnection;
    readonly broadcast?: SessionBroadcast;
  },
  delta: AgentYield,
): void {
  const payload = {
    conversationId: input.conversationId,
    sessionId: input.conversationId,
    turnId: input.turnId,
    delta,
  } satisfies SessionDeltaPayload;
  if (input.broadcast) {
    input.broadcast(input.conversationId, SESSION_NOTIFICATIONS.delta, payload);
  } else {
    notifySessionObserver(input.connection, input.conversationId, SESSION_NOTIFICATIONS.delta, payload);
  }
}

function notifyPerspectiveComplete(
  input: {
    readonly conversationId: string;
    readonly turnId: string;
    readonly connection: RpcConnection;
    readonly broadcast?: SessionBroadcast;
  },
  result: SessionCompletePayload["result"],
): void {
  const payload = {
    conversationId: input.conversationId,
    sessionId: input.conversationId,
    turnId: input.turnId,
    result,
  } satisfies SessionCompletePayload;
  if (input.broadcast) {
    input.broadcast(
      input.conversationId,
      SESSION_NOTIFICATIONS.complete,
      payload,
    );
  } else {
    input.connection.notify(SESSION_NOTIFICATIONS.complete, payload);
  }
}

function formatPerspectiveFailure(
  result: Extract<PerspectivesTurnResult, { readonly status: "failed" }>,
): string {
  return `多视角评议失败（${formatPerspectiveStage(result.stage)}）：${result.message}`;
}

function formatPerspectiveStage(stage: string): string {
  switch (stage) {
    case "snapshot":
      return "上下文快照";
    case "allocation":
      return "视角分配";
    case "template":
      return "编排模板";
    case "orchestration":
      return "编排执行";
    case "convergence":
      return "最终收敛";
    case "commit":
      return "结果提交";
    default:
      return stage;
  }
}

function normalizeSessionInput(
  params: SessionSendParams,
): UserTurnInput | null {
  const hasText = hasProvidedSessionInput(params, "text");
  const hasInput = hasProvidedSessionInput(params, "input");

  if (hasText && hasInput) {
    throw RpcErrors.invalidParams(
      "session.send accepts either 'text' or 'input', not both",
    );
  }

  if (hasInput) {
    if (!isNonEmptyUserTurnInput(params.input)) return null;
    return params.input;
  }

  if (typeof params.text === "string" && params.text.length > 0) {
    return userTurnInputFromText(params.text);
  }

  return null;
}

function normalizeSessionEngage(value: unknown): SessionSendEngage | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw RpcErrors.invalidParams("session.send 'engage' must be an object");
  }
  const engage = value as { kind?: unknown; question?: unknown };
  if (engage.kind !== "perspectives") {
    throw RpcErrors.invalidParams(
      "session.send 'engage.kind' is not supported",
    );
  }
  if (typeof engage.question !== "string") {
    throw RpcErrors.invalidParams(
      "session.send 'engage.question' must be a string",
    );
  }
  const question = engage.question.trim();
  if (question.length === 0) {
    throw RpcErrors.invalidParams(
      "session.send 'engage.question' must not be empty",
    );
  }
  return { kind: "perspectives", question };
}

function normalizeSurfaceCapabilities(
  value: unknown,
): SessionSurfaceCapabilities {
  if (value === undefined) return { postTurnControl: false };
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw RpcErrors.invalidParams(
      "session.send 'surfaceCapabilities' must be an object",
    );
  }
  return {
    postTurnControl:
      (value as { postTurnControl?: unknown }).postTurnControl === true,
  };
}

function hasProvidedSessionInput(
  params: SessionSendParams,
  key: "text" | "input",
): boolean {
  return (
    Object.prototype.hasOwnProperty.call(params, key) &&
    params[key] !== undefined
  );
}

// ─── session.list ───

/**
 * 对话列表 = 盘上全量(可恢复的事实)叠加活跃态。纯内存 ephemeral 会话不在
 * 列表内——没落盘即无可恢复,与 /resume 候选语义一致。
 */
export function buildSessionListMethod(): MethodEntry {
  return {
    name: "session.list",
    requiresAuth: true,
    async handler(params, ctx): Promise<SessionListResult> {
      const productApi = requireConversationProductApi(
        ctx.server,
        CONVERSATION_LIST_QUERY,
      );
      const view = await productApi.query(CONVERSATION_LIST_QUERY, {
        kind: "list",
        ...((params as { page?: import("@zhixing-ai/core/conversation/application").ConversationDirectoryPageRequest } | null)?.page ? { page: (params as { page: import("@zhixing-ai/core/conversation/application").ConversationDirectoryPageRequest }).page } : {}),
      });
      return {
        conversations: view.conversations.map(projectConversationEntry),
        ...(view.next ? { next: view.next } : {}),
        ...(view.availability ? { availability: view.availability } : {}),
      };
    },
  };
}

// ─── session.advancementDetail ───

/**
 * 推进详情查询——归因块「可展开」的数据面。open 会话给当前状态与最近
 * 一轮验收全量；无 open 给最新终态会话（收场回看）；领域应用从
 * Advancement owner 的已持久化投影随查形成 closure facts。
 */
export function buildSessionAdvancementDetailMethod(): MethodEntry {
  return {
    name: "session.advancementDetail",
    requiresAuth: true,
    async handler(rawParams, ctx): Promise<SessionAdvancementDetailResult> {
      const params = (rawParams ?? {}) as ConversationIdParams;
      const conversationId = validateConversationId(
        params.conversationId ?? params.sessionId,
        "session.advancementDetail",
      );
      const productApi = ctx.server.productApi;
      if (!productApi?.supports(ADVANCEMENT_DETAIL_QUERY)) {
        return { conversationId, detail: null };
      }
      const detail = await productApi.query(ADVANCEMENT_DETAIL_QUERY, {
        conversationId,
      });
      return {
        conversationId,
        detail: projectAdvancementDetail(detail),
      };
    },
  };
}

function projectAdvancementDetail(
  detail: AdvancementDetailProjection | null,
): SessionAdvancementDetailResult["detail"] {
  if (!detail) return null;
  return {
    advancementSessionId: detail.advancementSessionId,
    status: detail.status,
    rubricTitle: detail.rubricTitle,
    exit: detail.exit,
    facts: detail.facts,
    ...(detail.lastReview ? { lastReview: detail.lastReview } : {}),
  };
}

// ─── session.history ───

interface SessionHistoryParams {
  conversationId?: string;
  /** @deprecated */
  sessionId?: string;
  /** 单页 run 数上限,默认 20 */
  limit?: number;
  /** 倒读分页游标——续读上一页末条之前的内容 */
  before?: { shardId: string; runIndex: number };
}

/**
 * 倒读落盘事实流(新→旧分页),不要求会话活跃——历史是持久层投影,
 * 注意力窗口(LLM 视图)不经此暴露。
 */
export function buildSessionHistoryMethod(): MethodEntry {
  return {
    name: "session.history",
    requiresAuth: true,
    async handler(rawParams, ctx) {
      const params = (rawParams ?? {}) as SessionHistoryParams;
      const id = params.conversationId ?? params.sessionId;
      if (typeof id !== "string") {
        throw RpcErrors.invalidParams(
          "session.history requires 'conversationId'",
        );
      }
      if (params.limit !== undefined) {
        if (typeof params.limit !== "number") {
          throw RpcErrors.invalidParams(
            "session.history 'limit' must be a positive integer",
          );
        }
      }
      if (params.before !== undefined) {
        if (
          typeof params.before !== "object" ||
          params.before === null ||
          typeof params.before.shardId !== "string" ||
          typeof params.before.runIndex !== "number"
        ) {
          throw RpcErrors.invalidParams(
            "session.history 'before' must be { shardId: string, runIndex: number }",
          );
        }
      }
      const productApi = requireConversationProductApi(
        ctx.server,
        CONVERSATION_HISTORY_QUERY,
      );
      try {
        if (productApi.supports(CONVERSATION_COMMUNICATION_QUERY)) {
          return await productApi.query(CONVERSATION_COMMUNICATION_QUERY, { sourceConversationId: id, request: { action: "read", conversationId: id, ...(params.limit !== undefined ? { limit: params.limit } : {}), ...(params.before ? { before: params.before } : {}) } });
        }
        return await productApi.query(CONVERSATION_HISTORY_QUERY, {
          kind: "history",
          conversationId: id,
          ...(params.limit !== undefined ? { limit: params.limit } : {}),
          ...(params.before ? { before: params.before } : {}),
        });
      } catch (error) {
        throw mapConversationApplicationError(error, "history", id);
      }
    },
  };
}

// ─── session.rename ───

interface SessionRenameParams {
  conversationId?: string;
  name?: string;
}

export function buildSessionRenameMethod(): MethodEntry {
  return {
    name: "session.rename",
    requiresAuth: true,
    async handler(rawParams, ctx) {
      const params = (rawParams ?? {}) as SessionRenameParams;
      if (typeof params.conversationId !== "string") {
        throw RpcErrors.invalidParams(
          "session.rename requires 'conversationId'",
        );
      }
      if (typeof params.name !== "string") {
        throw RpcErrors.invalidParams(
          "session.rename requires non-empty 'name'",
        );
      }
      const productApi = requireConversationProductApi(
        ctx.server,
        CONVERSATION_RENAME_COMMAND,
      );
      let dispatch;
      try {
        dispatch = await productApi.command(CONVERSATION_RENAME_COMMAND, {
          kind: "rename",
          conversationId: params.conversationId,
          name: params.name,
        });
      } catch (error) {
        throw mapConversationApplicationError(
          error,
          "rename",
          params.conversationId,
        );
      }
      const renamed = dispatch.result;
      // 会话级变更组播——observer 名册在 conversation 身份层,因此已落盘但
      // 未激活 runtime 的当前对话也能收到 run 外变更。
      ctx.server.sessionBroadcast?.(
        params.conversationId,
        SESSION_NOTIFICATIONS.changed,
        {
          conversationId: renamed.fact.conversationId,
          change: "renamed",
          name: renamed.fact.name,
        } satisfies SessionChangedPayload,
      );
      // 返回入参全域键——目录契约返回库内身份(场景对话是 localId),
      // 全域键(ws: 前缀)由 RPC 层保持,断键即断静态归属路由
      return {
        conversationId: renamed.conversationId,
        name: renamed.name,
      } satisfies SessionRenameResult;
    },
  };
}

// ─── session.getModelSelection / session.setModelSelection ───

function parseSessionModelSelectionParam(
  raw: unknown,
): import("@zhixing-ai/core/contracts").SessionModelSelection {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw RpcErrors.invalidParams("session.setModelSelection requires valid 'modelSelection'");
  }
  const obj = raw as Record<string, unknown>;
  if (obj.mode === "follow-default") {
    const extra = Object.keys(obj).filter((k) => k !== "mode");
    if (extra.length > 0) {
      throw RpcErrors.invalidParams(`follow-default modelSelection forbids extra fields: ${extra.join(", ")}`);
    }
    return { mode: "follow-default" };
  }
  if (obj.mode === "override") {
    const allowed = new Set(["mode", "connectionId", "model", "params", "maxOutputPreference"]);
    for (const key of Object.keys(obj)) {
      if (!allowed.has(key)) {
        throw RpcErrors.invalidParams(`Unsupported modelSelection field: ${key}`);
      }
    }
    if (typeof obj.connectionId !== "string" || obj.connectionId.trim().length === 0) {
      throw RpcErrors.invalidParams("override modelSelection requires non-empty 'connectionId'");
    }
    if (typeof obj.model !== "string" || obj.model.trim().length === 0) {
      throw RpcErrors.invalidParams("override modelSelection requires non-empty 'model'");
    }
    if (
      obj.maxOutputPreference !== undefined &&
      (typeof obj.maxOutputPreference !== "number" ||
        !Number.isSafeInteger(obj.maxOutputPreference) ||
        obj.maxOutputPreference <= 0)
    ) {
      throw RpcErrors.invalidParams("maxOutputPreference must be a positive safe integer");
    }
    if (obj.params !== undefined) {
      if (!obj.params || typeof obj.params !== "object" || Array.isArray(obj.params)) {
        throw RpcErrors.invalidParams("modelSelection.params must be an object");
      }
      const p = obj.params as Record<string, unknown>;
      for (const key of Object.keys(p)) {
        if (key !== "thinking") {
          throw RpcErrors.invalidParams(`Unsupported modelSelection.params field: ${key}`);
        }
      }
    }
    return {
      mode: "override",
      connectionId: obj.connectionId.trim(),
      model: obj.model.trim(),
      ...(obj.params !== undefined
        ? { params: structuredClone(obj.params) as import("@zhixing-ai/core/contracts").ModelSelectionParams }
        : {}),
      ...(obj.maxOutputPreference !== undefined
        ? { maxOutputPreference: obj.maxOutputPreference as number }
        : {}),
    };
  }
  throw RpcErrors.invalidParams("modelSelection.mode must be 'follow-default' or 'override'");
}

export function buildSessionGetModelSelectionMethod(): MethodEntry {
  return {
    name: "session.getModelSelection",
    requiresAuth: true,
    async handler(rawParams, ctx) {
      const params = (rawParams ?? {}) as { conversationId?: unknown };
      if (typeof params.conversationId !== "string" || params.conversationId.trim().length === 0) {
        throw RpcErrors.invalidParams("session.getModelSelection requires 'conversationId'");
      }
      if (!ctx.server.sessionModelSelection) {
        throw RpcErrors.internal("会话模型选择接口当前不可用");
      }
      const modelSelection = await ctx.server.sessionModelSelection.get(params.conversationId);
      return {
        conversationId: params.conversationId,
        modelSelection,
      };
    },
  };
}

export function buildSessionSetModelSelectionMethod(): MethodEntry {
  return {
    name: "session.setModelSelection",
    requiresAuth: true,
    async handler(rawParams, ctx) {
      const params = (rawParams ?? {}) as { conversationId?: unknown; modelSelection?: unknown };
      if (typeof params.conversationId !== "string" || params.conversationId.trim().length === 0) {
        throw RpcErrors.invalidParams("session.setModelSelection requires 'conversationId'");
      }
      if (!ctx.server.sessionModelSelection) {
        throw RpcErrors.internal("会话模型选择接口当前不可用");
      }
      const parsed = parseSessionModelSelectionParam(params.modelSelection);
      const saved = await ctx.server.sessionModelSelection.set(params.conversationId, parsed);
      ctx.server.sessionBroadcast?.(
        params.conversationId,
        SESSION_NOTIFICATIONS.changed,
        {
          conversationId: params.conversationId,
          change: "modelSelection",
          modelSelection: saved,
        } satisfies SessionChangedPayload,
      );
      return {
        conversationId: params.conversationId,
        modelSelection: saved,
      };
    },
  };
}

// ─── session.abort ───

interface SessionAbortParams {
  conversationId?: string;
  /** @deprecated */
  sessionId?: string;
  requestId?: unknown;
  runId?: unknown;
}

export function buildSessionAbortMethod(): MethodEntry {
  return {
    name: "session.abort",
    requiresAuth: true,
    async handler(rawParams, ctx): Promise<void> {
      const params = (rawParams ?? {}) as SessionAbortParams;
      const id = params.conversationId ?? params.sessionId;
      if (typeof id !== "string") {
        throw RpcErrors.invalidParams(
          "session.abort requires 'conversationId'",
        );
      }
      const productApi = requireConversationProductApi(
        ctx.server,
        CONVERSATION_ABORT_COMMAND,
      );
      try {
        await productApi.command(CONVERSATION_ABORT_COMMAND, {
          kind: "abort",
          conversationId: id,
          ...(params.requestId !== undefined
            ? { operationId: params.requestId as string }
            : {}),
          ...(params.runId !== undefined
            ? { runId: params.runId as string }
            : {}),
          caller: conversationControlCaller(ctx),
        });
      } catch (error) {
        throw mapConversationRunControlError(error, "abort", id);
      }
    },
  };
}

/**
 * 表面真正可用（输入准入已开放）之后的消息无关准备：只登记开始、立即返回，不等待准备；
 * 终端在可用之后不等待地调用一次，失败不影响输入与发送。
 */
export function buildSessionPrepareAfterUsableMethod(): MethodEntry {
  return {
    name: "session.prepareAfterUsable",
    requiresAuth: true,
    async handler(rawParams, ctx) {
      const params = (rawParams ?? {}) as { conversationId?: unknown };
      if (typeof params.conversationId !== "string") {
        throw RpcErrors.invalidParams(
          "session.prepareAfterUsable requires 'conversationId'",
        );
      }
      const productApi = requireConversationProductApi(
        ctx.server,
        CONVERSATION_PREPARE_AFTER_USABLE_COMMAND,
      );
      try {
        await productApi.command(CONVERSATION_PREPARE_AFTER_USABLE_COMMAND, {
          kind: "prepare-after-usable",
          conversationId: params.conversationId,
          caller: conversationControlCaller(ctx),
        });
      } catch (error) {
        if (error instanceof ConversationApplicationError && error.code === "invalid-input") {
          throw RpcErrors.invalidParams(
            "session.prepareAfterUsable requires a valid 'conversationId'",
          );
        }
        throw error;
      }
      return null;
    },
  };
}

interface SessionResolveParams {
  requestId: unknown;
  conversationId: unknown;
  runId: unknown;
  ownerEpoch: unknown;
  openFactDigest: unknown;
  decision: unknown;
}

export function buildSessionResolveMethod(): MethodEntry {
  return {
    name: "session.resolve",
    requiresAuth: true,
    async handler(rawParams, ctx) {
      const params = parseSessionResolveParams(rawParams);
      const productApi = requireConversationProductApi(
        ctx.server,
        CONVERSATION_RESOLVE_UNCERTAIN_COMMAND,
      );
      try {
        const dispatch = await productApi.command(
          CONVERSATION_RESOLVE_UNCERTAIN_COMMAND,
          {
            kind: "resolve-uncertain",
            conversationId: params.conversationId,
            runId: params.runId,
            operationId: params.requestId,
            resolutionFence: createConversationResolutionFence(params.ownerEpoch),
            openFactDigest: params.openFactDigest,
            decision: params.decision,
            caller: conversationControlCaller(ctx),
          },
        );
        return dispatch.result;
      } catch (error) {
        throw mapConversationRunControlError(
          error,
          "resolve",
          params.conversationId,
        );
      }
    },
  };
}

function parseSessionResolveParams(raw: unknown): {
  requestId: string;
  conversationId: string;
  runId: string;
  ownerEpoch: number;
  openFactDigest: string;
  decision:
    | "user-verified-writer-stopped"
    | "user-verified-side-effects"
    | "user-abandoned"
    | "user-retry-acknowledged";
} {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw RpcErrors.invalidParams("session.resolve params must be an object");
  }
  const value = raw as unknown as SessionResolveParams &
    Record<string, unknown>;
  const fields = [
    "requestId",
    "conversationId",
    "runId",
    "ownerEpoch",
    "openFactDigest",
    "decision",
  ];
  if (
    Object.keys(value).some((key) => !fields.includes(key)) ||
    fields.some((key) => !(key in value)) ||
    !isProtocolIdentifier(value.requestId) ||
    !isProtocolIdentifier(value.conversationId) ||
    !isProtocolIdentifier(value.runId) ||
    !Number.isSafeInteger(value.ownerEpoch) ||
    (value.ownerEpoch as number) < 0 ||
    typeof value.openFactDigest !== "string" ||
    !/^sha256:[a-f0-9]{64}$/u.test(value.openFactDigest) ||
    !new Set([
      "user-verified-writer-stopped",
      "user-verified-side-effects",
      "user-abandoned",
      "user-retry-acknowledged",
    ]).has(String(value.decision))
  ) {
    throw RpcErrors.invalidParams("session.resolve params are invalid");
  }
  return value as ReturnType<typeof parseSessionResolveParams>;
}

function conversationControlCaller(
  ctx: Parameters<MethodEntry["handler"]>[1],
) {
  const surfacePrincipal = rpcSurfacePrincipal(ctx.connection);
  const connectionId = String(ctx.connection.id);
  if (
    !isProtocolIdentifier(surfacePrincipal) ||
    !isProtocolIdentifier(connectionId)
  ) {
    throw RpcErrors.invalidParams(
      "authenticated conversation identity is invalid",
    );
  }
  return {
    kind: "surface" as const,
    surfacePrincipal,
    connectionId,
  };
}

// ─── session.delete ───

interface SessionDeleteParams {
  conversationId?: string;
  /** @deprecated */
  sessionId?: string;
  requestId?: unknown;
}

export function buildSessionDeleteMethod(): MethodEntry {
  return {
    name: "session.delete",
    requiresAuth: true,
    async handler(rawParams, ctx): Promise<void> {
      const params = (rawParams ?? {}) as SessionDeleteParams;
      const id = params.conversationId ?? params.sessionId;
      if (typeof id !== "string") {
        throw RpcErrors.invalidParams(
          "session.delete requires 'conversationId'",
        );
      }
      if (
        params.requestId !== undefined &&
        (!isProtocolIdentifier(params.requestId) ||
          params.requestId.trim().length === 0)
      ) {
        throw RpcErrors.invalidParams("session.delete request identity is invalid");
      }
      const productApi = requireConversationProductApi(
        ctx.server,
        CONVERSATION_DELETE_COMMAND,
      );
      try {
        await productApi.command(CONVERSATION_DELETE_COMMAND, {
          kind: "delete",
          conversationId: id,
          ...(params.requestId !== undefined
            ? { operationId: params.requestId }
            : {}),
          caller: {
            kind: "surface",
            surfacePrincipal: rpcSurfacePrincipal(ctx.connection),
            connectionId: String(ctx.connection.id),
          },
        });
      } catch (error) {
        throw mapConversationDeleteApplicationError(error, id);
      }
    },
  };
}

// ─── session.subscribe / unsubscribe ───

interface SessionSubscribeParams {
  conversationId?: string;
  afterCommitRevision?: number;
  replayFinals?: boolean;
  presentation?: 'default' | 'bounded-v1';
}

/**
 * 订阅即 observer 登记——同一名册承担 grace 管理与事件分发(delta / complete /
 * session.event / session.changed 全部按名册组播)。中途加入不回放流式增量；
 * 已提交 final 及其逐项 publish 结果按 owner revision 从耐久事实补读。
 */
export function buildSessionSubscribeMethod(): MethodEntry {
  return {
    name: "session.subscribe",
    requiresAuth: true,
    async handler(rawParams, ctx): Promise<SessionSubscribeResult> {
      const params = (rawParams ?? {}) as SessionSubscribeParams;
      if (
        typeof params.conversationId !== "string" ||
        params.conversationId.length > 1024 ||
        Object.keys(params).some(
          (key) => key !== "conversationId" && key !== "afterCommitRevision" && key !== 'replayFinals' && key !== 'presentation',
        ) ||
        (params.replayFinals !== undefined && typeof params.replayFinals !== 'boolean') ||
        (params.presentation !== undefined && params.presentation !== 'default' && params.presentation !== 'bounded-v1') ||
        (params.afterCommitRevision !== undefined &&
          (!Number.isSafeInteger(params.afterCommitRevision) ||
            params.afterCommitRevision < 0))
      ) {
        throw RpcErrors.invalidParams(
          "session.subscribe requires a conversationId and optional non-negative revision",
        );
      }
      const manager = requireConversations(ctx.server);
      const presentation = params.presentation ?? 'default';
      const accepted = ctx.connection.setPresentationProfile?.(params.conversationId, presentation);
      if (accepted === false) throw RpcErrors.invalidParams('session.subscribe presentation capacity exceeded');
      const presentationRevision = ctx.connection.observationRevision?.(params.conversationId);
      const currentSubscription = () => !ctx.connection.closed &&
        ctx.connection.observationRevision?.(params.conversationId!) === presentationRevision;
      const active = manager.has(params.conversationId);
      const exists =
        active ||
        (await queryConversationIdentityExists(
          ctx.server,
          params.conversationId,
        ));
      if (!currentSubscription()) return { subscribed: false, presentation: 'default' };
      if (!exists) {
        ctx.connection.dropPresentationProfile?.(params.conversationId);
        return { subscribed: false, presentation: 'default' };
      }

      // observer 是 conversation 身份层名册;已落盘但未激活 runtime 的当前对话
      // 也必须能收到 rename/delete/clear 这类 run 外变更。
      const subscribed = manager.addObserver(
        params.conversationId,
        String(ctx.connection.id),
        { allowInactive: true },
      );
      if (subscribed && params.replayFinals !== false) {
        const history = await ctx.server.conversationFinalHistory?.(
          params.conversationId,
          params.afterCommitRevision ?? 0,
        ) ?? [];
        for (const item of history) {
          if (!currentSubscription()) break;
          ctx.connection.notify(SESSION_NOTIFICATIONS.final, item.frame);
          for (const notice of item.publishResults) {
            ctx.connection.notify(
              SESSION_NOTIFICATIONS.event,
              createControlSessionEventEnvelope({
                conversationId: notice.conversationId,
                runId: notice.runId,
                seq: notice.seq,
                event: "publish:result",
                payload: notice,
              }),
            );
          }
        }
      }
      if (!subscribed) ctx.connection.dropPresentationProfile?.(params.conversationId);
      if (!currentSubscription()) return { subscribed: false, presentation: 'default' };
      return { subscribed, presentation: subscribed && accepted ? ctx.connection.presentationProfile?.(params.conversationId) ?? 'default' : 'default' };
    },
  };
}

export function buildSessionUnsubscribeMethod(): MethodEntry {
  return {
    name: "session.unsubscribe",
    requiresAuth: true,
    handler(rawParams, ctx): SessionUnsubscribeResult {
      const params = (rawParams ?? {}) as SessionSubscribeParams;
      if (typeof params.conversationId !== "string") {
        throw RpcErrors.invalidParams(
          "session.unsubscribe requires 'conversationId'",
        );
      }
      const manager = requireConversations(ctx.server);
      manager.removeObserver(params.conversationId, String(ctx.connection.id));
      ctx.connection.dropPresentationProfile?.(params.conversationId);
      return { unsubscribed: true };
    },
  };
}

// ─── session.clear ───

interface SessionClearParams {
  conversationId?: string;
  requestId?: unknown;
}

/**
 * 清空对话——持久层清空(transcript clear 事件 + meta 视图层清理)与活跃会话
 * 内存窗口重置在 ConversationManager 的**单 conversation 排他临界区**内原子
 * 完成:维护操作同步占用串行点,并发 send 期间排队、清空后在空窗口上 dequeue,
 * 杜绝"盘已清却被旧窗 turn 写新流"的污染。busy 时拒绝且盘绝不被动。
 * 经组播名册发 session.changed cleared——旁观端据此刷新视图。
 */
export function buildSessionClearMethod(): MethodEntry {
  return {
    name: "session.clear",
    requiresAuth: true,
    async handler(rawParams, ctx): Promise<SessionClearResult> {
      const params = (rawParams ?? {}) as SessionClearParams;
      if (typeof params.conversationId !== "string") {
        throw RpcErrors.invalidParams(
          "session.clear requires 'conversationId'",
        );
      }
      const id = params.conversationId;
      const manager = requireConversations(ctx.server);
      if (
        params.requestId !== undefined &&
        (!isProtocolIdentifier(params.requestId) ||
          params.requestId.trim().length === 0)
      ) {
        throw RpcErrors.invalidParams("session.clear request identity is invalid");
      }
      const productApi = requireConversationProductApi(
        ctx.server,
        CONVERSATION_CLEAR_COMMAND,
      );
      try {
        await productApi.command(CONVERSATION_CLEAR_COMMAND, {
          kind: "clear",
          conversationId: id,
          ...(params.requestId !== undefined
            ? { operationId: params.requestId }
            : {}),
          caller: {
            kind: "surface",
            surfacePrincipal: rpcSurfacePrincipal(ctx.connection),
            connectionId: String(ctx.connection.id),
          },
        });
      } catch (error) {
        throw mapConversationClearApplicationError(error, id);
      }

      notifyLifecycleDiagnostics({
        manager,
        conversationId: id,
        connection: ctx.connection,
        broadcast: ctx.server.sessionBroadcast,
      });
      return { cleared: true };
    },
  };
}

// ─── session.compact ───

interface SessionCompactParams {
  conversationId?: string;
}

/**
 * 手动压缩注意力窗口——激活会话(非活跃经启动装填重建窗口)后由运行体产出
 * 折叠指令,manager 应用折叠并写派生快照。压缩是窗口的视图操作,不动落盘原文。
 */
export function buildSessionCompactMethod(): MethodEntry {
  return {
    name: "session.compact",
    requiresAuth: true,
    async handler(rawParams, ctx): Promise<SessionCompactResult> {
      const params = (rawParams ?? {}) as SessionCompactParams;
      const conversationId = requireConversationId(params, "session.compact");
      const productApi = requireConversationProductApi(
        ctx.server,
        CONVERSATION_COMPACT_COMMAND,
      );
      let result: SessionCompactResult;
      try {
        const dispatch = await productApi.command(
          CONVERSATION_COMPACT_COMMAND,
          { kind: "compact", conversationId },
        );
        result = dispatch.result;
      } catch (error) {
        throw mapConversationCompactApplicationError(error, conversationId);
      }
      const manager = requireConversations(ctx.server);
      notifyLifecycleDiagnostics({
        manager,
        conversationId,
        connection: ctx.connection,
        broadcast: ctx.server.sessionBroadcast,
      });
      return result;
    },
  };
}

// ─── session.contextBudget ───

interface SessionContextBudgetParams {
  conversationId?: string;
}

/**
 * 当前注意力窗口的上下文预算——接入面 /usage /context 的数据面。激活会话
 * (非活跃经启动装填重建窗口)后由运行体估算。
 */
export function buildSessionContextBudgetMethod(): MethodEntry {
  return {
    name: "session.contextBudget",
    requiresAuth: true,
    async handler(rawParams, ctx): Promise<SessionContextBudgetResult> {
      const params = (rawParams ?? {}) as SessionContextBudgetParams;
      const conversationId = requireConversationId(
        params,
        "session.contextBudget",
      );
      const productApi = requireConversationProductApi(
        ctx.server,
        CONVERSATION_CONTEXT_BUDGET_QUERY,
      );
      let result: SessionContextBudgetResult;
      try {
        result = await productApi.query(
          CONVERSATION_CONTEXT_BUDGET_QUERY,
          { kind: "context-budget", conversationId },
        );
      } catch (error) {
        throw mapConversationUsageApplicationError(
          error,
          "context-budget",
          conversationId,
        );
      }
      const manager = requireConversations(ctx.server);
      notifyLifecycleDiagnostics({
        manager,
        conversationId,
        connection: ctx.connection,
        broadcast: ctx.server.sessionBroadcast,
      });
      return result;
    },
  };
}

// ─── session.usage ───

interface SessionUsageParams {
  conversationId?: string;
}

/**
 * /usage 的完整宿主数据面。上下文预算与子 agent/Task 用量拆分来自同一
 * 当前注意力窗口快照；Task trailer 的解析归运行体实现方，server 只组合结构。
 */
export function buildSessionUsageMethod(): MethodEntry {
  return {
    name: "session.usage",
    requiresAuth: true,
    async handler(rawParams, ctx): Promise<SessionUsageResult> {
      const params = (rawParams ?? {}) as SessionUsageParams;
      const conversationId = requireConversationId(params, "session.usage");
      const productApi = requireConversationProductApi(
        ctx.server,
        CONVERSATION_USAGE_QUERY,
      );
      let result: SessionUsageResult;
      try {
        result = await productApi.query(CONVERSATION_USAGE_QUERY, {
          kind: "usage",
          conversationId,
        });
      } catch (error) {
        throw mapConversationUsageApplicationError(
          error,
          "usage",
          conversationId,
        );
      }
      const manager = requireConversations(ctx.server);
      notifyLifecycleDiagnostics({
        manager,
        conversationId,
        connection: ctx.connection,
        broadcast: ctx.server.sessionBroadcast,
      });
      return result;
    },
  };
}

// ─── session.security ───

interface SessionSecurityParams {
  conversationId?: string;
}

/**
 * 当前运行体的安全状态快照——接入面 /security 的数据面。会话不存在不激活
 * runtime;存在但未活跃时按启动装填激活后读取,与 /usage /context 同纪律。
 */
export function buildSessionSecurityMethod(): MethodEntry {
  return {
    name: "session.security",
    requiresAuth: true,
    async handler(rawParams, ctx): Promise<SessionSecurityResult> {
      const params = (rawParams ?? {}) as SessionSecurityParams;
      const conversationId = requireConversationId(params, "session.security");
      const productApi = requireConversationProductApi(
        ctx.server,
        CONVERSATION_SECURITY_QUERY,
      );
      let result: SessionSecurityResult;
      try {
        result = await productApi.query(CONVERSATION_SECURITY_QUERY, {
          kind: "security",
          conversationId,
        });
      } catch (error) {
        throw mapConversationSecurityApplicationError(error, conversationId);
      }
      const manager = requireConversations(ctx.server);
      notifyLifecycleDiagnostics({
        manager,
        conversationId,
        connection: ctx.connection,
        broadcast: ctx.server.sessionBroadcast,
      });
      return result;
    },
  };
}

// ─── session.taskListUpdate ───

interface SessionTaskListUpdateParams {
  conversationId?: string;
  action?: SessionTaskListAction;
  requestId?: string;
}

/** /task new·done wire binding; Conversation owns the application decision. */
export function buildSessionTaskListUpdateMethod(): MethodEntry {
  return {
    name: "session.taskListUpdate",
    requiresAuth: true,
    async handler(rawParams, ctx): Promise<SessionTaskListUpdateResult> {
      const params = (rawParams ?? {}) as SessionTaskListUpdateParams;
      if (typeof params.conversationId !== "string") {
        throw RpcErrors.invalidParams(
          "session.taskListUpdate requires 'conversationId'",
        );
      }
      const action = params.action;
      const validAction =
        !!action &&
        ((action.kind === "add" && typeof action.content === "string") ||
          (action.kind === "done" && typeof action.token === "string"));
      if (!validAction) {
        throw RpcErrors.invalidParams(
          "session.taskListUpdate requires 'action' of kind add{content} or done{token}",
        );
      }
      const conversationId = params.conversationId;
      if (typeof params.requestId !== "string" || !params.requestId.trim()) {
        throw RpcErrors.invalidParams("session.taskListUpdate requires 'requestId'");
      }
      const productApi = requireConversationProductApi(
        ctx.server,
        CONVERSATION_UPDATE_TASK_LIST_COMMAND,
      );
      try {
        const dispatch = await productApi.command(
          CONVERSATION_UPDATE_TASK_LIST_COMMAND,
          {
            kind: "update-task-list",
            conversationId,
            operationId: params.requestId,
            action,
          },
        );
        const fact = dispatch.facts[0];
        if (fact) {
          ctx.server.sessionBroadcast?.(
            conversationId,
            SESSION_NOTIFICATIONS.changed,
            {
              conversationId: fact.conversationId,
              change: "taskList",
              taskList: fact.taskList,
            } satisfies SessionChangedPayload,
          );
        }
        return dispatch.result;
      } catch (error) {
        throw mapConversationTaskListApplicationError(error, conversationId);
      }
    },
  };
}

// ─── session.taskList ───

interface SessionTaskListParams {
  conversationId?: string;
}

/** task_list wire query; Conversation owns the authoritative projection. */
export function buildSessionTaskListMethod(): MethodEntry {
  return {
    name: "session.taskList",
    requiresAuth: true,
    async handler(rawParams, ctx): Promise<SessionTaskListResult> {
      const params = (rawParams ?? {}) as SessionTaskListParams;
      if (typeof params.conversationId !== "string") {
        throw RpcErrors.invalidParams(
          "session.taskList requires 'conversationId'",
        );
      }
      const productApi = requireConversationProductApi(
        ctx.server,
        CONVERSATION_TASK_LIST_QUERY,
      );
      try {
        return await productApi.query(CONVERSATION_TASK_LIST_QUERY, {
          kind: "task-list",
          conversationId: params.conversationId,
        });
      } catch (error) {
        throw mapConversationTaskListApplicationError(
          error,
          params.conversationId,
        );
      }
    },
  };
}

// ─── session.new ───

/** 建一个 user 域新对话(meta + transcript 壳),返回身份供接入面切指针。 */
export function buildSessionNewMethod(): MethodEntry {
  return {
    name: "session.new",
    requiresAuth: true,
    async handler(_params, ctx): Promise<SessionNewResult> {
      const productApi = requireConversationProductApi(
        ctx.server,
        CONVERSATION_CREATE_COMMAND,
      );
      const created = await productApi.command(CONVERSATION_CREATE_COMMAND, {
        kind: "create",
      });
      return created.result;
    },
  };
}

// ─── session.resume ───

interface SessionResumeParams {
  conversationId?: string;
}

/**
 * 切换到既有对话——touch 最近活跃 + 返回身份与活跃态。接入面据此切指针、
 * 拉历史尾巴、决定是否 subscribe 旁观进行中的流;窗口装填推迟到首次 send
 * (getOrCreate 的启动装填),resume 本身不激活运行体。
 */
export function buildSessionResumeMethod(): MethodEntry {
  return {
    name: "session.resume",
    requiresAuth: true,
    async handler(rawParams, ctx): Promise<SessionResumeResult> {
      const params = (rawParams ?? {}) as SessionResumeParams;
      if (typeof params.conversationId !== "string") {
        throw RpcErrors.invalidParams(
          "session.resume requires 'conversationId'",
        );
      }
      const manager = requireConversations(ctx.server);
      // 先入组播名册再恢复——恢复期的推进事件（proxy_recovered /
      // recovery_failed / 补审结果）必须对触发 resume 的这个用户可见；
      // 订阅若留给客户端事后补做，事件恒早于订阅、知情面必然丢失。
      const connectionId = String(ctx.connection.id);
      const alreadyObserved = manager
        .getObserverConnectionIds(params.conversationId)
        .has(connectionId);
      const observerAdded = manager.addObserver(
        params.conversationId,
        connectionId,
        { allowInactive: true },
      );
      const productApi = requireConversationProductApi(
        ctx.server,
        CONVERSATION_RESUME_COMMAND,
      );
      try {
        const dispatch = await productApi.command(CONVERSATION_RESUME_COMMAND, {
          kind: "resume",
          conversationId: params.conversationId,
          caller: {
            kind: "surface",
            surfacePrincipal: rpcSurfacePrincipal(ctx.connection),
            connectionId,
          },
        });
        const resumed = dispatch.result;
        return {
          conversationId: resumed.conversationId,
          name: resumed.name,
          active: resumed.active,
          busy: resumed.busy,
          ...(resumed.advancement
            ? { advancement: resumed.advancement }
            : {}),
          ...(resumed.adoptionReview
            ? { adoptionReview: resumed.adoptionReview }
            : {}),
        } satisfies SessionResumeResult;
      } catch (error) {
        if (
          error instanceof ConversationApplicationError &&
          error.code === "not-found" &&
          observerAdded &&
          !alreadyObserved
        ) {
          manager.removeObserver(params.conversationId, connectionId);
        }
        throw mapConversationResumeApplicationError(
          error,
          params.conversationId,
        );
      }
    },
  };
}

// ─── 工具 ───

interface ConversationIdParams {
  conversationId?: unknown;
  sessionId?: unknown;
}

function validateConversationId(value: unknown, method: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw RpcErrors.invalidParams(
      `${method} requires non-empty 'conversationId'`,
    );
  }
  return value;
}

function requireAdvancementSessionId(
  params: SessionAdvancementActionParams,
  method: string,
): string {
  if (
    typeof params.advancementSessionId !== "string" ||
    params.advancementSessionId.trim().length === 0
  ) {
    throw RpcErrors.invalidParams(
      `${method} requires non-empty 'advancementSessionId'`,
    );
  }
  return params.advancementSessionId;
}

/** 「确认你所见」协议边界：confirm 必须携带发起端所见草案版本。 */
function requireRubricDraftId(
  params: SessionAdvancementActionParams,
  method: string,
): string {
  if (
    typeof params.rubricDraftId !== "string" ||
    params.rubricDraftId.trim().length === 0
  ) {
    throw RpcErrors.invalidParams(
      `${method} requires non-empty 'rubricDraftId'`,
    );
  }
  return params.rubricDraftId;
}

function parseRubricPersistence(
  params: SessionAdvancementActionParams,
  method: string,
): SessionRubricPersistenceChoice | undefined {
  const raw = params.rubricPersistence;
  if (raw === undefined) return undefined;
  if (typeof raw !== "object" || raw === null) {
    throw RpcErrors.invalidParams(`${method} has invalid 'rubricPersistence'`);
  }
  const value = raw as Record<string, unknown>;
  if (value.kind === "save-new") {
    return { kind: "save-new" };
  }
  if (value.kind === "update-existing") {
    if (typeof value.rubricId !== "string" || !value.rubricId.trim()) {
      throw RpcErrors.invalidParams(
        `${method} requires non-empty 'rubricPersistence.rubricId'`,
      );
    }
    return { kind: "update-existing", rubricId: value.rubricId };
  }
  throw RpcErrors.invalidParams(
    `${method} has invalid 'rubricPersistence.kind'`,
  );
}

export async function loadAdvancementState(
  server: ServerContext,
  conversationId: string,
): Promise<SessionAdvancementStateSnapshot | undefined> {
  if (!server.productApi?.supports(ADVANCEMENT_ACTIVE_STATE_QUERY)) {
    return undefined;
  }
  const state = await server.productApi.query(ADVANCEMENT_ACTIVE_STATE_QUERY, {
    conversationId,
  });
  return state ? projectAdvancementState(state) : undefined;
}

export function projectAdvancementState(
  state: AdvancementActiveStateProjection,
): SessionAdvancementStateSnapshot {
  return {
    advancementSessionId: state.advancementSessionId,
    status: state.status,
    ...(state.rubricTitle ? { rubricTitle: state.rubricTitle } : {}),
    ...(state.rubricDraftId ? { rubricDraftId: state.rubricDraftId } : {}),
    ...(state.pendingRubricDraft
      ? { pendingRubricDraft: state.pendingRubricDraft }
      : {}),
    ...(state.originalTurnId ? { originalTurnId: state.originalTurnId } : {}),
    ...(state.draftGeneration !== undefined ? { draftGeneration: state.draftGeneration } : {}),
    ...(state.outstandingProxyMessageId
      ? { outstandingProxyMessageId: state.outstandingProxyMessageId }
      : {}),
    ...(state.lastReview ? { lastReview: state.lastReview } : {}),
  };
}

function requireUserFeedback(
  params: SessionAdvancementReviseParams,
  method: string,
): string {
  if (
    typeof params.userFeedback !== "string" ||
    params.userFeedback.trim().length === 0
  ) {
    throw RpcErrors.invalidParams(
      `${method} requires non-empty 'userFeedback'`,
    );
  }
  return params.userFeedback.trim();
}

function optionalConversationId(
  params: ConversationIdParams,
  method: string,
): string | undefined {
  if (params.conversationId !== undefined) {
    return validateConversationId(params.conversationId, method);
  }
  if (params.sessionId !== undefined) {
    return validateConversationId(params.sessionId, method);
  }
  return undefined;
}

function requireConversationId(
  params: ConversationIdParams,
  method: string,
): string {
  return validateConversationId(params.conversationId, method);
}

function requireConversations(
  server: ServerContext,
): ServerConversationBinding {
  if (!server.conversation) {
    throw new RpcAppError(
      RPC_ERROR_CODES.INTERNAL_ERROR,
      "ConversationManager not configured on server",
    );
  }
  return server.conversation;
}

function requireConversationProductApi(
  server: ServerContext,
  descriptor: ProductApiOperationDescriptor,
): NonNullable<ServerContext["productApi"]> {
  if (!server.productApi?.supports(descriptor)) {
    throw new RpcAppError(
      RPC_ERROR_CODES.INTERNAL_ERROR,
      "ConversationDirectory not configured on server",
    );
  }
  return server.productApi;
}

function requireSessionBroadcast(server: ServerContext): SessionBroadcast {
  if (!server.sessionBroadcast) {
    throw new RpcAppError(
      RPC_ERROR_CODES.INTERNAL_ERROR,
      "Session broadcast not configured on server",
    );
  }
  return server.sessionBroadcast;
}

function requireAdvancementProductApi(
  server: ServerContext,
  descriptor: ProductApiOperationDescriptor,
): NonNullable<ServerContext["productApi"]> {
  if (!server.productApi?.supports(descriptor)) {
    throw new RpcAppError(
      RPC_ERROR_CODES.INTERNAL_ERROR,
      "AdvancementController not configured on server",
    );
  }
  return server.productApi;
}

function mapAdvancementRubricRevisionError(
  error: unknown,
  conversationId: string,
  advancementSessionId: string,
): unknown {
  if (!(error instanceof AdvancementApplicationError)) return error;
  if (error.code === "conversation-not-found") {
    return RpcErrors.notFound(`Session not found: ${conversationId}`);
  }
  if (error.code === "conversation-busy") {
    return RpcErrors.busy(
      "Conversation is busy; revise the Rubric after the current turn completes",
    );
  }
  const sessionId = error.advancementSessionId ?? advancementSessionId;
  if (error.code === "advancement-session-not-found") {
    return new Error(`AdvancementController: session "${sessionId}" not found`);
  }
  if (error.code === "not-awaiting-rubric-confirmation") {
    return new Error(
      `AdvancementController: session "${sessionId}" is not awaiting rubric confirmation`,
    );
  }
  if (error.code === "pending-rubric-draft-missing") {
    return new Error(
      `AdvancementController: session "${sessionId}" has no pending rubric draft`,
    );
  }
  return new Error(error.message);
}

function mapAdvancementRubricConfirmationError(
  error: unknown,
  conversationId: string,
  advancementSessionId: string,
): unknown {
  const admissionError = sessionAgentTurnAdmissionRpcError(
    error,
    conversationId,
  );
  if (admissionError) return admissionError;
  if (!(error instanceof AdvancementApplicationError)) return error;
  if (error.code === "conversation-not-found") {
    return RpcErrors.notFound(`Session not found: ${conversationId}`);
  }
  if (error.code === "conversation-busy") {
    return RpcErrors.busy(
      "Conversation is busy; confirm the Rubric after the current turn completes",
    );
  }
  const sessionId = error.advancementSessionId ?? advancementSessionId;
  if (error.code === "advancement-session-not-found") {
    return new Error(`AdvancementController: session "${sessionId}" not found`);
  }
  if (error.code === "not-awaiting-rubric-confirmation") {
    return new Error(
      `AdvancementController: session "${sessionId}" is not awaiting rubric confirmation`,
    );
  }
  if (error.code === "pending-rubric-draft-missing") {
    return new Error(
      `AdvancementController: session "${sessionId}" has no pending rubric draft`,
    );
  }
  return new Error(error.message);
}

function mapAdvancementRubricCancellationError(
  error: unknown,
  conversationId: string,
  advancementSessionId: string,
): unknown {
  const admissionError = sessionAgentTurnAdmissionRpcError(
    error,
    conversationId,
  );
  if (admissionError) return admissionError;
  if (!(error instanceof AdvancementApplicationError)) return error;
  if (error.code === "conversation-not-found") {
    return RpcErrors.notFound(`Session not found: ${conversationId}`);
  }
  if (error.code === "conversation-busy") {
    return RpcErrors.busy(
      "Conversation is busy; cancel the Rubric after the current turn completes",
    );
  }
  const sessionId = error.advancementSessionId ?? advancementSessionId;
  if (error.code === "advancement-session-not-found") {
    return new Error(`AdvancementController: session "${sessionId}" not found`);
  }
  if (error.code === "not-awaiting-rubric-confirmation") {
    return new Error(
      `AdvancementController: session "${sessionId}" is not awaiting rubric confirmation`,
    );
  }
  return new Error(error.message);
}

async function queryConversationIdentityExists(
  server: ServerContext,
  conversationId: string,
): Promise<boolean> {
  if (!server.productApi?.supports(CONVERSATION_IDENTITY_EXISTS_QUERY)) {
    return false;
  }
  return (
    await server.productApi.query(CONVERSATION_IDENTITY_EXISTS_QUERY, {
      kind: "identity-exists",
      conversationId,
    })
  ).exists;
}

function projectConversationEntry(
  entry: ConversationDirectoryEntry,
): SessionConversationEntry {
  return {
    conversationId: entry.conversationId,
    name: entry.name,
    createdAt: entry.createdAt,
    lastActiveAt: entry.lastActiveAt,
    active: entry.active,
    busy: entry.busy,
    observerCount: entry.observerCount,
    pendingCount: entry.pendingCount,
    ...(entry.advancement ? { advancement: entry.advancement } : {}),
    ...(entry.advancementPreparing ? { advancementPreparing: true } : {}),
  };
}

function mapConversationApplicationError(
  error: unknown,
  operation: "history" | "rename",
  conversationId: string,
): unknown {
  if (!(error instanceof ConversationApplicationError)) return error;
  if (error.code === "not-found") {
    return RpcErrors.notFound(`Session not found: ${conversationId}`);
  }
  if (operation === "rename") {
    return RpcErrors.invalidParams(
      "session.rename requires non-empty 'name'",
    );
  }
  if (error.message.includes("cursor")) {
    return RpcErrors.invalidParams(
      "session.history 'before' must be { shardId: string, runIndex: number }",
    );
  }
  return RpcErrors.invalidParams(
    "session.history 'limit' must be a positive integer",
  );
}

function mapConversationTaskListApplicationError(
  error: unknown,
  _conversationId: string,
): unknown {
  if (!(error instanceof ConversationApplicationError)) return error;
  const data = error.reason ? { reason: error.reason } : undefined;
  if (error.code === "not-found") {
    return new RpcAppError(
      RPC_ERROR_CODES.NOT_FOUND,
      "当前可用会话中没有这个对话，请从列表中重新选择。",
      data,
    );
  }
  if (error.code === "busy") {
    return new RpcAppError(
      RPC_ERROR_CODES.BUSY,
      error.reason === "task-list-busy"
        ? error.message
        : "当前对话仍在收尾或处理其他操作，请稍后再试。",
      data,
    );
  }
  return RpcErrors.invalidParams(
    "session.taskListUpdate requires 'action' of kind add{content} or done{token}",
  );
}

function mapConversationCompactApplicationError(
  error: unknown,
  _conversationId: string,
): unknown {
  if (!(error instanceof ConversationApplicationError)) return error;
  const data = error.reason ? { reason: error.reason } : undefined;
  if (error.code === "not-found") {
    return new RpcAppError(
      RPC_ERROR_CODES.NOT_FOUND,
      "当前可用会话中没有这个对话，请从列表中重新选择。",
      data,
    );
  }
  if (error.code === "busy") {
    return new RpcAppError(
      RPC_ERROR_CODES.BUSY,
      error.reason === "compact-unavailable" || error.reason === "compact-busy"
        ? error.message
        : "当前对话仍在收尾或处理其他操作，请稍后再试。",
      data,
    );
  }
  if (error.code === "unsupported") {
    return new RpcAppError(
      RPC_ERROR_CODES.INTERNAL_ERROR,
      "当前运行环境不支持手动压缩上下文。",
      data,
    );
  }
  return RpcErrors.invalidParams("session.compact requires 'conversationId'");
}

function mapConversationUsageApplicationError(
  error: unknown,
  operation: "context-budget" | "usage",
  conversationId: string,
): unknown {
  if (!(error instanceof ConversationApplicationError)) return error;
  if (error.code === "not-found") {
    return RpcErrors.notFound(`Session not found: ${conversationId}`);
  }
  if (error.code === "unsupported") {
    return new RpcAppError(
      RPC_ERROR_CODES.INTERNAL_ERROR,
      operation === "context-budget"
        ? "Runtime does not support context budget inspection"
        : "Runtime does not support usage inspection",
    );
  }
  return RpcErrors.invalidParams(
    operation === "context-budget"
      ? "session.contextBudget requires 'conversationId'"
      : "session.usage requires 'conversationId'",
  );
}

function mapConversationSecurityApplicationError(
  error: unknown,
  conversationId: string,
): unknown {
  if (!(error instanceof ConversationApplicationError)) return error;
  if (error.code === "not-found") {
    return RpcErrors.notFound(`Session not found: ${conversationId}`);
  }
  if (error.code === "unsupported") {
    return new RpcAppError(
      RPC_ERROR_CODES.INTERNAL_ERROR,
      "Runtime does not support security inspection",
    );
  }
  return RpcErrors.invalidParams(
    "session.security requires 'conversationId'",
  );
}

function mapConversationRunControlError(
  error: unknown,
  operation: "abort" | "resolve",
  conversationId: string,
): unknown {
  if (!(error instanceof ConversationApplicationError)) return error;
  if (operation === "abort") {
    if (error.code === "not-found") {
      return RpcErrors.notFound(
        `Session not found or no in-flight turn / pending message: ${conversationId}`,
      );
    }
    switch (error.reason) {
      case "abort-run-without-operation":
        return RpcErrors.invalidParams(
          "session.abort requires 'requestId' when 'runId' is present",
        );
      case "abort-operation-required":
        return RpcErrors.invalidParams(
          "session.abort requires a stable 'requestId' while durable execution is enabled",
        );
      case "abort-run-required":
        return RpcErrors.invalidParams(
          "session.abort requires an authoritative 'runId' while durable execution is enabled",
        );
      case "control-identity-invalid":
      case "surface-caller-invalid":
        return RpcErrors.invalidParams(
          "session.abort control identity is invalid",
        );
      default:
        return RpcErrors.invalidParams(error.message);
    }
  }
  return RpcErrors.invalidParams("session.resolve params are invalid");
}

function mapConversationResumeApplicationError(
  error: unknown,
  conversationId: string,
): unknown {
  if (!(error instanceof ConversationApplicationError)) return error;
  if (error.code === "not-found") {
    return RpcErrors.notFound(`Session not found: ${conversationId}`);
  }
  return RpcErrors.invalidParams(
    "session.resume requires non-empty 'conversationId'",
  );
}

function mapConversationClearApplicationError(
  error: unknown,
  conversationId: string,
): unknown {
  if (error instanceof ConversationCommittedLifecyclePendingError) {
    return new RpcAppError(
      RPC_ERROR_CODES.INTERNAL_ERROR,
      "清空对话请求已记录，尚未完成同步；完成前暂不接纳新消息，可稍后核对状态。",
      {
        lifecycleStage: error.pending.stage,
        mutation: error.pending.mutation,
        conversationId: error.pending.conversationId,
        operationId: error.pending.operationId,
        diagnostic: failureDiagnostic(error.cause ?? error),
      },
    );
  }
  if (!(error instanceof ConversationApplicationError)) return error;
  if (error.code === "not-found") {
    return RpcErrors.notFound(`Session not found: ${conversationId}`);
  }
  if (error.code === "busy") {
    return new RpcAppError(
      RPC_ERROR_CODES.BUSY,
      error.reason === "active-turn"
        ? "当前对话仍有运行中的工作，请先中止或等待完成后再清空。"
        : "当前对话正在处理其他操作或同步状态，请稍后重试，或先停止当前运行后再清空。",
    );
  }
  return RpcErrors.invalidParams(
    error.message.includes("stable operation")
      ? "session.clear requires a stable 'requestId' while durable execution is enabled"
      : "session.clear request identity is invalid",
  );
}

function mapConversationDeleteApplicationError(
  error: unknown,
  conversationId: string,
): unknown {
  if (error instanceof ConversationCommittedLifecyclePendingError) {
    return new RpcAppError(
      RPC_ERROR_CODES.INTERNAL_ERROR,
      "删除对话请求已记录，尚未完成同步；可稍后核对状态。",
      {
        lifecycleStage: error.pending.stage,
        mutation: error.pending.mutation,
        conversationId: error.pending.conversationId,
        operationId: error.pending.operationId,
        diagnostic: failureDiagnostic(error.cause ?? error),
      },
    );
  }
  if (!(error instanceof ConversationApplicationError)) return error;
  if (error.code === "not-found") {
    return RpcErrors.notFound(`Session not found: ${conversationId}`);
  }
  if (error.code === "busy") {
    return new RpcAppError(
      RPC_ERROR_CODES.BUSY,
      error.reason === "active-turn"
        ? "当前对话仍有运行中的工作，请先中止或等待完成后再删除。"
        : "当前对话正在处理其他操作或同步状态，请稍后重试，或先停止当前运行后再删除。",
    );
  }
  return RpcErrors.invalidParams(
    error.message.includes("stable operation")
      ? "session.delete requires a stable 'requestId' while durable execution is enabled"
      : "session.delete request identity is invalid",
  );
}
