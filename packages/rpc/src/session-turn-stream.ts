/**
 * 会话 turn 主输出流投影。
 *
 * ConversationManager / runTurnWithCommit 管会话事实;这里只管把一次 turn 的
 * 运行产出按 session wire 协议推给同会话 observer。RPC、飞书、后续其它
 * 接入面复用同一投影语义,避免入口各自消费 generator 后产生漂移。
 */

import {
  finalReplyIndex,
  type RunResult,
} from "@zhixing-ai/core/types";
import {
  type UserTurnInput,
  userTurnInputFromText,
} from "@zhixing-ai/core/types";
import type {
  ConversationManager,
  ManagedSession,
} from "@zhixing-ai/owner-kernel/conversation-manager";
import type { RunTurnOptions } from "@zhixing-ai/owner-kernel/types";
import type { ExplicitEnvironmentSelection } from "@zhixing-ai/core/contracts";
import { projectSessionYield } from "./session-presentation.js";
import { runTurnWithCommit, type RunTurnHooks } from "@zhixing-ai/owner-kernel/run-turn";
import {
  SESSION_NOTIFICATIONS,
  toWireAgentResult,
  type SessionCompletePayload,
  type SessionDeltaPayload,
} from "./session-wire.js";

export type SessionTurnNotify = (method: string, params: unknown) => void;

export type ProjectedSessionTurnResult =
  | { kind: "settled"; runResult: RunResult }
  | { kind: "aborted" }
  | { kind: "error"; error: unknown };

interface ProjectSessionTurnBaseOptions {
  readonly manager: ConversationManager;
  readonly managed: ManagedSession;
  readonly turnId: string;
  readonly runOptions?: RunTurnOptions;
  readonly hooks?: RunTurnHooks;
  readonly environment?: ExplicitEnvironmentSelection;
  readonly notify: SessionTurnNotify;
  /** Only the Server-owned observer transport may receive presentation candidates. */
  readonly presentation?: 'server-bounded';
  readonly abortSignal?: AbortSignal;
  readonly onPostTurnControlIntent?: (
    control: NonNullable<RunResult["pendingPostTurnControl"]>,
  ) => void;
}

export type ProjectSessionTurnOptions = ProjectSessionTurnBaseOptions &
  (
    | { readonly text: string; readonly input?: never }
    | { readonly input: UserTurnInput; readonly text?: never }
  );

export async function projectSessionTurn(
  opts: ProjectSessionTurnOptions,
): Promise<ProjectedSessionTurnResult> {
  const conversationId = opts.managed.conversationId;
  const input = toProjectSessionTurnInput(opts);

  try {
    const gen = runTurnWithCommit(
      opts.manager,
      conversationId,
      input,
      opts.runOptions,
      opts.hooks,
      opts.environment,
    );

    while (true) {
      const iter = await gen.next();
      if (iter.done) {
        const runResult = iter.value;
        if (runResult.agentResult.reason === "completed" && runResult.pendingPostTurnControl) {
          opts.onPostTurnControlIntent?.(runResult.pendingPostTurnControl);
        }
        const reply = runResult.agentResult.reason === "completed" ? finalReplyIndex(runResult.runRecord.messages) : -1;
        opts.notify(SESSION_NOTIFICATIONS.complete, {
          ...(reply > 0 && { reply }),
          conversationId,
          sessionId: conversationId,
          turnId: opts.turnId,
          result: toWireAgentResult(runResult.agentResult),
          ...(runResult.publishConflicts && runResult.publishConflicts > 0
            ? { publishConflicts: runResult.publishConflicts }
            : {}),
        } satisfies SessionCompletePayload);
        try {
          await opts.manager.publishPendingFinals(conversationId);
        } catch (error) {
          opts.hooks?.onFinalPublishFailure?.(error, runResult);
        }
        return { kind: "settled", runResult };
      }

      opts.notify(SESSION_NOTIFICATIONS.delta, {
        conversationId,
        sessionId: conversationId,
        turnId: opts.turnId,
        delta: projectSessionYield(iter.value, opts.presentation === 'server-bounded'),
      } satisfies SessionDeltaPayload);
    }
  } catch (err) {
    if (opts.abortSignal?.aborted) return { kind: "aborted" };

    const message = err instanceof Error ? err.message : String(err);
    opts.notify(SESSION_NOTIFICATIONS.complete, {
      conversationId,
      sessionId: conversationId,
      turnId: opts.turnId,
      result: {
        reason: "error",
        error: { name: "RuntimeError", message },
        usage: { inputTokens: 0, outputTokens: 0 },
      },
    } satisfies SessionCompletePayload);
    return { kind: "error", error: err };
  }
}

function toProjectSessionTurnInput(opts: ProjectSessionTurnOptions): UserTurnInput {
  if (opts.input !== undefined) return opts.input;
  if (opts.text !== undefined) return userTurnInputFromText(opts.text);
  throw new Error("projectSessionTurn requires text or input");
}
