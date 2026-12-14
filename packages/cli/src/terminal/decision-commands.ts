import type { ConversationController } from '../runtime/conversation-controller.js';
import type { RpcManagementFacade } from '../runtime/rpc-management-facade.js';
import type { CliWriter } from '../screen/cli-writer.js';
import type { SessionSecurityResult } from '@zhixing-ai/rpc';
import { handleSecurityCommand, handleTrustCommand } from '../security/commands.js';
import { securityOverview, securityRulesDetail } from '../security/security-summary.js';
import { advancementDetailSummary, renderAdvancementEmptyLine } from '../advancement-presentation.js';
import { stripAnsi } from '../tui/ansi.js';
import { boundedControlProjection } from '../runtime/control-projection.js';
import { chooseTerminalSelection, type TerminalSelectionPort } from './selection.js';

export type TerminalDecisionController = Pick<ConversationController<string>, 'advancementDetail' | 'uncertainRuns' | 'resolveUncertain'> & {
  readonly current: { readonly conversationId: string; readonly name?: string };
};
export interface TerminalDecisionScope {
  readonly controller: TerminalDecisionController;
  readonly conversationId: string;
  readonly signal: AbortSignal;
  /** Required after every await and immediately before a rubric mutation. */
  assertCurrent(): void;
}
export interface TerminalDecisionResult {
  readonly title: string;
  readonly message: string;
  readonly error?: boolean;
}
export interface TerminalDecisionOptions {
  /** Return undefined while disconnected; invalidate on every context/connection generation change. */
  readonly controller: () => TerminalDecisionController | undefined;
  readonly management: Pick<RpcManagementFacade, 'trustList' | 'trustRevoke' | 'trustOtherScopes' | 'securityStatus'>;
  readonly signal: AbortSignal;
  readonly choose: TerminalSelectionPort;
  readonly publish: (result: TerminalDecisionResult) => Promise<void>;
  /** The existing rubric loop remains the owner of drafts, acceptance and T01–T06. */
  readonly resumeRubric: (scope: TerminalDecisionScope) => Promise<void>;
}
export const TERMINAL_DECISION_COMMANDS = ['trust', 'security', 'advancement', 'resolve'] as const;
const RESULT_BYTES = 256 * 1024;
class ExpiredDecision extends Error { constructor() { super('页面或对话已变化，请重新打开后操作。'); } }

/** Lazily loaded Node adapter. It owns one decision operation, never a business
 * rule, confirmation broker, current conversation, renderer or stdin listener. */
export class TerminalDecisionCommands {
  #generation = 0;
  #running = false;
  #abort?: AbortController;
  constructor(readonly options: TerminalDecisionOptions) {}

  invalidate(): void { ++this.#generation; this.#abort?.abort(new ExpiredDecision()); }

  async run(name: string, argument = ''): Promise<void> {
    if (!TERMINAL_DECISION_COMMANDS.some(command => command === name)) throw Error('未知决策命令。');
    if (typeof argument !== 'string' || Buffer.byteLength(argument) > 8192) throw Error('命令参数过长。');
    if (this.#running) throw Error('另一个决策页面尚未结束。');
    const controller = this.options.controller();
    if (!controller || this.options.signal.aborted) throw Error('连接不可用，请重新连接后操作。');
    const generation = ++this.#generation, conversationId = controller.current.conversationId;
    const abort = new AbortController(); this.#abort = abort; this.#running = true;
    const scope: TerminalDecisionScope = {
      controller, conversationId, signal: AbortSignal.any([this.options.signal, abort.signal]),
      assertCurrent: () => {
        if (generation !== this.#generation || scope.signal.aborted || this.options.controller() !== controller ||
            controller.current.conversationId !== conversationId) throw new ExpiredDecision();
      },
    };
    const choose: TerminalSelectionPort = async page => {
      scope.assertCurrent();
      const response = await this.options.choose(page);
      scope.assertCurrent(); return response;
    };
    try {
      // 安全状态的概览与规则说明是结构化信息页（语义投影见 security-summary.ts）；help 仍是文字页
      if (name === 'security' && argument.trim().split(/\s+/)[0]?.toLowerCase() !== 'help') {
        await securityPages(this.options, argument, scope, choose);
        return;
      }
      if (name === 'security' || name === 'trust') {
        const collected = collectText(scope);
        const succeeded = name === 'security' ? await handleSecurityCommand(argument, {
          writer: collected.writer, framed: false,
          status: async () => {
            scope.assertCurrent();
            const result = await this.options.management.securityStatus(conversationId);
            scope.assertCurrent(); return boundedControlProjection(result, 1024 * 1024);
          },
        }) : await handleTrustCommand(argument, {
          writer: collected.writer,
          listRules: async () => {
            scope.assertCurrent();
            const result = await this.options.management.trustList(conversationId);
            scope.assertCurrent(); return boundedControlProjection(result, 1024 * 1024);
          },
          revokeRule: async id => {
            // A typed revoke also checks current authority membership; candidate
            // revocation additionally uses TerminalTrustCandidates' retained row.
            scope.assertCurrent();
            const rules = await this.options.management.trustList(conversationId);
            scope.assertCurrent(); boundedControlProjection(rules, 1024 * 1024);
            if (!rules.some(rule => rule.id === id)) return false;
            scope.assertCurrent();
            const revoked = await this.options.management.trustRevoke(id, conversationId);
            scope.assertCurrent(); return revoked;
          },
          listOtherScopes: async after => {
            scope.assertCurrent();
            const page = await this.options.management.trustOtherScopes(conversationId, after);
            scope.assertCurrent(); return boundedControlProjection(page, 1024 * 1024);
          },
          revokeRuleIn: async (id, context) => {
            scope.assertCurrent();
            const revoked = await this.options.management.trustRevoke(id, conversationId, context);
            scope.assertCurrent(); return revoked;
          },
        });
        scope.assertCurrent();
        const title = name === 'trust' ? '信任规则' : '安全状态';
        if (!succeeded) {
          await this.options.publish({ title, message: collected.lines.join('\n'), error: true });
          return;
        }
        await chooseTerminalSelection({ title,
          body: collected.lines, options: [{ value: 'done', label: '返回输入', dismiss: true }] }, choose);
        return;
      }
      if (name === 'advancement') {
        const detail = await controller.advancementDetail();
        scope.assertCurrent(); boundedControlProjection(detail, RESULT_BYTES);
        if (detail.conversationId !== conversationId) throw Error('推进详情的对话身份不一致，请重新读取。');
        // 有记录时是分节信息页（按页拆分，整体容量由分页上界守住）；没有记录时沿用原来的一句话页面
        const summary = advancementDetailSummary(detail);
        const pending = detail.detail?.status === 'awaiting-rubric-confirmation';
        // 页头注明是哪个对话的推进：标题不含对象，空态与结果只说“有没有、是什么”
        const conversation = controller.current.name ? `对话：${controller.current.name}` : undefined;
        const selected = await chooseTerminalSelection({
          title: '任务推进', ...(summary ? { summary } : { body: [plainText(renderAdvancementEmptyLine(RESULT_BYTES))] }),
          options: [...(pending ? [{ value: 'resume', label: '继续确认任务', description: '查看、修改、确认、直接执行或取消原任务' }] : []),
            { value: 'done', label: '返回输入', dismiss: true }],
        }, page => choose(conversation ? { ...page, chromeDescription: conversation } : page));
        if (selected?.kind === 'selected' && selected.value === 'resume') {
          scope.assertCurrent(); await this.options.resumeRubric(scope); scope.assertCurrent();
        }
        return;
      }
      const pending = await controller.uncertainRuns();
      scope.assertCurrent(); boundedControlProjection(pending, 1024 * 1024);
      if (!pending.length) {
        await this.options.publish({ title: '处理待确认结果', message: '当前对话没有结果待确认的运行。' }); return;
      }
      for (const notice of pending) {
        scope.assertCurrent();
        if (notice.ref.conversationId !== conversationId) throw Error('待确认运行的对话身份不一致，请重新读取。');
        const selected = await chooseTerminalSelection({
          id: `resolve:${notice.ref.runId}`, title: '处理结果待确认的运行',
          body: [`时间：${new Date(notice.at).toLocaleString()}`, '这次运行的最终结果尚未确认，文件修改等操作可能已经发生。',
            '结束运行不会撤销已有操作；重新执行可能产生重复效果。'],
          options: [
            { value: 'return', label: '暂不处理', tone: 'muted' },
            { value: 'user-abandoned', label: '结束这次运行', description: '保留已有操作，不再执行本轮', tone: 'primary' },
            { value: 'user-verified-writer-stopped', label: '我已核实本轮所有旧操作都无法再写入', description: '仅在最终提交已被封住，或写者已终止且在途提交均已排尽时选择。解除冲突保护，保留待核实结果。', tone: 'danger' },
            { value: 'user-verified-side-effects', label: '我已检查已有操作，结束本轮', description: '记录已核实的裁决，不重做操作' },
            { value: 'user-retry-acknowledged', label: '接受重复风险，重新执行', description: '仅在确认可以重复操作后选择', tone: 'danger' },
          ], initialValue: 'return', submitLabel: '确认', cancelLabel: '返回',
        }, choose);
        if (!selected || selected.kind === 'cancelled' || selected.value === 'return') return;
        scope.assertCurrent();
        await controller.resolveUncertain(notice, selected.value);
        scope.assertCurrent();
        await this.options.publish({ title: '处理待确认结果', message: selected.value === 'user-verified-writer-stopped'
          ? '已核实旧操作无法再写入。历史结果仍待确认，本轮没有重跑。' : selected.value === 'user-retry-acknowledged'
          ? '已提交重新执行。' : '本次运行已结束，可以继续对话。' });
      }
    } catch (error) {
      // A completed old request cannot display into, or act in, a successor page.
      try { scope.assertCurrent(); } catch { return; }
      await this.options.publish({ title: '操作暂未完成', error: true,
        message: `${plainText(error instanceof Error ? error.message : String(error)).slice(0, 1024)}\n请刷新核对当前状态；不会自动重试或撤销已经提交的操作。` });
    } finally {
      abort.abort(); if (this.#abort === abort) this.#abort = undefined; this.#running = false;
    }
  }
}

/** /security 概览与规则说明。读取失败如实显示失败，不当作零记录；页面或对话变化照常作废。
 *  概览默认选中“返回输入”；说明页返回（或 Esc）回到概览，/security rules 直接打开说明页、返回即结束 */
async function securityPages(options: TerminalDecisionOptions, argument: string, scope: TerminalDecisionScope, choose: TerminalSelectionPort): Promise<void> {
  let snapshot: SessionSecurityResult;
  try {
    scope.assertCurrent();
    const result = await options.management.securityStatus(scope.conversationId);
    scope.assertCurrent(); snapshot = boundedControlProjection(result, 1024 * 1024);
  } catch (error) {
    if (error instanceof ExpiredDecision) throw error;
    await options.publish({ title: '安全状态', message: `安全状态不可用：${plainText(error instanceof Error ? error.message : String(error))}`, error: true });
    return;
  }
  const overview = securityOverview(snapshot), rules = securityRulesDetail(snapshot);
  const direct = argument.trim().split(/\s+/)[0]?.toLowerCase() === 'rules';
  for (let page: 'overview' | 'rules' = direct ? 'rules' : 'overview'; ;) {
    if (page === 'rules') {
      const result = await chooseTerminalSelection({ title: '规则说明', summary: rules,
        options: [{ value: 'back', label: direct ? '返回输入' : '返回安全状态', dismiss: true }] }, choose);
      if (direct || !result || (result.kind === 'cancelled' && result.cause !== 'escape')) return;
      page = 'overview'; continue;
    }
    const result = await chooseTerminalSelection({ title: '安全状态', summary: overview, initialValue: 'done',
      options: [{ value: 'done', label: '返回输入', dismiss: true }, { value: 'rules', label: '查看规则说明' }] }, choose);
    if (result?.kind !== 'selected' || result.value !== 'rules') return;
    page = 'rules';
  }
}

function plainText(text: string): string {
  return stripAnsi(text).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/gu, ' ');
}
function collectText(scope: TerminalDecisionScope): { writer: CliWriter; lines: string[] } {
  const lines: string[] = []; let bytes = 0;
  const line = (value: string) => {
    scope.assertCurrent();
    if (Buffer.byteLength(value) > RESULT_BYTES - bytes) throw Error('结果超过当前展示容量，请缩小请求后重试。');
    const text = plainText(value); bytes += Buffer.byteLength(text) + 64;
    if (bytes > RESULT_BYTES) throw Error('结果超过当前展示容量，请缩小请求后重试。');
    lines.push(text);
  };
  return { lines, writer: { line, notify: line, appendInline: line, ensureSegmentBreak() {} } };
}
