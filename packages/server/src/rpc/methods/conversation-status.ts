import { Buffer } from "node:buffer";
import type { ToolOutputRequest } from "@zhixing-ai/core/contracts";
import { isToolOutputRef } from "@zhixing-ai/core/types";
import { isProtocolIdentifier } from "@zhixing-ai/core/protocol";
import type { ConversationRecoveryRequest } from '@zhixing-ai/core/contracts';
import { RpcErrors, type MethodEntry } from "../handlers.js";

export function parseConversationRecoveryRequest(raw: unknown): ConversationRecoveryRequest | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !('mode' in raw)) return undefined;
  const value = raw as Record<string, unknown>;
  const fail = (): never => { throw RpcErrors.invalidParams('对话恢复分页游标无效。'); };
  const object = (item: unknown): Record<string, unknown> => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return fail();
    return item as Record<string, unknown>;
  };
  const integer = (item: unknown): boolean => typeof item === 'number' && Number.isSafeInteger(item) && item >= 0;
  const keys = (item: Record<string, unknown>, allowed: readonly string[]): boolean => Object.keys(item).every(key => allowed.includes(key));
  const checkpoint = (item: unknown): void => {
    const point = object(item);
    if (!keys(point, ['logId', 'lsn', 'frameEndOffset', 'prefixDigest']) || !isProtocolIdentifier(point.logId) ||
        !integer(point.lsn) || !integer(point.frameEndOffset) || typeof point.prefixDigest !== 'string' || point.prefixDigest.length > 128) fail();
  };
  if (value.mode === 'context' || value.mode === 'control-targets') {
    if (!keys(value, ['mode', 'conversationId']) || !isProtocolIdentifier(value.conversationId)) fail();
    return value as unknown as ConversationRecoveryRequest;
  }
  if (value.mode === 'completion') {
    if (!keys(value, ['mode', 'conversationId', 'runId', 'ownerEpoch']) || !isProtocolIdentifier(value.conversationId) ||
      !isProtocolIdentifier(value.runId) || value.ownerEpoch !== undefined && (!integer(value.ownerEpoch) || value.ownerEpoch === 0)) fail();
    return value as unknown as ConversationRecoveryRequest;
  }
  if (value.mode === 'body-page') {
    if (!keys(value, ['mode', 'conversationId', 'cursor', 'direction', 'runId', 'includeInputs', 'finalReply']) || !isProtocolIdentifier(value.conversationId) ||
      value.includeInputs !== undefined && value.includeInputs !== true || value.runId !== undefined && !isProtocolIdentifier(value.runId) || value.direction !== undefined && !['forward', 'reverse'].includes(value.direction as string)) fail();
    if (value.cursor !== undefined) {
      const cursor = object(value.cursor);
      if (!keys(cursor, ['conversationId', 'ownerEpoch', 'clearId', 'revision', 'message', 'block', 'offset', 'history']) || cursor.conversationId !== value.conversationId ||
          !integer(cursor.ownerEpoch) || cursor.ownerEpoch === 0 || !integer(cursor.revision) || !integer(cursor.offset) ||
          ['message', 'block'].some(key => !integer(cursor[key]) && cursor[key] !== -1) || cursor.clearId !== undefined && !isProtocolIdentifier(cursor.clearId)) fail();
    }
    if (value.cursor && object(value.cursor).history !== undefined) {
      const history = object(object(value.cursor).history);
      if (!keys(history, ['key', 'throughLsn', 'after']) || typeof history.key !== 'string' || !/^[01]:[0-9]{16}:[0-9]{16}$/.test(history.key) ||
          !integer(history.throughLsn) || history.after !== undefined && history.after !== true) fail();
    }
    if (value.finalReply !== undefined && (value.finalReply !== true || !value.runId ||
        value.includeInputs !== undefined || value.cursor !== undefined || value.direction !== undefined)) fail();
    if (value.direction === 'forward' && (!value.cursor || object(object(value.cursor).history ?? {}).after)) fail();
    return value as unknown as ConversationRecoveryRequest;
  }
  if (value.mode === 'run-facts') {
    if (!keys(value, ['mode', 'conversationId', 'runIds', 'historyThroughInputLsn']) || !isProtocolIdentifier(value.conversationId) || !Array.isArray(value.runIds) ||
        value.runIds.length === 0 || value.runIds.length > 32 || value.runIds.some(id => !isProtocolIdentifier(id)) || !integer(value.historyThroughInputLsn)) fail();
    return value as unknown as ConversationRecoveryRequest;
  }
  if (value.mode === 'run-outcomes') {
    if (!keys(value, ['mode', 'conversationId', 'runIds']) || !isProtocolIdentifier(value.conversationId) || !Array.isArray(value.runIds) ||
        value.runIds.length === 0 || value.runIds.length > 32 || value.runIds.some(id => !isProtocolIdentifier(id))) fail();
    return value as unknown as ConversationRecoveryRequest;
  }
  if (!['control-page', 'input-page'].includes(value.mode as string) || !isProtocolIdentifier(value.conversationId) ||
      !keys(value, value.mode === 'input-page' ? ['mode', 'conversationId', 'runId', 'cursor'] : ['mode', 'conversationId', 'cursor', 'historyRunIds', 'historyThrough'])) fail();
  if (value.historyThrough !== undefined) { checkpoint(value.historyThrough); if (value.cursor !== undefined) fail(); }
  if (value.historyRunIds !== undefined && (!Array.isArray(value.historyRunIds) || value.historyRunIds.length > 4 ||
      value.historyRunIds.some(id => !isProtocolIdentifier(id)) || value.cursor !== undefined)) fail();
  if (value.mode === 'input-page' && !isProtocolIdentifier(value.runId)) fail();
  if (value.cursor !== undefined) {
    const cursor = object(value.cursor);
    const fields = value.mode === 'control-page' ? ['after', 'item', 'baseItem', 'historyThroughCommitRevision', 'historyThroughInputLsn', 'current'] : ['runId', 'position', 'part', 'offset', 'contentOffset', 'inputKey', 'imported'];
    if (!keys(cursor, ['conversationId', 'ownerEpoch', 'clearedThroughLsn', 'clearId', 'baseId', 'upper', ...fields]) || cursor.conversationId !== value.conversationId ||
        !integer(cursor.ownerEpoch) || cursor.ownerEpoch === 0 || !integer(cursor.clearedThroughLsn)) fail();
    for (const key of ['clearId', 'baseId', 'inputKey']) if (cursor[key] !== undefined && !isProtocolIdentifier(cursor[key])) fail();
    if (cursor.imported !== undefined && cursor.imported !== true) fail();
    checkpoint(cursor.upper);
    if (value.mode === 'control-page') {
      checkpoint(cursor.after); if (!integer(cursor.item) || !integer(cursor.baseItem) || (cursor.historyThroughCommitRevision !== undefined && !integer(cursor.historyThroughCommitRevision)) || (cursor.historyThroughInputLsn !== undefined && !integer(cursor.historyThroughInputLsn))) fail();
      if (cursor.current !== undefined) {
        const current = object(cursor.current);
        if (!keys(current, ['after']) || cursor.historyThroughInputLsn === undefined || current.after !== undefined && (typeof current.after !== 'string' || current.after.length > 4096)) fail();
      }
    }
    else if (cursor.runId !== value.runId || ['position', 'part', 'offset', 'contentOffset'].some(key => !integer(cursor[key]))) fail();
  }
  return value as unknown as ConversationRecoveryRequest;
}

/** 单对话查询沿现有 session 路由选 Owner；游标是水位，不是 hasMore 标志。 */
export function parseConversationStatusRequest(raw: unknown): {
  conversationId: string;
  runId: string;
  afterStatusRevision: number;
}[] {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw RpcErrors.invalidParams("运行状态查询格式无效。");
  }
  const params = raw as Record<string, unknown>;
  if (!isProtocolIdentifier(params.conversationId) || !Array.isArray(params.cursors) ||
      params.cursors.length === 0 || params.cursors.length > 64 ||
      Object.keys(params).some(key => key !== "conversationId" && key !== "cursors")) {
    throw RpcErrors.invalidParams("运行状态查询需要对话标识及 1 至 64 个游标。");
  }
  const seen = new Set<string>();
  const conversationId = params.conversationId;
  return params.cursors.map(value => {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw RpcErrors.invalidParams("运行状态游标无效。");
    }
    const cursor = value as Record<string, unknown>;
    if (!isProtocolIdentifier(cursor.runId) || typeof cursor.afterStatusRevision !== "number" ||
        !Number.isSafeInteger(cursor.afterStatusRevision) || cursor.afterStatusRevision < 0 ||
        Object.keys(cursor).some(key => key !== "runId" && key !== "afterStatusRevision") ||
        seen.has(cursor.runId)) {
      throw RpcErrors.invalidParams("运行状态游标无效或重复。");
    }
    seen.add(cursor.runId);
    return { conversationId, runId: cursor.runId, afterStatusRevision: cursor.afterStatusRevision };
  });
}

function validOutputRequest(raw: unknown): raw is ToolOutputRequest {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const {run, index, page} = raw as ToolOutputRequest;
  if (!Number.isSafeInteger(index) || index < 0 || !run ||
      Object.keys(raw).some(key => !["run","index","page"].includes(key))) return false;
  if (run.execution === "conversation") {
    if (!isProtocolIdentifier(run.conversationId) || !isProtocolIdentifier(run.runId) ||
        !Number.isSafeInteger(run.ownerEpoch) || run.ownerEpoch < 1) return false;
  } else if (run.execution === "job") {
    if (!isProtocolIdentifier(run.taskId) || !isProtocolIdentifier(run.jobRunId) ||
        !Number.isSafeInteger(run.anchorEpoch) || run.anchorEpoch < 1) return false;
  } else return false;
  if (Object.keys(run).length !== 4) return false;
  return page === undefined || (!!page && Object.keys(page).length === 3 && isToolOutputRef(page.ref) &&
    Number.isSafeInteger(page.offset) && page.offset >= 0 && page.offset < page.ref.totalBytes &&
    Number.isSafeInteger(page.limit) && page.limit > 0 && page.limit <= 64 * 1024);
}

export function parseToolOutputRequest(raw: unknown): ToolOutputRequest {
  if (!validOutputRequest(raw)) throw RpcErrors.invalidParams("需要原运行和有效的输出页");
  return raw;
}

export async function readSessionToolOutput(
  request: ToolOutputRequest,
  read: import("../../context.js").ServerInfoRuntimeBinding["readToolOutput"],
) {
  if (!read) throw RpcErrors.unauthorized("当前连接无权读取原件");
  try {
    const {bytes, ...entry} = await read(request);
    return {...entry, ...(bytes && {offset:request.page!.offset,base64:Buffer.from(bytes).toString("base64")})};
  } catch {
    throw RpcErrors.notFound("当前主体不能读取该原件，或原件已不可用");
  }
}

export function buildSessionToolOutputMethod(): MethodEntry {
  return {
    name:"session.toolOutput", requiresAuth:true, requiresCurrentSurface:true,
    handler: (raw,ctx) => readSessionToolOutput(parseToolOutputRequest(raw), ctx.server.serverInfoRuntime?.readToolOutput),
  };
}

export function buildSessionStatusHistoryMethod(): MethodEntry {
  return {
    name: "session.statusHistory",
    requiresAuth: true,
    async handler(raw, ctx) {
      const recovery = parseConversationRecoveryRequest(raw);
      if (recovery) {
        const read = ctx.server.serverInfoRuntime?.conversationRecovery;
        if (!read) throw RpcErrors.busy('对话恢复记录暂不可读取，请稍后重试。');
        return read(recovery);
      }
      const requests = parseConversationStatusRequest(raw);
      const read = ctx.server.serverInfoRuntime?.conversationStatus;
      if (!read) throw RpcErrors.busy("对话运行状态暂不可读取，请稍后重试。");
      return read(requests);
    },
  };
}
