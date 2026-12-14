import { PERSPECTIVES_CONVERGENCE_NODE_ID, PERSPECTIVES_DELIBERATION_DEFINITION_ID } from '@zhixing-ai/core/conversation/application';
import { validateSessionEventProjection } from '@zhixing-ai/core/protocol/stream';
import type { SessionEventProjection } from '@zhixing-ai/core/types';
import { boundedProcessValue, processText } from '@zhixing-ai/rpc/session-wire';
import type { AgentYield } from '@zhixing-ai/core/types';
import type { SessionProcessProjection } from '@zhixing-ai/rpc/session-wire';
import type { SessionEventEnvelope } from '@zhixing-ai/rpc/session-events';
import type { TerminalProcessStatus } from '@zhixing-ai/terminal-ui/protocol';
import type { ConversationOutputSource } from '../runtime/conversation-output.js';
import { TerminalProcessProjection, type ProcessProjectionPorts, type ProcessScope } from './process-projection.js';

/** Retain finite display tails after a business waiter settles. Only the most
 * recent run owns the activity area; older tails may finish their cached blocks. */
export class TerminalProcessSession {
  readonly #scopes = new Map<string, { scope: ProcessScope; projection: TerminalProcessProjection }>();
  readonly #perspectives = new Map<string, { seq: number; runId: string; cross: boolean; convergence: boolean; started: boolean }>();
  readonly #retired = new Set<string>();
  readonly #completed = new Set<string>();
  readonly #local = new Set<string>();
  #generation = 0;
  #active?: string;
  #paused = false;
  constructor(readonly ports: Omit<ProcessProjectionPorts, 'changed'> & {
    currentConversation(): string | undefined;
    changed(status: TerminalProcessStatus | undefined): void;
  }) {}

  accept(value: SessionProcessProjection): void {
    if (value.source.conversationId !== this.ports.currentConversation()) return;
    if ((value.payload.kind === 'closed' || value.payload.kind === 'gap') &&
        !this.#scopes.has(JSON.stringify([value.source.conversationId, 'assignment', value.source.runId ?? value.source.turnId]))) return;
    const entry = this.#entry({ ...value.source, source: 'assignment' });
    if (!entry || entry.projection.closed) return;
    entry.projection.accept(value, this.#generation);
  }
  acceptYield(delta: AgentYield, source: ConversationOutputSource): void {
    if (source.kind !== 'delta' || source.conversationId !== this.ports.currentConversation()) return;
    const entry = this.#entry({ ...source, source: 'legacy' });
    if (entry && !entry.projection.closed) entry.projection.acceptYield(delta, source, this.#generation);
  }
  acceptEvent(event: SessionEventEnvelope): void {
    if (event.scope !== 'run' || event.conversationId !== this.ports.currentConversation()) return;
    if (this.#acceptPerspective(event)) return;
    // An assignment already owns its canonical event leg. Only an actual
    // legacy delta can create this legacy projection; never infer a second run.
    for (const entry of this.#scopes.values()) if (entry.scope.source === 'legacy' && entry.scope.turnId === event.runId) {
      entry.projection.acceptEvent(event, this.#generation); return;
    }
  }
  /** Perspectives is a Host-owned event-only bus, independent of assignment
   * process frames. Publish finite notices without inventing a second run or
   * letting its close frame end the canonical parent projection. */
  #acceptPerspective(event: SessionEventEnvelope): boolean {
    if (event.lifecycle === 'closed') { this.#perspectives.delete(event.runId); return false; }
    if (!['orchestration:run_start', 'orchestration:node_start', 'orchestration:run_end'].includes(event.event)) return false;
    try {
      if (!event.runId || event.runId.length > 1024 || !Number.isSafeInteger(event.seq) || event.seq < 0) throw Error('perspective-source');
      const value = { event: event.event, payload: event.payload } as SessionEventProjection;
      validateSessionEventProjection(value); boundedProcessValue(value, 64 * 1024);
      if (value.event !== 'orchestration:run_start' && value.event !== 'orchestration:node_start' && value.event !== 'orchestration:run_end') return true;
      const p = value.payload;
      if (p.definitionId !== PERSPECTIVES_DELIBERATION_DEFINITION_ID) return true;
      let state = this.#perspectives.get(event.runId);
      if (state && event.seq <= state.seq) return true;
      if (!state) {
        if (value.event !== 'orchestration:run_start') return true;
        if (this.#perspectives.size >= 8) throw Error('perspective-capacity');
        state = { seq: -1, runId: p.runId, cross: false, convergence: false, started: false };
        this.#perspectives.set(event.runId, state);
      }
      state.seq = event.seq;
      if (state.runId !== p.runId) return true;
      let text: string | undefined;
      if (value.event === 'orchestration:run_start' && !state.started) {
        state.started = true; text = `多视角评议：${value.payload.nodeCount} 个节点开始协作`;
      } else if (value.event === 'orchestration:node_start') {
        if (value.payload.nodeId.startsWith('cross-') && !state.cross) { state.cross = true; text = '交叉吸收中'; }
        else if (value.payload.nodeId === PERSPECTIVES_CONVERGENCE_NODE_ID && !state.convergence) { state.convergence = true; text = '收敛最终版本中'; }
      } else if (value.event === 'orchestration:run_end' && value.payload.status !== 'completed') {
        text = `多视角评议未完成：${processText(value.payload.error ?? value.payload.status, 1024)}`;
      }
      if (text && !this.#paused) this.ports.block({ blockId: `event-notice:${JSON.stringify([event.conversationId, event.runId, this.#generation, event.seq])}`, role: 'process', text: `${text}` });
    } catch { this.ports.gap('多视角进度暂不可显示，请核对最终结果。'); }
    return true;
  }
  /** 活动区当前展示的运行仍未结束（尚未收到业务完成，也未关闭） */
  get running(): boolean {
    const entry = this.#active === undefined ? undefined : this.#scopes.get(this.#active);
    return !!entry && entry.scope.generation === this.#generation && !entry.projection.complete && !entry.projection.closed;
  }
  end(conversationId: string, turnId?: string, runId?: string): void {
    if (conversationId !== this.ports.currentConversation()) return;
    for (const [kind, id] of [['run', runId], ['turn', turnId]]) if (id) {
      this.#completed.add(JSON.stringify([conversationId, kind, id]));
      if (this.#completed.size > 512) this.#completed.delete(this.#completed.values().next().value!);
    }
    for (const entry of this.#scopes.values()) {
      if (entry.scope.conversationId !== conversationId ||
          !(runId && entry.scope.runId === runId || turnId && entry.scope.turnId === turnId)) continue;
      entry.projection.end(this.#generation, true);
    }
  }
  /** 本终端提交被接纳的运行：只有它们显示用时（接上的运行没有可信起点）。过程帧可能早于接纳到达，先到的范围当场补记。 */
  followLocal(conversationId: string, turnId?: string, runId?: string): void {
    for (const [kind, id] of [['run', runId], ['turn', turnId]]) if (id) {
      this.#local.add(JSON.stringify([conversationId, kind, id]));
      if (this.#local.size > 512) this.#local.delete(this.#local.values().next().value!);
    }
    for (const entry of this.#scopes.values()) {
      if (entry.scope.conversationId === conversationId &&
          (runId && entry.scope.runId === runId || turnId && entry.scope.turnId === turnId)) entry.projection.markLocal();
    }
  }
  /**
   * 权威状态确证了运行的新执行尝试：丢弃旧尝试的过程展示，让新尝试的帧重新开始，不被旧的已关闭展示挡住。
   * 旧尝试留下的“已结束”标记（例如结果待确认时本地等待的结清）只属于旧尝试的展示，一并清掉；
   * 真正的业务终态不会再确证新尝试，所以不会因此复活。
   */
  restart(conversationId: string, runId: string, turnId?: string): void {
    const key = JSON.stringify([conversationId, 'assignment', runId]);
    this.#retired.delete(key);
    this.#completed.delete(JSON.stringify([conversationId, 'run', runId]));
    if (turnId) this.#completed.delete(JSON.stringify([conversationId, 'turn', turnId]));
    const entry = this.#scopes.get(key);
    if (!entry) return;
    entry.projection.dispose(); this.#scopes.delete(key);
    if (this.#active === key) { this.#active = undefined; this.ports.changed(undefined); }
  }
  pause(reason: string): void {
    this.#paused = true;
    for (const entry of this.#scopes.values()) if (!entry.projection.closed) entry.projection.pause(reason);
  }
  resume(): void {
    this.#paused = false;
    for (const entry of this.#scopes.values()) if (!entry.projection.closed) entry.projection.resume(this.#generation);
  }
  reset(): void {
    this.#generation++; this.#perspectives.clear();
    for (const entry of this.#scopes.values()) entry.projection.dispose();
    this.#scopes.clear(); this.#retired.clear(); this.#completed.clear(); this.#active = undefined; this.ports.changed(undefined);
  }
  #entry(source: Omit<ProcessScope, 'generation'>) {
    const key = JSON.stringify([source.conversationId, source.source, source.runId ?? source.turnId]);
    if (this.#retired.has(key)) return;
    let entry = this.#scopes.get(key);
    if (entry) return entry;
    if (this.#scopes.size >= 8) {
      const closed = [...this.#scopes].find(([, value]) => value.projection.closed || value.projection.complete);
      if (closed) {
        if (!closed[1].projection.closed) this.ports.gap('已有运行完成，但部分过程尾部尚未收齐；可重新读取正文。');
        closed[1].projection.dispose(); this.#scopes.delete(closed[0]); this.#retired.add(closed[0]);
        if (this.#retired.size > 256) this.#retired.delete(this.#retired.values().next().value!);
      }
      else { this.ports.gap('待收束的过程展示超出容量，请刷新正文。'); return; }
    }
    const scope = { ...source, generation: this.#generation };
    const projection = new TerminalProcessProjection({ ...this.ports,
      changed: view => {
        if (this.#active === key && scope.generation === this.#generation && scope.conversationId === this.ports.currentConversation()) {
          this.ports.changed({ conversationId: scope.conversationId, runId: scope.runId, turnId: scope.turnId, view });
        }
      },
    });
    const completed = !!(source.runId && this.#completed.has(JSON.stringify([source.conversationId, 'run', source.runId])) ||
      source.turnId && this.#completed.has(JSON.stringify([source.conversationId, 'turn', source.turnId])));
    entry = { scope, projection }; this.#scopes.set(key, entry);
    // An old finite tail may fill its body, but cannot take activity ownership
    // away from the current run or briefly publish a running state.
    if (!completed || !this.#active) this.#active = key;
    projection.begin(scope, completed);
    if (source.runId && this.#local.has(JSON.stringify([source.conversationId, 'run', source.runId])) ||
        source.turnId && this.#local.has(JSON.stringify([source.conversationId, 'turn', source.turnId]))) projection.markLocal();
    if (this.#paused) projection.pause('过程展示已暂停；请先重试展示。');
    return entry;
  }
}
